import {
  sqliteTable,
  text,
  integer,
  index,
  uniqueIndex,
  blob,
  primaryKey,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// Certificate Authorities table (minimal schema - fetch cert/key data from KMS)
export const certificateAuthorities = sqliteTable(
  'certificate_authorities',
  {
    // Identity
    id: text('id').primaryKey(),

    // KMS references (essential)
    kmsCertificateId: text('kms_certificate_id').notNull(),
    kmsKeyId: text('kms_key_id').notNull(),

    // Query optimization fields (denormalized for performance)
    subjectDn: text('subject_dn').notNull(),
    serialNumber: text('serial_number').notNull().unique(),
    keyAlgorithm: text('key_algorithm'),
    notBefore: integer('not_before', { mode: 'timestamp' }).notNull(),
    notAfter: integer('not_after', { mode: 'timestamp' }).notNull(),

    // Application state (not in X.509 certificate)
    status: text('status', { enum: ['active', 'revoked', 'expired'] })
      .notNull()
      .default('active'),
    revocationDate: integer('revocation_date', { mode: 'timestamp' }),
    revocationReason: text('revocation_reason'),
    // What the CA may sign (decision-020). A SPIFFE CA signs only through the internal profiles.
    purpose: text('purpose', { enum: ['general', 'spiffe_root', 'spiffe_node'] }).notNull().default('general'),

    // Metadata
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => ({
    serialIdx: index('idx_ca_serial').on(table.serialNumber),
    statusIdx: index('idx_ca_status').on(table.status),
    kmsCertIdx: index('idx_ca_kms_cert').on(table.kmsCertificateId),
  })
);

// Certificates table (minimal schema - fetch cert data from KMS)
export const certificates = sqliteTable(
  'certificates',
  {
    // Identity
    id: text('id').primaryKey(),

    // Relationships
    caId: text('ca_id')
      .notNull()
      .references(() => certificateAuthorities.id, { onDelete: 'cascade' }),

    // KMS references (essential)
    kmsCertificateId: text('kms_certificate_id').notNull(),
    kmsKeyId: text('kms_key_id'),

    // Query optimization fields (denormalized for performance)
    subjectDn: text('subject_dn').notNull(),
    serialNumber: text('serial_number').notNull().unique(),
    certificateType: text('certificate_type', {
      enum: ['server', 'client', 'dual', 'code_signing', 'email'],
    }).notNull(),
    notBefore: integer('not_before', { mode: 'timestamp' }).notNull(),
    notAfter: integer('not_after', { mode: 'timestamp' }).notNull(),

    // Provenance: manual, Kubernetes, SCEP, or another service integration.
    sourceType: text('source_type', { enum: ['manual', 'k8s', 'scep', 'integration'] })
      .notNull()
      .default('manual'),
    integrationId: text('integration_id'),
    // Deprecated compatibility field for existing Kubernetes API clients.
    k8sClusterId: text('k8s_cluster_id'),
    k8sNamespace: text('k8s_namespace'),
    k8sResource: text('k8s_resource'),
    requestUid: text('request_uid'),

    // Application state (not in X.509 certificate)
    status: text('status', { enum: ['active', 'revoked', 'expired'] })
      .notNull()
      .default('active'),
    revocationDate: integer('revocation_date', { mode: 'timestamp' }),
    revocationReason: text('revocation_reason'),

    // SAN fields for quick filtering (denormalized)
    sanDns: text('san_dns'), // JSON array
    sanIp: text('san_ip'), // JSON array
    sanEmail: text('san_email'), // JSON array
    sanUri: text('san_uri'), // JSON array; from CSRs of integrations

    // Cached PEM (used for offline-signed certs whose KMS object is a placeholder)
    certificatePem: text('certificate_pem'),

    // Certificate renewal tracking
    renewedFromId: text('renewed_from_id').references((): AnySQLiteColumn => certificates.id),

    // Metadata
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => ({
    caIdIdx: index('idx_certificates_ca_id').on(table.caId),
    statusIdx: index('idx_certificates_status').on(table.status),
    serialIdx: index('idx_certificates_serial').on(table.serialNumber),
    typeIdx: index('idx_certificates_type').on(table.certificateType),
    kmsCertIdx: index('idx_cert_kms_cert').on(table.kmsCertificateId),
    sourceIdx: index('idx_certificates_source').on(table.sourceType),
    integrationIdx: index('idx_certificates_integration').on(table.integrationId),
    k8sClusterIdx: index('idx_certificates_k8s_cluster').on(table.k8sClusterId),
    requestUidIdx: index('idx_certificates_request_uid').on(table.requestUid),
  })
);

// CA-bound service identities for Kubernetes, SCEP, and other integrations.
export const integrations = sqliteTable(
  'integrations',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    caId: text('ca_id')
      .notNull()
      .references(() => certificateAuthorities.id, { onDelete: 'restrict' }),
    kind: text('kind', { enum: ['kubernetes', 'scep', 'generic', 'spire'] }).notNull().default('generic'),
    // SHA-256 hash of the high-entropy bearer token. Shown once at creation.
    tokenHash: text('token_hash').notNull(),
    // First 12 characters of the token for display and candidate lookup.
    tokenPrefix: text('token_prefix').notNull(),
    createdBy: text('created_by'),
    lastSeen: integer('last_seen', { mode: 'timestamp' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => ({
    nameIdx: index('idx_integrations_name').on(table.name),
    caIdIdx: index('idx_integrations_ca_id').on(table.caId),
    prefixIdx: index('idx_integrations_token_prefix').on(table.tokenPrefix),
    revokedIdx: index('idx_integrations_revoked').on(table.revokedAt),
  })
);

// SPIFFE trust domains (decision-020). The name never changes; a domain is archived, not deleted.
export const spiffeTrustDomains = sqliteTable('spiffe_trust_domains', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  caId: text('ca_id').notNull().unique().references(() => certificateAuthorities.id, { onDelete: 'restrict' }),
  nodeCaId: text('node_ca_id').notNull().unique().references(() => certificateAuthorities.id, { onDelete: 'restrict' }),
  // A demo domain is the exception: a person can remove it with its CAs and keys.
  demo: integer('demo', { mode: 'boolean' }).notNull().default(false),
  // stopped: no new intermediate; it can start again. archived: final.
  status: text('status', { enum: ['active', 'stopped', 'archived'] }).notNull().default('active'),
  serverAddress: text('server_address').notNull(),
  pkiUrl: text('pki_url').notNull(),
  // CA of the PKI Manager address, when it is not a public one.
  pkiTlsCaPem: text('pki_tls_ca_pem'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
}, (table) => [
  // One demo at a time, also when two people start it together.
  uniqueIndex('uq_spiffe_trust_domains_demo').on(table.demo).where(sql`demo = 1`),
]);

// Each intermediate CA that a domain root signed for a SPIRE server.
export const spiffeIntermediates = sqliteTable('spiffe_intermediates', {
  id: text('id').primaryKey(),
  domainId: text('domain_id').notNull().references(() => spiffeTrustDomains.id, { onDelete: 'restrict' }),
  integrationId: text('integration_id').references(() => integrations.id, { onDelete: 'restrict' }),
  serialNumber: text('serial_number').notNull().unique(),
  certificatePem: text('certificate_pem').notNull(),
  notBefore: integer('not_before', { mode: 'timestamp' }).notNull(),
  notAfter: integer('not_after', { mode: 'timestamp' }).notNull(),
  ipAddress: text('ip_address'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
}, (table) => ({
  domainIdx: index('idx_spiffe_intermediates_domain').on(table.domainId, table.createdAt),
}));

// One-time codes for the install command. The code itself is not stored.
export const spiffeInstallCodes = sqliteTable('spiffe_install_codes', {
  id: text('id').primaryKey(),
  domainId: text('domain_id').notNull().references(() => spiffeTrustDomains.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull().unique(),
  createdBy: text('created_by'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  cancelledAt: integer('cancelled_at', { mode: 'timestamp' }),
  usedAt: integer('used_at', { mode: 'timestamp' }),
  usedIp: text('used_ip'),
}, (table) => ({
  domainIdx: index('idx_spiffe_install_codes_domain').on(table.domainId, table.createdAt),
}));

export type SpiffeTrustDomain = typeof spiffeTrustDomains.$inferSelect;
export type SpiffeIntermediate = typeof spiffeIntermediates.$inferSelect;

// Backend-owned RA bindings. Gateway requests never select a KMS key identifier.
export const integrationRAs = sqliteTable('integration_ras', {
  integrationId: text('integration_id').primaryKey().references(() => integrations.id, { onDelete: 'restrict' }),
  caId: text('ca_id').notNull().references(() => certificateAuthorities.id, { onDelete: 'restrict' }),
  // Where the RA private key lives. Fixed when the key is first recorded:
  // 'cosmian' (KMIP ids in key_id/public_key_id) or 'openbao' (Transit key name
  // in key_id, the fixed Transit key version in key_version, public_key_id NULL).
  keyProvider: text('key_provider', { enum: ['cosmian', 'openbao'] }).notNull().default('cosmian'),
  keyId: text('key_id'),
  publicKeyId: text('public_key_id'),
  keyVersion: integer('key_version'),
  certificateId: text('certificate_id'),
  certificatePem: text('certificate_pem'),
  previous: text('previous').notNull().default('[]'),
  lease: text('lease'),
  leaseUntil: integer('lease_until', { mode: 'timestamp' }),
});

// CRLs (Certificate Revocation Lists) table
export const crls = sqliteTable(
  'crls',
  {
    id: text('id').primaryKey(),
    caId: text('ca_id')
      .notNull()
      .references(() => certificateAuthorities.id, { onDelete: 'cascade' }),
    crlNumber: integer('crl_number').notNull(),
    thisUpdate: integer('this_update', { mode: 'timestamp' }).notNull(),
    nextUpdate: integer('next_update', { mode: 'timestamp' }).notNull(),
    crlPem: text('crl_pem').notNull(),
    revokedCount: integer('revoked_count').notNull().default(0),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
    // SHA-256 of the canonical entry list (serial, revocation date, reason) of this CRL. Every
    // CRL that the publication protocol writes has it (crl.service.ts). It is NULL on CRLs
    // written before migration 0018: those rows are published history and stay unchanged.
    entriesSha256: text('entries_sha256'),
  },
  (table) => ({
    caIdIdx: index('idx_crls_ca_id').on(table.caId),
    crlNumberIdx: index('idx_crls_number').on(table.caId, table.crlNumber),
    // One number per CA for every CRL of the publication protocol. Older rows can repeat a
    // number (concurrent generation before 0018); their DER is signed, so they are not renumbered.
    publishedNumberIdx: uniqueIndex('uq_crls_published_number')
      .on(table.caId, table.crlNumber)
      .where(sql`entries_sha256 IS NOT NULL`),
  })
);

// CRL publication state, one row per CA (migration 0018). It orders CRL publication across
// requests and processes without a SQLite write lock during the OpenBao signing request:
// a publisher takes the lease (short write), signs, then inserts the CRL in a short IMMEDIATE
// transaction that checks its lease and the CRL number (crl.service.ts). `last_number` is the
// high-water mark of the CRL numbers: it never goes down, also when old CRL rows are deleted.
// `failure_count`/`retry_after` hold the backoff of background retries after a failed signing.
export const crlPublication = sqliteTable('crl_publication', {
  caId: text('ca_id')
    .primaryKey()
    .references(() => certificateAuthorities.id, { onDelete: 'cascade' }),
  lastNumber: integer('last_number').notNull().default(0),
  lease: text('lease'),
  leaseUntil: integer('lease_until', { mode: 'timestamp' }),
  failureCount: integer('failure_count').notNull().default(0),
  lastError: text('last_error'),
  lastFailureAt: integer('last_failure_at', { mode: 'timestamp' }),
  retryAfter: integer('retry_after', { mode: 'timestamp' }),
  lastPublishedAt: integer('last_published_at', { mode: 'timestamp' }),
  // Migration 0019: database triggers add 1 to `change_generation` on every write that can change
  // the entries of the next CRL of the CA (a revoked certificate, a removal, a deleted
  // revocation, a deleted or changed CRL row). `verified_generation` and `verified_crl_id` record
  // that the CRL row `verified_crl_id` was current at that generation, so a download of an
  // unchanged CRL reads two rows and no certificate (crl.service.ts).
  changeGeneration: integer('change_generation').notNull().default(0),
  verifiedGeneration: integer('verified_generation'),
  verifiedCrlId: text('verified_crl_id'),
});

// Revoked certificates whose row was deleted (migration 0019). The delete writes this row in the
// same transaction (`deleteCertificateRow`), so a revocation that no signed CRL lists yet (the
// signing failed while OpenBao was sealed) is still in the next CRL of the CA, also after a
// restart. `serial_number` is normalized hex (crypto/crl.ts); `revocation_date` is never null.
export const crlDeletedRevocations = sqliteTable(
  'crl_deleted_revocations',
  {
    caId: text('ca_id')
      .notNull()
      .references(() => certificateAuthorities.id, { onDelete: 'cascade' }),
    serialNumber: text('serial_number').notNull(),
    revocationDate: integer('revocation_date', { mode: 'timestamp' }).notNull(),
    revocationReason: text('revocation_reason'),
    certificateId: text('certificate_id'),
    deletedAt: integer('deleted_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.caId, table.serialNumber] }),
  })
);

// Serials that an operator took out of the CRL on purpose (certificate delete with
// removeFromCrl). Every other entry of a published CRL stays in the next CRL of its CA, also
// when the certificate row is deleted. `serial_number` is normalized hex (crypto/crl.ts).
export const crlEntryRemovals = sqliteTable(
  'crl_entry_removals',
  {
    caId: text('ca_id')
      .notNull()
      .references(() => certificateAuthorities.id, { onDelete: 'cascade' }),
    serialNumber: text('serial_number').notNull(),
    certificateId: text('certificate_id'),
    removedAt: integer('removed_at', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.caId, table.serialNumber] }),
  })
);

// Audit Log table
/**
 * Gives the actor of the current request to every insert in `audit_log`. lib/audit-actor.ts sets it.
 * This file has no local import, because drizzle-kit cannot resolve one.
 */
export const auditActorSource: {
  get: () => { type: 'user' | 'integration' | 'ssh_token' | 'anonymous'; id: string | null; name: string | null } | undefined;
} = { get: () => undefined };

export const auditLog = sqliteTable(
  'audit_log',
  {
    id: text('id').primaryKey(),
    timestamp: integer('timestamp', { mode: 'timestamp' })
      .notNull()
      .default(sql`(unixepoch())`),
    operation: text('operation').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id'),
    ipAddress: text('ip_address'),
    status: text('status', { enum: ['success', 'failure', 'partial'] })
      .notNull()
      .default('success'),
    details: text('details'), // JSON blob
    kmsOperationId: text('kms_operation_id'),
    // Who did it (issue #27). Nullable: rows written before this column exist have no actor.
    actorType: text('actor_type', { enum: ['user', 'integration', 'ssh_token', 'anonymous'] }).$defaultFn(() => auditActorSource.get()?.type ?? sql`null`),
    actorId: text('actor_id').$defaultFn(() => auditActorSource.get()?.id ?? sql`null`),
    actorName: text('actor_name').$defaultFn(() => auditActorSource.get()?.name ?? sql`null`),
  },
  (table) => ({
    timestampIdx: index('idx_audit_timestamp').on(table.timestamp),
    entityIdx: index('idx_audit_entity').on(table.entityType, table.entityId),
    operationIdx: index('idx_audit_operation').on(table.operation),
  })
);

// ============================================================================
// SSH Certificate Manager (milestone doc-006). OpenSSH certs are NOT X.509:
// no PEM/DN/SAN — OpenSSH-wire trust material, principals, extensions, KRLs.
// Minimal-schema: KMS holds private keys; SQLite holds metadata + the verbatim
// signed cert/KRL blobs (re-signing is non-deterministic, like crls.crl_pem).
// ============================================================================

// Zones (decision-017) — a first-class grouping that is a real SSH trust
// boundary: a host in zone Z trusts only Z's user CAs. Deliberately GENERIC
// (not ssh_zones) so the X.509 side can adopt `zone_id` later without a rename.
// `name` is a globally unique URL-safe slug; the migration seeds `default`.
export const zones = sqliteTable(
  'zones',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(), // slug, e.g. 'prod' — URL/API key
    displayName: text('display_name').notNull(),
    description: text('description'),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    statusIdx: index('idx_zones_status').on(table.status),
  })
);

// SSH Certificate Authorities — one ECDSA-P256 KMS keypair per role, no X.509 cert.
export const sshCas = sqliteTable(
  'ssh_cas',
  {
    id: text('id').primaryKey(),
    zoneId: text('zone_id')
      .notNull()
      .default('default') // seeded zone; new entities land here unless a zone is given (services resolve fail-closed)
      .references(() => zones.id, { onDelete: 'restrict' }),
    caType: text('ca_type', { enum: ['user', 'host'] }).notNull(),
    label: text('label'),
    // KMS references (the private key never leaves the KMS — decision-011).
    kmsKeyId: text('kms_key_id').notNull(),
    kmsPublicKeyId: text('kms_public_key_id').notNull(),
    // Published trust material.
    opensshPublicKey: text('openssh_public_key').notNull(),
    fingerprintSha256: text('fingerprint_sha256').notNull(),
    keyAlgorithm: text('key_algorithm').notNull().default('ECDSA-P256'),
    // Per-CA monotonic serial allocator (SQLite INTEGER is signed 64-bit;
    // covers the practical OpenSSH serial range).
    nextSerial: integer('next_serial').notNull().default(1),
    // Lifecycle + rotation (SSH-32a): one active + one rotating per type.
    status: text('status', { enum: ['active', 'rotating', 'retired'] })
      .notNull()
      .default('active'),
    predecessorCaId: text('predecessor_ca_id').references((): AnySQLiteColumn => sshCas.id),
    retireAfter: integer('retire_after', { mode: 'timestamp' }),
    revocationDate: integer('revocation_date', { mode: 'timestamp' }),
    revocationReason: text('revocation_reason'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    caTypeIdx: index('idx_ssh_cas_type').on(table.caType),
    zoneIdx: index('idx_ssh_cas_zone').on(table.zoneId),
    statusIdx: index('idx_ssh_cas_status').on(table.status),
    fpIdx: index('idx_ssh_cas_fp').on(table.fingerprintSha256),
    // One active + one rotating CA per (zone, ca_type) — decision-017 rescopes
    // these from (ca_type) alone. Implicit CA resolution survives, now per zone.
    oneActivePerType: uniqueIndex('uq_ssh_cas_active_type')
      .on(table.zoneId, table.caType)
      .where(sql`status = 'active'`),
    oneRotatingPerType: uniqueIndex('uq_ssh_cas_rotating_type')
      .on(table.zoneId, table.caType)
      .where(sql`status = 'rotating'`),
  })
);

// SSH hosts — host-cert subjects + KRL/principal distribution telemetry.
export const sshHosts = sqliteTable(
  'ssh_hosts',
  {
    id: text('id').primaryKey(),
    zoneId: text('zone_id')
      .notNull()
      .default('default') // seeded zone; new entities land here unless a zone is given (services resolve fail-closed)
      .references(() => zones.id, { onDelete: 'restrict' }),
    fqdn: text('fqdn').notNull(), // unique per zone — see uq_ssh_hosts_zone_fqdn
    displayName: text('display_name'),
    addresses: text('addresses'), // JSON string[] — host-cert principals
    opensshHostPubkey: text('openssh_host_pubkey'),
    hostKeyAlgorithm: text('host_key_algorithm'),
    kmsPubkeyId: text('kms_pubkey_id'), // set only when the ECIES path registers it
    currentCertId: text('current_cert_id'), // logical pointer (no hard FK — avoids cycle)
    status: text('status', { enum: ['pending', 'active', 'offboarded'] })
      .notNull()
      .default('pending'),
    enrolledAt: integer('enrolled_at', { mode: 'timestamp' }),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp' }),
    // Distribution telemetry (SSH-22 serving / SSH-24 puller callback / SSH-14 drift).
    lastKrlVersion: text('last_krl_version'),
    lastKrlFetchAt: integer('last_krl_fetch_at', { mode: 'timestamp' }),
    // Principal-file drift (TASK-246). Both are MILLISECOND timestamps (migration
    // 0012 converted the old seconds values) so a change and a push in the same
    // second still order correctly. `principals_changed_at` moves ONLY when this
    // host's rendered auth_principals files change (map / unmap) — never on cert
    // issue/renew. Stale = principals_changed_at > last_principal_push_at.
    lastPrincipalPushAt: integer('last_principal_push_at', { mode: 'timestamp_ms' }),
    principalsChangedAt: integer('principals_changed_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    statusIdx: index('idx_ssh_hosts_status').on(table.status),
    kmsPubkeyIdx: index('idx_ssh_hosts_kms_pubkey').on(table.kmsPubkeyId),
    zoneIdx: index('idx_ssh_hosts_zone').on(table.zoneId),
    // FQDN is unique WITHIN a zone (decision-017) — the same fqdn may exist in
    // prod and staging. The unauthenticated ECIES /krl route disambiguates by
    // an optional `zone` body field (amendment A2).
    zoneFqdnUq: uniqueIndex('uq_ssh_hosts_zone_fqdn').on(table.zoneId, table.fqdn),
  })
);

// SSH identities — user-cert subjects (subject = the audit key-id seed).
export const sshIdentities = sqliteTable(
  'ssh_identities',
  {
    id: text('id').primaryKey(),
    zoneId: text('zone_id')
      .notNull()
      .default('default') // seeded zone; new entities land here unless a zone is given (services resolve fail-closed)
      .references(() => zones.id, { onDelete: 'restrict' }),
    subject: text('subject').notNull(), // unique per zone — see uq_ssh_identities_zone_subject
    externalSubject: text('external_subject'), // OIDC sub, optional
    email: text('email'),
    opensshUserPubkey: text('openssh_user_pubkey'),
    pubkeySource: text('pubkey_source', { enum: ['uploaded', 'kms', 'per_request'] })
      .notNull()
      .default('per_request'),
    kmsPubkeyId: text('kms_pubkey_id'),
    status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    statusIdx: index('idx_ssh_identities_status').on(table.status),
    extSubIdx: index('idx_ssh_identities_ext_sub').on(table.externalSubject),
    zoneIdx: index('idx_ssh_identities_zone').on(table.zoneId),
    // subject is unique WITHIN a zone (decision-017): one identity row per
    // person per zone is the deliberate price of a hard trust boundary.
    zoneSubjectUq: uniqueIndex('uq_ssh_identities_zone_subject').on(table.zoneId, table.subject),
  })
);

// SSH certificates — issued host & user OpenSSH certs (polymorphic).
export const sshCertificates = sqliteTable(
  'ssh_certificates',
  {
    id: text('id').primaryKey(),
    caId: text('ca_id')
      .notNull()
      .references(() => sshCas.id, { onDelete: 'cascade' }),
    certType: text('cert_type', { enum: ['host', 'user'] }).notNull(),
    hostId: text('host_id').references(() => sshHosts.id, { onDelete: 'set null' }),
    identityId: text('identity_id').references(() => sshIdentities.id, { onDelete: 'set null' }),
    serial: text('serial').notNull(), // uint64 as TEXT
    keyId: text('key_id').notNull(), // the -I audit anchor, denormalized
    principals: text('principals').notNull(), // JSON string[]
    validAfter: integer('valid_after', { mode: 'timestamp' }).notNull(),
    validBefore: integer('valid_before', { mode: 'timestamp' }).notNull(),
    extensions: text('extensions'), // JSON string[]
    criticalOptions: text('critical_options'), // JSON object
    certOpenssh: text('cert_openssh').notNull(), // verbatim signed *-cert.pub
    subjectPubkeyFingerprint: text('subject_pubkey_fingerprint').notNull(),
    kmsSigningKeyId: text('kms_signing_key_id').notNull(),
    status: text('status', { enum: ['active', 'revoked', 'expired'] }).notNull().default('active'),
    revocationDate: integer('revocation_date', { mode: 'timestamp' }),
    revocationReason: text('revocation_reason'),
    sourceType: text('source_type', { enum: ['manual', 'automation'] }).notNull().default('manual'),
    supersededBy: text('superseded_by').references((): AnySQLiteColumn => sshCertificates.id),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    caSerialUq: uniqueIndex('uq_ssh_certs_ca_serial').on(table.caId, table.serial),
    caIdIdx: index('idx_ssh_certs_ca').on(table.caId),
    statusIdx: index('idx_ssh_certs_status').on(table.status),
    typeIdx: index('idx_ssh_certs_type').on(table.certType),
    hostIdx: index('idx_ssh_certs_host').on(table.hostId),
    identityIdx: index('idx_ssh_certs_identity').on(table.identityId),
    keyIdIdx: index('idx_ssh_certs_keyid').on(table.keyId),
    fpIdx: index('idx_ssh_certs_fp').on(table.subjectPubkeyFingerprint),
  })
);

// RBAC catalog — role-principals (the picklist / source of truth).
export const sshPrincipals = sqliteTable(
  'ssh_principals',
  {
    id: text('id').primaryKey(),
    zoneId: text('zone_id')
      .notNull()
      .default('default') // seeded zone; new entities land here unless a zone is given (services resolve fail-closed)
      .references(() => zones.id, { onDelete: 'restrict' }),
    name: text('name').notNull(), // unique per zone — see uq_ssh_principals_zone_name
    description: text('description'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    zoneIdx: index('idx_ssh_principals_zone').on(table.zoneId),
    // principal name is unique WITHIN a zone: `admin` in prod and `admin` in
    // staging are different rows (decision-017 § Accepted costs).
    zoneNameUq: uniqueIndex('uq_ssh_principals_zone_name').on(table.zoneId, table.name),
  })
);

// Which principals an identity's certs may carry.
export const sshUserPrincipals = sqliteTable(
  'ssh_user_principals',
  {
    id: text('id').primaryKey(),
    identityId: text('identity_id')
      .notNull()
      .references(() => sshIdentities.id, { onDelete: 'cascade' }),
    principalId: text('principal_id')
      .notNull()
      .references(() => sshPrincipals.id, { onDelete: 'restrict' }),
  },
  (table) => ({
    uq: uniqueIndex('uq_ssh_user_principals').on(table.identityId, table.principalId),
    identityIdx: index('idx_ssh_user_principals_identity').on(table.identityId),
  })
);

// Per-host principal -> local-account mapping (rendered into AuthorizedPrincipalsFile).
export const sshHostPrincipalMaps = sqliteTable(
  'ssh_host_principal_maps',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => sshHosts.id, { onDelete: 'cascade' }),
    principalId: text('principal_id')
      .notNull()
      .references(() => sshPrincipals.id, { onDelete: 'restrict' }),
    localAccount: text('local_account').notNull(),
  },
  (table) => ({
    uq: uniqueIndex('uq_ssh_host_principal_maps').on(table.hostId, table.principalId, table.localAccount),
    hostIdx: index('idx_ssh_host_principal_maps_host').on(table.hostId),
  })
);

