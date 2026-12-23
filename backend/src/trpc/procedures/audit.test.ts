import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '../../db/client.js';
import { auditLog, sshHosts } from '../../db/schema.js';
import { appRouter } from '../router.js';
import { createContext } from '../context.js';
import { createAuditLog } from '../../lib/audit.js';
import { runWithAuditActor } from '../../lib/audit-actor.js';
import type { FastifyRequest, FastifyReply } from 'fastify';

describe('Audit Router', () => {
  let caller: ReturnType<typeof appRouter.createCaller>;

  beforeEach(async () => {
    const mockReq = {
      ip: '127.0.0.1',
    } as FastifyRequest;
    const mockRes = {} as FastifyReply;

    const ctx = await createContext({ req: mockReq, res: mockRes });
    caller = appRouter.createCaller(ctx);

    // Create some test audit log entries
    await createAuditLog({
      db,
      operation: 'ca.create',
      entityType: 'ca',
      entityId: 'ca-test-1',
      status: 'success',
      details: {
        subject: 'CN=Test CA 1',
        keyAlgorithm: 'RSA-4096',
      },
      ipAddress: '127.0.0.1',
    });

    await createAuditLog({
      db,
      operation: 'certificate.issue',
      entityType: 'certificate',
      entityId: 'cert-test-1',
      status: 'success',
      details: {
        caId: 'ca-test-1',
        certificateType: 'server',
      },
      ipAddress: '192.168.1.1',
    });

    await createAuditLog({
      db,
      operation: 'ca.create',
      entityType: 'ca',
      entityId: 'ca-test-2',
      status: 'failure',
      details: {
        error: 'Validation failed',
      },
      ipAddress: '10.0.0.1',
    });
  });

  describe('audit.list', () => {
    it('should list all audit log entries', async () => {
      const result = await caller.audit.list({});

      expect(result.items).toBeDefined();
      expect(result.items.length).toBeGreaterThanOrEqual(3);
      expect(result.totalCount).toBeGreaterThanOrEqual(3);
      expect(result.limit).toBe(100);
      expect(result.offset).toBe(0);
    });

    it('tells if the object of a row is still there', async () => {
      const id = randomUUID();
      await db.insert(sshHosts).values({ id, fqdn: `${id}.test` });
      await createAuditLog({ db, operation: 'ssh.host.renew', entityType: 'ssh_host', entityId: id, status: 'success' });
      // An id with a different kind of object is not that object.
      await createAuditLog({ db, operation: 'ca.create', entityType: 'ca', entityId: id, status: 'success' });
      const exists = async () => (await caller.audit.list({ entityId: id })).items.map((row) => [row.entityType, row.objectExists]);
      expect(await exists()).toEqual([['ca', false], ['ssh_host', true]]);
      await db.delete(sshHosts).where(eq(sshHosts.id, id));
      expect(await exists()).toEqual([['ca', false], ['ssh_host', false]]);
    });

    it('should filter by operation', async () => {
      const result = await caller.audit.list({
        operation: 'ca.create',
      });

      expect(result.items.length).toBeGreaterThanOrEqual(2);
      expect(result.items.every(item => item.operation === 'ca.create')).toBe(true);
    });

    it('should filter by entity type', async () => {
      const result = await caller.audit.list({
        entityType: 'certificate',
      });

      expect(result.items.length).toBeGreaterThanOrEqual(1);
      expect(result.items.some(item => item.entityType === 'certificate')).toBe(true);
    });

    it('should filter by entity ID', async () => {
      const result = await caller.audit.list({
        entityId: 'ca-test-1',
      });

      expect(result.items.length).toBeGreaterThanOrEqual(1);
      expect(result.items.some(item => item.entityId === 'ca-test-1')).toBe(true);
    });

    it('should filter by status', async () => {
      const result = await caller.audit.list({
        status: 'success',
      });

      expect(result.items.length).toBeGreaterThanOrEqual(2);
      expect(result.items.every(item => item.status === 'success')).toBe(true);
    });

    it('should filter by multiple criteria', async () => {
      const result = await caller.audit.list({
        operation: 'ca.create',
        status: 'success',
      });

      expect(result.items.length).toBeGreaterThanOrEqual(1);
      expect(result.items.every(item =>
        item.operation === 'ca.create' && item.status === 'success'
      )).toBe(true);
    });

    it('filters by area, by a part of the name of the caller and without internal rows', async () => {
      const actor = { type: 'user' as const, id: 'u1', name: '100%_Alex' };
      await createAuditLog({ db, operation: 'ssh.ca.create', entityType: 'ssh_ca', entityId: 's1', status: 'success', actor });
      await db.insert(auditLog).values({ id: randomUUID(), operation: 'kms.sign', entityType: 'ca', status: 'success', details: 'not json' });

      const ssh = await caller.audit.list({ area: 'ssh' });
      expect(ssh.items.length).toBeGreaterThan(0);
      expect(ssh.items.every((i) => i.operation.startsWith('ssh.'))).toBe(true);
      expect((await caller.audit.list({ actor: '%_al' })).items[0]).toMatchObject({ actorName: '100%_Alex' });
      expect((await caller.audit.list({ actor: 'Al%x' })).items).toHaveLength(0); // no wildcards from the user
      expect((await caller.audit.list({ area: 'keys' })).items[0].details).toEqual({ text: 'not json' });

      const visible = await caller.audit.list({ includeInternal: false });
      expect(visible.items.some((i) => i.operation === 'audit.list' || i.operation.startsWith('kms.'))).toBe(false);
    });

    it('keeps the order of the rows of one second, also over two pages', async () => {
      const timestamp = new Date('2020-01-01T00:00:00Z');
      for (const n of [1, 2, 3, 4]) await db.insert(auditLog).values({ id: randomUUID(), timestamp, operation: 'order.test', entityType: 'system', entityId: String(n) });
      const page = async (offset: number) => (await caller.audit.list({ operation: 'order.test', limit: 2, offset })).items.map((i) => i.entityId);
      expect([...await page(0), ...await page(2)]).toEqual(['4', '3', '2', '1']);
    });

    it('has the actor in a row that does not use createAuditLog', async () => {
      const actor = { type: 'user', id: 'sub-alex', name: 'alex-direct' } as const;
      await runWithAuditActor(actor, async () => { await db.insert(auditLog).values({ id: randomUUID(), operation: 'ca.create', entityType: 'ca', entityId: 'direct', status: 'success' }); });
      await runWithAuditActor(undefined, async () => { await db.insert(auditLog).values({ id: randomUUID(), operation: 'ca.create', entityType: 'ca', entityId: 'no-actor', status: 'success' }); });
      expect((await caller.audit.list({ actor: 'alex-direct' })).items).toMatchObject([{ entityId: 'direct', actorType: 'user', actorId: 'sub-alex', actorName: 'alex-direct' }]);
      expect((await caller.audit.list({ entityId: 'no-actor' })).items).toMatchObject([{ actorType: null, actorId: null, actorName: null }]);
    });

    it('loses no row when a row is added or leaves the filter between two pages', async () => {
      const id = (n: number) => `cursor-${n}`;
      const add = (n: number) => db.insert(auditLog).values({ id: id(n), timestamp: new Date('2020-02-01T00:00:00Z'), operation: 'cursor.test', entityType: 'system', status: 'failure' });
      for (const n of [1, 2, 3, 4, 5]) await add(n);
      const page = async (at: object) => { const p = await caller.audit.list({ operation: 'cursor.test', status: 'failure', limit: 2, ...at }); return [p.items.map((i) => i.id), p.hasMore]; };
      expect(await page({})).toEqual([[id(5), id(4)], true]);
      await add(6);
      await db.update(auditLog).set({ status: 'success' }).where(eq(auditLog.id, id(4))); // also the row of the cursor
      expect(await page({ after: id(4) })).toEqual([[id(3), id(2)], true]);
      expect(await page({ after: id(2) })).toEqual([[id(1)], false]);
      expect(await page({ before: id(1) })).toEqual([[id(3), id(2)], true]);
      expect(await page({ before: id(3) })).toEqual([[id(6), id(5)], true]);
      expect(await page({ before: id(6) })).toEqual([[], false]);
      expect(await page({ after: 'no-such-row' })).toEqual([[], false]);
    });

    it('should support pagination', async () => {
      const result = await caller.audit.list({
        limit: 2,
        offset: 0,
      });

      expect(result.items.length).toBeLessThanOrEqual(2);
      expect(result.limit).toBe(2);
      expect(result.offset).toBe(0);
    });

    it('should return items in descending timestamp order', async () => {
      const result = await caller.audit.list({});

      for (let i = 1; i < result.items.length; i++) {
        const prevTimestamp = new Date(result.items[i - 1].timestamp).getTime();
        const currTimestamp = new Date(result.items[i].timestamp).getTime();
        expect(prevTimestamp).toBeGreaterThanOrEqual(currTimestamp);
      }
    });

    it('should parse details as JSON', async () => {
      const result = await caller.audit.list({
        entityId: 'ca-test-1',
      });

      expect(result.items[0].details).toBeDefined();
      expect(typeof result.items[0].details).toBe('object');
      expect(result.items[0].details).toHaveProperty('subject');
    });

    it('should include all required fields', async () => {
      const result = await caller.audit.list({
        limit: 1,
      });

      const log = result.items[0];
      expect(log).toHaveProperty('id');
      expect(log).toHaveProperty('timestamp');
      expect(log).toHaveProperty('operation');
      expect(log).toHaveProperty('entityType');
      expect(log).toHaveProperty('status');
    });
  });
});
