/** Texts and URL state of the audit log page (/audit). The server filters and pages (`audit.list`). */

export const AUDIT_AREAS = { pki: 'CAs and certificates', ssh: 'SSH', workload: 'Workload Identity', integrations: 'Integrations', keys: 'Key store', audit: 'Audit log and reports' } as const;
export const AUDIT_RESULTS = { success: 'OK', failure: 'Failed', partial: 'Partly done' } as const;
export const AUDIT_PAGE_SIZE = 50;

export interface AuditSearch {
  area?: keyof typeof AUDIT_AREAS;
  result?: keyof typeof AUDIT_RESULTS;
  who?: string;
  object?: string;
  from?: string;
  to?: string;
  page?: number;
  /** The id of the row next to the page, on its newer or older side: other rows do not move the page. */
  after?: string;
  before?: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const FIRST_DAY = '2000-01-01';
const day = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !DAY.test(value) || value < FIRST_DAY) return undefined;
  // The parser reads 2026-02-31 as March 3, so the day must stay the same.
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) ? value : undefined;
};
const text = (value: unknown): string | undefined => (typeof value === 'string' || typeof value === 'number') && String(value).trim() ? String(value).slice(0, 200) : undefined;

/** TanStack Router `validateSearch`: a value that is not valid is dropped. */
export function validateAuditSearch(search: Record<string, unknown>): AuditSearch {
  const positive = (value: unknown) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : undefined);
  const rowId = (value: unknown) => (typeof value === 'string' && value.length > 0 && value.length <= 100 ? value : undefined);
  const page = positive(search.page);
  return {
    area: typeof search.area === 'string' && Object.hasOwn(AUDIT_AREAS, search.area) ? search.area as AuditSearch['area'] : undefined,
    result: typeof search.result === 'string' && Object.hasOwn(AUDIT_RESULTS, search.result) ? search.result as AuditSearch['result'] : undefined,
    who: text(search.who), object: text(search.object), from: day(search.from), to: day(search.to),
    page: page === 1 ? undefined : page, after: rowId(search.after), before: rowId(search.before),
  };
}

/** The input of `audit.list`. The days are in the time zone of the browser, and `to` is included. */
export function auditListInput(s: AuditSearch) {
  const seconds = (d: string, time: string) => Math.floor(new Date(`${d}T${time}`).getTime() / 1000);
  return {
    area: s.area, status: s.result, actor: s.who?.trim() || undefined, entityId: s.object?.trim() || undefined,
    startDate: s.from ? seconds(s.from, '00:00:00') : undefined,
    endDate: s.to ? seconds(s.to, '23:59:59') : undefined,
    // Without an area, the steps of the key store and the reads of this log hide what people did.
    includeInternal: s.area ? undefined : false,
    limit: AUDIT_PAGE_SIZE, offset: s.after || s.before ? 0 : ((s.page ?? 1) - 1) * AUDIT_PAGE_SIZE, after: s.after, before: s.before,
  };
}

