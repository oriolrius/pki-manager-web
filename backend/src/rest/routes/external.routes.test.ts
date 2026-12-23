/**
 * External issuer /sign wiring tests (TASK-109.22).
 *
 * The KMS and cluster services are mocked so these run without a live KMS: they verify the
 * ROUTE logic — that /sign signs the CSR via kms.signCertificate(preserveCsrKey) using the
 * cluster CA's kmsCertificateId, stores a k8s cert (no private key), returns cert+chain, and
 * is idempotent on requestUid. The real KMS behaviour (CSR-key preservation, extension
 * fidelity) is validated separately by src/kms/spike-csr-certify.ts.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'crypto';
import forge from 'node-forge';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// --- mocks (vi.hoisted so the fns exist when the mock factories run at import time) ---
const { signCertificate, getCertificate, verifyToken, regenerateForCa } = vi.hoisted(() => ({
  signCertificate: vi.fn(),
  getCertificate: vi.fn(),
  verifyToken: vi.fn(),
  regenerateForCa: vi.fn(),
}));
vi.mock('../../kms/service.js', () => ({
  getKMSService: () => ({ signCertificate, getCertificate }),
}));
vi.mock('../../services/integration.service.js', () => ({
  getIntegrationService: () => ({ verifyToken }),
}));
vi.mock('../../services/crl.service.js', () => ({
  getCRLService: () => ({ regenerateForCa }),
}));

import { generateCRL } from '../../crypto/crl.js';
import { registerRequestLimits, tokenRequestsPerMinute } from '../middleware/request-limits.js';
import { resetRateLimits } from '../middleware/ssh-rate-limit.js';
import { externalRoutes } from './external.routes.js';
import { parseTrustProxy } from '../../lib/trust-proxy.js';
import { db } from '../../db/client.js';
import { certificateAuthorities, certificates, auditLog, crls } from '../../db/schema.js';
import { eq, and, desc, inArray } from 'drizzle-orm';

// CA used as the issuer
const caKp = forge.pki.rsa.generateKeyPair({ bits: 2048 });
const caCert = forge.pki.createCertificate();
caCert.publicKey = caKp.publicKey;
caCert.serialNumber = '01';
caCert.validity.notBefore = new Date(Date.now() - 86400e3);
caCert.validity.notAfter = new Date(Date.now() + 3650 * 86400e3);
caCert.setSubject([{ name: 'commonName', value: 'Test K8s CA' }, { shortName: 'O', value: 'Test' }, { shortName: 'C', value: 'US' }]);
caCert.setIssuer(caCert.subject.attributes);
caCert.sign(caKp.privateKey, forge.md.sha256.create());
const caCertPem = forge.pki.certificateToPem(caCert);

// Helper: build a leaf cert PEM (mimics what the KMS would return)
function makeLeafPem(csrPem: string): string {
  let csr: forge.pki.CertificateSigningRequest;
  try {
    csr = forge.pki.certificationRequestFromPem(csrPem);
  } catch {
    // ECDSA CSR: forge cannot read it; the mocked KMS returns a leaf with a stand-in key.
    csr = forge.pki.createCertificationRequest();
    csr.publicKey = caKp.publicKey;
    csr.setSubject([{ name: 'commonName', value: 'ecdsa-leaf' }]);
  }
  const leaf = forge.pki.createCertificate();
  leaf.publicKey = csr.publicKey!;
  leaf.serialNumber = '00' + randomUUID().replace(/-/g, '').slice(0, 30);
  leaf.validity.notBefore = new Date();
  leaf.validity.notAfter = new Date(Date.now() + 90 * 86400e3);
  leaf.setSubject(csr.subject.attributes);
  leaf.setIssuer(caCert.subject.attributes);
  leaf.sign(caKp.privateKey, forge.md.sha256.create());
  return forge.pki.certificateToPem(leaf);
}

// Helper: cert-manager-style CSR (CN + DNS SAN)
function makeCsr(cn = 'svc.default.svc', extensions?: Array<Record<string, unknown>>): string {
  const kp = forge.pki.rsa.generateKeyPair({ bits: 2048 });
  const csr = forge.pki.createCertificationRequest();
  csr.publicKey = kp.publicKey;
  csr.setSubject([{ name: 'commonName', value: cn }]);
  csr.setAttributes([{ name: 'extensionRequest', extensions: extensions ?? [{ name: 'subjectAltName', altNames: [{ type: 2, value: cn }] }, { name: 'extKeyUsage', clientAuth: true }] }]);
  csr.sign(kp.privateKey, forge.md.sha256.create());
  return forge.pki.certificationRequestToPem(csr);
}

// openssl-built CSR for key types forge cannot generate (ECDSA).
function makeOpensslCsr(curve: 'prime256v1' | 'secp384r1', opts: { subj: string; san?: string; ca?: boolean }): string {
  const dir = mkdtempSync(join(tmpdir(), 'csr-'));
  try {
    const cfg = ['[req]', 'distinguished_name=dn', 'prompt=no', 'req_extensions=ext', '[dn]', '[ext]'];
    if (opts.san) cfg.push(`subjectAltName=${opts.san}`);
    if (opts.ca) cfg.push('basicConstraints=CA:TRUE');
    writeFileSync(join(dir, 'c.cnf'), cfg.join('\n') + '\n');
    execFileSync('openssl', ['ecparam', '-name', curve, '-genkey', '-noout', '-out', join(dir, 'k.pem')]);
    execFileSync('openssl', ['req', '-new', '-key', join(dir, 'k.pem'), '-config', join(dir, 'c.cnf'), '-subj', opts.subj, '-out', join(dir, 'r.csr')]);
    return readFileSync(join(dir, 'r.csr'), 'utf8');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The route signs the CSR in a canonical PEM form: compare the content, not the line ends. */
