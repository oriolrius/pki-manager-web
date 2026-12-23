import { randomUUID } from 'crypto';
import type { db as database } from '../db/client.js';
import { auditLog } from '../db/schema.js';
import { logger } from './logger.js';
import { getAuditActor, type AuditActor } from './audit-actor.js';

export type AuditOperation =
  // CA operations
  | 'ca.create'
  | 'ca.revoke'
  | 'ca.delete'
  | 'ca.list'
  | 'ca.getById'
  | 'ca.export_private_key'
  // Certificate operations
  | 'certificate.issue'
  | 'certificate.renew'
  | 'certificate.revoke'
  | 'certificate.delete'
  | 'certificate.download'
  | 'certificate.list'
  | 'certificate.getById'
  // CRL operations
  | 'crl.generate'
  | 'crl.publish'
  | 'crl.getLatest'
  | 'crl.getHistory'
  // Audit operations
  | 'audit.list'
  | 'audit.export'
  | 'audit.generateReport'
  // SSH Certificate Manager operations
  | 'ssh.ca.create'
  | 'ssh.ca.import'
  | 'ssh.ca.rotate'
  | 'ssh.ca.revoke'
  | 'ssh.ca.sign'
  | 'ssh.host.register'
  | 'ssh.host.issue'
  | 'ssh.host.renew'
  | 'ssh.host.revoke'
  | 'ssh.host.offboard'
  | 'ssh.host.register_pubkey'
  | 'ssh.host.block'
  | 'ssh.host.unblock'
  | 'ssh.identity.create'
  | 'ssh.identity.disable'
  | 'ssh.cert.issue'
  | 'ssh.cert.renew'
  | 'ssh.cert.revoke'
  | 'ssh.cert.purge'
  | 'ssh.principal.create'
  | 'ssh.principal.update'
  | 'ssh.principal.delete'
  | 'ssh.principal.map'
  | 'ssh.principal.unmap'
  | 'ssh.principal.revoke_grant'
  | 'ssh.principal.mark_pushed'
  | 'ssh.krl.generate'
  | 'ssh.krl.publish'
  | 'ssh.krl.distribute'
  | 'ssh.host_krl.generate'
  | 'ssh.token.mint'
  | 'ssh.token.revoke'
  | 'ssh.external.sign'
  | 'ssh.external.principals.fetch'
  // SSH Zones (decision-017)
  | 'ssh.zone.create'
  | 'ssh.zone.update'
  | 'ssh.zone.archive'
  // Workload domains (decision-020)
  | 'spiffe.domain.create'
  | 'spiffe.domain.stop'
  | 'spiffe.domain.resume'
  | 'spiffe.domain.archive'
  | 'spiffe.token.create'
  | 'spiffe.token.revoke'
  | 'spiffe.code.create'
  | 'spiffe.code.use'
  | 'spiffe.demo.remove'
  | 'spiffe.intermediate.sign';

export type AuditEntityType =
  | 'ca'
  | 'certificate'
  | 'crl'
  | 'audit'
  | 'system'
  | 'report'
  | 'ssh_ca'
  | 'ssh_host'
  | 'ssh_identity'
  | 'ssh_certificate'
  | 'ssh_principal'
  | 'ssh_krl'
  | 'ssh_host_krl'
  | 'ssh_token'
  | 'zone'
  | 'spiffe_domain';

export interface AuditLogOptions {
  db: Pick<typeof database, 'insert'>;
  operation: AuditOperation;
  entityType: AuditEntityType;
  entityId?: string;
  status: 'success' | 'failure';
  details?: Record<string, unknown>;
  ipAddress?: string;
  kmsOperationId?: string;
  /** Overrides the actor taken from the current request context. */
  actor?: AuditActor;
}

/**
 * Create an audit log entry in the database.
 * This function ensures consistent audit logging across all operations.
 */
export async function createAuditLog(options: AuditLogOptions): Promise<string> {
  const {
    db,
    operation,
    entityType,
    entityId,
    status,
    details,
    ipAddress,
    kmsOperationId,
  } = options;
  const actor = options.actor ?? getAuditActor();

  const auditId = randomUUID();

  try {
    await db.insert(auditLog).values({
      id: auditId,
      operation,
      entityType,
      entityId: entityId || null,
      status,
      details: details ? JSON.stringify(details) : null,
      ipAddress: ipAddress || null,
      kmsOperationId: kmsOperationId || null,
      actorType: actor?.type ?? null,
      actorId: actor?.id ?? null,
      actorName: actor?.name ?? null,
    });

    logger.debug(
      {
        auditId,
        operation,
        entityType,
        entityId,
        status,
      },
      'Audit log entry created'
    );

    return auditId;
  } catch (error) {
    logger.error(
      {
        error,
        operation,
        entityType,
        entityId,
      },
      'Failed to create audit log entry'
    );
    // Don't throw - audit logging failures should not break the main operation
    return auditId;
  }
}

/**
 * Helper function to create audit log for successful operations
 */
export async function auditSuccess(
  db: Pick<typeof database, 'insert'>,
  operation: AuditOperation,
  entityType: AuditEntityType,
  entityId: string,
  details?: Record<string, unknown>,
  ipAddress?: string,
  kmsOperationId?: string
): Promise<string> {
  return createAuditLog({
    db,
    operation,
    entityType,
    entityId,
    status: 'success',
    details,
    ipAddress,
    kmsOperationId,
  });
}

/**
 * Helper function to create audit log for failed operations
 */
export async function auditFailure(
  db: Pick<typeof database, 'insert'>,
  operation: AuditOperation,
  entityType: AuditEntityType,
  entityId: string | undefined,
  error: Error | string,
  details?: Record<string, unknown>,
  ipAddress?: string
): Promise<string> {
  const errorMessage = error instanceof Error ? error.message : String(error);
  return createAuditLog({
    db,
    operation,
    entityType,
    entityId,
    status: 'failure',
    details: {
      ...details,
      error: errorMessage,
    },
    ipAddress,
  });
}
