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
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = (value: unknown): string | undefined => (typeof value === 'string' && DAY.test(value) && !Number.isNaN(Date.parse(value)) ? value : undefined);
const text = (value: unknown): string | undefined => (typeof value === 'string' || typeof value === 'number') && String(value).trim() ? String(value).slice(0, 200) : undefined;

/** TanStack Router `validateSearch`: a value that is not valid is dropped. */
export function validateAuditSearch(search: Record<string, unknown>): AuditSearch {
  const page = Number(search.page);
  return {
    area: typeof search.area === 'string' && Object.hasOwn(AUDIT_AREAS, search.area) ? search.area as AuditSearch['area'] : undefined,
    result: typeof search.result === 'string' && Object.hasOwn(AUDIT_RESULTS, search.result) ? search.result as AuditSearch['result'] : undefined,
    who: text(search.who), object: text(search.object), from: day(search.from), to: day(search.to),
    page: Number.isInteger(page) && page > 1 ? page : undefined,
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
    limit: AUDIT_PAGE_SIZE, offset: ((s.page ?? 1) - 1) * AUDIT_PAGE_SIZE,
  };
}

const OPERATIONS: Record<string, string> = {
  'ca.create': 'CA created', 'ca.revoke': 'CA revoked', 'ca.delete': 'CA deleted', 'ca.export_private_key': 'CA private key exported',
  'certificate.issue': 'Certificate issued', 'certificate.renew': 'Certificate renewed', 'certificate.revoke': 'Certificate revoked', 'certificate.delete': 'Certificate deleted', 'certificate.download': 'Certificate downloaded',
  'certificate.bulkIssue': 'Certificates issued (bulk)', 'certificate.bulkRenew': 'Certificates renewed (bulk)', 'certificate.bulkRevoke': 'Certificates revoked (bulk)', 'certificate.bulkDelete': 'Certificates deleted (bulk)', 'certificate.bulkDownload': 'Certificates downloaded (bulk)',
  'crl.generate': 'CRL made', 'crl.publish': 'CRL published',
  'external.sign': 'Certificate signed for an integration', 'external.revoke': 'Certificate revoked by an integration', 'external.reject': 'Request of an integration refused',
  'integration.register': 'Integration token created', 'integration.revoke': 'Integration token revoked',
  'ssh.ca.create': 'SSH CA created', 'ssh.ca.import': 'SSH CA imported', 'ssh.ca.rotate': 'SSH CA rotated', 'ssh.ca.revoke': 'SSH CA revoked', 'ssh.ca.sign': 'SSH CA signed',
  'ssh.host.register': 'SSH host added', 'ssh.host.issue': 'SSH host certificate issued', 'ssh.host.renew': 'SSH host certificate renewed', 'ssh.host.revoke': 'SSH host revoked', 'ssh.host.offboard': 'SSH host removed', 'ssh.host.register_pubkey': 'SSH host key registered', 'ssh.host.block': 'SSH host blocked', 'ssh.host.unblock': 'SSH host unblocked',
  'ssh.identity.create': 'SSH user added', 'ssh.identity.disable': 'SSH user disabled',
  'ssh.cert.issue': 'SSH certificate issued', 'ssh.cert.renew': 'SSH certificate renewed', 'ssh.cert.revoke': 'SSH certificate revoked', 'ssh.cert.purge': 'SSH certificates removed',
  'ssh.principal.create': 'SSH principal created', 'ssh.principal.update': 'SSH principal changed', 'ssh.principal.delete': 'SSH principal deleted', 'ssh.principal.map': 'SSH principal added to a host', 'ssh.principal.unmap': 'SSH principal removed from a host', 'ssh.principal.revoke_grant': 'SSH principal taken from a user', 'ssh.principal.mark_pushed': 'SSH principals sent to a host',
  'ssh.krl.generate': 'KRL made', 'ssh.krl.publish': 'KRL published', 'ssh.krl.distribute': 'KRL fetched', 'ssh.host_krl.generate': 'Host KRL made',
  'ssh.token.mint': 'SSH fleet token created', 'ssh.token.revoke': 'SSH fleet token revoked', 'ssh.external.sign': 'SSH certificate signed for a token', 'ssh.external.principals.fetch': 'SSH principals fetched',
  'ssh.zone.create': 'SSH zone created', 'ssh.zone.update': 'SSH zone changed', 'ssh.zone.archive': 'SSH zone archived',
  'spiffe.domain.create': 'Domain created', 'spiffe.domain.stop': 'Signing stopped', 'spiffe.domain.resume': 'Signing started again', 'spiffe.domain.archive': 'Domain archived',
  'spiffe.token.create': 'Files downloaded, with a new token', 'spiffe.token.revoke': 'Token of the identity server revoked', 'spiffe.code.create': 'New install command', 'spiffe.code.use': 'Install command used',
  'spiffe.demo.remove': 'Demo removed', 'spiffe.intermediate.sign': 'Intermediate of the identity server signed',
  'audit.list': 'Audit log read', 'audit.generateReport': 'Report made',
};
/** The readable name of an operation, or its code when it has none. */
export const operationName = (operation: string): string => OPERATIONS[operation] ?? operation;

const ACTORS: Record<string, string> = { user: 'User', integration: 'Integration', ssh_token: 'SSH token', anonymous: 'No login' };
export const actorKind = (type: string | null): string => (type ? ACTORS[type] ?? type : 'Not recorded');

/** The reason of a failure, from the details of the row. */
export function reasonOf(details: Record<string, unknown> | null): string | undefined {
  const value = details?.error ?? details?.reason ?? details?.message ?? details?.code;
  return typeof value === 'string' ? value : undefined;
}
