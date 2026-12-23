import { randomUUID, createHash, X509Certificate } from 'crypto';
import { eq, and, or, gte, lte, like, sql } from 'drizzle-orm';
import forge from 'node-forge';
import { certificates, certificateAuthorities, auditLog } from '../db/schema.js';
import { getKMSService } from '../kms/service.js';
import { formatDN } from '../crypto/dn.js';
import { findForgeExtension, parseCertificate } from '../crypto/x509.js';
import { otherNamesOf, specialNamesOf } from '../crypto/csr-profile.js';
import {
  isClientCertificateEmail,
  validateDomainName,
  validateIPAddress,
  validateServerSANs,
  validateCertificateValidity,
} from '../crypto/validation.js';
import { logger } from '../lib/logger.js';
import { crlDistributionUrl } from '../lib/crl-url.js';
import { CRLService, getCRLService } from './crl.service.js';
import type { ServiceContext } from './types.js';
import { isKeyStoreUnavailable } from '../keystore/errors.js';

// Types for Certificate Service inputs and outputs
/**
 * A renewal with key reuse makes several certificates share one KMS key pair.
 * True when a certificate other than `certId` still uses `kmsKeyId`: its key must not be destroyed.
 */
export async function kmsKeyUsedByOtherCertificate(
  database: { select: typeof import('../db/client.js').db.select },
  kmsKeyId: string,
  certId: string,
): Promise<boolean> {
  const rows = await database
    .select({ id: certificates.id })
    .from(certificates)
    .where(and(eq(certificates.kmsKeyId, kmsKeyId), sql`${certificates.id} != ${certId}`))
    .limit(1);
  return rows.length > 0;
}

/**
 * Delete one certificate row. A renewal points at its original through
 * `renewed_from_id` (a foreign key with no ON DELETE action), so SQLite refused
 * to delete a renewed original (issue #117). Detach the renewals and delete the
 * row in ONE synchronous better-sqlite3 transaction: both happen or neither.
 * Callers run it BEFORE any side effect (KMS key destruction, success audit row),
 * so a failed delete leaves nothing half done.
 *
 * A revoked certificate keeps its revocation in the same transaction
 * (`CRLService.recordCertificateDelete`): its serial, date and reason stay in the
 * next CRL of the CA, also when no signed CRL lists it yet (OpenBao sealed) and
 * after a restart. With `removeFromCrl`, its serial leaves the CRL on purpose.
 */
export function deleteCertificateRow(
  database: Pick<typeof import('../db/client.js').db, 'transaction'>,
  certId: string,
  options: { removeFromCrl?: boolean } = {},
): void {
  // Wait for any writer before reading the revocation that the delete must preserve.
  database.transaction((tx) => {
    const row = tx.select().from(certificates).where(eq(certificates.id, certId)).get();
    if (row) CRLService.recordCertificateDelete(tx, row, options.removeFromCrl === true);
    tx.update(certificates)
      .set({ renewedFromId: null })
      .where(eq(certificates.renewedFromId, certId))
      .run();
    tx.delete(certificates).where(eq(certificates.id, certId)).run();
  }, { behavior: 'immediate' });
}

export interface ListCertificatesParams {
  caId?: string;
  status?: 'active' | 'revoked' | 'expired';
  certificateType?: 'server' | 'client' | 'dual' | 'code_signing' | 'email';
  domain?: string;
  expiryStatus?: 'active' | 'expired' | 'expiring_soon';
  sourceType?: 'manual' | 'k8s' | 'scep' | 'integration';
  issuedAfter?: Date;
  issuedBefore?: Date;
  expiresAfter?: Date;
  expiresBefore?: Date;
  search?: string;
  sortBy?: 'createdAt' | 'notAfter' | 'subjectDn';
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface CertificateListItem {
  id: string;
  caId: string;
  subjectDn: string;
  serialNumber: string;
  certificateType: string;
  notBefore: Date;
  notAfter: Date;
  kmsKeyId: string | null;
  status: string;
  revocationDate: Date | null;
  revocationReason: string | null;
  sanDns: string[] | null;
  sanIp: string[] | null;
  sanEmail: string[] | null;
  sanUri: string[] | null;
  sanOther: string[] | null;
  renewedFromId: string | null;
  createdAt: Date;
  updatedAt: Date;
  expiryStatus: 'active' | 'expired' | 'expiring_soon';
}

export interface ListCertificatesResult {
  items: CertificateListItem[];
  totalCount: number;
  limit: number;
  offset: number;
}

export interface IssueCertificateParams {
  caId: string;
  subject: {
    commonName: string;
    organization: string;
    organizationalUnit?: string;
    country: string;
    state?: string;
    locality?: string;
  };
  certificateType: 'server' | 'client' | 'dual' | 'code_signing' | 'email';
  keyAlgorithm: string;
  validityDays: number;
  sanDns?: string[];
  sanIp?: string[];
  sanEmail?: string[];
  tags?: string[];
}

export interface IssueCertificateResult {
  id: string;
  subject: string;
  serialNumber: string;
  notBefore: string;
  notAfter: string;
  certificatePem: string;
  status: 'active';
}

export interface RenewCertificateParams {
  id: string;
  generateNewKey?: boolean;
  validityDays?: number;
  updateInfo?: boolean;
  subject?: {
    commonName: string;
    organization: string;
    organizationalUnit?: string;
    country: string;
    state?: string;
    locality?: string;
  };
  sanDns?: string[];
  sanIp?: string[];
  sanEmail?: string[];
  revokeOriginal?: boolean;
}

export interface RenewCertificateResult {
  id: string;
  subject: string;
  serialNumber: string;
  notBefore: string;
  notAfter: string;
  certificatePem: string;
  status: 'active';
  renewedFromId: string;
}

export interface RevokeCertificateParams {
  id: string;
  reason: string;
  details?: string;
  effectiveDate?: number;
  generateCrl?: boolean;
}

export interface RevokeCertificateResult {
  id: string;
  status: 'revoked';
  revocationDate: string;
  revocationReason: string;
}

export interface DeleteCertificateParams {
  id: string;
  destroyKey?: boolean;
  removeFromCrl?: boolean;
  // forceDelete skips revocation/expiration checks, used for orphaned records
  forceDelete?: boolean;
}

export interface DeleteCertificateResult {
  id: string;
  deleted: boolean;
  kmsKeyDestroyed: boolean;
}

export interface DownloadCertificateParams {
  id: string;
  format: string;
  password?: string;
  encryptPrivateKey?: boolean;
  includeChain?: boolean;
}

export interface DownloadCertificateResult {
  data: string;
  mimeType: string;
  filename: string;
}

// Re-export ServiceContext for consumers that import from this module
export type { ServiceContext };

/**
 * Characters that have a meaning in the extension text (OpenSSL config syntax):
 * a line break starts a new `key=value`, a comma starts a new SAN entry, and
 * `\ # $ " ' ;` are the escape, comment, variable, quote and separator characters.
 * Whitespace is not part of a DNS name, an IP address, an email address or a URL.
 */
// eslint-disable-next-line no-control-regex
const EXTENSION_UNSAFE = /[\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u200f\u2028-\u202f\u205f\u2060\u3000\ufeff\\#$"';]/;

/**
 * Refuse a value that could change the structure of the extension text.
 * buildCertificateExtensions is the one place where request values go into that
 * text, so the check is here and not only in the validators of each certificate
 * type (the `client`, `email` and `code_signing` types do not validate
 * `sanDns` / `sanIp`).
 */
function assertExtensionValue(kind: string, value: unknown, allowComma = false): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw new CertificateValidationError(`Invalid ${kind}: a non-empty text of 2048 characters or less is required`);
  }
  if (EXTENSION_UNSAFE.test(value) || (!allowComma && value.includes(','))) {
    throw new CertificateValidationError(
      `Invalid ${kind}: whitespace, control characters, commas and the characters \\ # $ " ' ; are not allowed`,
    );
  }
}

