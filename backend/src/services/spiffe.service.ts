/**
 * SPIFFE trust domains (decision-020). PKI Manager owns the root of a domain and signs the
 * intermediate CA of its SPIRE server. SPIRE issues the identities.
 */
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { and, desc, eq, gt, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { createAuditLog, type AuditOperation } from '../lib/audit.js';
import { auditLog, certificateAuthorities, integrations, spiffeInstallCodes, spiffeIntermediates, spiffeTrustDomains, type SpiffeTrustDomain } from '../db/schema.js';
import { TAG, parseDer, pemToDer } from '../crypto/der.js';
import { parseCsr } from '../crypto/x509-builder.js';
import { OID } from '../crypto/x509-extensions.js';
import { crlDistributionUrl } from '../lib/crl-url.js';
import { getKMSService } from '../kms/service.js';
import { logger } from '../lib/logger.js';
import { makeTar } from '../lib/tar.js';
import { getCAService } from './ca.service.js';
import { getIntegrationService, type DbTransaction } from './integration.service.js';
import { DEMO_FOLDER, demoKit } from './spiffe-demo-kit.js';
import { folderOf, serverKit, type KitFile } from './spiffe-kit.js';
import type { ServiceContext } from './types.js';

const MAX_SECONDS = 7 * 24 * 3600;
const MIN_SECONDS = 300;
/** A SPIRE server asks every few days. More than this in one hour is a fault or an abuse. */
const MAX_SIGNATURES_PER_HOUR = 30;
const MAX_TOKENS = 2;
const CODE_MINUTES = 30;
const hashCode = (code: string): string => createHash('sha256').update(code).digest('hex');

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
  demo?: boolean;
}