// Revocation directives (cert / serial / key-hash / key-id).
export const sshRevocations = sqliteTable(
  'ssh_revocations',
  {
    id: text('id').primaryKey(),
    caId: text('ca_id')
      .notNull()
      .references(() => sshCas.id, { onDelete: 'cascade' }),
    targetType: text('target_type', {
      enum: ['cert', 'serial', 'key_fingerprint', 'key_id'],
    }).notNull(),
    certId: text('cert_id').references(() => sshCertificates.id, { onDelete: 'set null' }),
    serial: text('serial'), // uint64 as TEXT
    keyFingerprint: text('key_fingerprint'),
    keyId: text('key_id'),
    reason: text('reason'),
    revokedBy: text('revoked_by'),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    caIdx: index('idx_ssh_revocations_ca').on(table.caId),
    certIdx: index('idx_ssh_revocations_cert').on(table.certId),
  })
);

// KRL state — bare unsigned KRL (what sshd reads) + a distinct detached CA signature.
export const sshKrls = sqliteTable(
  'ssh_krls',
  {
    id: text('id').primaryKey(),
    caId: text('ca_id')
      .notNull()
      .references(() => sshCas.id, { onDelete: 'cascade' }),
    krlNumber: integer('krl_number').notNull(),
    versionHash: text('version_hash').notNull(), // 'sha256:<hex>' (ETag)
    krlBlob: blob('krl_blob', { mode: 'buffer' }).notNull(), // bare unsigned OpenSSH KRL
    caSignature: blob('ca_signature', { mode: 'buffer' }), // detached DER sig (puller-only)
    thisUpdate: integer('this_update', { mode: 'timestamp' }).notNull(),
    nextUpdate: integer('next_update', { mode: 'timestamp' }).notNull(),
    revokedCount: integer('revoked_count').notNull().default(0),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    caNumberIdx: index('idx_ssh_krls_ca_number').on(table.caId, table.krlNumber),
    versionIdx: index('idx_ssh_krls_version').on(table.versionHash),
  })
);