/**
 * Check every SAN value of a request. issue() and renew() call it before the
 * first KMS operation, so a bad value is a validation error and makes no key.
 * buildCertificateExtensions calls it again: no caller can skip it.
 */
export function assertSanValues(params: { sanDns?: unknown; sanIp?: unknown; sanEmail?: unknown }): void {
  const list = (kind: string, value: unknown): unknown[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new CertificateValidationError(`Invalid ${kind}: a list is required`);
    return value;
  };
  for (const dns of list('SAN DNS names', params.sanDns)) assertExtensionValue('SAN DNS name', dns);
  for (const ip of list('SAN IP addresses', params.sanIp)) {
    if (typeof ip !== 'string' || !validateIPAddress(ip).valid) {
      throw new CertificateValidationError('Invalid SAN IP address: an IPv4 or IPv6 address is required');
    }
  }
  for (const email of list('SAN email addresses', params.sanEmail)) assertExtensionValue('SAN email address', email);
}

/**
 * Build X.509 v3 extensions string for certificate signing
 * Format follows OpenSSL config file syntax for Cosmian KMS
 *
 * @throws CertificateValidationError when a SAN value or the CRL URL holds a
 *   character that could add a line or a SAN entry to the text.
 */
export function buildCertificateExtensions(params: {
  certificateType: 'server' | 'client' | 'dual' | 'code_signing' | 'email';
  sanDns?: string[];
  sanIp?: string[];
  sanEmail?: string[];
  /** CRL Distribution Point URL; when set, a crlDistributionPoints extension is added. */
  cdpUrl?: string;
}): string {
  // KMS expects 'v3_ca' section name for extensions
  const lines: string[] = ['[ v3_ca ]'];

  // Basic Constraints - all end-entity certificates are CA:FALSE
  lines.push('basicConstraints=critical,CA:FALSE');

  // Key Usage and Extended Key Usage based on certificate type
  switch (params.certificateType) {
    case 'server':
      lines.push('keyUsage=critical,digitalSignature,keyEncipherment');
      lines.push('extendedKeyUsage=serverAuth');
      break;
    case 'client':
      lines.push('keyUsage=critical,digitalSignature');
      lines.push('extendedKeyUsage=clientAuth');
      break;
    case 'dual':
      lines.push('keyUsage=critical,digitalSignature,keyEncipherment');
      lines.push('extendedKeyUsage=serverAuth,clientAuth');
      break;
    case 'code_signing':
      lines.push('keyUsage=critical,digitalSignature');
      lines.push('extendedKeyUsage=codeSigning');
      break;
    case 'email':
      lines.push('keyUsage=critical,digitalSignature,keyEncipherment,nonRepudiation');
      lines.push('extendedKeyUsage=emailProtection');
      break;
  }

  // Subject Alternative Names
  assertSanValues(params);
  const sanParts: string[] = [];

  if (params.sanDns && params.sanDns.length > 0) {
    for (const dns of params.sanDns) {
      sanParts.push(`DNS:${dns}`);
    }
  }

  if (params.sanIp && params.sanIp.length > 0) {
    for (const ip of params.sanIp) {
      sanParts.push(`IP:${ip}`);
    }
  }

  if (params.sanEmail && params.sanEmail.length > 0) {
    for (const email of params.sanEmail) {
      sanParts.push(`email:${email}`);
    }
  }

  if (sanParts.length > 0) {
    lines.push(`subjectAltName=${sanParts.join(',')}`);
  }

  // Standard extensions for certificate chain validation
  lines.push('subjectKeyIdentifier=hash');
  lines.push('authorityKeyIdentifier=keyid:always');

  // CRL Distribution Point so relying parties know where to fetch the issuing CA's CRL.
  if (params.cdpUrl) {
    assertExtensionValue('CRL distribution URL', params.cdpUrl);
    lines.push(`crlDistributionPoints=URI:${params.cdpUrl}`);
  }

  return lines.join('\n') + '\n';
}

/**
 * Certificate Service - Business logic for Certificate operations
 * Shared between tRPC and REST API layers
 */
