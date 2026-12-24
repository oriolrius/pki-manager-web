export type DomainHealth = 'waiting' | 'healthy' | 'renewal_late' | 'expired' | 'stopped' | 'archived';

export const HEALTH: Record<DomainHealth, { label: string; tone: 'ok' | 'warn' | 'bad' | 'off'; help: string }> = {
  waiting: { label: 'Waiting for the identity server', tone: 'warn', help: 'PKI Manager has not signed an intermediate for this domain.' },
  healthy: { label: 'Healthy', tone: 'ok', help: 'The identity server has a valid intermediate. This does not prove that it runs now.' },
  renewal_late: { label: 'Renewal is late', tone: 'warn', help: 'The identity server did not ask for its next intermediate. Look at its log.' },
  expired: { label: 'Expired', tone: 'bad', help: 'The intermediate ended. No program in this domain has a valid identity.' },
  stopped: { label: 'Signing stopped', tone: 'warn', help: 'PKI Manager refuses new intermediates for this domain.' },
  archived: { label: 'Archived', tone: 'off', help: 'The domain is closed. Its name stays reserved.' },
};

export const dateTime = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** "in 6 days", "in 5 hours", "2 days ago". */
export function distance(iso: string, now: number): string {
  const ms = new Date(iso).getTime() - now;
  const abs = Math.abs(ms);
  const [n, unit] = abs >= 86_400_000 ? [Math.floor(abs / 86_400_000), 'day'] : abs >= 3_600_000 ? [Math.floor(abs / 3_600_000), 'hour'] : [Math.floor(abs / 60_000), 'minute'];
  const words = `${n} ${unit}${n === 1 ? '' : 's'}`;
  return ms >= 0 ? `in ${words}` : `${words} ago`;
}

const LOOPBACK = /^(localhost|.*\.localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/;

/** The same rules as the server, to give the answer while the user writes. */
export function pkiUrlProblem(text: string): string | null {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return 'Write a full address, for example https://pki.corp.example'; }
  if (LOOPBACK.test(url.hostname)) return 'A container cannot reach PKI Manager on this address. Use its network name, or http://host.docker.internal:<port> for a test on one computer.';
  if (url.protocol !== 'https:' && url.hostname !== 'host.docker.internal') return 'Use https: the identity server sends its token to this address.';
  if (!/^https?:\/\/(?:[A-Za-z0-9._~-]+|\[[0-9a-f:.]+\])(?::\d+)?\/[A-Za-z0-9._~:/-]*$/.test(url.href)) return 'Use only letters, digits and . _ ~ : / - in the address.';
  return null;
}

export const domainNameProblem = (name: string): string | null =>
  /^[a-z0-9](?:[a-z0-9._-]{0,253}[a-z0-9])?$/.test(name) ? null : 'Use lower-case letters, digits, dots, dashes and underscores. Start and end with a letter or a digit.';

/** The domain of a reserved CA: PKI Manager writes it in the organization of the subject. */
export const domainOfSubject = (subject: string): string | null => /(?:^|,\s*)O=([^,]+)/.exec(subject)?.[1] ?? null;

export function saveBlob(data: BlobPart, type: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface PkiAddress { pkiUrl: string; privateTls: boolean; pkiTlsCaPem: string }

/** The address of this page is a good default, except on localhost: a container cannot use it. */
export const defaultAddress = (): PkiAddress => ({ pkiUrl: pkiUrlProblem(window.location.origin) ? '' : window.location.origin, privateTls: false, pkiTlsCaPem: '' });
export const addressReady = (a: PkiAddress): boolean => pkiUrlProblem(a.pkiUrl) === null && (!a.privateTls || a.pkiTlsCaPem.includes('BEGIN CERTIFICATE'));
export const addressInput = (a: PkiAddress) => ({ pkiUrl: a.pkiUrl, pkiTlsCaPem: a.privateTls ? a.pkiTlsCaPem : undefined });

export const TLS_CA_FILE = 'pki-manager-tls-ca.crt';

/** The one command. The demo needs no root, only a user that can use Docker. */
export function installCommand(p: { kind: 'server' | 'demo'; folder: string; pkiUrl: string; privateTls: boolean; code: string }): string {
  const url = p.pkiUrl.replace(/\/+$/, '');
  const { hostname, port: own, protocol } = new URL(url);
  const port = hostname === 'host.docker.internal' && (own || (protocol === 'https:' ? '443' : '80'));
  const flags = [p.privateTls && `--cacert ${TLS_CA_FILE}`, port && `--resolve host.docker.internal:${port}:127.0.0.1`].filter(Boolean).map((f) => `${f} `).join('');
  // The quotes are for the brackets of an IPv6 address. The address itself cannot have a quote.
  return `curl -fsSL ${flags}'${url}/api/v1/install/run.sh' \\\n  | ${p.kind === 'server' ? 'sudo ' : ''}sh -s -- ${p.folder} '${url}' ${p.code}${p.privateTls ? ` ${TLS_CA_FILE}` : ''}`;
}
