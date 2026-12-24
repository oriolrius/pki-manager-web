/** Reads the audit log for the web UI (tRPC) and the REST API. The rows are written by lib/audit.ts. */
import { and, asc, desc, eq, gte, inArray, like, lte, ne, notLike, or, sql, type SQL } from 'drizzle-orm';
import type { db as database } from '../db/client.js';
import { auditLog, certificateAuthorities, certificates, spiffeTrustDomains, sshCas, sshHosts } from '../db/schema.js';
import { createAuditLog } from '../lib/audit.js';
import { isOIDCEnabled } from '../lib/oidc.js';

/** Only the admin role reads the audit log. Without OIDC there are no roles (same rule as adminProcedure). */
export const canReadAudit = (user: { roles?: string[] } | undefined | null): boolean => !isOIDCEnabled() || user?.roles?.includes('admin') === true;

/** An area of the product and the operations that belong to it (by the start of the name). */
export const AUDIT_AREAS = {
  pki: ['ca.', 'certificate.', 'crl.'],
  ssh: ['ssh.'],
  workload: ['spiffe.'],
  integrations: ['integration.', 'external.', 'scep.'],
  keys: ['kms.', 'migration.'],
  audit: ['audit.'],
} as const satisfies Record<string, readonly string[]>;
export type AuditArea = keyof typeof AUDIT_AREAS;
export const AUDIT_AREA_NAMES = Object.keys(AUDIT_AREAS) as [AuditArea, ...AuditArea[]];

export const AUDIT_STATUSES = ['success', 'failure', 'partial'] as const;

export interface AuditQuery {
  operation?: string;
  area?: AuditArea;
  entityType?: string;
  entityId?: string;
  actor?: string;
  status?: (typeof AUDIT_STATUSES)[number];
  startDate?: number;
  endDate?: number;
  /** false: without the reads of this log and the steps of the key store that a different action started. */
  includeInternal?: boolean;
  limit?: number;
  offset?: number;
  /** The id of a row: only the rows after it in the list (older), or before it (newer), next to it. */
  after?: string;
  before?: string;
}

/** The objects that have a page in the web UI. */
const OBJECT_TABLES = { ca: certificateAuthorities, certificate: certificates, ssh_ca: sshCas, ssh_host: sshHosts, spiffe_domain: spiffeTrustDomains };

/** The ids of the objects in these rows that are still in the database. */
async function existingObjects(db: typeof database, rows: { entityType: string; entityId: string | null }[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const [type, table] of Object.entries(OBJECT_TABLES)) {
    const ids = [...new Set(rows.flatMap((row) => (row.entityType === type && row.entityId ? [row.entityId] : [])))];
    if (ids.length === 0) continue;
    for (const { id } of await db.select({ id: table.id }).from(table).where(inArray(table.id, ids))) found.add(`${type}:${id}`);
  }
  return found;
}

const contains = (text: string): string => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const parseDetails = (text: string | null): Record<string, unknown> | null => {
  if (!text) return null;
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return { text }; }
};

export async function listAuditLog(db: typeof database, query: AuditQuery, ipAddress?: string) {
  const { limit = 100, offset = 0, after, before, ...filters } = query;
  const conditions: (SQL | undefined)[] = [
    filters.operation ? eq(auditLog.operation, filters.operation) : undefined,
    filters.area ? or(...AUDIT_AREAS[filters.area].map((prefix) => like(auditLog.operation, `${prefix}%`))) : undefined,
    filters.entityType ? eq(auditLog.entityType, filters.entityType) : undefined,
    filters.entityId ? eq(auditLog.entityId, filters.entityId) : undefined,
    filters.actor ? sql`${auditLog.actorName} LIKE ${contains(filters.actor)} ESCAPE '\\'` : undefined,
    filters.status ? eq(auditLog.status, filters.status) : undefined,
    filters.startDate ? gte(auditLog.timestamp, new Date(filters.startDate * 1000)) : undefined,
    filters.endDate ? lte(auditLog.timestamp, new Date(filters.endDate * 1000)) : undefined,
    ...(filters.includeInternal === false ? [ne(auditLog.operation, 'audit.list'), notLike(auditLog.operation, 'kms.%')] : []),
  ];
  const where = and(...conditions);
  const [{ count }] = await db.select({ count: sql<number>`count(*)` }).from(auditLog).where(where);
  // A page that starts at a row stays correct when rows are added, or when a row changes its status and
  // leaves the filter. The offset does not.
  const than = (side: '<' | '>', id: string) => and(where, sql`(${auditLog.timestamp}, rowid) ${sql.raw(side)} (SELECT a.timestamp, a.rowid FROM audit_log a WHERE a.id = ${id})`);
  const newer = !after && before !== undefined;
  const range = after ? than('<', after) : newer ? than('>', before) : where;
  // Two steps: SQLite sorts only the ids, not the long details of all rows. The time has a precision
  // of one second, and the row number gives the order inside it.
  const page = db.select({ id: auditLog.id }).from(auditLog).where(range)
    .orderBy(...(newer ? [asc(auditLog.timestamp), asc(sql`rowid`)] : [desc(auditLog.timestamp), desc(sql`rowid`)])).limit(limit).offset(offset);
  const rows = await db.select().from(auditLog).where(inArray(auditLog.id, page)).orderBy(desc(auditLog.timestamp), desc(sql`rowid`));
  const end = rows.at(-1);
  const hasMore = end !== undefined && (await db.select({ id: auditLog.id }).from(auditLog).where(than('<', end.id)).limit(1)).length > 0;

  const existing = await existingObjects(db, rows);

  // A read of the log is an action too. createAuditLog does not throw.
  void createAuditLog({ db, operation: 'audit.list', entityType: 'audit', status: 'success', ipAddress, details: { filters, resultCount: rows.length } });

  return {
    items: rows.map(({ timestamp, details, ...row }) => ({ ...row, timestamp: timestamp.toISOString(), details: parseDetails(details), objectExists: existing.has(`${row.entityType}:${row.entityId}`) })),
    totalCount: Number(count),
    limit,
    offset,
    hasMore,
  };
}
