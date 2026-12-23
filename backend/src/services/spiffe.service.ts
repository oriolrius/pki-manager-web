/**
 * SPIFFE trust domains (decision-020). PKI Manager owns the root of a domain and signs the
 * intermediate CA of its SPIRE server. SPIRE issues the identities.
 */
import { randomUUID, X509Certificate } from 'node:crypto';
import { and, desc, eq, gte, isNull, ne, sql } from 'drizzle-orm';
import { auditLog, certificateAuthorities, integrations, spiffeIntermediates, spiffeTrustDomains, type SpiffeTrustDomain } from '../db/schema.js';
import { TAG, parseDer, pemToDer } from '../crypto/der.js';
import { parseCsr } from '../crypto/x509-builder.js';
import { OID } from '../crypto/x509-extensions.js';
import { crlDistributionUrl } from '../lib/crl-url.js';
import { getKMSService } from '../kms/service.js';
import { logger } from '../lib/logger.js';
import { getCAService } from './ca.service.js';
import { getIntegrationService, type DbTransaction } from './integration.service.js';
import { folderOf, serverKit, type KitFile } from './spiffe-kit.js';
import type { ServiceContext } from './types.js';

const MAX_SECONDS = 7 * 24 * 3600;
const MIN_SECONDS = 300;
/** A SPIRE server asks every few days. More than this in one hour is a fault or an abuse. */
const MAX_SIGNATURES_PER_HOUR = 30;
const MAX_TOKENS = 2;

export type SpiffeErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'INVALID' | 'STOPPED' | 'FORBIDDEN' | 'RATE_LIMITED';
export class SpiffeError extends Error {
  constructor(readonly code: SpiffeErrorCode, message: string) {
    super(message);
    this.name = 'SpiffeError';
  }
}

export interface CreateDomainParams {
  name: string;
  /** Host name or IP address where agents reach the SPIRE server. */
  serverAddress: string;
  pkiUrl: string;
  pkiTlsCaPem?: string;
  createdBy?: string;
}

export interface DomainKit {
  token: string;
  files: KitFile[];
  /** The name of the folder and of the archive. */
  folder: string;
}

/** Trust domain rules of the SPIFFE ID specification, and no leading or trailing dot or dash. */
const DOMAIN = /^[a-z0-9](?:[a-z0-9._-]{0,253}[a-z0-9])?$/;
const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|[0-9a-fA-F:]{2,39})$/;
const LOOPBACK = /^(?:localhost|127\.[0-9.]+|\[?::1\]?|0\.0\.0\.0)$/i;

/** The address of PKI Manager for a container on another computer: no loopback, and HTTPS. */
export function checkPkiUrl(text: string): string {
  let url: URL;
  try { url = new URL(text.trim()); } catch { throw new SpiffeError('INVALID', 'The address of PKI Manager is not a URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || /["\\$\s]/.test(text.trim())) {
    throw new SpiffeError('INVALID', 'The address of PKI Manager must be a plain http(s) URL');
  }
  if (LOOPBACK.test(url.hostname)) {
    throw new SpiffeError('INVALID', 'A container cannot reach PKI Manager on a loopback address. Use its network name, or host.docker.internal for a test on one computer');
  }
  if (url.protocol === 'http:' && url.hostname !== 'host.docker.internal') {
    throw new SpiffeError('INVALID', 'The address of PKI Manager must use HTTPS: the SPIRE server sends its token there');
  }
  // The address goes into a shell command, a script and a configuration file.
  if (!/^https?:\/\/(?:[A-Za-z0-9._~-]+|\[[0-9a-f:.]+\])(?::\d+)?\/[A-Za-z0-9._~:/-]*$/.test(url.href)) {
    throw new SpiffeError('INVALID', 'The address of PKI Manager can have only letters, digits and . _ ~ : / - (no spaces and no other characters)');
  }
  return url.href.replace(/\/+$/, '');
}

function checkTlsCa(text: string | undefined): string | undefined {
  if (!text?.trim()) return undefined;
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0 || blocks.length > 5 || text.includes('PRIVATE KEY')) throw new SpiffeError('INVALID', 'The TLS CA must be 1 to 5 PEM certificates and no key');
  try { return blocks.map((b) => new X509Certificate(b).toString().trim()).join('\n'); } catch { throw new SpiffeError('INVALID', 'The TLS CA is not a certificate'); }
}