export class CertificateService {
  /**
   * List certificates with filtering, sorting, and pagination
   */
  async list(ctx: ServiceContext, params?: ListCertificatesParams): Promise<ListCertificatesResult> {
    const {
      caId,
      status,
      certificateType,
      domain,
      expiryStatus,
      issuedAfter,
      issuedBefore,
      expiresAfter,
      expiresBefore,
      search,
      sortBy = 'createdAt',
      sortOrder = 'desc',
      limit = 50,
      offset = 0,
      sourceType,
    } = params || {};

    // Build where conditions
    const whereConditions = [];

    if (caId) {
      whereConditions.push(eq(certificates.caId, caId));
    }
    if (status) {
      whereConditions.push(eq(certificates.status, status));
    }
    if (certificateType) {
      whereConditions.push(eq(certificates.certificateType, certificateType));
    }
    if (sourceType) {
      whereConditions.push(eq(certificates.sourceType, sourceType));
    }

    // Date range filters
    if (issuedAfter) {
      whereConditions.push(gte(certificates.notBefore, issuedAfter));
    }
    if (issuedBefore) {
      whereConditions.push(lte(certificates.notBefore, issuedBefore));
    }
    if (expiresAfter) {
      whereConditions.push(gte(certificates.notAfter, expiresAfter));
    }
    if (expiresBefore) {
      whereConditions.push(lte(certificates.notAfter, expiresBefore));
    }

    // Expiry status filter
    if (expiryStatus) {
      const now = new Date();
      const thirtyDaysFromNow = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

      if (expiryStatus === 'expired') {
        whereConditions.push(lte(certificates.notAfter, now));
      } else if (expiryStatus === 'expiring_soon') {
        whereConditions.push(
          and(
            gte(certificates.notAfter, now),
            lte(certificates.notAfter, thirtyDaysFromNow)
          )!
        );
      } else if (expiryStatus === 'active') {
        whereConditions.push(gte(certificates.notAfter, thirtyDaysFromNow));
      }
    }

    // Domain filter
    if (domain) {
      whereConditions.push(
        or(
          like(certificates.subjectDn, `%CN=${domain}%`),
          like(certificates.sanDns, `%${domain}%`)
        )!
      );
    }

    // Search functionality
    if (search) {
      whereConditions.push(
        or(
          like(certificates.subjectDn, `%${search}%`),
          like(certificates.serialNumber, `%${search}%`),
          like(certificates.sanDns, `%${search}%`),
          like(certificates.sanIp, `%${search}%`),
          like(certificates.sanEmail, `%${search}%`),
          like(certificates.sanUri, `%${search}%`)
        )!
      );
    }

    const whereClause = whereConditions.length > 0 ? and(...whereConditions) : undefined;

    // Get total count
    const countResult = await ctx.db
      .select({ count: sql<number>`count(*)` })
      .from(certificates)
      .where(whereClause);
    const totalCount = countResult[0]?.count || 0;

    // Build order by clause
    const orderByColumn = certificates[sortBy as keyof typeof certificates];
    const orderByClause = sortOrder === 'asc'
      ? sql`${orderByColumn} ASC`
      : sql`${orderByColumn} DESC`;

    // Execute query with pagination
    const results = await ctx.db
      .select()
      .from(certificates)
      .where(whereClause)
      .orderBy(orderByClause)
      .limit(limit)
      .offset(offset);

    // Compute expiry status for each result
    const now = new Date();
    const thirtyDaysFromNow = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    const formattedResults = results.map((cert) => {
      let computedExpiryStatus: 'active' | 'expired' | 'expiring_soon';
      if (cert.notAfter < now) {
        computedExpiryStatus = 'expired';
      } else if (cert.notAfter <= thirtyDaysFromNow) {
        computedExpiryStatus = 'expiring_soon';
      } else {
        computedExpiryStatus = 'active';
      }

      return {
        ...cert,
        expiryStatus: computedExpiryStatus,
        sanDns: cert.sanDns ? JSON.parse(cert.sanDns) : null,
        sanIp: cert.sanIp ? JSON.parse(cert.sanIp) : null,
        sanEmail: cert.sanEmail ? JSON.parse(cert.sanEmail) : null,
        sanUri: cert.sanUri ? JSON.parse(cert.sanUri) : null,
        sanOther: otherNamesOf(cert.certificatePem),
      };
    });

    return {
      items: formattedResults,
      totalCount,
      limit,
      offset,
    };
  }

