/**
 * The install command: one-time codes over HTTP, the archive, the two shell scripts and the demo
 * domain. The parts with a key store are skipped when OPENBAO_ADDR is unset.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desc, eq, sql } from 'drizzle-orm';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../db/client.js';
import { auditLog, certificateAuthorities, integrations, spiffeInstallCodes, spiffeTrustDomains } from '../../db/schema.js';
import { INSTALL_SCRIPT } from '../../services/install-script.js';
import { demoKit } from '../../services/spiffe-demo-kit.js';
import { isKmsAvailable } from '../../test/kms-helper.js';
import { createContext } from '../../trpc/context.js';
import { appRouter } from '../../trpc/router.js';
import { installRoutes } from './install.routes.js';

const DOMAIN = `i${Date.now()}.test`;
let live = false;
let base = '';
let app: FastifyInstance;
let caller: ReturnType<typeof appRouter.createCaller>;
let ip = 1;
const it2 = (name: string, fn: () => Promise<void>) => it(name, async () => { if (live) await fn(); }, 60_000);
/** Each call has its own address, so that the rate limit does not touch the other tests. */
const redeem = async (code: string, from = `192.0.2.${ip++}`) => {
  const res = await fetch(`${base}/redeem`, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-forwarded-for': from }, body: code });
  return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
};
const newCode = () => caller.spiffe.createCode({ name: DOMAIN });

beforeAll(async () => {
  app = Fastify({ trustProxy: true });
  await app.register(installRoutes, { prefix: '/' });
  base = await app.listen({ port: 0, host: '127.0.0.1' });
  // An RSA-4096 key can take more than 10 s on a busy machine.
  process.env.OPENBAO_TIMEOUT_MS ??= '60000';
  live = await isKmsAvailable();
  if (!live) return;
  process.env.ALLOW_UNAUTHENTICATED_SPIFFE = 'true';
  caller = appRouter.createCaller(await createContext({ req: { ip: '192.0.2.250' } as FastifyRequest, res: {} as FastifyReply }));
  await caller.spiffe.create({ name: DOMAIN, serverAddress: 'spire.example.com', pkiUrl: 'https://pki.example.com' });
}, 120_000);
afterAll(async () => { delete process.env.ALLOW_UNAUTHENTICATED_SPIFFE; await app.close(); });

describe('install codes', () => {
  it2('give the archive one time, and the database has only the hash', async () => {
    const { code, expiresAt } = await newCode();
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(new Date(expiresAt).getTime() - Date.now()).toBeGreaterThan(29 * 60_000);
    const [row] = await db.select().from(spiffeInstallCodes).orderBy(desc(spiffeInstallCodes.createdAt)).limit(1);
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.codeHash).toBe(createHash('sha256').update(code).digest('hex'));

    const first = await redeem(code);
    expect(first).toMatchObject({ status: 200, type: 'application/x-tar' });
    const dir = mkdtempSync(join(tmpdir(), 'pki-install-'));
    writeFileSync(join(dir, 'kit.tar'), first.body);
    const names = execFileSync('tar', ['-tf', join(dir, 'kit.tar')]).toString();
    expect(names.split('\n')[0]).toBe(`spire-${DOMAIN.replace('.', '-')}/`);
    execFileSync('tar', ['-xf', join(dir, 'kit.tar'), '-C', dir]);
    expect(readFileSync(join(dir, names.split('\n')[0], 'secrets/token.env'), 'utf8')).toMatch(/^VAULT_TOKEN=pkimg_/);

    const second = await redeem(code);
    expect([second.status, second.body.toString()]).toEqual([409, expect.stringContaining('used already')]);
    const got = await caller.spiffe.get({ name: DOMAIN });
    expect(got.code).toMatchObject({ expiresAt, usedAt: expect.any(String), usedFrom: expect.stringMatching(/^192\.0\.2\./) });
    expect(got.tokens).toHaveLength(1);
    expect(got.activity.filter((a) => a.operation === 'spiffe.code.use').map((a) => a.status).sort()).toEqual(['failure', 'success']);
    await caller.spiffe.revokeToken({ name: DOMAIN, tokenId: got.tokens[0].id });
  });

  it2('give one archive only when two machines use the code at the same time', async () => {
    const { code } = await newCode();
    const all = await Promise.all(Array.from({ length: 6 }, () => redeem(code)));
    expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    const { tokens } = await caller.spiffe.get({ name: DOMAIN });
    expect(tokens).toHaveLength(1);
    await caller.spiffe.revokeToken({ name: DOMAIN, tokenId: tokens[0].id });
  });

  it2('stop with the time, a newer code, a download, and a stopped domain', async () => {
    const old = await newCode();
    const next = await newCode();
    expect((await redeem(old.code)).body.toString()).toContain('replaced this code');
    await db.update(spiffeInstallCodes).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(spiffeInstallCodes.codeHash, createHash('sha256').update(next.code).digest('hex')));
    expect((await redeem(next.code)).body.toString()).toContain('30 minutes');
    const third = await newCode();
    const kit = await caller.spiffe.renewKit({ name: DOMAIN });
    expect(Buffer.from(kit.archive, 'base64').subarray(0, 5).toString()).toBe('spire');
    expect((await redeem(third.code)).status).toBe(409);
    const fourth = await newCode();
    await caller.spiffe.setStatus({ name: DOMAIN, status: 'stopped' });
    expect((await redeem(fourth.code)).status).toBe(409);
    await expect(newCode()).rejects.toThrow(/stopped/);
    await caller.spiffe.setStatus({ name: DOMAIN, status: 'active' });
    expect((await redeem(fourth.code)).status).toBe(409);
  });

  it2('never give more than two tokens, or a token of a stopped domain, to requests at the same time', async () => {
    const before = (await caller.spiffe.get({ name: DOMAIN })).tokens;
    for (const t of before) await caller.spiffe.revokeToken({ name: DOMAIN, tokenId: t.id });
    const kits = await Promise.allSettled(Array.from({ length: 5 }, () => caller.spiffe.renewKit({ name: DOMAIN })));
    expect(kits.filter((k) => k.status === 'fulfilled')).toHaveLength(2);
    const { tokens } = await caller.spiffe.get({ name: DOMAIN });
    expect(tokens).toHaveLength(2);
    await caller.spiffe.revokeToken({ name: DOMAIN, tokenId: tokens[0].id });

    const name = `race-${DOMAIN}`;
    await caller.spiffe.create({ name, serverAddress: 'a', pkiUrl: 'https://pki.example.com' });
    const { code } = await caller.spiffe.createCode({ name });
    const [used] = await Promise.all([redeem(code), caller.spiffe.renewKit({ name }).catch(() => undefined), caller.spiffe.setStatus({ name, status: 'archived' })]);
    expect([200, 409]).toContain(used.status);
    expect((await caller.spiffe.get({ name })).tokens).toHaveLength(0);
    const [row] = await db.select().from(spiffeInstallCodes).where(eq(spiffeInstallCodes.codeHash, createHash('sha256').update(code).digest('hex')));
    expect(row.usedAt !== null).toBe(used.status === 200);
  });

  it2('keep the code when the domain has two tokens', async () => {
    const { code } = await newCode();
    const { id } = await caller.spiffe.get({ name: DOMAIN });
    await caller.spiffe.renewKit({ name: DOMAIN }).catch(() => undefined);
    await db.update(spiffeInstallCodes).set({ cancelledAt: null }).where(eq(spiffeInstallCodes.domainId, id));
    expect((await redeem(code)).body.toString()).toContain('two tokens');
    const { tokens } = await caller.spiffe.get({ name: DOMAIN });
    await caller.spiffe.revokeToken({ name: DOMAIN, tokenId: tokens[0].id });
    expect((await redeem(code)).status).toBe(200);
  });

  it('refuse a wrong code with an audit row, and limit the tries of one address', async () => {
    for (const bad of ['', 'x', 'A'.repeat(22), "' OR 1=1 --"]) expect((await redeem(bad)).status, bad).toBe(400);
    expect((await redeem('A'.repeat(300))).status).toBe(413);
    const [row] = await db.select().from(auditLog).where(eq(auditLog.operation, 'spiffe.code.use')).orderBy(desc(auditLog.timestamp), desc(sql`rowid`)).limit(1);
    expect(row).toMatchObject({ status: 'failure' });
    const same = [];
    for (let i = 0; i < 12; i++) same.push((await redeem('A'.repeat(22), '198.51.100.7')).status);
    expect(same.slice(0, 10)).toEqual(Array(10).fill(400));
    expect(same.slice(10)).toEqual([429, 429]);
  });
});