// Per-host user access blocks (BLK-02, decision-016) — "block THIS identity on
// THIS host". NOT revocations: the blocked identity's certs stay active (valid
// everywhere else); resolution into deny entries happens at per-host KRL build
// time. Lifted rows are kept for audit; FKs are RESTRICT because hosts and
// identities are soft-state (offboarded/disabled), never hard-deleted while
// referenced.
export const sshHostBlocks = sqliteTable(
  'ssh_host_blocks',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => sshHosts.id, { onDelete: 'restrict' }),
    identityId: text('identity_id')
      .notNull()
      .references(() => sshIdentities.id, { onDelete: 'restrict' }),
    reason: text('reason'),
    status: text('status', { enum: ['active', 'lifted'] }).notNull().default('active'),
    createdBy: text('created_by'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    liftedBy: text('lifted_by'),
    liftedAt: integer('lifted_at', { mode: 'timestamp' }),
  },
  (table) => ({
    hostIdx: index('idx_ssh_host_blocks_host').on(table.hostId),
    identityIdx: index('idx_ssh_host_blocks_identity').on(table.identityId),
    // One ACTIVE block per (host, identity); lifted history preserved
    // (uq_ssh_cas_active_type partial-unique pattern).
    oneActivePair: uniqueIndex('uq_ssh_host_blocks_active_pair')
      .on(table.hostId, table.identityId)
      .where(sql`status = 'active'`),
  })
);

