import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { router, adminProcedure, protectedProcedure, spiffeAdminProcedure, spiffeChangesAllowed } from '../init.js';
import { canReadAudit } from '../../services/audit.service.js';
import type { Context } from '../context.js';
import { ACTIVITY_KINDS, getSpiffeService, SpiffeError, type SpiffeErrorCode } from '../../services/spiffe.service.js';

const CODE: Record<SpiffeErrorCode, TRPCError['code']> = {
  NOT_FOUND: 'NOT_FOUND', CONFLICT: 'CONFLICT', INVALID: 'BAD_REQUEST', STOPPED: 'CONFLICT', FORBIDDEN: 'FORBIDDEN', RATE_LIMITED: 'TOO_MANY_REQUESTS',
};
const run = async <T>(fn: () => Promise<T>): Promise<T> => {
  try { return await fn(); } catch (e) {
    if (e instanceof SpiffeError) throw new TRPCError({ code: CODE[e.code], message: e.message });
    throw e;
  }
};
const svc = (ctx: Context) => ({ db: ctx.db, ipAddress: ctx.req.ip });
const sub = (ctx: unknown) => (ctx as { user?: { sub?: string } }).user?.sub;
const name = z.string().min(1).max(255);
const address = z.object({ pkiUrl: z.string().min(1).max(512), pkiTlsCaPem: z.string().max(32_768).optional() });

/** SPIFFE trust domains (decision-020). */
export const spiffeRouter = router({
  /** Whether this installation permits changes (OIDC, or ALLOW_UNAUTHENTICATED_SPIFFE=true). */
  policy: protectedProcedure.query(() => ({ changesAllowed: spiffeChangesAllowed() })),
  list: protectedProcedure.query(({ ctx }) => getSpiffeService().list(svc(ctx))),
  get: protectedProcedure.input(z.object({ name })).query(({ ctx, input }) => run(async () => {
    const domain = await getSpiffeService().get(svc(ctx), input.name);
    // The activity comes from the audit log.
    return canReadAudit(ctx.user) ? domain : { ...domain, activity: [] };
  })),
  activity: adminProcedure.input(z.object({ name, kind: z.enum(ACTIVITY_KINDS).optional(), failures: z.boolean().optional(), limit: z.number().int().min(1).max(200).default(20) }))
    .query(({ ctx, input }) => run(() => getSpiffeService().activity(svc(ctx), input))),
  create: spiffeAdminProcedure
    .input(address.extend({ name, serverAddress: z.string().min(1).max(253) }))
    .mutation(({ ctx, input }) => run(() => getSpiffeService().create(svc(ctx), { ...input, createdBy: sub(ctx) }))),
  /** A new token with its files; `archive` is the tar file in Base64. */
  renewKit: spiffeAdminProcedure.input(z.object({ name })).mutation(({ ctx, input }) => run(async () => {
    const kit = await getSpiffeService().renewKit(svc(ctx), input.name, sub(ctx));
    return { ...kit, archive: kit.archive.toString('base64') };
  })),
  createCode: spiffeAdminProcedure.input(z.object({ name })).mutation(({ ctx, input }) => run(() => getSpiffeService().createCode(svc(ctx), input.name, sub(ctx)))),
  createDemo: spiffeAdminProcedure.input(address).mutation(({ ctx, input }) => run(() => getSpiffeService().createDemo(svc(ctx), { ...input, createdBy: sub(ctx) }))),
  removeDemo: spiffeAdminProcedure.input(z.object({ name })).mutation(({ ctx, input }) => run(() => getSpiffeService().removeDemo(svc(ctx), input.name))),
  revokeToken: spiffeAdminProcedure.input(z.object({ name, tokenId: z.string().uuid() }))
    .mutation(({ ctx, input }) => run(() => getSpiffeService().revokeToken(svc(ctx), input.name, input.tokenId))),
  setStatus: spiffeAdminProcedure.input(z.object({ name, status: z.enum(['active', 'stopped', 'archived']) }))
    .mutation(({ ctx, input }) => run(() => getSpiffeService().setStatus(svc(ctx), input.name, input.status))),
});