  /**
   * Get certificate by ID with full details
   */
  async getById(ctx: ServiceContext, id: string) {
    // Query certificate with CA join
    const result = await ctx.db
      .select({
        certificate: certificates,
        ca: certificateAuthorities,
      })
      .from(certificates)
      .leftJoin(certificateAuthorities, eq(certificates.caId, certificateAuthorities.id))
      .where(eq(certificates.id, id))
      .limit(1);

    if (!result || result.length === 0) {
      throw new CertificateNotFoundError(id);
    }

    const { certificate, ca } = result[0];

    if (!ca) {
      throw new CertificateNoCAError(id);
    }

    // Fetch certificate. Prefer cached PEM (offline-signed k8s certs); fall back to KMS.
    const kmsService = getKMSService();
    let certificatePem: string;
    if (certificate.certificatePem) {
      certificatePem = certificate.certificatePem;
    } else try {
      certificatePem = await kmsService.getCertificate(
        certificate.kmsCertificateId,
        certificate.id
      );
    } catch (kmsError) {
      // An unavailable key store is an outage, not an inconsistency: 503 KEY_STORE_UNAVAILABLE.
      if (isKeyStoreUnavailable(kmsError)) throw kmsError;
      // Certificate exists in DB but not found in KMS - data inconsistency
      logger.warn(
        { certId: id, kmsCertificateId: certificate.kmsCertificateId, error: kmsError },
        'Certificate exists in database but certificate not found in KMS - data inconsistency detected'
      );
      throw new CertificateKmsInconsistencyError(
        id,
        kmsError instanceof Error ? kmsError.message : String(kmsError),
        {
          kmsCertificateId: certificate.kmsCertificateId,
          subjectDn: certificate.subjectDn,
          serialNumber: certificate.serialNumber,
        },
        { cause: kmsError }
      );
    }

    // Parse certificate to extract details
    const parsed = parseCertificate(certificatePem, 'PEM');

    // Fingerprints via Node crypto over the DER — works for both RSA and EC (node-forge
    // cannot read EC certificates). Extensions are parsed with node-forge when it can read
    // the cert (RSA); for EC certs forgeCert is null and forge-derived fields are omitted.
    const x509 = new X509Certificate(certificatePem);
    const der = x509.raw;
    const fingerprint = (algo: string) =>
      createHash(algo).update(der).digest('hex').toUpperCase().match(/.{1,2}/g)!.join(':');
    const sha256Fingerprint = fingerprint('sha256');
    const sha1Fingerprint = fingerprint('sha1');

    let forgeCert: forge.pki.Certificate | null = null;
    try {
      forgeCert = forge.pki.certificateFromPem(certificatePem);
    } catch {
      forgeCert = null; // EC certificate — node-forge can't parse its public key
    }

    // Parse Key Usage extension
    let keyUsage = null;
    const keyUsageExt = findForgeExtension(forgeCert, 'keyUsage');
    if (keyUsageExt) {
      keyUsage = {
        digitalSignature: keyUsageExt.digitalSignature || undefined,
        nonRepudiation: keyUsageExt.nonRepudiation || undefined,
        keyEncipherment: keyUsageExt.keyEncipherment || undefined,
        dataEncipherment: keyUsageExt.dataEncipherment || undefined,
        keyAgreement: keyUsageExt.keyAgreement || undefined,
        keyCertSign: keyUsageExt.keyCertSign || undefined,
        cRLSign: keyUsageExt.cRLSign || undefined,
        encipherOnly: keyUsageExt.encipherOnly || undefined,
        decipherOnly: keyUsageExt.decipherOnly || undefined,
      };
    }

    // Parse Extended Key Usage extension
    let extendedKeyUsage: string[] | null = null;
    const ekuExt = findForgeExtension(forgeCert, 'extKeyUsage');
    if (ekuExt) {
      extendedKeyUsage = [];
      if (ekuExt.serverAuth) extendedKeyUsage.push('serverAuth');
      if (ekuExt.clientAuth) extendedKeyUsage.push('clientAuth');
      if (ekuExt.codeSigning) extendedKeyUsage.push('codeSigning');
      if (ekuExt.emailProtection) extendedKeyUsage.push('emailProtection');
      if (ekuExt.timeStamping) extendedKeyUsage.push('timeStamping');
    }

    // Parse Basic Constraints extension
    let basicConstraints = null;
    const bcExt = findForgeExtension(forgeCert, 'basicConstraints');
    if (bcExt) {
      basicConstraints = {
        cA: bcExt.cA || false,
        pathLenConstraint: bcExt.pathLenConstraint ?? null,
      };
    } else if (!forgeCert) {
      // EC fallback: Node exposes the CA flag even though forge can't read the cert.
      basicConstraints = { cA: x509.ca, pathLenConstraint: null };
    }

    // Compute validity status
    const now = new Date();
    let validityStatus: 'valid' | 'expired' | 'not_yet_valid';
    let remainingDays: number | null = null;

    if (now < parsed.validity.notBefore) {
      validityStatus = 'not_yet_valid';
    } else if (now > parsed.validity.notAfter) {
      validityStatus = 'expired';
      remainingDays = 0;
    } else {
      validityStatus = 'valid';
      const diffMs = parsed.validity.notAfter.getTime() - now.getTime();
      remainingDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    }

    // Query for certificates renewed from this one
    const renewedCerts = await ctx.db
      .select({
        id: certificates.id,
        serialNumber: certificates.serialNumber,
        createdAt: certificates.createdAt,
      })
      .from(certificates)
      .where(eq(certificates.renewedFromId, certificate.id));

    // Convert subject to the expected format
    const subject = {
      commonName: parsed.subject.CN || '',
      organization: parsed.subject.O || '',
      organizationalUnit: parsed.subject.OU,
      country: parsed.subject.C || '',
      state: parsed.subject.ST,
      locality: parsed.subject.L,
    };

    // Convert issuer to the expected format
    const issuer = {
      commonName: parsed.issuer.CN,
      organization: parsed.issuer.O,
      organizationalUnit: parsed.issuer.OU,
      country: parsed.issuer.C,
      state: parsed.issuer.ST,
      locality: parsed.issuer.L,
    };

    return {
      id: certificate.id,
      caId: certificate.caId,
      serialNumber: certificate.serialNumber,
      certificateType: certificate.certificateType,
      status: certificate.status,
      subjectDn: certificate.subjectDn,
      subject,
      issuerDn: ca.subjectDn,
      issuer,
      notBefore: certificate.notBefore,
      notAfter: certificate.notAfter,
      validityStatus,
      remainingDays,
      keyUsage,
      extendedKeyUsage,
      sanDns: certificate.sanDns ? JSON.parse(certificate.sanDns) : null,
      sanIp: certificate.sanIp ? JSON.parse(certificate.sanIp) : null,
      sanEmail: certificate.sanEmail ? JSON.parse(certificate.sanEmail) : null,
      ...specialNamesOf(certificatePem),
      basicConstraints,
      fingerprints: {
        sha256: sha256Fingerprint,
        sha1: sha1Fingerprint,
      },
      issuingCA: {
        id: ca.id,
        subjectDn: ca.subjectDn,
        serialNumber: ca.serialNumber,
      },
      certificatePem: certificatePem,
      kmsKeyId: certificate.kmsKeyId,
      revocationDate: certificate.revocationDate,
      revocationReason: certificate.revocationReason,
      renewedFromId: certificate.renewedFromId,
      renewedTo: renewedCerts.length > 0 ? renewedCerts : null,
      createdAt: certificate.createdAt,
      updatedAt: certificate.updatedAt,
    };
  }