// Per-host composed KRL lineage (BLK-02, decision-016) — mirrors ssh_krls but
// keyed by host: host-CA set ∪ user-CA sets ∪ resolved active blocks.
// krl_number comes from the GLOBAL ssh_krl_seq allocator (shared with the
// per-CA lineage) so a host switched between lineages always sees strictly
// increasing signed header numbers (pinned req #4). The UNIQUE index is a
// tripwire behind the allocator, not the allocation mechanism.
export const sshHostKrls = sqliteTable(
  'ssh_host_krls',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => sshHosts.id, { onDelete: 'restrict' }),
    krlNumber: integer('krl_number').notNull(),
    versionHash: text('version_hash').notNull(), // 'sha256:<hex>' (ETag)
    krlBlob: blob('krl_blob', { mode: 'buffer' }).notNull(), // bare unsigned OpenSSH KRL
    caSignature: blob('ca_signature', { mode: 'buffer' }), // detached DER sig (Host-CA key; puller-only)
    thisUpdate: integer('this_update', { mode: 'timestamp' }).notNull(),
    nextUpdate: integer('next_update', { mode: 'timestamp' }).notNull(),
    revokedCount: integer('revoked_count').notNull().default(0),
    blockCount: integer('block_count').notNull().default(0),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    hostNumberUq: uniqueIndex('uq_ssh_host_krls_host_number').on(table.hostId, table.krlNumber),
    versionIdx: index('idx_ssh_host_krls_version').on(table.versionHash),
    hostIdx: index('idx_ssh_host_krls_host').on(table.hostId),
  })
);

