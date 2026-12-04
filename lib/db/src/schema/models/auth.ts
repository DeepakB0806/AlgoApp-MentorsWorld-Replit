import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, timestamp, varchar, text, boolean, integer, primaryKey, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

// Session storage table.
// (IMPORTANT) This table is mandatory for Replit Auth, don't drop it.
export const sessions = pgTable(
  "sessions",
  {
    sid: varchar("sid").primaryKey(),
    sess: jsonb("sess").notNull(),
    expire: timestamp("expire").notNull(),
  },
  (table) => [index("IDX_session_expire").on(table.expire)]
);

// User roles for the platform
export type UserRole = "super_admin" | "team_member" | "customer";

// User storage table with roles and TOTP support
// (IMPORTANT) This table is mandatory for Replit Auth, don't drop it.
export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: varchar("email").unique(),
  firstName: varchar("first_name"),
  lastName: varchar("last_name"),
  profileImageUrl: varchar("profile_image_url"),
  
  // Role-based access control
  role: varchar("role", { length: 50 }).notNull().default("customer"), // super_admin, team_member, customer
  
  // For team members: Email/Password auth
  password: varchar("password"), // Hashed password for team members
  
  // Email verification
  emailVerified: boolean("email_verified").default(false),
  emailVerificationToken: varchar("email_verification_token"),
  emailVerificationExpires: timestamp("email_verification_expires"),
  
  // TOTP (Time-based One-Time Password) for team members
  totpEnabled: boolean("totp_enabled").default(false),
  totpSecret: varchar("totp_secret"), // Base32 encoded secret
  totpVerified: boolean("totp_verified").default(false), // True after first successful TOTP entry
  
  // Backup recovery codes (stored as JSON array of hashed codes)
  backupCodes: text("backup_codes"), // JSON array of bcrypt-hashed backup codes
  
  // Status and metadata
  isActive: boolean("is_active").default(true),
  reactivatedAt: timestamp("reactivated_at", { withTimezone: true }),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  invitedBy: varchar("invited_by"), // User ID who invited this team member
  
  // Session management for team members
  sessionToken: varchar("session_token"),
  sessionExpires: timestamp("session_expires"),
  lastLoginAt: timestamp("last_login_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertUserSchema = createInsertSchema(users).omit({ 
  id: true, 
  createdAt: true, 
  updatedAt: true,
  archivedAt: true,
});

export type UpsertUser = typeof users.$inferInsert;
export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;

// Team member invitations
export const invitations = pgTable("invitations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: varchar("email").notNull(),
  role: varchar("role", { length: 50 }).notNull().default("team_member"), // team_member or specific developer role
  invitedBy: varchar("invited_by").notNull(), // Super admin user ID
  token: varchar("token").notNull().unique(), // Unique invitation token
  expiresAt: timestamp("expires_at").notNull(),
  acceptedAt: timestamp("accepted_at"),
  status: varchar("status", { length: 20 }).notNull().default("pending"), // pending, accepted, expired, revoked
  emailSent: boolean("email_sent").default(false), // Track if invitation email was sent
  emailSentAt: timestamp("email_sent_at"), // When the email was last sent
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertInvitationSchema = createInsertSchema(invitations).omit({
  id: true,
  createdAt: true,
  acceptedAt: true,
});

export type Invitation = typeof invitations.$inferSelect;
export type InsertInvitation = z.infer<typeof insertInvitationSchema>;

// Durable cross-instance MFA throttling. Never store submitted codes or secrets.
export const authMfaAttempts = pgTable(
  "auth_mfa_attempts",
  {
    userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    purpose: varchar("purpose", { length: 32 }).notNull(),
    windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.purpose], name: "pk_auth_mfa_attempts" }),
    index("idx_auth_mfa_attempts_locked_until").on(table.lockedUntil),
  ],
);

