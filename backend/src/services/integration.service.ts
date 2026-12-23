import { randomUUID, randomBytes, createHash, timingSafeEqual } from 'crypto';
import { eq, and, isNull, sql } from 'drizzle-orm';
import { integrations, certificateAuthorities, auditLog, certificates } from '../db/schema.js';
import { CaPurposeError } from '../keystore/errors.js';
import { logger } from '../lib/logger.js';
import type { ServiceContext } from './types.js';

const TOKEN_PREFIX = 'pkimg_';

/** The handle that `db.transaction` gives. better-sqlite3 transactions are synchronous. */
export type DbTransaction = Parameters<Parameters<ServiceContext['db']['transaction']>[0]>[0];

export class IntegrationNotFoundError extends Error {
  constructor(id: string) {
    super(`Integration not found: ${id}`);
    this.name = 'IntegrationNotFoundError';
  }
}

export class IntegrationRevokedError extends Error {
  constructor(id: string) {
    super(`Integration is revoked: ${id}`);
    this.name = 'IntegrationRevokedError';
  }
}

export class IntegrationCANotFoundError extends Error {
  constructor(caId: string) {
    super(`CA not found for integration: ${caId}`);
    this.name = 'IntegrationCANotFoundError';
  }
}

export type IntegrationKind = 'kubernetes' | 'scep' | 'generic' | 'spire';

export interface RegisterIntegrationParams {
  name: string;
  description?: string;
  caId: string;
  createdBy?: string;
  kind?: IntegrationKind;
}

export interface RegisterIntegrationResult {
  id: string;
  name: string;
  caId: string;
  kind: IntegrationKind;
  // Plaintext token, shown ONCE at creation, never returned again
  token: string;
  tokenPrefix: string;
  createdAt: string;
}

export interface IntegrationListItem {
  id: string;
  name: string;
  description: string | null;
  caId: string;
  caSubjectDn: string;
  kind: IntegrationKind;
  tokenPrefix: string;
  createdBy: string | null;
  lastSeen: Date | null;
  revokedAt: Date | null;
  status: 'active' | 'revoked' | 'idle';
  certificatesCount: number;
  createdAt: Date;
  updatedAt: Date;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function generateToken(): { token: string; prefix: string; hash: string } {
  const raw = randomBytes(32).toString('base64url');
  const token = `${TOKEN_PREFIX}${raw}`;
  const prefix = token.slice(0, 12);
  const hash = hashToken(token);
  return { token, prefix, hash };
}

export class IntegrationService {
  /** `claim` runs in the transaction that saves the token. When it throws, there is no token. */
  async register(ctx: ServiceContext, params: RegisterIntegrationParams, claim?: (tx: DbTransaction) => void): Promise<RegisterIntegrationResult> {
    try {
      return await this.registerIdentity(ctx, params, claim);
    } catch (error) {
      await this.auditFailure(ctx, 'integration.register', params.caId, error);
      throw error;
    }
  }

  /** A SPIRE token belongs to its trust domain: only the domain operations revoke it (`fromDomain`). */
  async revoke(ctx: ServiceContext, id: string, fromDomain = false): Promise<{ id: string; revokedAt: string }> {
    try {
      return await this.revokeIdentity(ctx, id, fromDomain);
    } catch (error) {
      await this.auditFailure(ctx, 'integration.revoke', id, error);
      throw error;
    }
  }

  private async auditFailure(ctx: ServiceContext, operation: string, entityId: string, error: unknown) {
    await ctx.db.insert(auditLog).values({
      id: randomUUID(), operation, entityType: 'integration', entityId,
      status: 'failure', ipAddress: ctx.ipAddress,
      details: JSON.stringify({ error: error instanceof Error ? error.message : 'Unknown failure' }),
    });
  }

