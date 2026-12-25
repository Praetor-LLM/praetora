import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
// Schema files may reference other modules' schema files for foreign keys only.
import { organizations, productTenants } from '../tenancy/tenancy.schema.js';

// Platform administrators (ADR 0020). Not tenant data: administrators belong to the deployment,
// not to a product. A separate credential class from product API keys and provider keys.
export const platformAdmins = pgTable(
  'platform_admins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    username: text('username').notNull(),
    displayName: text('display_name').notNull(),
    // scrypt hash (password.ts). Never the password.
    revision: integer('auth_revision').notNull().default(0),
    passwordHash: text('password_hash'),
    role: text('role').notNull(),
    permissions: text('permissions').array().notNull(),
    status: text('status').notNull().default('active'),
    mustChangePassword: boolean('must_change_password').notNull().default(true),
    // AES-256-GCM sealed TOTP seeds (secret-box.ts), bound to the admin ID.
    totpSecret: text('totp_secret'),
    totpPendingSecret: text('totp_pending_secret'),
    totpEnabledAt: timestamp('totp_enabled_at', { withTimezone: true }),
    // Last accepted TOTP step, so a code cannot be replayed.
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('platform_admins_username_idx').on(t.username),
    check('platform_admins_username_format', sql`${t.username} ~ '^[a-z0-9][a-z0-9._-]{2,63}$'`),
    check('platform_admins_status_check', sql`${t.status} in ('active', 'disabled')`),
    check('platform_admins_role_check', sql`${t.role} in ('owner', 'admin', 'operator', 'viewer', 'member', 'custom')`),
    check('platform_admins_password_hash_format', sql`${t.passwordHash} like 'scrypt$%'`),
    check('platform_admins_failed_attempts_check', sql`${t.failedAttempts} >= 0`),
  ],
);

// Per-product console access for a user (ADR 0021): which product consoles they can open and with
// which product scopes (platform actions), optionally limited to some customers. Users with
// consoles:read or consoles:manage reach every product without a row here.
export const adminProductAccess = pgTable(
  'admin_product_access',
  {
    adminId: uuid('admin_id')
      .notNull()
      .references(() => platformAdmins.id, { onDelete: 'cascade' }),
    productTenantId: text('product_tenant_id')
      .notNull()
      .references(() => productTenants.id, { onDelete: 'restrict' }),
    scopes: text('scopes').array().notNull(),
    // NULL: any customer of the product.
    allowedCustomerTenantIds: text('allowed_customer_tenant_ids').array(),
    grantedBy: uuid('granted_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'admin_product_access_pk', columns: [t.adminId, t.productTenantId] }),
    index('admin_product_access_product_idx').on(t.productTenantId),
    check('admin_product_access_scopes_not_empty', sql`cardinality(${t.scopes}) > 0`),
  ],
);

// Server-side sessions. The browser holds a random 256-bit token in an HttpOnly cookie; only its
// SHA-256 is stored, so a database read does not yield a usable session.
export const adminSessions = pgTable(
  'admin_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tokenHash: text('token_hash').notNull(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => platformAdmins.id, { onDelete: 'cascade' }),
    // password_change → mfa_enrollment → active, or mfa → active.
    method: text('method').$type<'external' | 'local'>().notNull().default('local'),
    linkId: uuid('link_id'),
    revision: integer('auth_revision').notNull().default(0),
    stage: text('stage').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    // Last time this session proved possession of the second factor (step-up window).
    mfaVerifiedAt: timestamp('mfa_verified_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
  },
  (t) => [
    uniqueIndex('admin_sessions_token_hash_idx').on(t.tokenHash),
    index('admin_sessions_admin_idx').on(t.adminId),
    check(
      'session_method',
      sql`(${t.method}='local' and ${t.linkId} is null) or (${t.method}='external' and ${t.linkId} is not null)`,
    ),
    check('admin_sessions_token_hash_format', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check('admin_sessions_stage_check', sql`${t.stage} in ('password_change', 'mfa_enrollment', 'mfa', 'active')`),
  ],
);

export const adminRecoveryCodes = pgTable(
  'admin_recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => platformAdmins.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('admin_recovery_codes_hash_idx').on(t.adminId, t.codeHash),
    check('admin_recovery_codes_hash_format', sql`${t.codeHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

// Platform-level audit trail of administrator activity: sign-ins, account changes and every
// change made through the admin API. Metadata is flat and secret-free.
export const adminAuditEvents = pgTable(
  'admin_audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    actorAdminId: uuid('actor_admin_id').references(() => platformAdmins.id, { onDelete: 'set null' }),
    // Snapshot, so history stays readable after an account is deleted. "cli" for the CLI.
    actorUsername: text('actor_username'),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    outcome: text('outcome').notNull(),
    ipAddress: text('ip_address'),
    correlationId: text('correlation_id').notNull(),
    metadata: jsonb('metadata').$type<Record<string, string | number | boolean>>().notNull().default({}),
  },
  (t) => [
    index('admin_audit_events_occurred_at_idx').on(t.occurredAt),
    index('admin_audit_events_actor_idx').on(t.actorAdminId, t.occurredAt),
    check('admin_audit_events_outcome_check', sql`${t.outcome} in ('success', 'failure', 'denied')`),
  ],
);

// Installation permissions stay separate. Revocation deletes the membership.
export const organizationMemberships = pgTable(
  'organization_memberships',
  {
    adminId: uuid('admin_id')
      .notNull()
      .references(() => platformAdmins.id, { onDelete: 'cascade' }),
    grantedBy: uuid('granted_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    role: text('role').$type<'owner' | 'admin' | 'viewer'>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.adminId, t.organizationId] }),
    check('organization_role', sql`${t.role} in ('owner', 'admin', 'viewer')`),
  ],
);

export const externalIdentities = pgTable(
  'external_identities',
  {
    linkId: uuid('link_id').defaultRandom().notNull().unique(),
    linkedBy: uuid('linked_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => platformAdmins.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.issuer, t.subject] }), index('external_identity_admin').on(t.adminId)],
);

export const invitations = pgTable(
  'organization_invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => platformAdmins.id),
    role: text('role').$type<'admin' | 'viewer'>().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('reserved_member').on(t.organizationId, t.adminId),
    check('invited_role', sql`${t.role} in ('admin','viewer')`),
  ],
);