// Single-row global KRL-number allocator shared by BOTH lineages (per-CA and
// per-host). Seeded by the migration from max(ssh_krls.krl_number); allocation
// is one atomic UPDATE ... RETURNING (src/db/krl-seq.ts). Immune to future
// pruning of old KRL rows (a max()-based allocator would regress and the
// client would reject the next KRL as rollback). Gaps are harmless — the
// puller only requires strictly-newer.
export const sshKrlSeq = sqliteTable('ssh_krl_seq', {
  id: integer('id').primaryKey(),
  value: integer('value').notNull(),
});

// SSH automation fleet tokens (SSH-19) — bearer tokens for the Ansible/CI
// external signing API. Stored only as a SHA-256 hash; one token scoped to a
// CA pair + op-set. Plaintext (pkimg_…) is shown exactly once at mint time.
export const sshFleetTokens = sqliteTable(
  'ssh_fleet_tokens',
  {
    id: text('id').primaryKey(),
    zoneId: text('zone_id')
      .notNull()
      .default('default') // seeded zone; new entities land here unless a zone is given (services resolve fail-closed)
      .references(() => zones.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    tokenPrefix: text('token_prefix').notNull(), // display only, e.g. pkimg_ab12…
    userCaId: text('user_ca_id').references(() => sshCas.id, { onDelete: 'set null' }),
    hostCaId: text('host_ca_id').references(() => sshCas.id, { onDelete: 'set null' }),
    opSet: text('op_set').notNull(), // JSON string[]: sign-host | sign-user | register-host-pubkey
    // sign-user limits (TASK-247). NULL = no limit (tokens minted before 0013).
    allowedPrincipals: text('allowed_principals'), // JSON string[] of zone catalog principal names
    maxValidForSeconds: integer('max_valid_for_seconds'),
    revoked: integer('revoked', { mode: 'boolean' }).notNull().default(false),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp' }),
    lastSeenIp: text('last_seen_ip'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    hashIdx: uniqueIndex('uq_ssh_fleet_tokens_hash').on(table.tokenHash),
    zoneIdx: index('idx_ssh_fleet_tokens_zone').on(table.zoneId),
  })
);

// Idempotency cache for external signing (SSH-19). Scoped to the fleet token:
// the primary key is (token_id, key), so two tokens never share a cached
// response (issue #52). A row with a NULL response is an in-flight reservation.
// `op` + `request_hash` bind a key to one endpoint and one request identity.
// `expires_at` is the cached certificate's validBefore (the reservation deadline
// while in flight). Logic: services/ssh-idempotency.service.ts.
export const sshIdempotency = sqliteTable(
  'ssh_idempotency',
  {
    tokenId: text('token_id').notNull(),
    key: text('key').notNull(),
    op: text('op').notNull(), // sign-host | sign-user
    requestHash: text('request_hash').notNull(), // sha256 of the request identity fields
    certId: text('cert_id'),
    response: text('response'), // cached JSON response; NULL while in flight
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.tokenId, table.key] }),
    expiresIdx: index('idx_ssh_idempotency_expires').on(table.expiresAt),
    certIdx: index('idx_ssh_idempotency_cert').on(table.certId),
  })
);

