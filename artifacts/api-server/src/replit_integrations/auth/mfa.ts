import crypto from "crypto";
import bcrypt from "bcryptjs";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db";
import { authMfaAttempts, authMfaBackupCodes, users } from "../../models/auth";

const ATTEMPT_LIMIT = 5;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const LOCKOUT_MS = 15 * 60 * 1000;
const TOTP_SECRET_PREFIX = "mwenc:v1:";

function getTotpEncryptionKey(): Buffer {
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error("SESSION_SECRET must be configured before encrypting TOTP secrets");
  }
  return Buffer.from(
    crypto.hkdfSync("sha256", secret, "mentorsworld-totp-secret-v1", "users.totp_secret", 32),
  );
}

export function encryptTotpSecret(secret: string): string {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getTotpEncryptionKey(), nonce);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${TOTP_SECRET_PREFIX}${nonce.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

export function decryptTotpSecret(value: string): { secret: string; needsEncryption: boolean } {
  if (!value.startsWith(TOTP_SECRET_PREFIX)) {
    return { secret: value, needsEncryption: true };
  }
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
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertextPart, "base64url")),
    decipher.final(),
  ]).toString("utf8");
  return { secret: plaintext, needsEncryption: false };
}

export async function reserveMfaAttempt(userId: string, purpose: string): Promise<boolean> {
  const now = new Date();
  const windowStart = new Date(now.getTime() - ATTEMPT_WINDOW_MS);
  const lockedUntil = new Date(now.getTime() + LOCKOUT_MS);
  const [attempt] = await db
    .insert(authMfaAttempts)
    .values({
      userId,
      purpose,
      windowStartedAt: now,
      attemptCount: 1,
      lockedUntil: null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [authMfaAttempts.userId, authMfaAttempts.purpose],
      set: {
        windowStartedAt: sql`CASE WHEN ${authMfaAttempts.windowStartedAt} <= ${windowStart} THEN ${now} ELSE ${authMfaAttempts.windowStartedAt} END`,
        attemptCount: sql`CASE WHEN ${authMfaAttempts.windowStartedAt} <= ${windowStart} THEN 1 ELSE ${authMfaAttempts.attemptCount} + 1 END`,
        lockedUntil: sql`CASE WHEN ${authMfaAttempts.windowStartedAt} <= ${windowStart} THEN NULL WHEN ${authMfaAttempts.attemptCount} + 1 >= ${ATTEMPT_LIMIT} THEN ${lockedUntil} ELSE ${authMfaAttempts.lockedUntil} END`,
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
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch {
    return [];
  }
}

export async function persistBackupCodeHashes(userId: string, hashes: string[]): Promise<void> {
  const generationId = crypto.randomUUID();
  await db.transaction(async (tx) => {
    await tx
      .insert(authMfaBackupCodes)
      .values(hashes.map((codeHash) => ({ userId, generationId, codeHash })))
      .onConflictDoNothing();
    await tx.update(users).set({ backupCodes: JSON.stringify(hashes), updatedAt: new Date() }).where(eq(users.id, userId));
  });
}

export async function consumeBackupCode(
  userId: string,
  inputCode: string,
  legacyBackupCodes: string | null,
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

    return { valid: Boolean(matchedId), remaining: remaining.length };
  });
}

export async function getOrMigrateBackupCodeHashes(userId: string, legacyBackupCodes: string | null): Promise<string[]> {
  let rows = await db
    .select({ codeHash: authMfaBackupCodes.codeHash })
    .from(authMfaBackupCodes)
    .where(and(
      eq(authMfaBackupCodes.userId, userId),
      isNull(authMfaBackupCodes.usedAt),
      isNull(authMfaBackupCodes.revokedAt),
    ));
  if (rows.length === 0) {
    const legacyHashes = parseLegacyHashes(legacyBackupCodes);
    if (legacyHashes.length > 0) {
      const generationId = crypto.randomUUID();
      await db.insert(authMfaBackupCodes)
        .values(legacyHashes.map((codeHash) => ({ userId, generationId, codeHash })))
        .onConflictDoNothing();
      rows = await db
        .select({ codeHash: authMfaBackupCodes.codeHash })
        .from(authMfaBackupCodes)
        .where(and(
          eq(authMfaBackupCodes.userId, userId),
          isNull(authMfaBackupCodes.usedAt),
          isNull(authMfaBackupCodes.revokedAt),
        ));
    }
  }
  const hashes = rows.map((row) => row.codeHash);
  await db.update(users).set({ backupCodes: JSON.stringify(hashes) }).where(eq(users.id, userId));
  return hashes;
}
