/**
 * The two routes that the `vault` UpstreamAuthority plugin of SPIRE uses (decision-020):
 * vault_addr = <PKI Manager>/api/v1/external/spire, pki_mount_point = td/<trust domain>.
 * The token is in X-Vault-Token and errors have the Vault form, because SPIRE logs that text.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { db } from '../../db/client.js';
import { auditLog } from '../../db/schema.js';
import { keyStoreErrorResponse } from '../../keystore/errors.js';
import { getAuditActor, integrationActor, setAuditActor } from '../../lib/audit-actor.js';
import { logger } from '../../lib/logger.js';
import { getIntegrationService } from '../../services/integration.service.js';
import { getSpiffeService, SpiffeError, type SpiffeErrorCode } from '../../services/spiffe.service.js';
import { tokenRequestsPerMinute } from '../middleware/request-limits.js';
import { rateLimitOk } from '../middleware/ssh-rate-limit.js';
import { RejectionAuditBudget } from '../rejection-audit-budget.js';

const STATUS: Record<SpiffeErrorCode, number> = { NOT_FOUND: 404, CONFLICT: 409, INVALID: 400, STOPPED: 403, FORBIDDEN: 403, RATE_LIMITED: 429 };
const tags = ['External Issuer'];
const vaultErrors = { type: 'object', properties: { errors: { type: 'array', items: { type: 'string' } } } } as const;
const failures = { 400: vaultErrors, 403: vaultErrors, 404: vaultErrors, 429: vaultErrors, 500: vaultErrors, 503: vaultErrors };
const security = [{ spireToken: [] }];

/** An error before the service. Only a SpiffeError has an audit row of the service. */
const badRequest = (text: string) => Object.assign(new Error(text), { statusCode: 400 });

/** Seconds of a Vault TTL: `604800`, `"604800"`, `"604800s"` or `"168h"`. */
export function ttlSeconds(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const m = /^(\d{1,9})([smh]?)$/.exec(String(value));
  if (!m) throw badRequest('The ttl is not valid');
  return Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600 }[m[2]] ?? 1);
}

export async function spireRoutes(fastify: FastifyInstance) {
  const budget = new RejectionAuditBudget();
  const auditReject = (req: FastifyRequest, statusCode: number, error: string, integrationId = req.integration?.id) => {
    const actor = getAuditActor();
    return db.insert(auditLog).values({
      id: randomUUID(), operation: 'external.reject', entityType: 'integration', entityId: integrationId ?? null, status: 'failure', ipAddress: req.ip,
      actorType: actor?.type, actorId: actor?.id, actorName: actor?.name,
      details: JSON.stringify({ route: req.routeOptions.url, statusCode, code: statusCode === 403 ? 'FORBIDDEN' : 'BAD_REQUEST', error }),
    }).then(() => undefined, (e) => logger.error({ error: e }, 'Failed to write the audit row of a refused SPIRE request'));
  };
  // The plugin sends JSON with no Content-Type. Nothing else than JSON is read here.
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 16_384 }, (_req, body, done) => {
    try { done(null, body ? JSON.parse(body as string) : {}); } catch { done(badRequest('The body is not JSON'), undefined); }
  });
  fastify.setErrorHandler((error: Error & { statusCode?: number }, req, reply) => {
    const keyStore = keyStoreErrorResponse(error);
    const status = error instanceof SpiffeError ? STATUS[error.code] : keyStore?.status ?? (error.statusCode && error.statusCode < 500 ? error.statusCode : 500);
    // The service writes the audit row of every request that reaches it.
    if (req.integration && !(error instanceof SpiffeError) && status < 500) void auditReject(req, status, error.message);
    if (status === 500) logger.error({ error, requestId: req.id }, 'SPIRE upstream request failed');
    const text = status === 500 ? 'internal error in PKI Manager' : keyStore?.message ?? error.message;
    return reply.code(status).send({ errors: [`PKI Manager: ${text}`] });
  });
  fastify.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers['x-vault-token'];
    const integration = await getIntegrationService().verifyToken({ db, ipAddress: req.ip }, typeof header === 'string' ? header : '', 'spire');
    if (!integration || integration.kind !== 'spire') {
      if (budget.allow(req.ip)) {
        const known = await getIntegrationService().identifyToken({ db, ipAddress: req.ip }, typeof header === 'string' ? header : '');
        if (known) setAuditActor(integrationActor(known));
        await auditReject(req, 403, known ? 'The token is revoked or not for a SPIRE server' : 'The token is unknown', known?.id);
      }
      return reply.code(403).send({ errors: ['PKI Manager: the token is unknown, revoked, or not for a SPIRE server'] });
    }
    req.integration = integration;
    setAuditActor(integrationActor(integration));
    if (!rateLimitOk(`integration:${integration.id}`, tokenRequestsPerMinute, 60_000)) {
      return reply.code(429).send({ errors: ['PKI Manager: too many requests for this token'] });
    }
  });

  fastify.get('/v1/auth/token/lookup-self', {
    schema: {
      tags, security, summary: 'Token check of the SPIRE vault plugin', description: 'Vault-compatible. SPIRE calls it before it asks for an intermediate. The token does not expire and is not renewable.',
      response: { 200: { type: 'object', properties: { data: { type: 'object', properties: { id: { type: 'string' }, renewable: { type: 'boolean' }, ttl: { type: 'integer' } } } } }, ...failures },
    },
  }, async (req) => ({ data: { id: String(req.headers['x-vault-token']), renewable: false, ttl: 0 } }));

  fastify.put<{ Params: { domain: string }; Body: { csr: string; ttl?: string | number } }>('/v1/td/:domain/root/sign-intermediate', {
    schema: {
      tags, security, summary: 'Sign the intermediate CA of a SPIRE server',
      description: 'Vault-compatible. Only the public key of the CSR is used. The certificate is CA:TRUE, pathlen:0, with the one URI name spiffe://<domain>, for 7 days at most.',
      params: { type: 'object', required: ['domain'], properties: { domain: { type: 'string', maxLength: 255 } } },
      body: { type: 'object', required: ['csr'], properties: { csr: { type: 'string', maxLength: 12_288 }, ttl: { description: 'Life in the Vault form: 604800, "3600s" or "168h". At most 7 days.' } } },
      response: { 200: { type: 'object', properties: { data: { type: 'object', properties: { certificate: { type: 'string' }, issuing_ca: { type: 'string' }, serial_number: { type: 'string' }, expiration: { type: 'integer' } } } } }, ...failures },
    },
  }, async (req) => {
    const signed = await getSpiffeService().signIntermediate({ db, ipAddress: req.ip }, {
      integrationId: req.integration!.id, caId: req.integration!.caId, domainName: req.params.domain, csr: req.body.csr, ttlSeconds: ttlSeconds(req.body.ttl),
    });
    return { data: { certificate: signed.certificatePem, issuing_ca: signed.issuerPem, serial_number: signed.serialNumber, expiration: Math.floor(signed.notAfter.getTime() / 1000) } };
  });
}