// Type exports for use in application code
export type CertificateAuthority = typeof certificateAuthorities.$inferSelect;
export type NewCertificateAuthority = typeof certificateAuthorities.$inferInsert;

export type Certificate = typeof certificates.$inferSelect;
export type NewCertificate = typeof certificates.$inferInsert;

export type Crl = typeof crls.$inferSelect;
export type NewCrl = typeof crls.$inferInsert;
export type CrlPublication = typeof crlPublication.$inferSelect;

export type AuditLogEntry = typeof auditLog.$inferSelect;
export type NewAuditLogEntry = typeof auditLog.$inferInsert;

export type Integration = typeof integrations.$inferSelect;
/** @deprecated Use Integration. */
export type Cluster = Integration;
export type NewIntegration = typeof integrations.$inferInsert;
// Key store objects (decision-018): the OpenBao replacement of the Cosmian object store.
// Every id that the other tables keep in a `kms_*` column (certificate, private key, public
// key) is a row here. Key rows pin the Transit mount, key name and key version; certificate
// rows hold the public certificate PEM. Private key material is never stored here.
export const keystoreObjects = sqliteTable(
  'keystore_objects',
  {
    id: text('id').primaryKey(),
    objectType: text('object_type', { enum: ['private_key', 'public_key', 'certificate'] }).notNull(),
    provider: text('provider', { enum: ['openbao'] }).notNull().default('openbao'),
    // 'pending' until the key exists in OpenBao; 'revoked' refuses new signatures;
    // 'destroyed' after the Transit key is deleted (the row stays for the record).
    state: text('state', { enum: ['pending', 'active', 'revoked', 'destroyed'] }).notNull().default('active'),
    // Key rows: where the key lives in OpenBao Transit.
    mount: text('mount'),
    keyName: text('key_name'),
    keyVersion: integer('key_version'),
    keyAlgorithm: text('key_algorithm'),
    exportable: integer('exportable', { mode: 'boolean' }),
    purpose: text('purpose', { enum: ['ca', 'certificate'] }),
    // SubjectPublicKeyInfo PEM (key rows).
    publicKeyPem: text('public_key_pem'),
    // Certificate rows.
    certificatePem: text('certificate_pem'),
    issuerCertificateId: text('issuer_certificate_id'),
    // Links, as the KMIP PrivateKeyLink / PublicKeyLink did.
    privateKeyId: text('private_key_id'),
    publicKeyId: text('public_key_id'),
    tags: text('tags'), // JSON array
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
    destroyedAt: integer('destroyed_at', { mode: 'timestamp' }),
  },
  (table) => ({
    typeIdx: index('idx_keystore_objects_type').on(table.objectType),
    keyNameUnique: uniqueIndex('idx_keystore_objects_key').on(table.mount, table.keyName, table.objectType),
  })
);

