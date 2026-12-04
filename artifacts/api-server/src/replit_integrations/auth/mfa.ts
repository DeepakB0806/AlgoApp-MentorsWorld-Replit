import crypto from "crypto";
import bcrypt from "bcryptjs";
import { and, eq, isNull, isNotNull, sql } from "drizzle-orm";
import { db } from "../../db";
import { authMfaAttempts, authMfaBackupCodes, users } from "../../models/auth";
import { recordAuthAuditEvent } from "./audit";

const ATTEMPT_LIMIT = 5;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const LOCKOUT_MS = 15 * 60 * 1000;
const TOTP_SECRET_PREFIX = "mwenc:v1:";
export const RECOVERY_CODE_COUNT = 8;

export function generateRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const code = crypto.randomBytes(8).toString("hex").toUpperCase();
    return code.match(/.{1,4}/g)!.join("-");
  });
}

export async function hashRecoveryCodes(codes: string[]): Promise<string[]> {
  return Promise.all(codes.map((code) => bcrypt.hash(code.replace(/-/g, ""), 10)));
}

function getTotpEncryptionKey(): Buffer {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET must be configured to encrypt TOTP secrets");
  return Buffer.from(
    crypto.hkdfSync("sha256", secret, "mentorsworld-totp-secret-v1", "users.totp_secret", 32),
  );
}

