/**
 * Trust domains with a live key store: the purpose gate on every signing path, and the two
 * routes of the SPIRE vault plugin over HTTP. Skipped when OPENBAO_ADDR is unset.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { randomUUID, X509Certificate } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { auditLog, certificateAuthorities, certificates, integrations, spiffeIntermediates } from '../../db/schema.js';
import { getKMSService } from '../../kms/service.js';
import { getIntegrationService } from '../../services/integration.service.js';
import { getSpiffeService, checkPkiUrl } from '../../services/spiffe.service.js';
import { isKmsAvailable } from '../../test/kms-helper.js';
import { PKCS9_EXTENSION_REQUEST, caKeyUsage, generalName, rawCsr, san } from '../../test/raw-csr.js';
import { appRouter } from '../../trpc/router.js';
import { createContext } from '../../trpc/context.js';
import { registerRestApi } from '../index.js';
import { externalRoutes } from './external.routes.js';
import { folderOf } from '../../services/spiffe-kit.js';
import { spireRoutes, ttlSeconds } from './spire.routes.js';

const DOMAIN = `d${Date.now()}.test`;
const ctx = { db, ipAddress: '192.0.2.1' } as never;
const csrFor = (domain: string) => rawCsr(undefined, [{ oid: PKCS9_EXTENSION_REQUEST, extensions: [san(generalName(6, `spiffe://${domain}`)), caKeyUsage] }]);
const leafCsr = () => rawCsr('a.test', [{ oid: PKCS9_EXTENSION_REQUEST, extensions: [san(generalName(2, 'a.test'))] }]);
const subject = { commonName: 'a.example.com', organization: 'Example', country: 'ES' };

let live = false;
let base = '';
let app: FastifyInstance;
let caller: ReturnType<typeof appRouter.createCaller>;
let token = '';
let rootId = '';
let nodeId = '';
let generalId = '';
const it2 = (name: string, fn: () => Promise<void>) => it(name, async () => { if (live) await fn(); }, 60_000);

async function spire(method: string, path: string, body?: unknown, t = token) {
  // The vault client sends no JSON content type.
  const res = await fetch(`${base}/api/v1/external/spire/v1/${path}`, { method, headers: { 'x-vault-token': t, 'content-type': 'application/octet-stream' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as { errors?: string[]; data?: { certificate: string; issuing_ca: string; ttl: number } } };
}
const sign = (csr = csrFor(DOMAIN), domain = DOMAIN, extra = {}, t = token) => spire('PUT', `td/${domain}/root/sign-intermediate`, { csr, ...extra }, t);
const rest = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, text: await res.text() };
};

beforeAll(async () => {
  // An RSA-4096 key can take more than 10 s on a busy machine.
  process.env.OPENBAO_TIMEOUT_MS ??= '60000';
  live = await isKmsAvailable();
  if (!live) return;
  process.env.ALLOW_UNAUTHENTICATED_SPIFFE = 'true';
  caller = appRouter.createCaller(await createContext({ req: { ip: '192.0.2.1' } as FastifyRequest, res: {} as FastifyReply }));
  await caller.spiffe.create({ name: DOMAIN, serverAddress: 'spire.example.com', pkiUrl: 'https://pki.example.com/' });
  token = (await caller.spiffe.renewKit({ name: DOMAIN })).token;
  const got = await caller.spiffe.get({ name: DOMAIN });
  rootId = got.caId;
  nodeId = got.nodeCaId;
  generalId = (await caller.ca.create({ subject: { ...subject, commonName: 'general' }, keyAlgorithm: 'RSA-2048', validityYears: 2 } as never) as { id: string }).id;
  app = Fastify();
  await registerRestApi(app);
  await app.register(externalRoutes, { prefix: '/api/v1/external' });
  await app.register(spireRoutes, { prefix: '/api/v1/external/spire' });
  base = await app.listen({ port: 0, host: '127.0.0.1' });
}, 120_000);
afterAll(async () => { delete process.env.ALLOW_UNAUTHENTICATED_SPIFFE; await app?.close(); });

describe('a SPIFFE CA signs only for its trust domain', () => {
  const both = () => [rootId, nodeId];
  const issue = { subject, certificateType: 'server', keyAlgorithm: 'RSA-2048', validityDays: 1, sanDns: ['a.example.com'] };

  it2('tRPC issue', async () => {
    for (const caId of both()) await expect(caller.certificate.issue({ ...issue, caId } as never)).rejects.toThrow(/reserved/);
  });
  it2('tRPC bulk issue', async () => {
    for (const caId of both()) {
      const res = await caller.certificate.bulkIssue({ caId, csvData: 'a.example.com,Example,ES' } as never).catch((e: Error) => e);
      expect(JSON.stringify(res instanceof Error ? res.message : res)).not.toMatch(/"success":true|BEGIN CERT/);
    }
  });
  it2('REST issue and REST bulk issue', async () => {
    for (const caId of both()) {
      const one = await rest('POST', '/certificates', { ...issue, caId });
      expect([one.status, one.text]).toEqual([403, expect.stringContaining('CA_RESERVED')]);
      const bulk = await rest('POST', '/certificates/bulk/issue', { certificates: [{ ...issue, caId }] });
      expect(bulk.text).not.toMatch(/"success":true/);
    }
  });
  it2('external API: no other integration kind, and a spire token has no use there', async () => {
    for (const caId of both()) for (const kind of ['kubernetes', 'scep', 'generic'] as const) {
      await expect(caller.integration.register({ name: 'x', caId, kind })).rejects.toThrow(/reserved/);
      await expect(caller.cluster.register({ name: 'x', caId } as never)).rejects.toThrow(/reserved/);
    }
    await expect(getIntegrationService().register(ctx, { name: 'x', caId: generalId, kind: 'spire' })).rejects.toThrow();
    await expect(getIntegrationService().register(ctx, { name: 'x', caId: nodeId, kind: 'spire' })).rejects.toThrow();
    for (const [method, path] of [['POST', 'sign'], ['GET', 'health'], ['GET', 'ca-bundle'], ['POST', 'revoke'], ['GET', 'certificate-status/01'], ['POST', 'ra/decrypt']]) {
      const res = await fetch(`${base}/api/v1/external/${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, body: method === 'POST' ? JSON.stringify({ csrPem: leafCsr(), requestUid: randomUUID() }) : undefined });
      expect([path, res.status]).toEqual([path, 403]);
    }
  });
  it2('CSR signing and key reuse in the key store, whatever the caller is', async () => {
    for (const caId of both()) {
      const [ca] = await db.select().from(certificateAuthorities).where(eq(certificateAuthorities.id, caId));
      const kms = getKMSService();
      await expect(kms.signCertificate({ csr: leafCsr(), preserveCsrKey: true, issuerCertificateId: ca.kmsCertificateId, daysValid: 1 })).rejects.toThrow(/reserved/);
      await expect(kms.signCertificate({ publicKeyId: await kms.getPublicKeyIdForPrivateKey(ca.kmsKeyId), subjectName: 'CN=x', daysValid: 1 })).rejects.toThrow(/reserved/);
      await expect(kms.getPrivateKey(ca.kmsKeyId)).rejects.toThrow(/non-exportable|reserved/);
    }
  });
  it2('renewal of a certificate that points at the CA', async () => {
    const made = await caller.certificate.issue({ ...issue, caId: generalId } as never) as { id: string };
    await db.update(certificates).set({ caId: rootId }).where(eq(certificates.id, made.id));
    await expect(caller.certificate.renew({ id: made.id, generateNewKey: true } as never)).rejects.toThrow(/reserved/);
    await db.update(certificates).set({ caId: generalId }).where(eq(certificates.id, made.id));
  });
  it2('no revoke, delete or key export outside the domain operations', async () => {
    for (const id of both()) {
      await expect(caller.ca.revoke({ id, reason: 'superseded' } as never)).rejects.toThrow(/reserved/);
      await expect(caller.ca.delete({ id, forceDelete: true, destroyKey: true } as never)).rejects.toThrow(/reserved/);
      expect((await rest('GET', `/cas/${id}/download?format=p12-keystore&password=Abcdef123456`)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await caller.ca.list({} as never)).find((c) => c.id === rootId)?.purpose).toBe('spiffe_root');
  });
  it2('the list of the CAs that can issue does not count the CAs of the domains', async () => {
    const list = await caller.ca.list({ purpose: 'general', status: 'active', limit: 100 } as never);
    expect(list.map((c) => c.id)).toContain(generalId);
    expect(list.every((c) => c.purpose === 'general')).toBe(true);
    const got = JSON.parse((await rest('GET', '/cas?purpose=spiffe_node')).text) as { items: { purpose: string }[] };
    expect(new Set(got.items.map((c) => c.purpose))).toEqual(new Set(['spiffe_node']));
  });
  it2('a general CA still signs', async () => {
    await expect(caller.certificate.issue({ ...issue, caId: generalId } as never)).resolves.toBeTruthy();
  });
});

describe('SPIRE upstream routes', () => {
  it2('answer the token check', async () => {
    const res = await spire('GET', 'auth/token/lookup-self');
    expect(res).toMatchObject({ status: 200, body: { data: { id: token, renewable: false, ttl: 0 } } });
  });
  it2('sign an intermediate with the fixed profile', async () => {
    const res = await sign(undefined, undefined, { ttl: '999999h', common_name: 'evil', use_csr_values: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const cert = new X509Certificate(res.body.data!.certificate);
    const root = new X509Certificate(res.body.data!.issuing_ca);
    expect(cert.verify(root.publicKey)).toBe(true);
    expect(cert.ca).toBe(true);
    expect(cert.subjectAltName).toBe(`URI:spiffe://${DOMAIN}`);
    const life = new Date(cert.validTo).getTime() - Date.now();
    expect(life).toBeGreaterThan(7 * 86_400_000 - 75_000);
    expect(life).toBeLessThanOrEqual(7 * 86_400_000);
    // basicConstraints CA:TRUE pathlen:0, keyUsage keyCertSign + cRLSign
    expect(cert.raw.includes(Buffer.from('30060101ff020100', 'hex'))).toBe(true);
    expect(cert.raw.includes(Buffer.from('03020106', 'hex'))).toBe(true);
    expect(cert.subject).not.toContain('evil');
    const got = await caller.spiffe.get({ name: DOMAIN });
    expect(got).toMatchObject({ health: 'healthy', identitiesStopAt: new Date(cert.validTo).toISOString(), intermediates: [{ serialNumber: cert.serialNumber.toLowerCase() }] });
  });
  it2('use the ttl of the request', async () => {
    const cert = new X509Certificate((await sign(undefined, undefined, { ttl: 3600 })).body.data!.certificate);
    expect(new Date(cert.validTo).getTime() - new Date(cert.validFrom).getTime()).toBe(3_600_000);
    // The server uses this one now, and the one of 7 days before it does not count.
    expect((await caller.spiffe.get({ name: DOMAIN })).identitiesStopAt).toBe(new Date(cert.validTo).toISOString());
    const week = new X509Certificate((await sign()).body.data!.certificate);
    expect(new Date(week.validTo).getTime() - new Date(week.validFrom).getTime()).toBe(7 * 86_400_000);
  });
  it2('refuse, with a text for the SPIRE log and an audit row', async () => {
    const other = `other-${DOMAIN}`;
    const cases: Array<[string, Promise<{ status: number; body: { errors?: string[] } }>, number]> = [
      ['another domain in the path', sign(csrFor(DOMAIN), other), 403],
      ['another domain in the CSR', sign(csrFor(other)), 400],
      ['two names in the CSR', sign(rawCsr(undefined, [{ oid: PKCS9_EXTENSION_REQUEST, extensions: [san(generalName(6, `spiffe://${DOMAIN}`), generalName(2, 'a.test'))] }])), 400],
      ['no CSR', sign('nothing'), 400],
      ['no JSON', spire('PUT', `td/${DOMAIN}/root/sign-intermediate`, '{'), 400],
      ['a large body', spire('PUT', `td/${DOMAIN}/root/sign-intermediate`, { csr: 'a'.repeat(20_000) }), 413],
    ];
    for (const [name, call, status] of cases) {
      const res = await call;
      expect([name, res.status]).toEqual([name, status]);
      expect(res.body.errors?.[0]).toMatch(/^PKI Manager: /);
    }
    const [row] = await db.select().from(auditLog).where(and(eq(auditLog.operation, 'spiffe.intermediate.sign'), eq(auditLog.status, 'failure'))).orderBy(desc(auditLog.timestamp)).limit(1);
    expect(row.details).toContain(DOMAIN);
    // These two stop before the service, and the operator must see them too.
    expect((await sign(undefined, undefined, { ttl: '7d' })).status).toBe(400);
    const errors = (await caller.spiffe.activity({ name: DOMAIN, limit: 200, failures: true })).items.map((a) => a.error);
    expect(errors).toEqual(expect.arrayContaining(['The ttl is not valid', 'The body is not JSON']));
  });
  it2('show who did what: the first signature, a renewal, a change of a person and a refused token', async () => {
    const list = async (p: { kind?: 'server' | 'people'; failures?: boolean; limit?: number } = {}) => (await caller.spiffe.activity({ name: DOMAIN, limit: 200, ...p })).items;
    const signed = (await list({ kind: 'server' })).filter((a) => a.status === 'success');
    expect(signed.at(-1)).toMatchObject({ operation: 'spiffe.intermediate.sign', renewal: false, actorType: 'integration', actorName: `SPIRE server of ${DOMAIN}`, ipAddress: '127.0.0.1' });
    expect((await sign()).status).toBe(200);
    expect((await list())[0]).toMatchObject({ operation: 'spiffe.intermediate.sign', renewal: true, status: 'success' });
    expect((await caller.spiffe.get({ name: DOMAIN })).intermediates.map((i) => i.renewal).slice(-2)).toEqual([true, false]);
    expect((await list({ kind: 'people' })).every((a) => a.operation !== 'spiffe.intermediate.sign')).toBe(true);
    expect((await list({ failures: true })).every((a) => a.status === 'failure')).toBe(true);
    expect(await caller.spiffe.activity({ name: DOMAIN, limit: 1 })).toMatchObject({ hasMore: true, items: [{}] });

    // A revoked token still tells whose it was, and it opens nothing.
    const extra = await caller.spiffe.renewKit({ name: DOMAIN });
    const [{ id }] = await db.select().from(integrations).where(eq(integrations.tokenPrefix, extra.token.slice(0, 12)));
    await caller.spiffe.revokeToken({ name: DOMAIN, tokenId: id });
    expect((await sign(undefined, undefined, {}, extra.token)).status).toBe(403);
    expect((await list({ failures: true }))[0]).toMatchObject({ operation: 'external.reject', actorName: `SPIRE server of ${DOMAIN}`, error: 'The token is revoked or not for a SPIRE server' });
    expect(JSON.stringify(await list())).not.toContain(extra.token);
  });
  it2('refuse an unknown token and a token of another kind', async () => {
    const { token: generic } = await getIntegrationService().register(ctx, { name: 'g', caId: generalId, kind: 'generic' });
    for (const t of ['', 'pkimg_wrong', generic]) expect((await sign(undefined, undefined, {}, t)).status).toBe(403);
  });
  it2('change a token without a stop, two at most', async () => {
    const second = await caller.spiffe.renewKit({ name: DOMAIN });
    expect((await sign(undefined, undefined, {}, second.token)).status).toBe(200);
    expect((await sign()).status).toBe(200);
    await expect(caller.spiffe.renewKit({ name: DOMAIN })).rejects.toThrow(/two tokens/);
    const old = (await caller.spiffe.get({ name: DOMAIN })).tokens.find((t) => token.startsWith(t.tokenPrefix))!;
    await caller.spiffe.revokeToken({ name: DOMAIN, tokenId: old.id });
    expect((await sign()).status).toBe(403);
    token = second.token;
  });
  it2('only the domain revokes its tokens, and a refused token does not look used', async () => {
    const [{ id, lastSeen }] = (await caller.spiffe.get({ name: DOMAIN })).tokens;
    await expect(caller.integration.revoke({ id })).rejects.toThrow(/trust domain/);
    await expect(caller.cluster.revoke({ id })).rejects.toThrow(/trust domain/);
    expect((await sign()).status).toBe(200);
    await db.update(integrations).set({ lastSeen: null }).where(eq(integrations.id, id));
    expect((await fetch(`${base}/api/v1/external/health`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    expect(lastSeen).not.toBeNull();
    expect((await caller.spiffe.get({ name: DOMAIN })).tokens[0].lastSeen).toBeNull();
  });
  it2('a subjectAltName that is not a list gives 400', async () => {
    const bad = rawCsr(undefined, [{ oid: PKCS9_EXTENSION_REQUEST, extensions: [{ oid: '2.5.29.17', critical: false, value: Buffer.from('3080', 'hex') }] }]);
    const text = rawCsr(undefined, [{ oid: PKCS9_EXTENSION_REQUEST, extensions: [{ oid: '2.5.29.17', critical: false, value: Buffer.from('0c0161', 'hex') }] }]);
    for (const csr of [bad, text]) expect((await sign(csr)).status).toBe(400);
  });
  it2('two requests for one name give one domain and leave no CA behind', async () => {
    const name = `twin-${DOMAIN}`;
    const made = await Promise.allSettled([1, 2].map(() => caller.spiffe.create({ name, serverAddress: 'a', pkiUrl: 'https://pki.example.com' })));
    expect(made.map((m) => m.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(String((made.find((m) => m.status === 'rejected') as PromiseRejectedResult).reason)).toContain('exists already');
    expect((await db.select().from(certificateAuthorities)).filter((c) => c.subjectDn.includes(name))).toHaveLength(2);
  });
  it2('stop, start again and archive', async () => {
    await caller.spiffe.setStatus({ name: DOMAIN, status: 'stopped' });
    expect(await sign()).toMatchObject({ status: 403, body: { errors: [expect.stringContaining('stopped')] } });
    await caller.spiffe.setStatus({ name: DOMAIN, status: 'active' });
    expect((await sign()).status).toBe(200);
    await caller.spiffe.setStatus({ name: DOMAIN, status: 'archived' });
    expect((await sign()).status).toBe(403);
    await expect(caller.spiffe.setStatus({ name: DOMAIN, status: 'active' })).rejects.toThrow(/archived/);
    await expect(caller.spiffe.create({ name: DOMAIN, serverAddress: 'a', pkiUrl: 'https://pki.example.com' })).rejects.toThrow(/exists/);
  });
  it2('requests at the same time give two tokens at most, and none for an archived domain', async () => {
    const name = `race-${DOMAIN}`;
    await caller.spiffe.create({ name, serverAddress: 'a', pkiUrl: 'https://pki.example.com' });
    const kits = () => Promise.allSettled(Array.from({ length: 4 }, () => caller.spiffe.renewKit({ name })));
    await kits();
    const { tokens, caId } = await caller.spiffe.get({ name });
    expect(tokens).toHaveLength(2);
    await caller.spiffe.revokeToken({ name, tokenId: tokens[0].id });
    await Promise.allSettled([kits(), caller.spiffe.setStatus({ name, status: 'archived' }), caller.spiffe.revokeToken({ name, tokenId: tokens[1].id }), caller.spiffe.setStatus({ name, status: 'active' })]);
    expect(await caller.spiffe.get({ name })).toMatchObject({ status: 'archived', tokens: [] });
    const generic = await getIntegrationService().register(ctx, { name: 'twice', caId: generalId, kind: 'generic' });
    const twice = await Promise.allSettled([1, 2].map(() => getIntegrationService().revoke(ctx, generic.id)));
    expect(twice.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const all = [generic, ...await db.select().from(integrations).where(eq(integrations.caId, caId))];
    for (const t of all) expect(await db.select().from(auditLog).where(and(eq(auditLog.entityId, t.id), eq(auditLog.operation, 'integration.revoke'), eq(auditLog.status, 'success')))).toHaveLength(1);
  });
  it2('limit the signatures of one hour', async () => {
    const name = `limit-${DOMAIN}`;
    await caller.spiffe.create({ name, serverAddress: 'a', pkiUrl: 'https://pki.example.com' });
    const made = await caller.spiffe.renewKit({ name });
    const { id } = await caller.spiffe.get({ name });
    const now = new Date();
    await db.insert(spiffeIntermediates).values(Array.from({ length: 30 }, () => ({ id: randomUUID(), domainId: id, serialNumber: randomUUID(), certificatePem: 'x', notBefore: now, notAfter: now, createdAt: now })));
    expect((await sign(csrFor(name), name, {}, made.token)).status).toBe(429);
  });
});

describe('trust domain input', () => {
  it('refuses addresses that a SPIRE server cannot use safely', () => {
    for (const bad of ['http://localhost:52081', 'https://127.0.0.1', 'https://[::1]/', 'http://pki.example.com', 'ftp://a', 'https://u:p@a', 'https://a/?x=1', 'https://a/"', 'https://a/;id;', 'https://a/v[1]', 'https://a/$(id)', 'https://a/`id`', 'https://a/a|b', 'https://a/a&b', "https://a/'", 'https://a;id', 'https://a/(b)', 'nothing']) expect(() => checkPkiUrl(bad), bad).toThrow();
    expect(checkPkiUrl('https://pki.example.com/')).toBe('https://pki.example.com');
    expect(checkPkiUrl('https://pki.example.com:8443/base_1/')).toBe('https://pki.example.com:8443/base_1');
    expect(checkPkiUrl('https://[fd00::1]:8443')).toBe('https://[fd00::1]:8443');
    expect(checkPkiUrl('http://host.docker.internal:52081')).toBe('http://host.docker.internal:52081');
  });
  it('gives each domain its own short folder name', () => {
    expect(folderOf('corp.example')).toBe('spire-corp-example');
    const names = ['corp.example', 'corp-example', 'corp_example', 'corp..example', 'a-'.repeat(120) + 'a', 'a-'.repeat(120) + 'b', 'a'.repeat(255)].map(folderOf);
    expect(new Set(names).size).toBe(names.length);
    expect(folderOf(`corp.example.${folderOf('corp-example').slice(-10)}`)).not.toBe(folderOf('corp-example'));
    for (const n of names) expect(n).toMatch(/^[a-z0-9-]{1,60}$/);
  });
  it('reads the ttl forms of Vault', () => {
    expect([604800, '604800', '3600s', '168h', '', undefined].map(ttlSeconds)).toEqual([604800, 604800, 3600, 604800, undefined, undefined]);
    expect(() => ttlSeconds('1y')).toThrow();
  });
  it('refuses a bad name or address, and any change with no login', async () => {
    const service = getSpiffeService();
    for (const name of ['Upper.test', 'a b', 'a/b', '-a', 'a"', '']) await expect(service.create(ctx, { name, serverAddress: 'a', pkiUrl: 'https://p.example' })).rejects.toThrow(/domain name/);
    await expect(service.create(ctx, { name: 'a.test', serverAddress: 'a:8081/x', pkiUrl: 'https://p.example' })).rejects.toThrow(/address/);
    const allow = process.env.ALLOW_UNAUTHENTICATED_SPIFFE;
    delete process.env.ALLOW_UNAUTHENTICATED_SPIFFE;
    const anonymous = appRouter.createCaller(await createContext({ req: {} as FastifyRequest, res: {} as FastifyReply }));
    await expect(anonymous.spiffe.create({ name: 'a.test', serverAddress: 'a', pkiUrl: 'https://p.example' })).rejects.toThrow(/ALLOW_UNAUTHENTICATED_SPIFFE/);
    if (allow) process.env.ALLOW_UNAUTHENTICATED_SPIFFE = allow;
  });
});