export type KeystoreObject = typeof keystoreObjects.$inferSelect;
export type NewKeystoreObject = typeof keystoreObjects.$inferInsert;

/** @deprecated Use NewIntegration. */
export type NewCluster = NewIntegration;

// --- SSH Certificate Manager types ---
export type Zone = typeof zones.$inferSelect;
export type NewZone = typeof zones.$inferInsert;
export type SshCa = typeof sshCas.$inferSelect;
export type NewSshCa = typeof sshCas.$inferInsert;
export type SshHost = typeof sshHosts.$inferSelect;
export type NewSshHost = typeof sshHosts.$inferInsert;
export type SshIdentity = typeof sshIdentities.$inferSelect;
export type NewSshIdentity = typeof sshIdentities.$inferInsert;
export type SshCertificate = typeof sshCertificates.$inferSelect;
export type NewSshCertificate = typeof sshCertificates.$inferInsert;
export type SshPrincipal = typeof sshPrincipals.$inferSelect;
export type NewSshPrincipal = typeof sshPrincipals.$inferInsert;
export type SshUserPrincipal = typeof sshUserPrincipals.$inferSelect;
export type NewSshUserPrincipal = typeof sshUserPrincipals.$inferInsert;
export type SshHostPrincipalMap = typeof sshHostPrincipalMaps.$inferSelect;
export type NewSshHostPrincipalMap = typeof sshHostPrincipalMaps.$inferInsert;
export type SshRevocation = typeof sshRevocations.$inferSelect;
export type NewSshRevocation = typeof sshRevocations.$inferInsert;
export type SshKrl = typeof sshKrls.$inferSelect;
export type NewSshKrl = typeof sshKrls.$inferInsert;
export type SshFleetToken = typeof sshFleetTokens.$inferSelect;
export type NewSshFleetToken = typeof sshFleetTokens.$inferInsert;
export type SshHostBlock = typeof sshHostBlocks.$inferSelect;
export type NewSshHostBlock = typeof sshHostBlocks.$inferInsert;
export type SshHostKrl = typeof sshHostKrls.$inferSelect;
export type NewSshHostKrl = typeof sshHostKrls.$inferInsert;