  /**
   * Issue a new certificate
   */
  async issue(ctx: ServiceContext, params: IssueCertificateParams): Promise<IssueCertificateResult> {
    // Type-specific validation
    switch (params.certificateType) {
      case 'server': {
        const serverValidityCheck = validateCertificateValidity(params.validityDays, 825);
        if (!serverValidityCheck.valid) {
          throw new CertificateValidationError(serverValidityCheck.error || 'Invalid validity period');
        }

        const cnValidation = validateDomainName(params.subject.commonName);
        if (!cnValidation.valid) {
          throw new CertificateValidationError(`Invalid common name: ${cnValidation.error}`);
        }

        const sansValidation = validateServerSANs(params.sanDns, params.sanIp);
        if (!sansValidation.valid) {
          throw new CertificateValidationError(`Invalid SANs: ${sansValidation.errors.join(', ')}`);
        }
        break;
      }

      case 'client': {
        const clientValidityCheck = validateCertificateValidity(params.validityDays, 730);
        if (!clientValidityCheck.valid) {
          throw new CertificateValidationError(clientValidityCheck.error || 'Invalid validity period');
        }

        const cn = params.subject.commonName;
        const isEmail = isClientCertificateEmail(cn);
        const isUsername = /^[a-zA-Z0-9_-]+$/.test(cn);
        const isHostname = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/.test(cn);
        if (!isEmail && !isUsername && !isHostname) {
          throw new CertificateValidationError('Client certificate CN must be a valid email address, username, or hostname');
        }

        if (params.sanEmail && params.sanEmail.length > 0) {
          for (const email of params.sanEmail) {
            if (!isClientCertificateEmail(email)) {
              throw new CertificateValidationError(`Invalid email in SANs: ${email}`);
            }
          }
        }
        break;
      }

      case 'dual': {
        // Dual certificates combine server and client auth - use server validation rules
        const dualValidityCheck = validateCertificateValidity(params.validityDays, 825);
        if (!dualValidityCheck.valid) {
          throw new CertificateValidationError(dualValidityCheck.error || 'Invalid validity period');
        }

        const dualCnValidation = validateDomainName(params.subject.commonName);
        if (!dualCnValidation.valid) {
          throw new CertificateValidationError(`Invalid common name: ${dualCnValidation.error}`);
        }

        const dualSansValidation = validateServerSANs(params.sanDns, params.sanIp);
        if (!dualSansValidation.valid) {
          throw new CertificateValidationError(`Invalid SANs: ${dualSansValidation.errors.join(', ')}`);
        }
        break;
      }

      case 'code_signing': {
        if (!params.subject.organization) {
          throw new CertificateValidationError('Organization is required for code signing certificates');
        }

        const codeSignValidityCheck = validateCertificateValidity(params.validityDays, 1095);
        if (!codeSignValidityCheck.valid) {
          throw new CertificateValidationError(codeSignValidityCheck.error || 'Invalid validity period');
        }

        if (params.keyAlgorithm === 'RSA-2048') {
          throw new CertificateValidationError('Code signing certificates require RSA-3072, RSA-4096, or ECDSA-P256 minimum');
        }
        break;
      }

      case 'email': {
        const emailAddresses = params.sanEmail || [];
        if (emailAddresses.length === 0) {
          throw new CertificateValidationError('Email protection certificates require at least one email address in SANs');
        }

        const domains = emailAddresses.map(email => email.split('@')[1]);
        const uniqueDomains = [...new Set(domains)];
        if (uniqueDomains.length > 1) {
          throw new CertificateValidationError('All email addresses must be from the same domain');
        }

        const emailValidityCheck = validateCertificateValidity(params.validityDays, 730);
        if (!emailValidityCheck.valid) {
          throw new CertificateValidationError(emailValidityCheck.error || 'Invalid validity period');
        }
        break;
      }

      default:
        throw new CertificateValidationError(`Unsupported certificate type: ${params.certificateType}`);
    }

    // Every type: the SAN values go into the extension text for the KMS.
    assertSanValues(params);

    // Retrieve CA from database
    const ca = await ctx.db
      .select()
      .from(certificateAuthorities)
      .where(eq(certificateAuthorities.id, params.caId))
      .limit(1);

    if (!ca || ca.length === 0) {
      throw new CertificateCANotFoundError(params.caId);
    }

    const caRecord = ca[0];
    const now = new Date();

    // Validate CA is active and not expired
    if (caRecord.status !== 'active') {
      throw new CertificateCANotActiveError(params.caId, caRecord.status);
    }

    if (now > caRecord.notAfter) {
      throw new CertificateCAExpiredError(params.caId);
    }

    const certId = randomUUID();
    const kmsService = getKMSService();

    try {
      // Convert API schema DN to crypto DN format
      const subjectDN = {
        CN: params.subject.commonName,
        O: params.subject.organization,
        OU: params.subject.organizationalUnit,
        C: params.subject.country,
        ST: params.subject.state,
        L: params.subject.locality,
      };

      // Generate key pair in KMS. Pass keyAlgorithm so the KMS mints the requested algorithm
      // (RSA-2048/4096 or ECDSA-P256/P384); otherwise it would default to RSA.
      logger.info({ certId, keyAlgorithm: params.keyAlgorithm }, 'Creating certificate key pair in KMS');
      const keyPair = await kmsService.createKeyPair({
        keyAlgorithm: params.keyAlgorithm,
        tags: params.tags || [],
        purpose: 'certificate',
        entityId: certId,
      });

      const subjectName = formatDN(subjectDN);
      logger.info({ certId, subjectName, caId: params.caId }, 'Signing certificate via KMS');

      // Build X.509 v3 extensions including SANs and the CA's CRL Distribution Point
      const x509Extensions = buildCertificateExtensions({
        certificateType: params.certificateType,
        sanDns: params.sanDns,
        sanIp: params.sanIp,
        sanEmail: params.sanEmail,
        cdpUrl: crlDistributionUrl(params.caId),
      });

      const certInfo = await kmsService.signCertificate({
        publicKeyId: keyPair.publicKeyId,
        issuerPrivateKeyId: caRecord.kmsKeyId,
        issuerCertificateId: caRecord.kmsCertificateId,
        issuerName: caRecord.subjectDn,
        subjectName: subjectName,
        daysValid: params.validityDays,
        tags: params.tags || [],
        entityId: certId,
        keyAlgorithm: params.keyAlgorithm,
        x509Extensions,
      });

      // Convert certificate data from hex to PEM
      const certDataHex = certInfo.certificateData;
      const certDataBuffer = Buffer.from(certDataHex, 'hex');
      const certBase64 = certDataBuffer.toString('base64');
      const certificatePem = `-----BEGIN CERTIFICATE-----\n${certBase64.match(/.{1,64}/g)?.join('\n')}\n-----END CERTIFICATE-----`;

      // Parse certificate to extract metadata
      const certMetadata = parseCertificate(certificatePem, 'PEM');

      // Store certificate in database
      await ctx.db.insert(certificates).values({
        id: certId,
        caId: params.caId,
        subjectDn: subjectName,
        serialNumber: certMetadata.serialNumber,
        certificateType: params.certificateType,
        notBefore: certMetadata.validity.notBefore,
        notAfter: certMetadata.validity.notAfter,
        kmsCertificateId: certInfo.certificateId,
        kmsKeyId: keyPair.privateKeyId,
        status: 'active',
        sanDns: params.sanDns ? JSON.stringify(params.sanDns) : null,
        sanIp: params.sanIp ? JSON.stringify(params.sanIp) : null,
        sanEmail: params.sanEmail ? JSON.stringify(params.sanEmail) : null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // Create audit log entry
      await ctx.db.insert(auditLog).values({
        id: randomUUID(),
        operation: 'certificate.issue',
        entityType: 'certificate',
        entityId: certId,
        status: 'success',
        details: JSON.stringify({
          caId: params.caId,
          certificateType: params.certificateType,
          subject: subjectName,
          keyAlgorithm: params.keyAlgorithm,
          validityDays: params.validityDays,
          serialNumber: certMetadata.serialNumber,
          kmsKeyId: keyPair.privateKeyId,
          sanDns: params.sanDns,
          sanIp: params.sanIp,
          sanEmail: params.sanEmail,
        }),
        ipAddress: ctx.ipAddress,
      });

      logger.info({ certId, subjectName, caId: params.caId }, 'Certificate issued successfully');

      return {
        id: certId,
        subject: subjectName,
        serialNumber: certMetadata.serialNumber,
        notBefore: certMetadata.validity.notBefore.toISOString(),
        notAfter: certMetadata.validity.notAfter.toISOString(),
        certificatePem: certificatePem,
        status: 'active',
      };
    } catch (error) {
      logger.error({ error, certId }, 'Failed to issue certificate');

      // Log failure to audit log
      await ctx.db.insert(auditLog).values({
        id: randomUUID(),
        operation: 'certificate.issue',
        entityType: 'certificate',
        entityId: certId,
        status: 'failure',
        details: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          caId: params.caId,
          certificateType: params.certificateType,
          subject: formatDN({
            CN: params.subject.commonName,
            O: params.subject.organization,
            OU: params.subject.organizationalUnit,
            C: params.subject.country,
            ST: params.subject.state,
            L: params.subject.locality,
          }),
        }),
        ipAddress: ctx.ipAddress,
      });

      if (error instanceof CertificateValidationError) throw error;
      throw new CertificateOperationError('issue', error);
    }
  }

