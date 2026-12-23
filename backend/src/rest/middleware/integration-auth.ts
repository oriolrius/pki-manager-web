import { tokenRequestsPerMinute } from './request-limits.js';
import { rateLimitOk } from './ssh-rate-limit.js';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { db } from '../../db/client.js';
import { setAuditActor, integrationActor } from '../../lib/audit-actor.js';
import { getIntegrationService, type IntegrationKind } from '../../services/integration.service.js';

declare module 'fastify' {
  interface FastifyRequest {
    externalAudited?: boolean;
    externalErrorCode?: string;
    integration?: { id: string; name: string; caId: string; kind: IntegrationKind };
  }
}

/**
 * preHandler verifying Authorization: Bearer <token> against integrations table.
 * Constant-time hash comparison done inside IntegrationService.verifyToken.
 * Updates last_seen on success.
 */
export async function integrationAuthPreHandler(
  req: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    reply.code(401).send({
      error: { code: 'UNAUTHORIZED', message: 'Missing or invalid Authorization header' },
    });
    return;
  }
  const token = auth.slice('Bearer '.length).trim();
  const svc = getIntegrationService();
  const integration = await svc.verifyToken({ db, ipAddress: req.ip }, token);
  if (!integration) {
    reply.code(401).send({
      error: { code: 'UNAUTHORIZED', message: 'Invalid or revoked service token' },
    });
    return;
  }
  // A SPIRE token works only on the upstream routes of its trust domain (spire.routes.ts).
  if (integration.kind === 'spire') {
    reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'This token is for a SPIRE server only' } });
    return;
  }
  req.integration = integration;
  setAuditActor(integrationActor(integration));
  if (!rateLimitOk(`integration:${integration.id}`, tokenRequestsPerMinute, 60_000)) {
    reply.header('Retry-After', '60').code(429).send({
      error: { code: 'RATE_LIMITED', message: 'Too many requests for this token' },
    });
  }
}