const pemBody = (pem: string) => pem.replace(/\s/g, '');

describe('External /sign wiring (KMS certify)', () => {
  let app: FastifyInstance;
  const caId = randomUUID();
  const clusterId = randomUUID();
  const KMS_LEAF_ID = 'kms-leaf-id';
  const CA_KMS_CERT_ID = 'kms-ca-cert-id';

  beforeAll(async () => {
    await db.insert(certificateAuthorities).values({
      id: caId,
      subjectDn: 'CN=Test K8s CA,O=Test,C=US',
      serialNumber: '01',
      keyAlgorithm: 'RSA-2048',
      notBefore: new Date(Date.now() - 86400e3),
      notAfter: new Date(Date.now() + 3650 * 86400e3),
      kmsKeyId: 'kms-ca-key-id',
      kmsCertificateId: CA_KMS_CERT_ID,
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    app = Fastify();
    await app.register(externalRoutes, { prefix: '/api/v1/external' });
    await app.ready();
  });

  afterAll(async () => {
    await db.delete(certificates).where(eq(certificates.caId, caId));
    await db.delete(certificateAuthorities).where(eq(certificateAuthorities.id, caId));
    await app.close();
  });

  beforeEach(async () => {
    await db.delete(certificates).where(eq(certificates.caId, caId));
    verifyToken.mockReset().mockResolvedValue({ id: clusterId, name: 'c1', caId, kind: 'kubernetes' });
    getCertificate.mockReset().mockImplementation(async (id: string) =>
      id === CA_KMS_CERT_ID ? caCertPem : makeLeafPem(lastCsr));
    signCertificate.mockReset().mockResolvedValue({ certificateId: KMS_LEAF_ID, certificateData: '' });
    regenerateForCa.mockReset().mockImplementation(async () => {
      const revoked = await db.select().from(certificates).where(and(eq(certificates.caId, caId), eq(certificates.status, 'revoked')));
      const [latest] = await db.select().from(crls).where(eq(crls.caId, caId)).orderBy(desc(crls.crlNumber)).limit(1);
      const number = (latest?.crlNumber ?? 0) + 1;
      const now = new Date(); const next = new Date(Date.now() + 86400e3);
      const generated = generateCRL({ issuer: { CN: 'Test K8s CA', O: 'Test', C: 'US' }, crlNumber: number,
        thisUpdate: now, nextUpdate: next, signingKey: forge.pki.privateKeyToPem(caKp.privateKey),
        revokedCertificates: revoked.map(c => ({ serialNumber: c.serialNumber, revocationDate: c.revocationDate! })),
      });
      await db.insert(crls).values({ id: randomUUID(), caId, crlNumber: number, thisUpdate: now, nextUpdate: next, crlPem: generated.pem, revokedCount: revoked.length });
      return true;
    });
  });

  it('limits requests before token verification and counts verified token IDs across IPs', async () => {
    resetRateLimits();
    const limited = Fastify();
    const url = '/api/v1/external/health';
    const headers = { authorization: 'Bearer test-token' };
    vi.stubEnv('API_IP_REQUESTS_PER_MINUTE', '1');
    try {
      await registerRequestLimits(limited);
      await limited.register(externalRoutes, { prefix: '/api/v1/external' });
      expect((await limited.inject({ url, headers })).statusCode).toBe(200);
      const blocked = await limited.inject({ url, headers });
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(verifyToken).toHaveBeenCalledTimes(1);

      for (let i = 1; i < tokenRequestsPerMinute; i++) {
        const response = await limited.inject({ url, headers, remoteAddress: `192.0.2.${i}` });
        expect(response.statusCode).toBe(200);
      }
      const otherIp = await limited.inject({ url, headers, remoteAddress: '198.51.100.1' });
      expect(otherIp.statusCode).toBe(429);
      expect(otherIp.json().error.message).toContain('token');
    } finally {
      resetRateLimits();
      vi.unstubAllEnvs();
      await limited.close();
    }
  });

  let lastCsr = '';
  async function postSign(body: Record<string, unknown>) {
    lastCsr = (body.csrPem as string) ?? lastCsr;
    return app.inject({
      method: 'POST',
      url: '/api/v1/external/sign',
      headers: { authorization: 'Bearer test-token' },
      payload: body,
    });
  }

  it('signs a CSR via the KMS and stores a k8s certificate (no private key)', async () => {
    const csrPem = makeCsr();
    const requestUid = randomUUID();
    const res = await postSign({ csrPem, requestUid, certificateType: 'server', k8sNamespace: 'default', k8sResource: 'svc' });

    expect(res.statusCode, res.body).toBe(200);
    const json = res.json();
    expect(json.idempotent).toBe(false);
    expect(json.certificatePem).toContain('BEGIN CERTIFICATE');
    expect(json.chainPem).toBe(caCertPem);
    expect(json.serialNumber).toBeTruthy();

    // KMS was asked to preserve the CSR key and sign with the CA's KMS cert
    expect(signCertificate).toHaveBeenCalledTimes(1);
    const arg = signCertificate.mock.calls[0][0];
    expect(arg.preserveCsrKey).toBe(true);
    expect(arg.issuerCertificateId).toBe(CA_KMS_CERT_ID);
    expect(pemBody(arg.csr)).toBe(pemBody(csrPem));
    expect(arg.x509Extensions).toContain('CA:FALSE');

    // DB row: k8s source, KMS cert id stored, no leaf key
    const rows = await db.select().from(certificates).where(eq(certificates.requestUid, requestUid));
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceType).toBe('k8s');
    expect(rows[0].kmsCertificateId).toBe(KMS_LEAF_ID);
    expect(rows[0].kmsKeyId).toBeNull();
    expect(rows[0].k8sClusterId).toBe(clusterId);
  });

  it('is idempotent on requestUid (no second KMS sign)', async () => {
    const csrPem = makeCsr();
    const requestUid = randomUUID();
    const first = await postSign({ csrPem, requestUid });
    expect(first.statusCode).toBe(200);

    const second = await postSign({ csrPem, requestUid });
    expect(second.statusCode).toBe(200);
    expect(second.json().idempotent).toBe(true);
    expect(second.json().id).toBe(first.json().id);
    // signed only once
    expect(signCertificate).toHaveBeenCalledTimes(1);
  });

  it('does not return a revoked certificate for an enrollment retry', async () => {
    const csrPem = makeCsr();
    const requestUid = randomUUID();
    const first = await postSign({ csrPem, requestUid });
    expect(first.statusCode).toBe(200);
    await db.update(certificates).set({ status: 'revoked' }).where(eq(certificates.id, first.json().id));
    const retry = await postSign({ csrPem, requestUid });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().error.code).toBe('CERTIFICATE_NOT_ACTIVE');
    expect(signCertificate).toHaveBeenCalledTimes(1);
  });

  it('does not serve the enrollment CA bundle after CA revocation', async () => {
    await db.update(certificateAuthorities).set({ status: 'revoked' }).where(eq(certificateAuthorities.id, caId));
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/external/ca-bundle', headers: { authorization: 'Bearer test-token' } });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('CA_NOT_ACTIVE');
    } finally {
      await db.update(certificateAuthorities).set({ status: 'active' }).where(eq(certificateAuthorities.id, caId));
    }
  });

  it('checks renewal signer ownership and revocation with canonical serial numbers', async () => {
    const result = await postSign({ csrPem: makeCsr(), requestUid: randomUUID() });
    expect(result.statusCode).toBe(200);
    const cert = result.json();
    const serial = cert.serialNumber.replace(/^0+/, '').toUpperCase();
    const check = () => app.inject({ method: 'GET', url: `/api/v1/external/certificate-status/${serial}`, headers: { authorization: 'Bearer test-token' } });
    expect((await check()).json().active).toBe(true);
    await db.update(certificates).set({ integrationId: null }).where(eq(certificates.id, cert.id));
    expect((await check()).json().active).toBe(false);
    await db.update(certificates).set({ integrationId: clusterId, status: 'revoked' }).where(eq(certificates.id, cert.id));
    expect((await check()).json().active).toBe(false);
  });

  it('preserves CA:false requested by MDM clients without duplicating basicConstraints', async () => {
    const kp = forge.pki.rsa.generateKeyPair({ bits: 2048 });
    const csr = forge.pki.createCertificationRequest();
    csr.publicKey = kp.publicKey;
    csr.setSubject([{ name: 'commonName', value: 'mdm-device' }]);
    csr.setAttributes([{ name: 'extensionRequest', extensions: [{ name: 'basicConstraints', cA: false }] }]);
    csr.sign(kp.privateKey, forge.md.sha256.create());
    const res = await postSign({ csrPem: forge.pki.certificationRequestToPem(csr), requestUid: randomUUID() });
    expect(res.statusCode, res.body).toBe(200);
    expect(signCertificate.mock.calls[0][0].x509Extensions).not.toContain('basicConstraints');
  });

  it('rejects CA:true enrollment requests', async () => {
    const kp = forge.pki.rsa.generateKeyPair({ bits: 2048 });
    const csr = forge.pki.createCertificationRequest();
    csr.publicKey = kp.publicKey;
    csr.setSubject([{ name: 'commonName', value: 'invalid-ca' }]);
    csr.setAttributes([{ name: 'extensionRequest', extensions: [{ name: 'basicConstraints', cA: true }] }]);
    csr.sign(kp.privateKey, forge.md.sha256.create());
    const res = await postSign({ csrPem: forge.pki.certificationRequestToPem(csr), requestUid: randomUUID() });
    expect(res.statusCode).toBe(400);
    expect(signCertificate).not.toHaveBeenCalled();
  });

  it.each([['prime256v1'], ['secp384r1']] as const)('signs an ECDSA %s CSR (issue #28)', async (curve) => {
    const csrPem = makeOpensslCsr(curve, { subj: '/CN=ec.example/O=Acme/C=ES', san: 'DNS:ec.example,IP:10.0.0.1' });
    const res = await postSign({ csrPem, requestUid: randomUUID() });
    expect(res.statusCode, res.body).toBe(200);
    expect(pemBody(signCertificate.mock.calls[0][0].csr)).toBe(pemBody(csrPem));
    const [row] = await db.select().from(certificates).where(eq(certificates.caId, caId));
    expect(row.subjectDn).toBe('CN=ec.example,O=Acme,C=ES');
    expect(JSON.parse(row.sanDns!)).toEqual(['ec.example']);
    expect(JSON.parse(row.sanIp!)).toEqual(['10.0.0.1']);
  });

  it('rejects an ECDSA CSR with a tampered signature and CA:true ECDSA CSRs', async () => {
    const good = makeOpensslCsr('prime256v1', { subj: '/CN=ec.example', san: 'DNS:ec.example' });
    const bytes = forge.pem.decode(good)[0].body;
    const tampered = forge.pem.encode({ type: 'CERTIFICATE REQUEST', body: bytes.replace('ec.example', 'ed.example') });
    let res = await postSign({ csrPem: tampered, requestUid: randomUUID() });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_CSR');
    res = await postSign({ csrPem: makeOpensslCsr('secp384r1', { subj: '/CN=ca', ca: true }), requestUid: randomUUID() });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code, res.body).toBe('CSR_PROFILE_REJECTED');
    expect(signCertificate).not.toHaveBeenCalled();
  });

  it('accepts a CSR with an empty subject when it has a SAN (issue #25)', async () => {
    const rsa = makeCsr('', [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'web.example' }] }]);
    let res = await postSign({ csrPem: rsa, requestUid: randomUUID() });
    expect(res.statusCode, res.body).toBe(200);
    const ec = makeOpensslCsr('prime256v1', { subj: '/', san: 'DNS:web2.example' });
    res = await postSign({ csrPem: ec, requestUid: randomUUID() });
    expect(res.statusCode, res.body).toBe(200);
    const rows = await db.select().from(certificates).where(eq(certificates.caId, caId));
    expect(rows.map(r => r.subjectDn)).toEqual(['', '']);
  });

  it('rejects a CSR with neither CN nor SAN', async () => {
    const res = await postSign({ csrPem: makeCsr('', []), requestUid: randomUUID() });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_CSR');
    expect(signCertificate).not.toHaveBeenCalled();
  });

  it('returns 400 when csrPem/requestUid are missing', async () => {
    const res = await postSign({ requestUid: randomUUID() });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('BAD_REQUEST');
  });

  it('returns 409 when the cluster CA is not active', async () => {
    await db.update(certificateAuthorities).set({ status: 'revoked' }).where(eq(certificateAuthorities.id, caId));
    const res = await postSign({ csrPem: makeCsr(), requestUid: randomUUID() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('CA_NOT_ACTIVE');
    await db.update(certificateAuthorities).set({ status: 'active' }).where(eq(certificateAuthorities.id, caId));
  });

  it('embeds the CRL Distribution Point when CRL_DISTRIBUTION_URL is configured (TASK-114)', async () => {
    const saved = process.env.CRL_DISTRIBUTION_URL;
    process.env.CRL_DISTRIBUTION_URL = 'http://crl.test/crl';
    try {
      const res = await postSign({ csrPem: makeCsr(), requestUid: randomUUID() });
      expect(res.statusCode, res.body).toBe(200);
      const arg = signCertificate.mock.calls[0][0];
      expect(arg.x509Extensions).toContain(`crlDistributionPoints=URI:http://crl.test/crl/${caId}.crl`);
    } finally {
      if (saved === undefined) delete process.env.CRL_DISTRIBUTION_URL;
      else process.env.CRL_DISTRIBUTION_URL = saved;
    }
  });

  it('retries CRL publication when revocation persisted before a publication failure', async () => {
    const first = await postSign({ csrPem: makeCsr(), requestUid: randomUUID() });
    expect(first.statusCode).toBe(200);
    const serialNumber = first.json().serialNumber.replace(/^0+/, '').toUpperCase();
    const revoke = () => app.inject({ method: 'POST', url: '/api/v1/external/revoke', headers: { authorization: 'Bearer test-token' }, payload: { serialNumber } });
    regenerateForCa.mockRejectedValueOnce(new Error('temporary publication failure'));
    expect((await revoke()).statusCode).toBe(500);
    const retry = await revoke();
    expect(retry.statusCode).toBe(200);
    expect(retry.json().status).toBe('revoked');
    expect(regenerateForCa).toHaveBeenCalledTimes(2);
    expect((await revoke()).statusCode).toBe(200);
    expect(regenerateForCa).toHaveBeenCalledTimes(2);
  });

  it('regenerates the CA CRL after /revoke (TASK-113)', async () => {
    // Seed a cluster-owned cert to revoke.
    const serialNumber = '00' + randomUUID().replace(/-/g, '').slice(0, 30);
    await db.insert(certificates).values({
      id: randomUUID(),
      caId,
      subjectDn: 'CN=svc.default.svc',
      serialNumber,
      certificateType: 'server',
      notBefore: new Date(),
      notAfter: new Date(Date.now() + 90 * 86400e3),
      kmsCertificateId: 'leaf-cert-id',
      kmsKeyId: null,
      status: 'active',
      sourceType: 'k8s',
      integrationId: clusterId,
      k8sClusterId: clusterId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/external/revoke',
      headers: { authorization: 'Bearer test-token' },
      payload: { serialNumber, reason: 'keyCompromise' },
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().status).toBe('revoked');
    expect(regenerateForCa).toHaveBeenCalledTimes(1);
    expect(regenerateForCa.mock.calls[0][1]).toBe(caId);
  });

  it('records SCEP provenance and generic ownership without a Kubernetes cluster', async () => {
    verifyToken.mockResolvedValue({ id: clusterId, name: 'MDM', caId, kind: 'scep' });
    const res = await postSign({ csrPem: makeCsr('device'), requestUid: 'scep:' + randomUUID(), certificateType: 'client', k8sNamespace: 'ignored', k8sResource: 'ignored' });
    expect(res.statusCode, res.body).toBe(200);
    const [cert] = await db.select().from(certificates).where(eq(certificates.id, res.json().id));
    expect(cert).toMatchObject({ sourceType: 'scep', integrationId: clusterId, k8sClusterId: null, k8sNamespace: null, k8sResource: null });
    expect(signCertificate.mock.calls[0][0].tags).toContain(`integration:${clusterId}`);
    const health = await app.inject({ url: '/api/v1/external/health', headers: { authorization: 'Bearer test-token' } });
    expect(health.json().integration).toMatchObject({ id: clusterId, kind: 'scep' });
    expect(health.json().cluster.id).toBe(clusterId); // legacy probe compatibility
  });

  it('scopes retries, renewal checks and revocation to the integration even for the same CA', async () => {
    const requestUid = randomUUID();
    const first = await postSign({ csrPem: makeCsr(), requestUid });
    expect(first.statusCode).toBe(200);
    const otherId = randomUUID();
    verifyToken.mockResolvedValue({ id: otherId, name: 'Other service', caId, kind: 'generic' });
    const status = await app.inject({ url: `/api/v1/external/certificate-status/${first.json().serialNumber}`, headers: { authorization: 'Bearer test-token' } });
    expect(status.statusCode).toBe(200);
    expect(status.json().active).toBe(false);
    const revoke = await app.inject({ method: 'POST', url: '/api/v1/external/revoke', headers: { authorization: 'Bearer test-token' }, payload: { serialNumber: first.json().serialNumber } });
    expect(revoke.statusCode).toBe(403);
    const second = await postSign({ csrPem: makeCsr('other'), requestUid });
    expect(second.statusCode).toBe(200);
    expect(second.json().id).not.toBe(first.json().id);
    expect(signCertificate).toHaveBeenCalledTimes(2);
    const [cert] = await db.select().from(certificates).where(eq(certificates.id, second.json().id));
    expect(cert).toMatchObject({ sourceType: 'integration', integrationId: otherId, k8sClusterId: null });
    const retry = await postSign({ csrPem: lastCsr, requestUid });
    expect(retry.json().id).toBe(second.json().id);
    expect(signCertificate).toHaveBeenCalledTimes(2);
  });
  it.each(['2.5.29.31', '1.3.6.1.5.5.7.1.1', '2.5.29.30', '1.2.3.4'])('rejects unauthorized CSR extension %s before KMS issuance', async (id) => {
    const csrPem = makeCsr('unsafe', [{ id, value: forge.asn1.toDer(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [])).getBytes() }]);
    const res = await postSign({ csrPem, requestUid: randomUUID() });
    expect(res.statusCode).toBe(400);
    expect(signCertificate).not.toHaveBeenCalled();
  });
  it.each(['keyCertSign', 'cRLSign'])('rejects %s key usage', async (usage) => {
    const res = await postSign({ csrPem: makeCsr('unsafe', [{ name: 'keyUsage', [usage]: true }]), requestUid: randomUUID() });
    expect(res.statusCode).toBe(400);
    expect(signCertificate).not.toHaveBeenCalled();
  });
  it('enforces SCEP clientAuth and max validity in the backend', async () => {
    verifyToken.mockResolvedValue({ id: clusterId, name: 'SCEP', caId, kind: 'scep' });
    expect((await postSign({ csrPem: makeCsr('device', []), requestUid: randomUUID() })).statusCode).toBe(400);
    expect((await postSign({ csrPem: makeCsr('device', [{ name: 'extKeyUsage', serverAuth: true }]), requestUid: randomUUID() })).statusCode).toBe(400);
    expect((await postSign({ csrPem: makeCsr(), requestUid: randomUUID(), durationDays: 91 })).statusCode).toBe(400);
    expect(signCertificate).not.toHaveBeenCalled();
    expect((await postSign({ csrPem: makeCsr(), requestUid: randomUUID(), durationDays: 90 })).statusCode).toBe(200);
  });
  it('audits invalid tokens without storing the token', async () => {
    verifyToken.mockResolvedValue(null);
    const token = 'pkimg_do-not-log-this-secret';
    expect((await app.inject({ url: '/api/v1/external/health', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    const rows = await db.select().from(auditLog).where(eq(auditLog.operation, 'external.reject'));
    expect(rows.some(row => JSON.parse(row.details ?? '{}').statusCode === 401)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(token);
  });
  it('audits rejections with the client IP forwarded by a trusted proxy, not a forged one', async () => {
    verifyToken.mockResolvedValue(null);
    const proxied = Fastify({ trustProxy: parseTrustProxy('10.222.35.0/24') });
    await proxied.register(externalRoutes, { prefix: '/api/v1/external' });
    await proxied.ready();
    try {
      const reject = (remoteAddress: string, forwardedFor: string) => proxied.inject({
        url: '/api/v1/external/health', remoteAddress,
        headers: { authorization: 'Bearer pkimg_invalid', 'x-forwarded-for': forwardedFor },
      });
      expect((await reject('10.222.35.12', '203.0.113.71')).statusCode).toBe(401);
      expect((await reject('198.51.100.72', '203.0.113.73')).statusCode).toBe(401);
      const ips = (await db.select().from(auditLog).where(eq(auditLog.operation, 'external.reject'))).map(row => row.ipAddress);
      expect(ips).toContain('203.0.113.71');
      expect(ips).toContain('198.51.100.72');
      expect(ips).not.toContain('203.0.113.73');
    } finally {
      await proxied.close();
      // Keep the shared test DB as the other audit-count tests expect it.
      await db.delete(auditLog).where(inArray(auditLog.ipAddress, ['203.0.113.71', '198.51.100.72', '203.0.113.73']));
    }
  });
  it('rechecks CA state before serving an idempotent retry', async () => {
    const csrPem = makeCsr(); const requestUid = randomUUID();
    expect((await postSign({ csrPem, requestUid })).statusCode).toBe(200);
    await db.update(certificateAuthorities).set({ status: 'revoked' }).where(eq(certificateAuthorities.id, caId));
    try { expect((await postSign({ csrPem, requestUid })).statusCode).toBe(409); }
    finally { await db.update(certificateAuthorities).set({ status: 'active' }).where(eq(certificateAuthorities.id, caId)); }
  });

  it('limits anonymous audit rows and records distinct profile/parse error codes', async () => {
    verifyToken.mockResolvedValue(null);
    const ip = '203.0.113.115';
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      for (let i = 0; i < 10; i++) expect((await app.inject({ method: 'GET', url: '/api/v1/external/health', remoteAddress: ip })).statusCode).toBe(401);
    } finally {
      now.mockRestore();
    }
    const anonymous = await db.select().from(auditLog).where(eq(auditLog.ipAddress, ip));
    expect(anonymous.filter(row => row.operation === 'external.reject' && JSON.parse(row.details ?? '{}').statusCode === 401)).toHaveLength(1);
    verifyToken.mockResolvedValue({ id: clusterId, name: 'SCEP', caId, kind: 'scep' });
    await postSign({ csrPem: 'broken CSR', requestUid: randomUUID() });
    await postSign({ csrPem: makeCsr('unsafe', [{ name: 'basicConstraints', cA: true }]), requestUid: randomUUID() });
    const rows = await db.select().from(auditLog).where(eq(auditLog.operation, 'external.reject'));
    const codes = rows.map(row => JSON.parse(row.details ?? '{}').code);
    expect(codes).toContain('INVALID_CSR'); expect(codes).toContain('CSR_PROFILE_REJECTED');
  });

});
