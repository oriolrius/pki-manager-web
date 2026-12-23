/**
 * The CSR policy of POST /api/v1/external/sign, over HTTP and with a live key store: what the
 * route checks and what the builder signs must be the same. Skipped when OPENBAO_ADDR is unset.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { randomUUID, X509Certificate } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { auditLog, certificates } from '../../db/schema.js';
import { getIntegrationService, type IntegrationKind } from '../../services/integration.service.js';
import { appRouter } from '../../trpc/router.js';
import { createContext } from '../../trpc/context.js';
import { isKmsAvailable } from '../../test/kms-helper.js';
import {
  MICROSOFT_EXTENSION_REQUEST, PKCS9_EXTENSION_REQUEST, basicConstraints, caKeyUsage, generalName, rawCsr, san,
} from '../../test/raw-csr.js';
import { externalRoutes } from './external.routes.js';

const SPIFFE = 'spiffe://policy.test/ns/admin/sa/root';
const dns = san(generalName(2, 'app.policy.test'));
const p9 = (...extensions: ReturnType<typeof san>[]) => ({ oid: PKCS9_EXTENSION_REQUEST, extensions });
const ms = (...extensions: ReturnType<typeof san>[]) => ({ oid: MICROSOFT_EXTENSION_REQUEST, extensions });

let live = false;
let base = '';
let app: FastifyInstance;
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
  const caller = appRouter.createCaller(await createContext({ req: {} as FastifyRequest, res: {} as FastifyReply }));
  const ca = await caller.ca.create({
    subject: { commonName: `sign-policy-${Date.now()}`, organization: 'Example Corp', country: 'ES' }, keyAlgorithm: 'RSA-2048', validityYears: 2,
  } as never) as { id: string };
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
  ];
  it.each(refused)('refuses %s', async (_name, make) => {
    if (!live) return;
    const res = await signOverHttp(make());
    expect(res.status, `signed: ${res.san}`).toBe(400);
  });

  it.each(['kubernetes', 'generic', 'scep'] as const)('refuses a SPIFFE ID for a %s token', async (kind) => {
    if (!live) return;
    const eku = { oid: '2.5.29.37', critical: false, value: Buffer.from('300a06082b06010505070302', 'hex') };
    const res = await signOverHttp(rawCsr('a', [p9(san(generalName(2, 'a.policy.test'), generalName(6, SPIFFE)), eku)]), kind);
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
});