  /**
   * Register a new service integration bound to a single CA. Returns plaintext token once.
   */
  private async registerIdentity(ctx: ServiceContext, params: RegisterIntegrationParams, claim?: (tx: DbTransaction) => void): Promise<RegisterIntegrationResult> {
    const ca = await ctx.db
      .select()
      .from(certificateAuthorities)
      .where(eq(certificateAuthorities.id, params.caId))
      .limit(1);

    if (!ca || ca.length === 0) {
      throw new IntegrationCANotFoundError(params.caId);
    }
    if (ca[0].status !== 'active') {
      throw new IntegrationCANotFoundError(`${params.caId} (status=${ca[0].status})`);
    }

    // The CA of a trust domain signs only for its SPIRE server, and a spire token has no other use.
    if ((ca[0].purpose === 'general') === (params.kind === 'spire') || ca[0].purpose === 'spiffe_node') throw new CaPurposeError();

    const id = randomUUID();
    const { token, prefix, hash } = generateToken();
    const now = new Date();

    ctx.db.transaction((tx) => {
      claim?.(tx);
      tx.insert(integrations).values({
        id,
        name: params.name,
        description: params.description ?? null,
        caId: params.caId,
        kind: params.kind ?? 'generic',
        tokenHash: hash,
        tokenPrefix: prefix,
        createdBy: params.createdBy ?? null,
        lastSeen: null,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      }).run();

      tx.insert(auditLog).values({
        id: randomUUID(),
        operation: 'integration.register',
        entityType: 'integration',
        entityId: id,
        status: 'success',
        details: JSON.stringify({ name: params.name, caId: params.caId, createdBy: params.createdBy }),
        ipAddress: ctx.ipAddress,
      }).run();
    });

    logger.info({ integrationId: id, name: params.name, caId: params.caId }, 'Integration registered');

    return {
      id,
      name: params.name,
      caId: params.caId,
      kind: params.kind ?? 'generic',
      token,
      tokenPrefix: prefix,
      createdAt: now.toISOString(),
    };
  }

  /** Revokes all the SPIRE tokens of a CA, in the transaction that archives its domain. */
  revokeSpireTokens(tx: DbTransaction, ctx: ServiceContext, caId: string): void {
    const now = new Date();
    const revoked = tx.update(integrations).set({ revokedAt: now, updatedAt: now })
      .where(and(eq(integrations.caId, caId), eq(integrations.kind, 'spire'), isNull(integrations.revokedAt)))
      .returning({ id: integrations.id, name: integrations.name }).all();
    for (const { id, name } of revoked) {
      tx.insert(auditLog).values({ id: randomUUID(), operation: 'integration.revoke', entityType: 'integration', entityId: id, status: 'success', details: JSON.stringify({ name }), ipAddress: ctx.ipAddress }).run();
    }
  }

  async list(ctx: ServiceContext): Promise<IntegrationListItem[]> {
    const rows = await ctx.db
      .select({
        id: integrations.id,
        name: integrations.name,
        kind: integrations.kind,
        description: integrations.description,
        caId: integrations.caId,
        caSubjectDn: certificateAuthorities.subjectDn,
        tokenPrefix: integrations.tokenPrefix,
        createdBy: integrations.createdBy,
        lastSeen: integrations.lastSeen,
        revokedAt: integrations.revokedAt,
        createdAt: integrations.createdAt,
        updatedAt: integrations.updatedAt,
      })
      .from(integrations)
      .leftJoin(certificateAuthorities, eq(integrations.caId, certificateAuthorities.id));

    const idleThresholdMs = 24 * 60 * 60 * 1000;
    const now = Date.now();

    const items: IntegrationListItem[] = [];
    for (const r of rows) {
      const countRows = await ctx.db
        .select({ c: sql<number>`count(*)` })
        .from(certificates)
        .where(eq(certificates.integrationId, r.id));
      const count = Number(countRows[0]?.c ?? 0);

      let status: IntegrationListItem['status'] = 'active';
      if (r.revokedAt) status = 'revoked';
      else if (r.kind === 'spire' && r.lastSeen) status = 'active'; // a SPIRE server calls only every few days
      else if (!r.lastSeen || now - new Date(r.lastSeen).getTime() > idleThresholdMs) status = 'idle';

      items.push({
        id: r.id,
        name: r.name,
        kind: r.kind,
        description: r.description,
        caId: r.caId,
        caSubjectDn: r.caSubjectDn ?? '',
        tokenPrefix: r.tokenPrefix,
        createdBy: r.createdBy,
        lastSeen: r.lastSeen,
        revokedAt: r.revokedAt,
        status,
        certificatesCount: count,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      });
    }
    return items;
  }