  /**
   * Renew a certificate
   */
  async renew(ctx: ServiceContext, params: RenewCertificateParams): Promise<RenewCertificateResult> {
    // Fetch original certificate
    const originalCertResult = await ctx.db
      .select()
      .from(certificates)
      .where(eq(certificates.id, params.id))
      .limit(1);

    if (!originalCertResult || originalCertResult.length === 0) {
      throw new CertificateNotFoundError(params.id);
    }

    const originalCert = originalCertResult[0];

    // Validation: Cannot renew revoked certificates
    if (originalCert.status === 'revoked') {
      throw new CertificateRevokedError(params.id);
    }

    // Validation: Key reuse only if original certificate is less than 90 days old
    if (!params.generateNewKey) {
      const certAgeMs = Date.now() - originalCert.createdAt.getTime();
      const certAgeDays = certAgeMs / (1000 * 60 * 60 * 24);
      if (certAgeDays >= 90) {
        throw new CertificateKeyReuseError(params.id);
      }
    }

    // Retrieve CA from database
    const ca = await ctx.db
      .select()
      .from(certificateAuthorities)
      .where(eq(certificateAuthorities.id, originalCert.caId))
      .limit(1);

    if (!ca || ca.length === 0) {
      throw new CertificateCANotFoundError(originalCert.caId);
    }

    const caRecord = ca[0];
    const now = new Date();

    // Validate CA is active and not expired
    if (caRecord.status !== 'active') {
      throw new CertificateCANotActiveError(originalCert.caId, caRecord.status);
    }

    if (now > caRecord.notAfter) {
      throw new CertificateCAExpiredError(originalCert.caId);
    }

    const newCertId = randomUUID();
    const kmsService = getKMSService();

    try {
      // Fetch original certificate from KMS
      const originalCertificatePem = await kmsService.getCertificate(
        originalCert.kmsCertificateId,
        originalCert.id
      );

      // Parse original certificate to extract metadata
      const originalParsed = parseCertificate(originalCertificatePem, 'PEM');

      // Determine subject DN
      let subjectDN;
      if (params.updateInfo && params.subject) {
        // A field the request does not give keeps its original value: a
        // renewal with only a new CN must not drop O, C, OU, ST and L.
        const original = originalParsed.subject;
        subjectDN = {
          CN: params.subject.commonName ?? original.CN,
          O: params.subject.organization ?? original.O,
          OU: params.subject.organizationalUnit ?? original.OU,
          C: params.subject.country ?? original.C,
          ST: params.subject.state ?? original.ST,
          L: params.subject.locality ?? original.L,
        };
      } else {
        subjectDN = originalParsed.subject;
      }

      // Determine SANs
      const sanDns = params.updateInfo && params.sanDns !== undefined ? params.sanDns :
                   (originalCert.sanDns ? JSON.parse(originalCert.sanDns) : null);
      const sanIp = params.updateInfo && params.sanIp !== undefined ? params.sanIp :
                  (originalCert.sanIp ? JSON.parse(originalCert.sanIp) : null);
      const sanEmail = params.updateInfo && params.sanEmail !== undefined ? params.sanEmail :
                     (originalCert.sanEmail ? JSON.parse(originalCert.sanEmail) : null);
      // Before the first KMS write: new values of the request, or the stored ones.
      assertSanValues({ sanDns, sanIp, sanEmail });

      // Determine validity days
      const validityDays = params.validityDays ||
        Math.ceil((originalCert.notAfter.getTime() - originalCert.notBefore.getTime()) / (1000 * 60 * 60 * 24));

      // Preserve the original certificate's key algorithm on renewal (RSA-2048/4096 or EC).
      const renewKeyAlgorithm = originalParsed.keyAlgorithm;
      let kmsKeyId: string;
      let publicKeyId: string;

      if (params.generateNewKey) {
        logger.info({ newCertId, originalCertId: params.id, keyAlgorithm: renewKeyAlgorithm }, 'Creating new key pair for certificate renewal');
        const keyPair = await kmsService.createKeyPair({
          keyAlgorithm: renewKeyAlgorithm,
          tags: [],
          purpose: 'certificate',
          entityId: newCertId,
        });
        kmsKeyId = keyPair.privateKeyId;
        publicKeyId = keyPair.publicKeyId;
      } else {
        // Key reuse: certify the EXISTING KMS key pair again (same public key, new serial/dates).
        if (!originalCert.kmsKeyId) {
          throw new Error('Original certificate has no KMS private key to reuse');
        }
        kmsKeyId = originalCert.kmsKeyId;
        publicKeyId = await kmsService.getPublicKeyIdForPrivateKey(kmsKeyId);
        logger.info({ newCertId, originalCertId: params.id, kmsKeyId, publicKeyId }, 'Reusing existing key pair for certificate renewal');
      }

      const subjectName = formatDN(subjectDN);
      logger.info({ newCertId, subjectName, caId: originalCert.caId }, 'Signing renewed certificate via KMS');

      // Build X.509 v3 extensions including SANs and the CA's CRL Distribution Point
      const x509Extensions = buildCertificateExtensions({
        certificateType: originalCert.certificateType as 'server' | 'client' | 'dual' | 'code_signing' | 'email',
        sanDns: sanDns || undefined,
        sanIp: sanIp || undefined,
        sanEmail: sanEmail || undefined,
        cdpUrl: crlDistributionUrl(originalCert.caId),
      });

      const certInfo = await kmsService.signCertificate({
        publicKeyId: publicKeyId,
        issuerPrivateKeyId: caRecord.kmsKeyId,
        issuerCertificateId: caRecord.kmsCertificateId,
        issuerName: caRecord.subjectDn,
        subjectName: subjectName,
        daysValid: validityDays,
        tags: [],
        entityId: newCertId,
        keyAlgorithm: renewKeyAlgorithm,
        x509Extensions,
      });

      // Convert certificate data from hex to PEM
      const certDataHex = certInfo.certificateData;
      const certDataBuffer = Buffer.from(certDataHex, 'hex');
      const certBase64 = certDataBuffer.toString('base64');
      const certificatePem = `-----BEGIN CERTIFICATE-----\n${certBase64.match(/.{1,64}/g)?.join('\n')}\n-----END CERTIFICATE-----`;

      // Parse new certificate to extract metadata
      const certMetadata = parseCertificate(certificatePem, 'PEM');

      // Store new certificate in database
      await ctx.db.insert(certificates).values({
        id: newCertId,
        caId: originalCert.caId,
        subjectDn: subjectName,
        serialNumber: certMetadata.serialNumber,
        certificateType: originalCert.certificateType,
        notBefore: certMetadata.validity.notBefore,
        notAfter: certMetadata.validity.notAfter,
        kmsCertificateId: certInfo.certificateId,
        kmsKeyId: kmsKeyId,
        status: 'active',
        sanDns: sanDns ? JSON.stringify(sanDns) : null,
        sanIp: sanIp ? JSON.stringify(sanIp) : null,
        sanEmail: sanEmail ? JSON.stringify(sanEmail) : null,
        renewedFromId: params.id,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // Optionally revoke the original certificate
      if (params.revokeOriginal) {
        await ctx.db
          .update(certificates)
          .set({
            status: 'revoked',
            revocationDate: new Date(),
            revocationReason: 'superseded',
            updatedAt: new Date(),
          })
          .where(eq(certificates.id, params.id));

        logger.info({ originalCertId: params.id }, 'Original certificate revoked (superseded by renewal)');

        await ctx.db.insert(auditLog).values({
          id: randomUUID(),
          operation: 'certificate.revoke',
          entityType: 'certificate',
          entityId: params.id,
          status: 'success',
          details: JSON.stringify({
            reason: 'superseded',
            supersededBy: newCertId,
            via: 'certificate.renew',
          }),
          ipAddress: ctx.ipAddress,
        });

        // Keep the CA CRL current so the superseded serial appears (best-effort).
        await getCRLService().regenerateForCa(ctx, originalCert.caId);
      }

      // Create audit log entry
      await ctx.db.insert(auditLog).values({
        id: randomUUID(),
        operation: 'certificate.renew',
        entityType: 'certificate',
        entityId: newCertId,
        status: 'success',
        details: JSON.stringify({
          originalCertId: params.id,
          caId: originalCert.caId,
          certificateType: originalCert.certificateType,
          subject: subjectName,
          validityDays: validityDays,
          serialNumber: certMetadata.serialNumber,
          kmsKeyId: kmsKeyId,
          generateNewKey: params.generateNewKey,
          updateInfo: params.updateInfo,
          revokeOriginal: params.revokeOriginal,
          sanDns: sanDns,
          sanIp: sanIp,
          sanEmail: sanEmail,
        }),
        ipAddress: ctx.ipAddress,
      });

      logger.info({ newCertId, originalCertId: params.id }, 'Certificate renewed successfully');

      return {
        id: newCertId,
        subject: subjectName,
        serialNumber: certMetadata.serialNumber,
        notBefore: certMetadata.validity.notBefore.toISOString(),
        notAfter: certMetadata.validity.notAfter.toISOString(),
        certificatePem: certificatePem,
        status: 'active',
        renewedFromId: params.id,
      };
    } catch (error) {
      logger.error({ error, newCertId, originalCertId: params.id }, 'Failed to renew certificate');

      // Log failure to audit log
      await ctx.db.insert(auditLog).values({
        id: randomUUID(),
        operation: 'certificate.renew',
        entityType: 'certificate',
        entityId: newCertId,
        status: 'failure',
        details: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          originalCertId: params.id,
          caId: originalCert.caId,
          certificateType: originalCert.certificateType,
        }),
        ipAddress: ctx.ipAddress,
      });

      if (error instanceof CertificateValidationError) throw error;
      throw new CertificateOperationError('renew', error);
    }
  }