export function encryptTotpSecret(secret: string): string {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getTotpEncryptionKey(), nonce);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return [
    TOTP_SECRET_PREFIX.slice(0, -1),
    nonce.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

export function decryptTotpSecret(value: string): { secret: string; needsEncryption: boolean } {
  if (!value.startsWith(TOTP_SECRET_PREFIX)) return { secret: value, needsEncryption: true };
  const [noncePart, tagPart, ciphertextPart] = value.slice(TOTP_SECRET_PREFIX.length).split(":");
  if (!noncePart || !tagPart || !ciphertextPart) {
    throw new Error("Stored TOTP secret has an invalid encrypted format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getTotpEncryptionKey(),
    Buffer.from(noncePart, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  const secret = Buffer.concat([
    decipher.update(Buffer.from(ciphertextPart, "base64url")),
    decipher.final(),
  ]).toString("utf8");
  return { secret, needsEncryption: false };
}

export async function reserveMfaAttempt(userId: string, purpose: string): Promise<boolean> {
  const now = new Date();
  const windowStart = new Date(now.getTime() - ATTEMPT_WINDOW_MS);
  const lockUntil = new Date(now.getTime() + LOCKOUT_MS);
  const [attempt] = await db
    .insert(authMfaAttempts)
    .values({ userId, purpose, windowStartedAt: now, attemptCount: 1, updatedAt: now })
    .onConflictDoUpdate({
      target: [authMfaAttempts.userId, authMfaAttempts.purpose],
      set: {
        windowStartedAt: sql`CASE WHEN ${authMfaAttempts.windowStartedAt} <= ${windowStart} THEN ${now} ELSE ${authMfaAttempts.windowStartedAt} END`,
        attemptCount: sql`CASE WHEN ${authMfaAttempts.windowStartedAt} <= ${windowStart} THEN 1 ELSE ${authMfaAttempts.attemptCount} + 1 END`,
        lockedUntil: sql`CASE WHEN ${authMfaAttempts.windowStartedAt} <= ${windowStart} THEN NULL WHEN ${authMfaAttempts.attemptCount} + 1 >= ${ATTEMPT_LIMIT} THEN ${lockUntil} ELSE ${authMfaAttempts.lockedUntil} END`,
        updatedAt: now,
      },
    })
    .returning({ attemptCount: authMfaAttempts.attemptCount, lockedUntil: authMfaAttempts.lockedUntil });

  return Boolean(attempt && attempt.attemptCount < ATTEMPT_LIMIT && (!attempt.lockedUntil || attempt.lockedUntil <= now));
}

export async function clearMfaAttempts(userId: string, purpose: string): Promise<void> {
  await db
    .update(authMfaAttempts)
    .set({ attemptCount: 0, lockedUntil: null, windowStartedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(authMfaAttempts.userId, userId), eq(authMfaAttempts.purpose, purpose)));
}

function parseLegacyHashes(value: string | null): string[] {
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Stored backup-code data is malformed; refusing to alter recovery records");
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error("Stored backup-code data has an unexpected format");
  }
  return parsed;
}

export async function backfillLegacyBackupCodes(): Promise<{ accounts: number; codes: number }> {
  const legacyAccounts = await db
    .select({ id: users.id, backupCodes: users.backupCodes })
    .from(users)
    .where(isNotNull(users.backupCodes));
  let accounts = 0;
  let codes = 0;

  for (const account of legacyAccounts) {
    const hashes = parseLegacyHashes(account.backupCodes);
    if (hashes.length === 0) continue;
    const generationId = crypto.randomUUID();
    const inserted = await db
      .insert(authMfaBackupCodes)
      .values(hashes.map((codeHash) => ({ userId: account.id, generationId, codeHash })))
      .onConflictDoNothing()
      .returning({ id: authMfaBackupCodes.id });
    accounts += 1;
    codes += inserted.length;
  }
  return { accounts, codes };
}

export async function persistBackupCodeHashes(
  userId: string,
  hashes: string[],
  transaction?: any,
): Promise<void> {
  const generationId = crypto.randomUUID();
  const persist = async (tx: any) => {
    await tx
      .update(authMfaBackupCodes)
      .set({ revokedAt: new Date() })
      .where(and(
        eq(authMfaBackupCodes.userId, userId),
        isNull(authMfaBackupCodes.usedAt),
        isNull(authMfaBackupCodes.revokedAt),
      ));
    if (hashes.length > 0) {
      await tx
        .insert(authMfaBackupCodes)
        .values(hashes.map((codeHash) => ({ userId, generationId, codeHash })))
        .onConflictDoNothing();
    }
    await tx.update(users).set({ backupCodes: JSON.stringify(hashes), updatedAt: new Date() }).where(eq(users.id, userId));
  };
  if (transaction) {
    await persist(transaction);
  } else {
    await db.transaction(persist);
  }
}

export async function consumeBackupCode(
  userId: string,
  inputCode: string,
  legacyBackupCodes: string | null,
  ipAddress: string | null = null,
): Promise<{ valid: boolean; remaining: number }> {
  return db.transaction(async (tx) => {
    let active = await tx
      .select()
      .from(authMfaBackupCodes)
      .where(and(
        eq(authMfaBackupCodes.userId, userId),
        isNull(authMfaBackupCodes.usedAt),
        isNull(authMfaBackupCodes.revokedAt),
      ))
      .for("update");

    if (active.length === 0) {
      const legacyHashes = parseLegacyHashes(legacyBackupCodes);
      if (legacyHashes.length > 0) {
        const generationId = crypto.randomUUID();
        await tx
          .insert(authMfaBackupCodes)
          .values(legacyHashes.map((codeHash) => ({ userId, generationId, codeHash })))
          .onConflictDoNothing();
        active = await tx
          .select()
          .from(authMfaBackupCodes)
          .where(and(
            eq(authMfaBackupCodes.userId, userId),
            isNull(authMfaBackupCodes.usedAt),
            isNull(authMfaBackupCodes.revokedAt),
          ))
          .for("update");
      }
    }

    const normalizedInput = inputCode.replace(/-/g, "").toUpperCase();
    let matchedId: string | null = null;
    for (const record of active) {
      if (await bcrypt.compare(normalizedInput, record.codeHash)) {
        matchedId = record.id;
        break;
      }
    }

    if (matchedId) {
      const [consumed] = await tx
        .update(authMfaBackupCodes)
        .set({ usedAt: new Date() })
        .where(and(
          eq(authMfaBackupCodes.id, matchedId),
          eq(authMfaBackupCodes.userId, userId),
          isNull(authMfaBackupCodes.usedAt),
          isNull(authMfaBackupCodes.revokedAt),
        ))
        .returning({ id: authMfaBackupCodes.id });
      if (!consumed) matchedId = null;
    }

    const remaining = await tx
      .select({ codeHash: authMfaBackupCodes.codeHash })
      .from(authMfaBackupCodes)
      .where(and(
        eq(authMfaBackupCodes.userId, userId),
        isNull(authMfaBackupCodes.usedAt),
        isNull(authMfaBackupCodes.revokedAt),
      ));
    await tx
      .update(users)
      .set({ backupCodes: JSON.stringify(remaining.map((record) => record.codeHash)), updatedAt: new Date() })
      .where(eq(users.id, userId));

    await recordAuthAuditEvent({
      subjectUserId: userId,
      eventCategory: "backup_code",
      eventType: "backup_code_login",
      outcome: matchedId ? "success" : "failure",
      authMethod: "backup_code",
      ipAddress,
      reasonCode: matchedId ? "code_accepted" : "code_rejected",
    }, tx);

    return { valid: Boolean(matchedId), remaining: remaining.length };
  });
}

export async function resetBackupCodesForUser(userId: string, tx: typeof db = db): Promise<void> {
  await tx
    .update(authMfaBackupCodes)
    .set({ revokedAt: new Date() })
    .where(and(
      eq(authMfaBackupCodes.userId, userId),
      isNull(authMfaBackupCodes.usedAt),
      isNull(authMfaBackupCodes.revokedAt),
    ));
  await tx.update(users).set({ backupCodes: JSON.stringify([]), updatedAt: new Date() }).where(eq(users.id, userId));
}
