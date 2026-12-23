/**
 * The CSR policy of POST /api/v1/external/sign, over HTTP and with a live key store: what the
 * route checks and what the builder signs must be the same. Skipped when OPENBAO_ADDR is unset.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { execFileSync } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { auditLog, certificates } from '../../db/schema.js';
import { getIntegrationService, type IntegrationKind } from '../../services/integration.service.js';
import { appRouter } from '../../trpc/router.js';
import { createContext } from '../../trpc/context.js';
import { isKmsAvailable } from '../../test/kms-helper.js';
import {
  MICROSOFT_EXTENSION_REQUEST, PKCS9_EXTENSION_REQUEST, basicConstraints, caKeyUsage, generalName, otherName, rawCsr, san, subject,
} from '../../test/raw-csr.js';
import { TAG, octetString, oid, seq, set, tlv } from '../../crypto/der.js';
import { encodeExtension } from '../../crypto/x509-extensions.js';
import { externalRoutes } from './external.routes.js';

const SPIFFE = 'spiffe://policy.test/ns/admin/sa/root';
const CN = '2.5.4.3';
const eku = (hex: string) => ({ oid: '2.5.29.37', critical: false, value: Buffer.from(hex, 'hex') });
const CLIENT_AUTH = '300a06082b06010505070302';
const dns = san(generalName(2, 'app.policy.test'));
/** The same OID with a 0x80 byte before its last group: a wrong encoding that some readers accept. */
const longOid = (dotted: string) => { const v = oid(dotted).subarray(2); return tlv(TAG.OID, v.subarray(0, -1), Buffer.from([0x80]), v.subarray(-1)); };
const p9 = (...extensions: ReturnType<typeof san>[]) => ({ oid: PKCS9_EXTENSION_REQUEST, extensions });
const ms = (...extensions: ReturnType<typeof san>[]) => ({ oid: MICROSOFT_EXTENSION_REQUEST, extensions });

let live = false;
let base = '';
let app: FastifyInstance;
let caller: ReturnType<typeof appRouter.createCaller>;
let caPem = '';
const tokens = {} as Record<IntegrationKind, string>;