/** `archive` is what a person downloads and what the install command gets. */
export interface DomainKit {
  token: string;
  files: KitFile[];
  archive: Buffer;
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

export const ACTIVITY_KINDS = ['server', 'people'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export class SpiffeService {
  private async audit(ctx: ServiceContext, operation: AuditOperation, entityId: string | null, status: 'success' | 'failure', details: Record<string, unknown>): Promise<void> {
    await createAuditLog({ db: ctx.db, operation, entityType: 'spiffe_domain', entityId: entityId ?? undefined, status, ipAddress: ctx.ipAddress ?? undefined, details });
  }

  /** `fn` can add to `details` what it learns. */
  private async audited<T>(ctx: ServiceContext, operation: AuditOperation, entityId: string | null, details: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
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

  /**
   * A new token and the files that hold it. The token is not stored, so each kit has its own.
   * `claim`, the check of the domain and the new token are one transaction, after all the work with the key store.
   */
  private async newKit(ctx: ServiceContext, d: SpiffeTrustDomain, createdBy: string | undefined, claim: (tx: DbTransaction) => void): Promise<DomainKit> {
    const [nodeCaPem, rootPem] = await Promise.all([this.caPem(ctx, d.nodeCaId), this.caPem(ctx, d.caId)]);
    const { token } = await getIntegrationService().register(ctx, { name: `SPIRE server of ${d.name}`, caId: d.caId, kind: 'spire', createdBy }, (tx) => {
      claim(tx);
      this.assertRoomForToken(tx, d.id);
    });
    const input = { trustDomain: d.name, pkiUrl: d.pkiUrl, pkiTlsCaPem: d.pkiTlsCaPem, nodeCaPem, token };
    const files = d.demo ? demoKit({ ...input, rootPem }) : serverKit(input);
    const folder = d.demo ? DEMO_FOLDER : folderOf(d.name);
    return { token, files, folder, archive: Buffer.from(makeTar(files.map((f) => ({ ...f, path: `${folder}/${f.path}` })))) };
  }

  /** The domain and its CAs. The token comes later, with the files or with an install code. */
  async create(ctx: ServiceContext, p: CreateDomainParams): Promise<{ id: string; name: string }> {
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
      try {
        const root = await ca('SPIFFE root', 'spiffe_root');
        made.push(root.id);
        const node = await ca('SPIFFE node CA', 'spiffe_node');
        made.push(node.id);
        const row = { id, name, caId: root.id, nodeCaId: node.id, serverAddress: p.serverAddress.trim(), pkiUrl, pkiTlsCaPem: pkiTlsCaPem ?? null, demo: p.demo ?? false, createdAt: new Date(), updatedAt: new Date() };
        await ctx.db.insert(spiffeTrustDomains).values(row);
      } catch (error) {
        for (const caId of made) await getCAService().delete(ctx, { id: caId, destroyKey: true, forceDelete: true }, true).catch((e) => logger.warn({ caId, error: e }, 'CA of an incomplete trust domain was not removed'));
        // Another request made the same name while the keys were in work.
        const [now] = await ctx.db.select({ id: spiffeTrustDomains.id }).from(spiffeTrustDomains).where(eq(spiffeTrustDomains.name, name)).limit(1);
        if (now) throw new SpiffeError('CONFLICT', `Trust domain ${name} exists already`);
        if (p.demo) await this.assertNoDemo(ctx);
        throw error;
      }
      logger.info({ domainId: id, name }, 'SPIFFE trust domain created');
      return { id, name };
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
      id: d.id, name: d.name, demo: d.demo, status: d.status, health, caId: d.caId, nodeCaId: d.nodeCaId, serverAddress: d.serverAddress, pkiUrl: d.pkiUrl,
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
    const [summary, tokens, rows, activity, rootPem, [code]] = await Promise.all([
      this.summary(ctx, d),
      this.activeTokens(ctx, d.caId),
      ctx.db.select().from(spiffeIntermediates).where(eq(spiffeIntermediates.domainId, d.id)).orderBy(desc(spiffeIntermediates.createdAt), desc(sql`rowid`)).limit(21),
      this.activity(ctx, { name, limit: 20 }),
      this.caPem(ctx, d.caId),
      ctx.db.select().from(spiffeInstallCodes).where(eq(spiffeInstallCodes.domainId, d.id)).orderBy(desc(spiffeInstallCodes.createdAt), desc(sql`rowid`)).limit(1),
    ]);
    return {
      ...summary,
      pkiTlsCaPem: d.pkiTlsCaPem,
      folder: d.demo ? DEMO_FOLDER : folderOf(d.name),
      code: code ? { id: code.id, expiresAt: code.expiresAt.toISOString(), usedAt: code.usedAt?.toISOString() ?? null, usedFrom: code.usedIp, cancelled: code.cancelledAt !== null } : null,
      rootPem,
      rootNotAfter: new Date(new X509Certificate(rootPem).validTo).toISOString(),
      tokens: tokens.map((t) => ({ id: t.id, tokenPrefix: t.tokenPrefix, lastSeen: t.lastSeen?.toISOString() ?? null, createdAt: t.createdAt.toISOString() })),
      // 21 rows are read and 20 are sent, so the first signature of the domain is known.
      intermediates: rows.slice(0, 20).map((r, i) => ({ id: r.id, renewal: i < rows.length - 1, serialNumber: r.serialNumber, notBefore: r.notBefore.toISOString(), notAfter: r.notAfter.toISOString(), ipAddress: r.ipAddress, createdAt: r.createdAt.toISOString() })),
      activity: activity.items,
    };
  }

  /** What people and the SPIRE server did with a domain, with the requests that its tokens did not permit. */
  async activity(ctx: ServiceContext, p: { name: string; kind?: ActivityKind; failures?: boolean; limit: number }) {
    const d = await this.byName(ctx, p.name);
    const own = and(eq(auditLog.entityType, 'spiffe_domain'), eq(auditLog.entityId, d.id));
    // A refused request has the integration (the token), also when the token is revoked.
    const refused = and(eq(auditLog.operation, 'external.reject'), eq(auditLog.entityType, 'integration'),
      inArray(auditLog.entityId, ctx.db.select({ id: integrations.id }).from(integrations).where(eq(integrations.caId, d.caId))));
    const which = p.kind === 'server' ? or(refused, and(own, eq(auditLog.operation, 'spiffe.intermediate.sign')))
      : p.kind === 'people' ? and(own, ne(auditLog.operation, 'spiffe.intermediate.sign')) : or(own, refused);
    const rows = await ctx.db.select().from(auditLog).where(and(which, p.failures ? eq(auditLog.status, 'failure') : undefined))
      .orderBy(desc(auditLog.timestamp), desc(sql`rowid`)).limit(p.limit + 1);
    return {
      hasMore: rows.length > p.limit,
      items: rows.slice(0, p.limit).map((a) => {
        const details = JSON.parse(a.details ?? '{}') as { error?: string; renewal?: boolean; statusCode?: number };
        return {
          id: a.id, at: a.timestamp.toISOString(), operation: a.operation, status: a.status, renewal: details.renewal ?? null,
          error: details.error ?? (details.statusCode ? `HTTP ${details.statusCode}` : null),
          actorType: a.actorType, actorName: a.actorName, ipAddress: a.ipAddress,
        };
      }),
    };
  }

  /** A second token for a change without a stop: the old one works until it is revoked. */
  async renewKit(ctx: ServiceContext, name: string, createdBy?: string): Promise<DomainKit> {
    const d = await this.byName(ctx, name);
    return this.audited(ctx, 'spiffe.token.create', d.id, { name }, async () => {
      this.assertRoomForToken(ctx.db, d.id);
      return this.newKit(ctx, d, createdBy, (tx) => this.cancelCodes(tx, d.id));
    });
  }

  /**
   * A code for the install command: 128 random bits, one use, 30 minutes. Only its hash is stored.
   * A new code cancels the code before it.
   */
  async createCode(ctx: ServiceContext, name: string, createdBy?: string): Promise<{ id: string; code: string; expiresAt: string }> {
    const d = await this.byName(ctx, name);
    return this.audited(ctx, 'spiffe.code.create', d.id, { name }, async () => {
      const id = randomUUID();
      const code = randomBytes(16).toString('base64url');
      const now = new Date();
      // Whole seconds, as SQLite stores them.
      const expiresAt = new Date((Math.floor(now.getTime() / 1000) + CODE_MINUTES * 60) * 1000);
      ctx.db.transaction((tx) => {
        this.assertRoomForToken(tx, d.id);
        this.cancelCodes(tx, d.id);
        tx.insert(spiffeInstallCodes).values({ id, domainId: d.id, codeHash: hashCode(code), createdBy: createdBy ?? null, createdAt: now, expiresAt }).run();
      });
      return { id, code, expiresAt: expiresAt.toISOString() };
    });
  }

  private cancelCodes(tx: DbTransaction, domainId: string): void {
    tx.update(spiffeInstallCodes).set({ cancelledAt: new Date() })
      .where(and(eq(spiffeInstallCodes.domainId, domainId), isNull(spiffeInstallCodes.usedAt), isNull(spiffeInstallCodes.cancelledAt))).run();
  }

  /** It reads the domain again: its state can change while the key store works. */
  private assertRoomForToken(tx: DbTransaction | ServiceContext['db'], domainId: string): void {
    const d = tx.select().from(spiffeTrustDomains).where(eq(spiffeTrustDomains.id, domainId)).get();
    if (!d) throw new SpiffeError('NOT_FOUND', 'The trust domain was removed');
    if (d.status !== 'active') throw new SpiffeError('STOPPED', `Trust domain ${d.name} is ${d.status}`);
    const tokens = tx.select({ id: integrations.id }).from(integrations).where(and(eq(integrations.caId, d.caId), eq(integrations.kind, 'spire'), isNull(integrations.revokedAt))).all();
    if (tokens.length >= MAX_TOKENS) throw new SpiffeError('CONFLICT', 'The domain has two tokens. Revoke the one that is not in use first');
  }

  /** The code is the only credential here, so each refusal has an audit row and the reason needs the right code. */
  async redeemCode(ctx: ServiceContext, code: string): Promise<DomainKit> {
    const [row] = /^[A-Za-z0-9_-]{22}$/.test(code)
      ? await ctx.db.select().from(spiffeInstallCodes).where(eq(spiffeInstallCodes.codeHash, hashCode(code))).limit(1) : [];
    return this.audited(ctx, 'spiffe.code.use', row?.domainId ?? null, {}, async () => {
      if (!row) throw new SpiffeError('INVALID', 'the code is not correct');
      const refuse = (r: typeof row): void => {
        if (r.usedAt) throw new SpiffeError('CONFLICT', 'the code was used already. Make a new one in PKI Manager');
        if (r.cancelledAt) throw new SpiffeError('CONFLICT', 'a newer code or a download replaced this code');
        if (r.expiresAt.getTime() <= Date.now()) throw new SpiffeError('CONFLICT', 'the code ended after 30 minutes. Make a new one in PKI Manager');
      };
      refuse(row);
      const [d] = await ctx.db.select().from(spiffeTrustDomains).where(eq(spiffeTrustDomains.id, row.domainId)).limit(1);
      this.assertRoomForToken(ctx.db, row.domainId);
      // One statement claims the code: of two requests at the same time, only one gets the row.
      return this.newKit(ctx, d, row.createdBy ?? undefined, (tx) => {
        const claimed = tx.update(spiffeInstallCodes).set({ usedAt: new Date(), usedIp: ctx.ipAddress ?? null })
          .where(and(eq(spiffeInstallCodes.id, row.id), isNull(spiffeInstallCodes.usedAt), isNull(spiffeInstallCodes.cancelledAt), gt(spiffeInstallCodes.expiresAt, new Date()))).run();
        if (claimed.changes !== 1) {
          refuse(tx.select().from(spiffeInstallCodes).where(eq(spiffeInstallCodes.id, row.id)).get() ?? row);
          throw new SpiffeError('CONFLICT', 'the code does not work now. Make a new one in PKI Manager');
        }
      });
    });
  }

  private async assertNoDemo(ctx: ServiceContext): Promise<void> {
    const [other] = await ctx.db.select({ name: spiffeTrustDomains.name }).from(spiffeTrustDomains).where(eq(spiffeTrustDomains.demo, true)).limit(1);
    if (other) throw new SpiffeError('CONFLICT', 'There is a demo already. Remove it first');
  }

  /** The demo has its own domain. One at a time, because its name on a machine is fixed too. */
  async createDemo(ctx: ServiceContext, p: { pkiUrl: string; pkiTlsCaPem?: string; createdBy?: string }): Promise<{ id: string; name: string }> {
    await this.assertNoDemo(ctx);
    return this.create(ctx, { ...p, name: `demo-${randomBytes(3).toString('hex')}.test`, serverAddress: 'spire-server', demo: true });
  }

  /** Deletes the demo domain, its two CAs and their keys. A real domain can only be archived. */
  async removeDemo(ctx: ServiceContext, name: string): Promise<{ keysDestroyed: boolean }> {
    const d = await this.byName(ctx, name);
    return this.audited(ctx, 'spiffe.demo.remove', d.id, { name }, async () => {
      if (!d.demo) throw new SpiffeError('CONFLICT', 'This domain is not a demo');
      ctx.db.transaction((tx) => {
        tx.delete(spiffeIntermediates).where(eq(spiffeIntermediates.domainId, d.id)).run();
        tx.delete(spiffeTrustDomains).where(eq(spiffeTrustDomains.id, d.id)).run();
        tx.delete(integrations).where(and(eq(integrations.caId, d.caId), eq(integrations.kind, 'spire'))).run();
      });
      let keysDestroyed = true;
      for (const id of [d.caId, d.nodeCaId]) keysDestroyed = (await getCAService().delete(ctx, { id, destroyKey: true, forceDelete: true }, true)).keyDestroyed && keysDestroyed;
      return { keysDestroyed };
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
        if (status !== 'active') this.cancelCodes(tx, d.id);
        if (status === 'archived') getIntegrationService().revokeSpireTokens(tx, ctx, d.caId);
      });
    });
  }

  /** The request of the SPIRE server: its CSR gives the public key and nothing else. */
  async signIntermediate(ctx: ServiceContext, p: { integrationId: string; caId: string; domainName: string; csr: string; ttlSeconds?: number }) {
    const [d] = await ctx.db.select().from(spiffeTrustDomains).where(eq(spiffeTrustDomains.caId, p.caId)).limit(1);
    if (!d) throw new SpiffeError('NOT_FOUND', 'The token has no trust domain');
    const details: Record<string, unknown> = { name: d.name, integrationId: p.integrationId };
    return this.audited(ctx, 'spiffe.intermediate.sign', d.id, details, async () => {
      const [earlier] = await ctx.db.select({ id: spiffeIntermediates.id }).from(spiffeIntermediates).where(eq(spiffeIntermediates.domainId, d.id)).limit(1);
      details.renewal = Boolean(earlier);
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
      Object.assign(details, { serialNumber: signed.serialNumber, notAfter: signed.notAfter.toISOString() });
      logger.info({ domain: d.name, serialNumber: signed.serialNumber, notAfter: signed.notAfter }, 'SPIFFE intermediate signed');
      return signed;
    });
  }
}

let instance: SpiffeService | null = null;
export const getSpiffeService = (): SpiffeService => (instance ??= new SpiffeService());
