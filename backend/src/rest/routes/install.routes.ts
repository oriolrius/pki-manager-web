/**
 * The two public routes of the install command (decision-020). There is no login: the one-time
 * code is the credential. The script itself has no secret.
 */
import type { FastifyInstance } from 'fastify';
import { db } from '../../db/client.js';
import { keyStoreErrorResponse } from '../../keystore/errors.js';
import { logger } from '../../lib/logger.js';
import { INSTALL_SCRIPT } from '../../services/install-script.js';
import { getSpiffeService, SpiffeError } from '../../services/spiffe.service.js';
import { rateLimitOk } from '../middleware/ssh-rate-limit.js';

const text = { type: 'string' } as const;

export async function installRoutes(fastify: FastifyInstance) {
  fastify.setErrorHandler((error: Error & { statusCode?: number }, req, reply) => {
    const keyStore = keyStoreErrorResponse(error);
    const status = error instanceof SpiffeError ? (error.code === 'CONFLICT' ? 409 : 400) : keyStore?.status ?? (error.statusCode && error.statusCode < 500 ? error.statusCode : 500);
    if (status === 500) logger.error({ error, requestId: req.id }, 'Install request failed');
    return reply.code(status).type('text/plain; charset=utf-8').send(`${status === 500 ? 'internal error in PKI Manager' : keyStore?.message ?? error.message}\n`);
  });

  fastify.get('/run.sh', {
    schema: { tags: ['Install'], summary: 'Install script', description: 'The script of the install command of Workload Identity. It is public and has no secret.', produces: ['text/x-shellscript'], response: { 200: text } },
  }, async (_req, reply) => reply.type('text/x-shellscript; charset=utf-8').header('cache-control', 'no-store').send(INSTALL_SCRIPT));

  fastify.post<{ Body: string }>('/redeem', {
    bodyLimit: 256,
    schema: {
      tags: ['Install'], summary: 'Use an install code', consumes: ['text/plain'],
      description: 'The body is the code, as text. A code works once, for 30 minutes. The answer is a tar archive with the files of the identity server or the demo, and it contains a new token.',
      body: text, response: { 200: { type: 'string', format: 'binary' }, 400: text, 409: text, 429: text, 503: text },
    },
  }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!rateLimitOk(`install:${req.ip}`, 10, 60_000)) return reply.code(429).type('text/plain; charset=utf-8').send('too many requests: wait one minute\n');
    const { archive } = await getSpiffeService().redeemCode({ db, ipAddress: req.ip }, typeof req.body === 'string' ? req.body.trim() : '');
    return reply.type('application/x-tar').send(archive);
  });
}