async function signOverHttp(csrPem: string, kind: IntegrationKind = 'kubernetes') {
  const res = await fetch(`${base}/api/v1/external/sign`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens[kind]}`, 'content-type': 'application/json' },
    body: JSON.stringify({ csrPem, requestUid: randomUUID(), durationDays: 1 }),
  });
  const body = await res.json() as { id?: string; certificatePem?: string; error?: { code: string; message: string } };
  return { status: res.status, body, san: body.certificatePem ? new X509Certificate(body.certificatePem).subjectAltName : undefined };
}

beforeAll(async () => {
  live = await isKmsAvailable();
  if (!live) return;
  caller = appRouter.createCaller(await createContext({ req: {} as FastifyRequest, res: {} as FastifyReply }));
  const ca = await caller.ca.create({
    subject: { commonName: `sign-policy-${Date.now()}`, organization: 'Example Corp', country: 'ES' }, keyAlgorithm: 'RSA-2048', validityYears: 2,
  } as never) as { id: string };
  caPem = (await caller.ca.getById({ id: ca.id })).certificatePem;
  for (const kind of ['kubernetes', 'generic', 'scep'] as const) {
    tokens[kind] = (await getIntegrationService().register({ db } as never, { name: `policy-${kind}-${randomUUID()}`, caId: ca.id, kind })).token;
  }
  app = Fastify();
  await app.register(externalRoutes, { prefix: '/api/v1/external' });
  base = await app.listen({ port: 0, host: '127.0.0.1' });
}, 120_000);
afterAll(async () => { await app?.close(); });

describe('CSR policy over HTTP with the live key store', () => {
  const benign = () => rawCsr('benign.policy.test', [p9(dns)]);
  const refused: Array<[string, () => string]> = [
    ['a SPIFFE ID next to a DNS name', () => rawCsr('a', [p9(san(generalName(2, 'a.policy.test'), generalName(6, SPIFFE)))])],
    ['a SPIFFE ID with an upper-case scheme', () => rawCsr('a', [p9(san(generalName(6, SPIFFE.replace('spiffe', 'SPIFFE'))))])],
    ['a SPIFFE ID in a second extension request', () => rawCsr('a', [p9(), p9(san(generalName(6, SPIFFE)))])],
    ['a SPIFFE ID in the Microsoft attribute', () => rawCsr('a', [ms(san(generalName(6, SPIFFE)))])],
    ['CA key usage in a second extension request', () => rawCsr('a', [p9(dns), p9(caKeyUsage)])],
    ['CA key usage in the Microsoft attribute', () => rawCsr('a', [p9(dns), ms(caKeyUsage)])],
    ['an unknown extension in the Microsoft attribute', () => rawCsr('a', [p9(dns), ms({ oid: '1.3.6.1.4.1.311.25.2', critical: false, value: Buffer.from([5, 0]) })])],
    ['a second PEM block that differs from the first', () => benign().replaceAll('CERTIFICATE REQUEST', 'X CERTIFICATE REQUEST') + rawCsr('a', [p9(san(generalName(6, SPIFFE)), caKeyUsage)])],
    ['CA:TRUE with a non-canonical boolean in a second PEM block', () => rawCsr('b', [p9(dns, basicConstraints(Buffer.from([0x30, 0])))]).replaceAll('CERTIFICATE REQUEST', 'X CERTIFICATE REQUEST') + rawCsr('a', [p9(dns, basicConstraints(Buffer.from([0x30, 3, 1, 1, 1])), caKeyUsage)])],
    ['CA:TRUE with a non-canonical boolean', () => rawCsr('a', [p9(dns, basicConstraints(Buffer.from([0x30, 3, 1, 1, 1])))])],
    ['CA:TRUE with a non-canonical boolean in the Microsoft attribute', () => rawCsr('a', [p9(dns), ms(basicConstraints(Buffer.from([0x30, 3, 1, 1, 1])))])],
    ['a path length without CA:TRUE in the Microsoft attribute', () => rawCsr('a', [p9(dns), ms(basicConstraints(Buffer.from([0x30, 3, 2, 1, 0])))])],
    ['two CN values', () => rawCsr(subject([CN, 'benign'], [CN, 'admin']), [p9(dns)])],
    ['a subject value that is not text', () => rawCsr(subject([CN, Buffer.from('300302012a', 'hex')]), [p9(dns)])],
    ['a control character in the subject', () => rawCsr(subject([CN, 'a\nO=x']), [p9(dns)])],
    ['a SPIFFE ID as a DNS name', () => rawCsr('a', [p9(san(generalName(2, SPIFFE)))])],
    ['a SPIFFE ID as the CN', () => rawCsr(SPIFFE, [p9(dns)])],
    ['a DNS name that looks like a list of names', () => rawCsr('a', [p9(san(generalName(2, 'a, URI:x')))])],
    ['a directoryName', () => rawCsr('a', [p9(san(tlv(0xa4, subject([CN, 'admin']))))])],
    ['the OCSP signing key usage', () => rawCsr('a', [p9(dns, eku('300a06082b06010505070309'))])],
    ['a key usage with 9 unused bits', () => rawCsr('a', [p9(dns, { oid: '2.5.29.15', critical: true, value: Buffer.from('03020980', 'hex') })])],
    ['an extension request with no value next to a second one', () => rawCsr('a', [seq(oid(PKCS9_EXTENSION_REQUEST), set()), p9(dns)])],
    ['an extension request with two values', () => rawCsr('a', [seq(oid(PKCS9_EXTENSION_REQUEST), set(seq(encodeExtension(eku(CLIENT_AUTH))), seq(encodeExtension(dns))))])],
    ['an attribute OID with a leading zero group', () => rawCsr('a', [seq(longOid(PKCS9_EXTENSION_REQUEST), set(seq(encodeExtension(dns))))])],
    ['an extension OID with a leading zero group', () => rawCsr('a', [seq(oid(PKCS9_EXTENSION_REQUEST), set(seq(seq(longOid('2.5.29.17'), octetString(dns.value)))))])],
    ['a key usage OID with a leading zero group', () => rawCsr('a', [p9(dns, eku('300b0609802b06010505070302'))])],
  ];
  it.each(refused)('refuses %s', async (_name, make) => {
    if (!live) return;
    const res = await signOverHttp(make());
    expect(res.status, `signed: ${res.san}`).toBe(400);
  });

  it.each(['kubernetes', 'generic', 'scep'] as const)('refuses a SPIFFE ID for a %s token', async (kind) => {
    if (!live) return;
    const res = await signOverHttp(rawCsr('a', [p9(san(generalName(2, 'a.policy.test'), generalName(6, SPIFFE)), eku(CLIENT_AUTH))]), kind);
    expect(res.status, `signed: ${res.san}`).toBe(400);
    expect(res.body.error?.code).toBe('CSR_PROFILE_REJECTED');
  });

  it('signs and records other URI names', async () => {
    if (!live) return;
    const res = await signOverHttp(rawCsr(undefined, [p9(san(generalName(6, 'https://app.policy.test/id')))]));
    expect(res.status, JSON.stringify(res.body.error)).toBe(200);
    expect(res.san).toBe('URI:https://app.policy.test/id');
    const [row] = await db.select().from(certificates).where(eq(certificates.id, res.body.id!));
    expect(JSON.parse(row.sanUri!)).toEqual(['https://app.policy.test/id']);
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.entityId, res.body.id!), eq(auditLog.operation, 'external.sign')));
    expect(JSON.parse(audit.details!).sanUri).toEqual(['https://app.policy.test/id']);
  });

  it('signs a CSR whose only extension request is the Microsoft attribute, and records its names', async () => {
    if (!live) return;
    const res = await signOverHttp(rawCsr(undefined, [ms(dns)]));
    expect(res.status, JSON.stringify(res.body.error)).toBe(200);
    const [row] = await db.select().from(certificates).where(eq(certificates.id, res.body.id!));
    expect(JSON.parse(row.sanDns!)).toEqual(['app.policy.test']);
  });

  it('refuses a SCEP request that the gateway reads in a different way', async () => {
    if (!live) return;
    for (const attributes of [[p9(eku(CLIENT_AUTH)), ms(dns)], [p9(eku(CLIENT_AUTH)), p9(dns)], [ms(eku(CLIENT_AUTH))]]) {
      expect((await signOverHttp(rawCsr('a', attributes), 'scep')).body.error?.code).toBe('CSR_PROFILE_REJECTED');
    }
    expect((await signOverHttp(rawCsr('a', [p9(eku(CLIENT_AUTH), dns)]), 'scep')).status).toBe(200);
  });

  it('signs a CSR whose only identity is an otherName', async () => {
    if (!live) return;
    const res = await signOverHttp(rawCsr(subject(), [p9(san(otherName('1.3.6.1.4.1.311.20.2.3', 'only@corp.test')))]));
    expect(res.status, JSON.stringify(res.body.error)).toBe(200);
    // The CSR has a SAN that is not critical. A strict client refuses that with an empty subject.
    const dir = mkdtempSync(join(tmpdir(), 'pki-strict-'));
    writeFileSync(join(dir, 'ca.pem'), caPem);
    writeFileSync(join(dir, 'leaf.pem'), res.body.certificatePem!);
    expect(execFileSync('openssl', ['verify', '-x509_strict', '-CAfile', join(dir, 'ca.pem'), join(dir, 'leaf.pem')]).toString()).toContain('OK');
    const list = await caller.certificate.list({ limit: 100 });
    expect(list.items.find((c) => c.id === res.body.id)).toMatchObject({ sanDns: null, sanOther: ['UPN:only@corp.test'] });
  });

  it('records the whole subject and the otherName values that it signs', async () => {
    if (!live) return;
    const name = subject([CN, 'José, dev'], ['2.5.4.10', 'dev'], ['2.5.4.10', 'system:masters'], ['0.9.2342.19200300.100.1.1', 'root'], ['1.2.3.4', 'x']);
    const res = await signOverHttp(rawCsr(name, [p9(san(otherName('1.3.6.1.4.1.311.20.2.3', 'admin@corp.test')))]));
    expect(res.status, JSON.stringify(res.body.error)).toBe(200);
    const [row] = await db.select().from(certificates).where(eq(certificates.id, res.body.id!));
    expect(row.subjectDn).toBe('CN=José\\, dev,O=dev,O=system:masters,UID=root,1.2.3.4=x');
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.entityId, res.body.id!), eq(auditLog.operation, 'external.sign')));
    expect(JSON.parse(audit.details!)).toMatchObject({ subjectDn: row.subjectDn, sanOther: ['UPN:admin@corp.test'] });
    const caller = appRouter.createCaller(await createContext({ req: {} as FastifyRequest, res: {} as FastifyReply }));
    expect((await caller.certificate.getById({ id: res.body.id! })).sanOther).toEqual(['UPN:admin@corp.test']);
  });
});