describe('demo domain', () => {
  it2('exists one time, and its removal deletes the CAs, the keys and the tokens', async () => {
    const both = await Promise.allSettled([1, 2].map(() => caller.spiffe.createDemo({ pkiUrl: 'https://pki.example.com' })));
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(String((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toContain('demo already');
    const [{ name }] = await db.select().from(spiffeTrustDomains).where(eq(spiffeTrustDomains.demo, true));
    expect((await db.select().from(certificateAuthorities)).filter((c) => c.subjectDn.includes('O=demo-'))).toHaveLength(2);
    await expect(caller.spiffe.createDemo({ pkiUrl: 'https://pki.example.com' })).rejects.toThrow(/demo already/);
    const { code } = await caller.spiffe.createCode({ name });
    const res = await redeem(code);
    expect(res.body.subarray(0, 17).toString()).toBe('pki-manager-demo/');
    const { caId, nodeCaId } = await caller.spiffe.get({ name });
    expect(await caller.spiffe.removeDemo({ name })).toEqual({ keysDestroyed: true });
    for (const id of [caId, nodeCaId]) expect(await db.select().from(certificateAuthorities).where(eq(certificateAuthorities.id, id))).toHaveLength(0);
    expect(await db.select().from(integrations).where(eq(integrations.caId, caId))).toHaveLength(0);
    expect(await db.select().from(spiffeTrustDomains).where(eq(spiffeTrustDomains.name, name))).toHaveLength(0);
    await expect(caller.spiffe.removeDemo({ name: DOMAIN })).rejects.toThrow(/not a demo/);
  });
});

describe('scripts', () => {
  const run = (script: string, args: string[]) => {
    const file = join(mkdtempSync(join(tmpdir(), 'pki-sh-')), 'x.sh');
    writeFileSync(file, script, { mode: 0o755 });
    try { return { code: 0, out: execFileSync('sh', [file, ...args], { stdio: 'pipe' }).toString() }; } catch (e) {
      const error = e as { status: number; stderr: Buffer };
      return { code: error.status, out: error.stderr.toString() };
    }
  };
  const demo = demoKit({ trustDomain: 'demo.test', pkiUrl: 'https://pki.example.com', nodeCaPem: 'N', rootPem: 'R', token: 'T' });

  it('run.sh is public, has the same text for all, and starts nothing when the download stops', async () => {
    const res = await fetch(`${base}/run.sh`);
    expect(res.headers.get('content-type')).toContain('text/x-shellscript');
    expect(await res.text()).toBe(INSTALL_SCRIPT);
    const lines = INSTALL_SCRIPT.trimEnd().split('\n');
    expect(lines.at(-1)).toBe('main "$@" </dev/null');
    expect(run(lines.slice(0, -1).join('\n'), ['spire-a', 'https://a', 'c'])).toEqual({ code: 0, out: '' });
  });

  it('run.sh refuses wrong words before it does any work', () => {
    expect(run(INSTALL_SCRIPT, []).out).toContain('use: sh run.sh');
    expect(run(INSTALL_SCRIPT, ['other', 'https://a', 'c']).out).toContain('must be the folder');
    expect(run(INSTALL_SCRIPT, ['spire-a', 'http://pki.example.com', 'c']).out).toContain('https://');
    expect(run(INSTALL_SCRIPT, ['spire-a', 'https://a', 'c', '/no/such/file']).out).toContain('cannot read the CA file');
  });

  it('the demo refuses a port that is not a number, and runs nothing from it', () => {
    const script = demo.find((f) => f.path === 'demo.sh')!.content;
    for (const port of ['1;touch x', '$(id)', '0', '65536', '123456', 'a', '']) {
      const dir = mkdtempSync(join(tmpdir(), 'pki-port-'));
      writeFileSync(join(dir, 'demo.sh'), script);
      const out = (env: Record<string, string>) => { try { return execFileSync('sh', [join(dir, 'demo.sh'), 'nothing'], { stdio: 'pipe', env: { ...process.env, ...env } }).toString(); } catch (e) { return (e as { stderr: Buffer }).stderr.toString(); } };
      expect(out({ DEMO_PORT: port }), port).toContain('1 to 65535');
      expect(existsSync(join(dir, '.env')), port).toBe(false);
      writeFileSync(join(dir, '.env'), `DEMO_PORT=${port}\n`);
      expect(out({}), port).toContain('1 to 65535');
      expect(existsSync(join(dir, 'x')), port).toBe(false);
    }
  });

  it('run.sh sends host.docker.internal to this machine, with the port of the address', () => {
    const call = INSTALL_SCRIPT.slice(INSTALL_SCRIPT.indexOf('call() {'), INSTALL_SCRIPT.indexOf('port_is_free() {'));
    const resolve = (url: string) => execFileSync('sh', ['-c', `curl() { echo "$@"; }\n${call}\nCA=; URL=$1; call x`, 'sh', url]).toString();
    expect(resolve('https://host.docker.internal:8443')).toContain('host.docker.internal:8443:127.0.0.1');
    expect(resolve('https://host.docker.internal:8443/base/1')).toContain('host.docker.internal:8443:127.0.0.1');
    expect(resolve('https://host.docker.internal')).toContain('host.docker.internal:443:127.0.0.1');
    expect(resolve('https://pki.example.com:8443')).not.toContain('--resolve');
  });

  it('the port check sees a program on a different local address', async () => {
    const server = createServer().listen(0, '127.0.0.2');
    await once(server, 'listening');
    const functions = INSTALL_SCRIPT.slice(INSTALL_SCRIPT.indexOf('port_is_free() {'), INSTALL_SCRIPT.indexOf('main() {'));
    const free = (port: number) => execFileSync('sh', ['-c', `${functions}\nnobody_listens $1 && echo free || echo busy`, 'sh', String(port)]).toString().trim();
    const { port } = server.address() as AddressInfo;
    expect(free(port)).toBe('busy');
    server.close();
    await once(server, 'close');
    expect(free(port)).toBe('free');
  });

  it('a server of a different domain on port 8081 stops the script before it uses the code', () => {
    const start = INSTALL_SCRIPT.indexOf('  elif ! nobody_listens 8081'), end = INSTALL_SCRIPT.indexOf('  call -f -o /dev/null');
    const check = (project: string) => execFileSync('sh', ['-c', `die() { echo "STOP $*"; exit 0; }; nobody_listens() { return 1; }
docker() { case "$*" in *"compose.project=spire-corp-example"*) echo id;; esac; }
FOLDER=$1; if false; then :\n${INSTALL_SCRIPT.slice(start, end)}\necho GO`, 'sh', project]).toString().trim();
    expect(check('spire-corp-example')).toBe('GO');
    expect(check('spire-other')).toContain('STOP port 8081');
  });

  it('the demo has no secret except the token file, and no text of the template stays', () => {
    const script = demo.find((f) => f.path === 'demo.sh')!;
    expect(script.mode).toBe(0o755);
    expect(run(script.content, ['nothing']).out).toContain('up | check | remove');
    for (const f of demo) expect(f.content, f.path).not.toMatch(/undefined|\[object|@@/);
    expect(demo.filter((f) => f.content.includes('VAULT_TOKEN=')).map((f) => f.path)).toEqual(['secrets/token.env']);
    expect(demo.find((f) => f.path === 'compose.yaml')!.content.match(/image: .*/g)!.every((l) => l.includes('@sha256:'))).toBe(true);
  });
});