const OPERATIONS: Record<string, string> = {
  'ca.create': 'Create a CA', 'ca.revoke': 'Revoke a CA', 'ca.delete': 'Delete a CA', 'ca.export_private_key': 'Export a CA private key',
  'certificate.issue': 'Issue a certificate', 'certificate.renew': 'Renew a certificate', 'certificate.revoke': 'Revoke a certificate', 'certificate.delete': 'Delete a certificate', 'certificate.download': 'Download a certificate',
  'certificate.bulkIssue': 'Issue certificates (bulk)', 'certificate.bulkRenew': 'Renew certificates (bulk)', 'certificate.bulkRevoke': 'Revoke certificates (bulk)', 'certificate.bulkDelete': 'Delete certificates (bulk)', 'certificate.bulkDownload': 'Download certificates (bulk)',
  'crl.generate': 'Make a CRL', 'crl.publish': 'Publish a CRL',
  'external.sign': 'Sign a certificate for an integration', 'external.revoke': 'Revoke a certificate for an integration', 'external.reject': 'Request of an integration',
  'integration.register': 'Create an integration token', 'integration.revoke': 'Revoke an integration token',
  'ssh.ca.create': 'Create an SSH CA', 'ssh.ca.import': 'Import an SSH CA', 'ssh.ca.rotate': 'Rotate an SSH CA', 'ssh.ca.revoke': 'Revoke an SSH CA', 'ssh.ca.sign': 'Sign with an SSH CA',
  'ssh.host.register': 'Add an SSH host', 'ssh.host.issue': 'Issue an SSH host certificate', 'ssh.host.renew': 'Renew an SSH host certificate', 'ssh.host.revoke': 'Revoke an SSH host', 'ssh.host.offboard': 'Remove an SSH host', 'ssh.host.register_pubkey': 'Register an SSH host key', 'ssh.host.block': 'Block an SSH host', 'ssh.host.unblock': 'Unblock an SSH host',
  'ssh.identity.create': 'Add an SSH user', 'ssh.identity.disable': 'Disable an SSH user',
  'ssh.cert.issue': 'Issue an SSH certificate', 'ssh.cert.renew': 'Renew an SSH certificate', 'ssh.cert.revoke': 'Revoke an SSH certificate', 'ssh.cert.purge': 'Remove SSH certificates',
  'ssh.principal.create': 'Create an SSH principal', 'ssh.principal.update': 'Change an SSH principal', 'ssh.principal.delete': 'Delete an SSH principal', 'ssh.principal.map': 'Add an SSH principal to a host', 'ssh.principal.unmap': 'Remove an SSH principal from a host', 'ssh.principal.revoke_grant': 'Take an SSH principal from a user', 'ssh.principal.mark_pushed': 'Mark SSH principals as deployed on a host',
  'ssh.krl.generate': 'Make a KRL', 'ssh.krl.publish': 'Publish a KRL', 'ssh.krl.distribute': 'Fetch a KRL', 'ssh.host_krl.generate': 'Make a host KRL',
  'ssh.token.mint': 'Create an SSH fleet token', 'ssh.token.revoke': 'Revoke an SSH fleet token', 'ssh.external.sign': 'Sign an SSH certificate for a token', 'ssh.external.principals.fetch': 'Fetch SSH principals',
  'ssh.zone.create': 'Create an SSH zone', 'ssh.zone.update': 'Change an SSH zone', 'ssh.zone.archive': 'Archive an SSH zone',
  'spiffe.domain.create': 'Create a domain', 'spiffe.domain.stop': 'Stop signing', 'spiffe.domain.resume': 'Start signing again', 'spiffe.domain.archive': 'Archive a domain',
  'spiffe.token.create': 'Download the files, with a new token', 'spiffe.token.revoke': 'Revoke a token of the identity server', 'spiffe.code.create': 'Make an install command', 'spiffe.code.use': 'Use an install command',
  'spiffe.demo.remove': 'Remove the demo', 'spiffe.intermediate.sign': 'Sign the intermediate of an identity server',
  'audit.list': 'Read the audit log', 'audit.generateReport': 'Make a report',
};
/** The readable name of an operation, or its code when it has none. */
export const operationName = (operation: string): string => OPERATIONS[operation] ?? operation;

const ACTORS: Record<string, string> = { user: 'User', integration: 'Integration', ssh_token: 'SSH token', anonymous: 'No login' };
export const actorKind = (type: string | null): string => (type ? ACTORS[type] ?? type : 'Not recorded');

/** Who did it, for a table cell. */
export const actorLabel = (a: { actorType: string | null; actorName: string | null }): string =>
  a.actorType === 'anonymous' ? actorKind(a.actorType) : a.actorName ?? actorKind(a.actorType);

/** The reason of a failure, from the details of the row. */
export function reasonOf(details: Record<string, unknown> | null): string | undefined {
  const value = details?.error ?? details?.reason ?? details?.message ?? details?.code;
  return typeof value === 'string' ? value : undefined;
}