  /**
   * Revoke a certificate
   */
  async revoke(ctx: ServiceContext, params: RevokeCertificateParams): Promise<RevokeCertificateResult> {
    // Fetch certificate from database
    const certResult = await ctx.db
      .select()
      .from(certificates)
      .where(eq(certificates.id, params.id))
      .limit(1);

    if (!certResult || certResult.length === 0) {
      throw new CertificateNotFoundError(params.id);
    }

    const cert = certResult[0];

    // Validation: Cannot revoke already revoked certificate
    if (cert.status === 'revoked') {
      throw new CertificateAlreadyRevokedError(params.id);
    }

    // Determine effective date
    const effectiveDate = params.effectiveDate
      ? new Date(params.effectiveDate * 1000)
      : new Date();

    // Validate effective date
    const now = new Date();
    if (effectiveDate < cert.notBefore) {
      throw new CertificateValidationError('Effective date cannot be before certificate issuance date');
    }

    if (effectiveDate > now) {
      throw new CertificateValidationError('Effective date cannot be in the future');
    }

    try {
      // Update certificate status to revoked
      await ctx.db
        .update(certificates)
        .set({
          status: 'revoked',
          revocationDate: effectiveDate,
          revocationReason: params.details
            ? `${params.reason}: ${params.details}`
            : params.reason,
          updatedAt: new Date(),
        })
        .where(eq(certificates.id, params.id));

      logger.info(
        {
          certId: params.id,
          reason: params.reason,
          effectiveDate: effectiveDate.toISOString()
        },
        'Certificate revoked successfully'
      );

      // Create audit log entry
      await ctx.db.insert(auditLog).values({
        id: randomUUID(),
        operation: 'certificate.revoke',
        entityType: 'certificate',
        entityId: params.id,
        status: 'success',
        details: JSON.stringify({
          caId: cert.caId,
          serialNumber: cert.serialNumber,
          reason: params.reason,
          effectiveDate: effectiveDate.toISOString(),
          details: params.details,
          generateCrl: params.generateCrl,
        }),
        ipAddress: ctx.ipAddress,
      });

      // Keep the CA CRL current so the revoked serial appears promptly (best-effort:
      // never fails the revocation if the KMS/CRL signing is unavailable).
      await getCRLService().regenerateForCa(ctx, cert.caId);

      return {
        id: params.id,
        status: 'revoked',
        revocationDate: effectiveDate.toISOString(),
        revocationReason: params.details
          ? `${params.reason}: ${params.details}`
          : params.reason,
      };
    } catch (error) {
      logger.error({ error, certId: params.id }, 'Failed to revoke certificate');

      // Log failure to audit log
      await ctx.db.insert(auditLog).values({
        id: randomUUID(),
        operation: 'certificate.revoke',
        entityType: 'certificate',
        entityId: params.id,
        status: 'failure',
        details: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          caId: cert.caId,
          serialNumber: cert.serialNumber,
          reason: params.reason,
        }),
        ipAddress: ctx.ipAddress,
      });