  async getById(ctx: ServiceContext, id: string): Promise<IntegrationListItem> {
    const all = await this.list(ctx);
    const found = all.find((c) => c.id === id);
    if (!found) throw new IntegrationNotFoundError(id);
    return found;
  }

  private async revokeIdentity(ctx: ServiceContext, id: string, fromDomain: boolean): Promise<{ id: string; revokedAt: string }> {
    const existing = await ctx.db.select().from(integrations).where(eq(integrations.id, id)).limit(1);
    if (!existing || existing.length === 0) throw new IntegrationNotFoundError(id);
    if (existing[0].kind === 'spire' && !fromDomain) throw new CaPurposeError('This token belongs to a SPIFFE trust domain. Revoke it on the page of the domain');
    if (existing[0].revokedAt) throw new IntegrationRevokedError(id);

    const now = new Date();
    const revoked = await ctx.db
      .update(integrations)
      .set({ revokedAt: now, updatedAt: now })
      .where(and(eq(integrations.id, id), isNull(integrations.revokedAt)))
      .returning({ id: integrations.id });
    if (revoked.length === 0) throw new IntegrationRevokedError(id); // another request was first

    await ctx.db.insert(auditLog).values({
      id: randomUUID(),
      operation: 'integration.revoke',
      entityType: 'integration',
      entityId: id,
      status: 'success',
      details: JSON.stringify({ name: existing[0].name }),
      ipAddress: ctx.ipAddress,
    });

    logger.info({ integrationId: id }, 'Integration revoked');
    return { id, revokedAt: now.toISOString() };
  }

  /** The integration of a token that was refused, also when it is revoked. For the audit log only: it gives no access. */
  async identifyToken(ctx: ServiceContext, token: string): Promise<{ id: string; name: string } | null> {
    if (!token.startsWith(TOKEN_PREFIX)) return null;
    const [row] = await ctx.db.select({ id: integrations.id, name: integrations.name }).from(integrations).where(eq(integrations.tokenHash, hashToken(token))).limit(1);
    return row ?? null;
  }

  /**
   * Verify bearer token. Returns integration if valid + active, null otherwise.
   * Constant-time comparison via timingSafeEqual on SHA-256 hashes.
   * Updates lastSeen when the token is for these routes: a SPIRE token works only on the SPIRE routes.
   */
  async verifyToken(ctx: ServiceContext, token: string, routes: 'spire' | 'other' = 'other'): Promise<{
    id: string;
    name: string;
    caId: string;
    kind: IntegrationKind;
  } | null> {
    if (!token || !token.startsWith(TOKEN_PREFIX)) return null;
    const prefix = token.slice(0, 12);
    const hash = hashToken(token);

    const candidates = await ctx.db
      .select()
      .from(integrations)
      .where(and(eq(integrations.tokenPrefix, prefix), isNull(integrations.revokedAt)));

    const incoming = Buffer.from(hash, 'hex');
    for (const c of candidates) {
      const stored = Buffer.from(c.tokenHash, 'hex');
      if (stored.length !== incoming.length) continue;
      if (timingSafeEqual(stored, incoming)) {
        // Persist usage metadata before returning the verified identity.
        if ((c.kind === 'spire') === (routes === 'spire')) {
          await ctx.db
            .update(integrations)
            .set({ lastSeen: new Date() })
            .where(eq(integrations.id, c.id));
        }
        return { id: c.id, name: c.name, caId: c.caId, kind: c.kind };
      }
    }
    return null;
  }
}

let instance: IntegrationService | null = null;
export function getIntegrationService(): IntegrationService {
  if (!instance) instance = new IntegrationService();
  return instance;
}