export class SpiffeService {
  private async audit(ctx: ServiceContext, operation: string, entityId: string | null, status: 'success' | 'failure', details: Record<string, unknown>): Promise<void> {
    await ctx.db.insert(auditLog).values({ id: randomUUID(), operation, entityType: 'spiffe_domain', entityId, status, ipAddress: ctx.ipAddress, details: JSON.stringify(details) });
  }

  private async audited<T>(ctx: ServiceContext, operation: string, entityId: string | null, details: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
    try {
      const result = await fn();
      await this.audit(ctx, operation, entityId, 'success', details);
      return result;
    } catch (error) {
      await this.audit(ctx, operation, entityId, 'failure', { ...details, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  private async byName(ctx: ServiceContext, name: string): Promise<SpiffeTrustDomain> {
    const [row] = await ctx.db.select().from(spiffeTrustDomains).where(eq(spiffeTrustDomains.name, name)).limit(1);
    if (!row) throw new SpiffeError('NOT_FOUND', `Trust domain ${name} not found`);
    return row;
  }

  private async activeTokens(ctx: ServiceContext, caId: string) {
    return ctx.db.select({ id: integrations.id, tokenPrefix: integrations.tokenPrefix, lastSeen: integrations.lastSeen, createdAt: integrations.createdAt })
      .from(integrations).where(and(eq(integrations.caId, caId), eq(integrations.kind, 'spire'), isNull(integrations.revokedAt)))
      .orderBy(desc(integrations.createdAt));
  }

  private async caPem(ctx: ServiceContext, caId: string): Promise<string> {
    const [ca] = await ctx.db.select().from(certificateAuthorities).where(eq(certificateAuthorities.id, caId)).limit(1);
    return getKMSService().getCertificate(ca.kmsCertificateId, ca.id);
  }

  /** It reads the domain again: its state can change while the key store works. */
  private assertRoomForToken(tx: DbTransaction | ServiceContext['db'], domainId: string): void {
    const d = tx.select().from(spiffeTrustDomains).where(eq(spiffeTrustDomains.id, domainId)).get();
    if (!d) throw new SpiffeError('NOT_FOUND', 'The trust domain was removed');
    if (d.status !== 'active') throw new SpiffeError('STOPPED', `Trust domain ${d.name} is ${d.status}`);
    const tokens = tx.select({ id: integrations.id }).from(integrations).where(and(eq(integrations.caId, d.caId), eq(integrations.kind, 'spire'), isNull(integrations.revokedAt))).all();
    if (tokens.length >= MAX_TOKENS) throw new SpiffeError('CONFLICT', 'The domain has two tokens. Revoke the one that is not in use first');
  }

  /**
   * A new token and the files that hold it. The token is not stored, so each kit has its own.
   * The check of the domain and the new token are one transaction, after all the work with the key store.
   */
  private async newKit(ctx: ServiceContext, d: SpiffeTrustDomain, createdBy?: string): Promise<DomainKit> {
    const nodeCaPem = await this.caPem(ctx, d.nodeCaId);
    const { token } = await getIntegrationService().register(ctx, { name: `SPIRE server of ${d.name}`, caId: d.caId, kind: 'spire', createdBy }, (tx) => this.assertRoomForToken(tx, d.id));
    return { token, folder: folderOf(d.name), files: serverKit({ trustDomain: d.name, pkiUrl: d.pkiUrl, pkiTlsCaPem: d.pkiTlsCaPem, nodeCaPem, token }) };
  }

  async create(ctx: ServiceContext, p: CreateDomainParams): Promise<DomainKit & { id: string; name: string }> {
    const id = randomUUID();
    const name = p.name.trim();
    return this.audited(ctx, 'spiffe.domain.create', id, { name }, async () => {
      if (!DOMAIN.test(name)) throw new SpiffeError('INVALID', 'A domain name has lower-case letters, digits, dots, dashes and underscores (255 at most)');
      if (!HOST.test(p.serverAddress.trim())) throw new SpiffeError('INVALID', 'The address of the identity server must be a host name or an IP address, with no port');
      const pkiUrl = checkPkiUrl(p.pkiUrl);
      const pkiTlsCaPem = checkTlsCa(p.pkiTlsCaPem);
      const [taken] = await ctx.db.select({ id: spiffeTrustDomains.id }).from(spiffeTrustDomains).where(eq(spiffeTrustDomains.name, name)).limit(1);
      if (taken) throw new SpiffeError('CONFLICT', `Trust domain ${name} exists already (an archived name is not free)`);

      const ca = (cn: string, purpose: 'spiffe_root' | 'spiffe_node') => getCAService().create(ctx,
        { subject: { commonName: cn, organization: name, country: '' }, keyAlgorithm: 'RSA-4096', validityYears: 10 }, purpose);
      const made: string[] = [];
      let row: Omit<SpiffeTrustDomain, 'status'>;
      try {
        const root = await ca('SPIFFE root', 'spiffe_root');
        made.push(root.id);
        const node = await ca('SPIFFE node CA', 'spiffe_node');
        made.push(node.id);
        row = { id, name, caId: root.id, nodeCaId: node.id, serverAddress: p.serverAddress.trim(), pkiUrl, pkiTlsCaPem: pkiTlsCaPem ?? null, createdAt: new Date(), updatedAt: new Date() };
        await ctx.db.insert(spiffeTrustDomains).values(row);
      } catch (error) {
        for (const caId of made) await getCAService().delete(ctx, { id: caId, destroyKey: true, forceDelete: true }, true).catch((e) => logger.warn({ caId, error: e }, 'CA of an incomplete trust domain was not removed'));
        // Another request made the same name while the keys were in work.
        const [now] = await ctx.db.select({ id: spiffeTrustDomains.id }).from(spiffeTrustDomains).where(eq(spiffeTrustDomains.name, name)).limit(1);
        throw now ? new SpiffeError('CONFLICT', `Trust domain ${name} exists already`) : error;
      }
      logger.info({ domainId: id, name }, 'SPIFFE trust domain created');
      return { id, name, ...(await this.newKit(ctx, { ...row, status: 'active' }, p.createdBy)) };
    });
  }

  async list(ctx: ServiceContext) {
    const domains = await ctx.db.select().from(spiffeTrustDomains).orderBy(spiffeTrustDomains.name);
    return Promise.all(domains.map((d) => this.summary(ctx, d)));
  }

  /** What the UI shows first: the date when all identities stop, and the next action. */
  private async summary(ctx: ServiceContext, d: SpiffeTrustDomain) {
    // The server uses the intermediate that it got last, also when an older one ends later.
    const [last] = await ctx.db.select().from(spiffeIntermediates).where(eq(spiffeIntermediates.domainId, d.id))
      .orderBy(desc(spiffeIntermediates.createdAt), desc(sql`rowid`)).limit(1);
    const tokens = await this.activeTokens(ctx, d.caId);
    const now = Date.now();
    let health: 'waiting' | 'healthy' | 'renewal_late' | 'expired' | 'stopped' | 'archived' = 'waiting';
    // SPIRE asks for the next intermediate at half of the life. At two thirds it is late.
    if (last) {
      const life = last.notAfter.getTime() - last.notBefore.getTime();
      health = last.notAfter.getTime() <= now ? 'expired' : now > last.notBefore.getTime() + (life * 2) / 3 ? 'renewal_late' : 'healthy';
    }
    if (d.status !== 'active') health = d.status;
    return {
      id: d.id, name: d.name, status: d.status, health, caId: d.caId, nodeCaId: d.nodeCaId, serverAddress: d.serverAddress, pkiUrl: d.pkiUrl,
      createdAt: d.createdAt.toISOString(),
      identitiesStopAt: last?.notAfter.toISOString() ?? null,
      renewalExpectedAt: last ? new Date((last.notBefore.getTime() + last.notAfter.getTime()) / 2).toISOString() : null,
      lastSignedAt: last?.createdAt.toISOString() ?? null,
      activeTokens: tokens.length,
      tokenLastSeen: tokens.map((t) => t.lastSeen).filter((x) => x !== null).sort((a, b) => b!.getTime() - a!.getTime())[0]?.toISOString() ?? null,
    };
  }

  async get(ctx: ServiceContext, name: string) {
    const d = await this.byName(ctx, name);
    const [summary, tokens, rows, activity, rootPem] = await Promise.all([
      this.summary(ctx, d),
      this.activeTokens(ctx, d.caId),
      ctx.db.select().from(spiffeIntermediates).where(eq(spiffeIntermediates.domainId, d.id)).orderBy(desc(spiffeIntermediates.createdAt), desc(sql`rowid`)).limit(20),
      ctx.db.select().from(auditLog).where(and(eq(auditLog.entityType, 'spiffe_domain'), eq(auditLog.entityId, d.id))).orderBy(desc(auditLog.timestamp)).limit(20),
      this.caPem(ctx, d.caId),
    ]);
    return {
      ...summary,
      rootPem,
      rootNotAfter: new Date(new X509Certificate(rootPem).validTo).toISOString(),
      tokens: tokens.map((t) => ({ id: t.id, tokenPrefix: t.tokenPrefix, lastSeen: t.lastSeen?.toISOString() ?? null, createdAt: t.createdAt.toISOString() })),
      intermediates: rows.map((r) => ({ id: r.id, serialNumber: r.serialNumber, notBefore: r.notBefore.toISOString(), notAfter: r.notAfter.toISOString(), ipAddress: r.ipAddress, createdAt: r.createdAt.toISOString() })),
      activity: activity.map((a) => ({ id: a.id, at: a.timestamp.toISOString(), operation: a.operation, status: a.status, error: (JSON.parse(a.details ?? '{}') as { error?: string }).error ?? null })),
    };
  }

  /** A second token for a change without a stop: the old one works until it is revoked. */
  async renewKit(ctx: ServiceContext, name: string, createdBy?: string): Promise<DomainKit> {
    const d = await this.byName(ctx, name);
    return this.audited(ctx, 'spiffe.token.create', d.id, { name }, async () => {
      this.assertRoomForToken(ctx.db, d.id);
      return this.newKit(ctx, d, createdBy);
    });
  }

  async revokeToken(ctx: ServiceContext, name: string, tokenId: string): Promise<void> {
    const d = await this.byName(ctx, name);
    await this.audited(ctx, 'spiffe.token.revoke', d.id, { name, tokenId }, async () => {
      if (!(await this.activeTokens(ctx, d.caId)).some((t) => t.id === tokenId)) throw new SpiffeError('NOT_FOUND', 'Token not found in this domain');
      await getIntegrationService().revoke(ctx, tokenId, true);
    });
  }

  async setStatus(ctx: ServiceContext, name: string, status: 'active' | 'stopped' | 'archived'): Promise<void> {
    const d = await this.byName(ctx, name);
    await this.audited(ctx, `spiffe.domain.${status === 'active' ? 'resume' : status === 'stopped' ? 'stop' : 'archive'}`, d.id, { name }, async () => {
      if (d.status === 'archived') throw new SpiffeError('CONFLICT', `Trust domain ${name} is archived`);
      ctx.db.transaction((tx) => {
        const changed = tx.update(spiffeTrustDomains).set({ status, updatedAt: new Date() }).where(and(eq(spiffeTrustDomains.id, d.id), ne(spiffeTrustDomains.status, 'archived'))).run();
        if (changed.changes !== 1) throw new SpiffeError('CONFLICT', `Trust domain ${name} is archived`);
        if (status === 'archived') getIntegrationService().revokeSpireTokens(tx, ctx, d.caId);
      });
    });
  }

  /** The request of the SPIRE server: its CSR gives the public key and nothing else. */
  async signIntermediate(ctx: ServiceContext, p: { integrationId: string; caId: string; domainName: string; csr: string; ttlSeconds?: number }) {
    const [d] = await ctx.db.select().from(spiffeTrustDomains).where(eq(spiffeTrustDomains.caId, p.caId)).limit(1);
    if (!d) throw new SpiffeError('NOT_FOUND', 'The token has no trust domain');
    return this.audited(ctx, 'spiffe.intermediate.sign', d.id, { name: d.name, integrationId: p.integrationId }, async () => {
      if (d.name !== p.domainName) throw new SpiffeError('FORBIDDEN', `This token is for the trust domain ${d.name}`);
      if (d.status !== 'active') throw new SpiffeError('STOPPED', `The trust domain ${d.name} is ${d.status} in PKI Manager`);
      let csr: ReturnType<typeof parseCsr>;
      let uris: string[];
      try {
        csr = parseCsr(pemToDer(p.csr, 'CERTIFICATE REQUEST'));
        const san = csr.extensions.find((e) => e.oid === OID.subjectAltName);
        const names = san && parseDer(san.value);
        if (names && names.tag !== TAG.SEQUENCE) throw new Error('subjectAltName is not a SEQUENCE');
        uris = (names?.children ?? []).map((n) => (n.tag === 0x86 ? n.value.toString('latin1') : ''));
      } catch (e) {
        throw new SpiffeError('INVALID', `The CSR is not valid: ${e instanceof Error ? e.message : 'unknown error'}`);
      }
      if (uris.length !== 1 || uris[0] !== `spiffe://${d.name}`) throw new SpiffeError('INVALID', `The CSR must ask for spiffe://${d.name}: check trust_domain in the configuration of the SPIRE server`);
      const [{ recent }] = await ctx.db.select({ recent: sql<number>`count(*)` }).from(spiffeIntermediates)
        .where(and(eq(spiffeIntermediates.domainId, d.id), gte(spiffeIntermediates.createdAt, new Date(Date.now() - 3_600_000))));
      if (recent >= MAX_SIGNATURES_PER_HOUR) throw new SpiffeError('RATE_LIMITED', `More than ${MAX_SIGNATURES_PER_HOUR} intermediates in one hour: is the data volume of the SPIRE server lost at each start?`);

      const [ca] = await ctx.db.select().from(certificateAuthorities).where(eq(certificateAuthorities.id, d.caId)).limit(1);
      const seconds = Math.min(Math.max(p.ttlSeconds ?? MAX_SECONDS, MIN_SECONDS), MAX_SECONDS);
      const signed = await getKMSService().signSpiffeIntermediate({
        issuerCertificateId: ca.kmsCertificateId, spki: csr.spki.raw, trustDomain: d.name, seconds, cdpUrl: crlDistributionUrl(d.caId),
      }, d.id);
      await ctx.db.insert(spiffeIntermediates).values({
        id: randomUUID(), domainId: d.id, integrationId: p.integrationId, serialNumber: signed.serialNumber, certificatePem: signed.certificatePem,
        notBefore: signed.notBefore, notAfter: signed.notAfter, ipAddress: ctx.ipAddress ?? null, createdAt: new Date(),
      });
      logger.info({ domain: d.name, serialNumber: signed.serialNumber, notAfter: signed.notAfter }, 'SPIFFE intermediate signed');
      return signed;
    });
  }
}

let instance: SpiffeService | null = null;
export const getSpiffeService = (): SpiffeService => (instance ??= new SpiffeService());
