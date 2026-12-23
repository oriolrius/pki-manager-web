import { expect, it } from 'vitest';
import { distance, domainNameProblem, domainOfSubject, installCommand, pkiUrlProblem } from './spiffe';

it.each([
  ['https://pki.corp.example', true], ['http://host.docker.internal:52081', true],
  ['http://pki.corp.example', false], ['https://localhost:8443', false], ['http://127.0.0.1', false], ['https://[::1]', false], ['pki.corp.example', false], ['https://pki.corp.example/;id;', false], ['https://pki.corp.example/$(id)', false], ['https://pki.corp.example/base', true], ['https://[fd00::1]:8443', true], ['https://pki.corp.example/v[1]', false],
])('address of PKI Manager %s: accepted %s', (url, ok) => expect(pkiUrlProblem(url) === null).toBe(ok));

it.each([['corp.example', true], ['a', true], ['Corp.example', false], ['.corp', false], ['corp/x', false], ['a'.repeat(256), false]])('domain name %s: accepted %s', (name, ok) =>
  expect(domainNameProblem(name) === null).toBe(ok));

it('gives the distance in one unit', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  expect(distance('2026-12-30T11:00:00Z', now)).toBe('in 6 days');
  expect(distance('2026-12-23T13:30:00Z', now)).toBe('in 1 hour');
  expect(distance('2026-12-21T11:00:00Z', now)).toBe('2 days ago');
});

it('finds the domain of a reserved CA', () => {
  expect(domainOfSubject('CN=SPIFFE root, O=corp.example')).toBe('corp.example');
  expect(domainOfSubject('CN=x')).toBeNull();
});

it('makes the install command for a public address, a private CA and a test on one computer', () => {
  expect(installCommand({ kind: 'server', folder: 'spire-corp-example', pkiUrl: 'https://pki.corp.example/', privateTls: false, code: 'CODE' }))
    .toBe('curl -fsSL \'https://pki.corp.example/api/v1/install/run.sh\' \\\n  | sudo sh -s -- spire-corp-example \'https://pki.corp.example\' CODE');
  expect(installCommand({ kind: 'demo', folder: 'pki-manager-demo', pkiUrl: 'https://host.docker.internal:8443', privateTls: true, code: 'CODE' }))
    .toBe('curl -fsSL --cacert pki-manager-tls-ca.crt --resolve host.docker.internal:8443:127.0.0.1 \'https://host.docker.internal:8443/api/v1/install/run.sh\' \\\n  | sh -s -- pki-manager-demo \'https://host.docker.internal:8443\' CODE pki-manager-tls-ca.crt');
  expect(installCommand({ kind: 'demo', folder: 'pki-manager-demo', pkiUrl: 'https://host.docker.internal/base', privateTls: false, code: 'CODE' })).toContain('--resolve host.docker.internal:443:127.0.0.1 \'https://host.docker.internal/base/api');
});
