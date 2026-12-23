/** Only the admin role reads the audit log, through REST and tRPC, when OIDC is on. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { registerRestApi } from '../index.js';
import { appRouter } from '../../trpc/router.js';
import { getSpiffeService } from '../../services/spiffe.service.js';
import { createContext } from '../../trpc/context.js';

const oidc = vi.hoisted(() => ({ enabled: true }));
vi.mock('../../lib/oidc.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../../lib/oidc.js')>(), isOIDCEnabled: () => oidc.enabled }));
// The bearer token is the role of the caller.
vi.mock('../../lib/jwt.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/jwt.js')>(),
  validateAuthHeader: async (header: string | undefined) => {
    const role = header?.replace('Bearer ', '') ?? '';
    return { sub: `sub-${role}`, preferredUsername: role, roles: [role] };
  },
}));

describe('Access to the audit log', () => {
  let server: FastifyInstance;
  beforeAll(async () => { server = Fastify({ logger: false }); await registerRestApi(server); await server.ready(); });
  beforeEach(() => { oidc.enabled = true; });
  afterAll(() => server.close());

  const headers = (role?: string) => (role ? { authorization: `Bearer ${role}` } : {});
  const audit = async (role?: string) => (await server.inject({ method: 'GET', url: '/api/v1/audit', headers: headers(role) })).statusCode;
  const report = async (reportType: string, role?: string) => (await server.inject({ method: 'POST', url: '/api/v1/reports', headers: headers(role), payload: { reportType } })).statusCode;
  const caller = async (role: string) => appRouter.createCaller(await createContext({ req: { ip: '127.0.0.1', headers: headers(role) } as unknown as FastifyRequest, res: {} as FastifyReply }));

  it('REST: refuses a user and permits an admin', async () => {
    expect([await audit('user'), await audit('admin')]).toEqual([403, 200]);
    expect([await report('ca_operations', 'user'), await report('ca_operations', 'admin')]).toEqual([403, 200]);
    expect(await report('certificate_inventory', 'user')).toBe(200);
  });

  it('tRPC: refuses a user and permits an admin', async () => {
    const [user, admin] = [await caller('user'), await caller('admin')];
    await expect(user.audit.list({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(user.audit.generateReport({ reportType: 'ca_operations', format: 'csv' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await admin.audit.list({})).items).toBeInstanceOf(Array);
    expect((await user.audit.generateReport({ reportType: 'revocation', format: 'csv' })).format).toBe('csv');
  });

  it('SPIFFE: gives the activity of a domain only to an admin', async () => {
    const domain = { name: 'corp.example', activity: [{ id: 'a' }] };
    vi.spyOn(getSpiffeService(), 'get').mockResolvedValue(domain as never);
    vi.spyOn(getSpiffeService(), 'activity').mockResolvedValue({ hasMore: false, items: [] });
    const [user, admin] = [await caller('user'), await caller('admin')];
    await expect(user.spiffe.activity({ name: 'corp.example' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await admin.spiffe.activity({ name: 'corp.example' })).toMatchObject({ items: [] });
    expect(await user.spiffe.get({ name: 'corp.example' })).toEqual({ name: 'corp.example', activity: [] });
    expect(await admin.spiffe.get({ name: 'corp.example' })).toEqual(domain);
  });

  it('has no roles without OIDC', async () => {
    oidc.enabled = false;
    expect(await audit()).toBe(200);
  });
});
