import { sql } from "drizzle-orm";
import { db } from "../../db";
import {
  authAuditEvents,
  authMfaRecoveryEvents,
  type AuthAuditEventCategory,
} from "../../models/auth";
import { authAuditPruningEnabled } from "./audit-policy";

export { authAuditPruningEnabled, trustedIpAddress } from "./audit-policy";

export type AuthAuditOutcome = "success" | "failure" | "blocked";

export class AuthAuditUnavailableError extends Error {
  constructor() {
    super("Authentication audit storage is unavailable");
    this.name = "AuthAuditUnavailableError";
  }
}

export interface AuthAuditEventInput {
  subjectUserId: string | null;
  actorUserId?: string | null;
  eventCategory: AuthAuditEventCategory;
  eventType: string;
  outcome: AuthAuditOutcome;
  authMethod?: string | null;
  occurredAt?: Date;
  ipAddress?: string | null;
  reasonCode?: string | null;
}

export interface MfaRecoveryEventInput {
  actorUserId: string | null;
  targetUserId: string | null;
  action: string;
  reasonCode: string;
  occurredAt?: Date;
  ipAddress: string | null;
}

async function acquireRetentionLock(tx: any, key: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
}

async function insertAuditEvent(tx: any, event: AuthAuditEventInput): Promise<void> {
  const category = event.eventCategory;
  const subjectUserId = event.subjectUserId;
  const partitionKey = `auth-audit:${category}:${subjectUserId ?? "unknown"}`;
  await acquireRetentionLock(tx, partitionKey);
  await tx.insert(authAuditEvents).values({
    subjectUserId,
    actorUserId: event.actorUserId ?? null,
    eventCategory: category,
    eventType: event.eventType,
    outcome: event.outcome,
    authMethod: event.authMethod ?? null,
    occurredAt: event.occurredAt,
    ipAddress: event.ipAddress ?? null,
    reasonCode: event.reasonCode ?? null,
  });
  if (authAuditPruningEnabled()) {
    await tx.execute(sql`
      DELETE FROM auth_audit_events
      WHERE id IN (
        SELECT id
        FROM auth_audit_events
        WHERE subject_user_id IS NOT DISTINCT FROM ${subjectUserId}
          AND event_category = ${category}
        ORDER BY occurred_at DESC, id DESC
        OFFSET 10
      )
    `);
  }
}

export async function recordAuthAuditEvent(
  event: AuthAuditEventInput,
  transaction?: any,
): Promise<void> {
  try {
    if (transaction) {
      await insertAuditEvent(transaction, event);
      return;
    }
    await db.transaction(async (tx) => insertAuditEvent(tx, event));
  } catch {
    throw new AuthAuditUnavailableError();
  }
}

export async function recordMfaRecoveryEvent(
  event: MfaRecoveryEventInput,
  transaction?: any,
): Promise<void> {
  const insert = async (tx: any) => {
      const partitionKey = `auth-mfa-recovery:${event.targetUserId ?? "unknown"}:${event.action}`;
      await acquireRetentionLock(tx, partitionKey);
      await tx.insert(authMfaRecoveryEvents).values({
        actorUserId: event.actorUserId,
        targetUserId: event.targetUserId,
        action: event.action,
        reasonCode: event.reasonCode,
        occurredAt: event.occurredAt ?? new Date(),
        ipAddress: event.ipAddress,
      });
      if (authAuditPruningEnabled()) {
        await tx.execute(sql`
          DELETE FROM auth_mfa_recovery_events
          WHERE id IN (
            SELECT id
            FROM auth_mfa_recovery_events
            WHERE target_user_id IS NOT DISTINCT FROM ${event.targetUserId}
              AND action = ${event.action}
            ORDER BY occurred_at DESC, id DESC
            OFFSET 10
          )
        `);
      }
  };

  try {
    if (transaction) {
      await insert(transaction);
      return;
    }
    await db.transaction(insert);
  } catch {
    throw new AuthAuditUnavailableError();
  }
}