      throw new CertificateOperationError('revoke', error);
    }
  }

  /**
   * Delete a certificate
   */
  async delete(ctx: ServiceContext, params: DeleteCertificateParams): Promise<DeleteCertificateResult> {
    // Fetch certificate from database
    const certResult = await ctx.db
      .select()
      .from(certificates)
      .where(eq(certificates.id, params.id))
      .limit(1);

    if (!certResult || certResult.length === 0) {
      throw new CertificateNotFoundError(params.id);
    }

    const cert = certResult[0];
    const now = new Date();
    const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);

    // Validation: Certificate must be revoked or expired > 90 days (unless forceDelete is true)
    // forceDelete allows removing orphaned DB records when KMS data is missing
    const isRevoked = cert.status === 'revoked';
    const isExpiredOverNinetyDays = cert.notAfter < ninetyDaysAgo;

    if (!params.forceDelete && !isRevoked && !isExpiredOverNinetyDays) {
      throw new CertificateNotDeletableError(params.id);
    }

    try {
      // A renewal with key reuse makes several certificates share one KMS key pair:
      // never destroy a key that another certificate still uses. Ask before the row goes.
      const keyStillUsed = cert.kmsKeyId
        ? await kmsKeyUsedByOtherCertificate(ctx.db, cert.kmsKeyId, params.id)
        : false;

      // 1. The row first (with its renewals detached). If this fails, no key is
      //    destroyed and no success audit row is written.
      deleteCertificateRow(ctx.db, params.id, { removeFromCrl: params.removeFromCrl });
      logger.info(
        { certId: params.id, serialNumber: cert.serialNumber },
        'Certificate deleted successfully'
      );

      // 2. Optional: destroy the KMS key (the certificate row is already gone).
      let keyDestroyed = false;
      if (params.destroyKey && cert.kmsKeyId && keyStillUsed) {
        logger.info(
          { certId: params.id, kmsKeyId: cert.kmsKeyId },
          'KMS key kept: another certificate still uses it (renewed with key reuse)'
        );
      }
      if (params.destroyKey && cert.kmsKeyId && !keyStillUsed) {
        try {
          const kmsService = getKMSService();
          await kmsService.destroyKey(cert.kmsKeyId);
          keyDestroyed = true;
          logger.info(
            { certId: params.id, kmsKeyId: cert.kmsKeyId },
            'KMS key destroyed for deleted certificate'
          );
        } catch (error) {
          logger.warn(
            { error, certId: params.id, kmsKeyId: cert.kmsKeyId },
            'Failed to destroy KMS key after certificate deletion'
          );
        }
      }

      // A deleted revoked certificate stays in the CRL (the delete recorded its revocation).
      // removeFromCrl recorded the removal with the delete: publish the CRL without the serial
      // now (best-effort; when it fails, downloads and the background job publish it).
      if (params.removeFromCrl && isRevoked) {
        await getCRLService().regenerateForCa(ctx, cert.caId);
        logger.info({ caId: cert.caId, serialNumber: cert.serialNumber }, 'Serial removed from the CRL on request');
      }

      // 3. The success audit row, only after the delete really happened.
      await ctx.db.insert(auditLog).values({
        id: randomUUID(),
        operation: 'certificate.delete',
        entityType: 'certificate',
        entityId: params.id,
        status: 'success',
        details: JSON.stringify({
          caId: cert.caId,
          serialNumber: cert.serialNumber,
          certificateType: cert.certificateType,
          status: cert.status,
          destroyKey: params.destroyKey,
          kmsKeyDestroyed: keyDestroyed,
          removeFromCrl: params.removeFromCrl,
          revocationDate: cert.revocationDate?.toISOString(),
          revocationReason: cert.revocationReason,
        }),
        ipAddress: ctx.ipAddress,
      });

      return {
        id: params.id,
        deleted: true,
        kmsKeyDestroyed: keyDestroyed,
      };
    } catch (error) {
      logger.error({ error, certId: params.id }, 'Failed to delete certificate');

      // Log failure to audit log
      await ctx.db.insert(auditLog).values({
        id: randomUUID(),
        operation: 'certificate.delete',
        entityType: 'certificate',
        entityId: params.id,
        status: 'failure',
        details: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          caId: cert.caId,
          serialNumber: cert.serialNumber,
        }),
        ipAddress: ctx.ipAddress,
      });

      throw new CertificateOperationError('delete', error);
    }
  }
}

// Custom Error Classes
export class CertificateNotFoundError extends Error {
  constructor(public certId: string) {
    super(`Certificate with ID ${certId} not found`);
    this.name = 'CertificateNotFoundError';
  }
}

export class CertificateNoCAError extends Error {
  constructor(public certId: string) {
    super('Certificate has no associated CA');
    this.name = 'CertificateNoCAError';
  }
}

export class CertificateCANotFoundError extends Error {
  constructor(public caId: string) {
    super(`CA with ID ${caId} not found`);
    this.name = 'CertificateCANotFoundError';
  }
}

export class CertificateCANotActiveError extends Error {
  constructor(public caId: string, public status: string) {
    super(`CA is not active (status: ${status})`);
    this.name = 'CertificateCANotActiveError';
  }
}

export class CertificateCAExpiredError extends Error {
  constructor(public caId: string) {
    super('CA certificate has expired');
    this.name = 'CertificateCAExpiredError';
  }
}

export class CertificateValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CertificateValidationError';
  }
}

export class CertificateRevokedError extends Error {
  constructor(public certId: string) {
    super('Cannot renew a revoked certificate');
    this.name = 'CertificateRevokedError';
  }
}

export class CertificateAlreadyRevokedError extends Error {
  constructor(public certId: string) {
    super('Certificate is already revoked');
    this.name = 'CertificateAlreadyRevokedError';
  }
}

export class CertificateKeyReuseError extends Error {
  constructor(public certId: string) {
    super('Key reuse is only allowed for certificates less than 90 days old');
    this.name = 'CertificateKeyReuseError';
  }
}

export class CertificateNoKeyError extends Error {
  constructor(public certId: string) {
    super('Original certificate has no associated KMS key to reuse');
    this.name = 'CertificateNoKeyError';
  }
}

export class CertificateNotDeletableError extends Error {
  constructor(public certId: string) {
    super('Certificate must be revoked or expired for more than 90 days before deletion');
    this.name = 'CertificateNotDeletableError';
  }
}

export class CertificateOperationError extends Error {
  constructor(public operation: string, public cause: unknown) {
    super(`Failed to ${operation} certificate: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'CertificateOperationError';
  }
}

export class CertificateKmsInconsistencyError extends Error {
  constructor(
    public certId: string,
    public kmsError: string,
    public metadata?: {
      kmsCertificateId?: string;
      subjectDn?: string;
      serialNumber?: string;
    },
    /** The key store error; a legacy (un-migrated) id maps to 409 KEY_MIGRATION_REQUIRED at the REST edge. */
    options?: { cause?: unknown }
  ) {
    super(`Certificate ${certId} exists in database but certificate not found in KMS: ${kmsError}`, options);
    this.name = 'CertificateKmsInconsistencyError';
  }
}

// Singleton instance
let certificateServiceInstance: CertificateService | null = null;

export function getCertificateService(): CertificateService {
  if (!certificateServiceInstance) {
    certificateServiceInstance = new CertificateService();
  }
  return certificateServiceInstance;
}