export const insertAuthMfaAttemptSchema = createInsertSchema(authMfaAttempts);
export type AuthMfaAttempt = typeof authMfaAttempts.$inferSelect;
export type InsertAuthMfaAttempt = z.infer<typeof insertAuthMfaAttemptSchema>;

// One record per hashed recovery code; status changes are atomic and auditable.
export const authMfaBackupCodes = pgTable(
  "auth_mfa_backup_codes",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    generationId: varchar("generation_id", { length: 36 }).notNull(),
    codeHash: text("code_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_auth_mfa_backup_codes_user_status").on(table.userId, table.usedAt, table.revokedAt),
    index("idx_auth_mfa_backup_codes_generation").on(table.userId, table.generationId),
    uniqueIndex("uq_auth_mfa_backup_codes_user_hash").on(table.userId, table.codeHash),
  ],
);

export const insertAuthMfaBackupCodeSchema = createInsertSchema(authMfaBackupCodes).omit({ id: true, createdAt: true });
export type AuthMfaBackupCode = typeof authMfaBackupCodes.$inferSelect;
export type InsertAuthMfaBackupCode = z.infer<typeof insertAuthMfaBackupCodeSchema>;

// Audit metadata only; never store recovery codes, TOTP secrets, or reset tokens.
export const authMfaRecoveryEvents = pgTable(
  "auth_mfa_recovery_events",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    actorUserId: varchar("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    targetUserId: varchar("target_user_id").references(() => users.id, { onDelete: "set null" }),
    action: varchar("action", { length: 40 }).notNull(),
    reasonCode: varchar("reason_code", { length: 40 }).notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    ipAddress: varchar("ip_address", { length: 45 }),
  },
  (table) => [
    index("idx_auth_mfa_recovery_events_actor_time").on(table.actorUserId, table.occurredAt),
    index("idx_auth_mfa_recovery_events_target_time").on(table.targetUserId, table.occurredAt),
    index("idx_auth_mfa_recovery_events_target_action_time").on(table.targetUserId, table.action, table.occurredAt),
  ],
);

export const insertAuthMfaRecoveryEventSchema = createInsertSchema(authMfaRecoveryEvents).omit({ id: true, occurredAt: true });
export type AuthMfaRecoveryEvent = typeof authMfaRecoveryEvents.$inferSelect;
export type InsertAuthMfaRecoveryEvent = z.infer<typeof insertAuthMfaRecoveryEventSchema>;

export const AUTH_AUDIT_EVENT_CATEGORIES = [
  "login_attempt",
  "password_lifecycle",
  "mfa_lifecycle",
  "backup_code",
  "account_status",
] as const;
export type AuthAuditEventCategory = typeof AUTH_AUDIT_EVENT_CATEGORIES[number];

export const authAuditEvents = pgTable(
  "auth_audit_events",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    subjectUserId: varchar("subject_user_id").references(() => users.id, { onDelete: "set null" }),
    actorUserId: varchar("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    eventCategory: varchar("event_category", { length: 32 }).notNull(),
    eventType: varchar("event_type", { length: 40 }).notNull(),
    outcome: varchar("outcome", { length: 16 }).notNull(),
    authMethod: varchar("auth_method", { length: 24 }),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    ipAddress: varchar("ip_address", { length: 45 }),
    reasonCode: varchar("reason_code", { length: 40 }),
  },
  (table) => [
    index("idx_auth_audit_subject_category_time").on(table.subjectUserId, table.eventCategory, table.occurredAt),
    index("idx_auth_audit_actor_time").on(table.actorUserId, table.occurredAt),
    index("idx_auth_audit_type_time").on(table.eventType, table.occurredAt),
  ],
);

export const insertAuthAuditEventSchema = createInsertSchema(authAuditEvents).omit({ id: true, occurredAt: true });
export type AuthAuditEvent = typeof authAuditEvents.$inferSelect;
export type InsertAuthAuditEvent = z.infer<typeof insertAuthAuditEventSchema>;
