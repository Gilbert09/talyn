// Drizzle schema for FastOwl's Postgres database.
//
// This is the source of truth for the schema — hand-rolled SQLite migrations
// (001-007) are being retired in favor of drizzle-kit's generated migrations.
// When adding a column, add it here, then `npm run db:generate` to produce
// the next SQL migration.
//
// Type choices:
//   - text for IDs: we generate UUIDs via `uuid()` in code and keep them as
//     strings so the same id flows through websocket messages etc.
//   - jsonb for structured payloads (settings, config, metadata, result,
//     actions). Query-able + indexable when we need it.
//   - timestamp with time zone for all dates. Postgres default.
//   - boolean for flags. No more 0/1 int masquerading as boolean.

import { sql } from 'drizzle-orm';
import type {
  AgentStreamSnapshot,
  McpInjection,
  McpOAuthGrant,
  McpProbeResult,
  ReleaseHighlight,
  RepositorySettings,
  WorkbenchStoredDiffStat,
  WorkbenchImportedFrom,
  WorkbenchQueuedMessage,
  WorkbenchSettings,
  WorkbenchStartProgress,
  WorkbenchSource,
  MemoryForgottenReason,
  MemorySource,
  SlackRepoCandidate,
  SlackSessionSource,
  TurnSlowCall,
  TurnTimeBucket,
  TurnTimeCategory,
} from '@talyn/shared';
// The envelope every stored credential uses. From services/ rather than
// shared/ because the key handling is the backend's alone — tokenCrypto
// imports nothing but node:crypto, so this is a type edge and not a cycle.
import type { EncryptedEnvelope } from '../services/tokenCrypto.js';
import type {
  FleetAccountCredential,
  FleetAccountModels,
  FleetAccountUsage,
} from '../services/selfHosted/accounts.js';
import type { ExhaustedQuotaRecord } from '../services/selfHosted/credentials.js';
import {
  pgTable,
  customType,
  text,
  timestamp,
  jsonb,
  boolean,
  integer,
  bigint,
  bigserial,
  numeric,
  doublePrecision,
  real,
  uniqueIndex,
  index,
  primaryKey,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

// ---------- Users ----------
//
// Mirror of Supabase's `auth.users`, keyed by the same UUID. We never write
// to `auth.users` directly — Supabase owns it — but we store our own row
// per authenticated user so we can FK ownership columns against it and hang
// app-specific fields (github_username, preferences) off it later.
//
// Rows are upserted by the JWT-verifying middleware on the first request
// after sign-in.

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(), // == auth.users.id (uuid)
    email: text('email').notNull(),
    githubUsername: text('github_username'),
    // The numeric GitHub account id from the sign-in (Supabase's
    // `provider_id`). A team seat binds to this, never to the login, which can
    // be renamed. Indexed but NOT unique: this is written by the auth upsert on
    // every request, and a stale row holding the same id must never be able to
    // make that upsert fail and lock somebody out.
    githubUserId: bigint('github_user_id', { mode: 'number' }),
    reviewRankingOptOut: boolean('review_ranking_opt_out').notNull().default(false),
    // Gates the developer Debug panel + its WS stream, which expose backend
    // internals across all accounts. Off by default.
    isAdmin: boolean('is_admin').notNull().default(false),
    // ---- Billing (Polar) ----
    // `plan` is driven exclusively by Polar webhooks; `plan_override` is the
    // manual comp flag (set via SQL, never touched by webhooks) and wins when
    // present. Entitlement checks read effective plan = plan_override ?? plan.
    plan: text('plan').notNull().default('free'), // 'free' | 'unlimited'
    planOverride: text('plan_override'), // 'free' | 'unlimited' | null
    polarCustomerId: text('polar_customer_id'),
    polarSubscriptionId: text('polar_subscription_id'),
    subscriptionStatus: text('subscription_status'),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    // Timestamp of the last-applied Polar event for this subscription —
    // out-of-order webhook deliveries older than this are ignored.
    subscriptionEventAt: timestamp('subscription_event_at', { withTimezone: true }),
    // The Polar product of the subscription (migration 0110), written by the
    // webhook. The usage tier follows it; null on a granting subscription
    // reads as Legacy Pro (it predates the Pro product).
    polarProductId: text('polar_product_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // Fallback webhook→user mapping when an event lacks our external id.
    polarCustomerIdx: index('idx_users_polar_customer').on(t.polarCustomerId),
    githubUserIdx: index('idx_users_github_user_id').on(t.githubUserId),
  })
);

// ---------- Billing events (webhook audit + idempotency) ----------
//
// One row per Polar webhook delivery, keyed by the standard-webhooks
// `webhook-id` header. The insert-or-conflict on this table is the webhook
// handler's idempotency gate; `applied` records whether the event mutated a
// users row (false for ignored types, stale out-of-order events, and events
// we couldn't map to a user). Backend-pool-only surface: RLS is enabled with
// no `authenticated` policy (0025 mcp_tokens precedent), so JWT connections
// can never read it. `user_id` has no FK on purpose — the audit trail must
// survive an account wipe.
export const billingEvents = pgTable('billing_events', {
  eventId: text('event_id').primaryKey(),
  eventType: text('event_type').notNull(),
  subscriptionId: text('subscription_id'),
  userId: text('user_id'),
  // Set instead of `user_id` for a team subscription's events. No FK, for
  // the same reason as `user_id`.
  teamId: text('team_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }),
  applied: boolean('applied').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------- Teams (seat billing) ----------
//
// A team is consolidated billing and NOTHING else. It pays for a number of
// seats; a seat gives one GitHub account the Unlimited plan on that person's
// own account. No workspace is shared through a team, and nothing here is
// read by a workspace query.
//
// Backend-pool-only surface, like `billing_events`: RLS on with no policy.
// The entitlement reads these on the pool even from an owner-scoped request —
// "does this owner hold a seat" is a server-side fact, never user data.
//
// The billing columns mirror `users` so the webhook applies a team event with
// the same rules it applies a personal one: `plan` is written only by Polar
// webhooks, `plan_override` only by the operator console, and the override
// wins.
export const teams = pgTable(
  'teams',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    createdByUserId: text('created_by_user_id'),
    plan: text('plan').notNull().default('none'), // 'none' | 'team'
    planOverride: text('plan_override'), // 'none' | 'team' | null
    // Seats Polar bills for. Written by the webhook from `subscription.seats`.
    seatsPurchased: integer('seats_purchased').notNull().default(0),
    polarCustomerId: text('polar_customer_id'),
    polarSubscriptionId: text('polar_subscription_id'),
    subscriptionStatus: text('subscription_status'),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    subscriptionEventAt: timestamp('subscription_event_at', { withTimezone: true }),
    // The tier each seat gives (migration 0110): 'pro' | 'legacy_pro'. Teams
    // bought before usage billing keep Legacy Pro terms.
    tier: text('tier').notNull().default('legacy_pro'),
    polarProductId: text('polar_product_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    polarCustomerIdx: index('idx_teams_polar_customer').on(t.polarCustomerId),
  })
);

// Who may manage a team. An admin need not hold a seat — somebody can pay for
// their team without using Talyn themselves.
export const teamAdmins = pgTable(
  'team_admins',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.teamId, t.userId] }),
    userIdx: index('idx_team_admins_user').on(t.userId),
  })
);

// One row per seat. Keyed by the numeric GitHub id so a seat can be assigned
// before its holder signs up, and survives a login rename. UNIQUE on that id:
// one team per person, so nobody is paid for twice and "who pays for me" has
// exactly one answer.
export const teamSeats = pgTable(
  'team_seats',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    githubUserId: bigint('github_user_id', { mode: 'number' }).notNull(),
    // Display only, captured at assignment. The id is the identity.
    githubLogin: text('github_login').notNull(),
    avatarUrl: text('avatar_url'),
    source: text('source').notNull().default('named'), // 'named' | 'org'
    assignedByUserId: text('assigned_by_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    githubUserUq: uniqueIndex('uq_team_seats_github_user').on(t.githubUserId),
    teamIdx: index('idx_team_seats_team').on(t.teamId),
  })
);

// ---------- Teams and Spaces (migration 0116) ----------
//
// A team is the multiplayer entity. Members are keyed by the numeric GitHub id,
// so an invite works before sign-up; `user_id` is filled at the first read.
// A space holds sessions and tasks, and each one still runs in its creator's
// own workspace. All three tables are backend-pool-only: RLS on, no policy, no
// talyn_backend grant. Access goes through `services/teams/access.ts`.
export const teamMembers = pgTable(
  'team_members',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    githubUserId: bigint('github_user_id', { mode: 'number' }).notNull(),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    githubLogin: text('github_login').notNull(),
    avatarUrl: text('avatar_url'),
    role: text('role').notNull().default('member'), // TeamRole
    source: text('source').notNull().default('invite'), // TeamMemberSource
    /** The member's own workspace that hosts and pays for their work in this team. */
    homeWorkspaceId: text('home_workspace_id').references((): AnyPgColumn => workspaces.id, {
      onDelete: 'set null',
    }),
    invitedByUserId: text('invited_by_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    teamGithubUq: uniqueIndex('uq_team_members_team_github').on(t.teamId, t.githubUserId),
    userIdx: index('idx_team_members_user').on(t.userId),
    githubUserIdx: index('idx_team_members_github_user').on(t.githubUserId),
  })
);

/**
 * Team invites by email (migration 0147). The row waits for the person to
 * open the emailed link and accept with their GitHub sign-in; accepting adds
 * their `team_members` row. Only a hash of the link token is stored.
 */
export const teamInvites = pgTable(
  'team_invites',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    tokenHash: text('token_hash').notNull(),
    invitedByUserId: text('invited_by_user_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedByUserId: text('accepted_by_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    tokenHashUq: uniqueIndex('uq_team_invites_token_hash').on(t.tokenHash),
    pendingEmailUq: uniqueIndex('uq_team_invites_pending_email')
      .on(t.teamId, t.email)
      .where(sql`${t.acceptedAt} IS NULL`),
  })
);

export const spaces = pgTable(
  'spaces',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color'),
    image: text('image'),
    createdByUserId: text('created_by_user_id'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    teamIdx: index('idx_spaces_team').on(t.teamId),
  })
);

/**
 * A person's own mute of a space's notifications (migration 0151). A row means
 * muted. It applies to their phone pushes and their desktop and web alerts.
 */
export const spaceNotificationMutes = pgTable(
  'space_notification_mutes',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'space_notification_mutes_pk', columns: [t.userId, t.spaceId] }),
  })
);

export const spacePhoneNotificationPreferences = pgTable(
  'space_phone_notification_preferences',
  {
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    spaceId: text('space_id').notNull().references(() => spaces.id, { onDelete: 'cascade' }),
    categories: jsonb('categories').$type<import('@talyn/shared').SpacePhoneNotificationCategories>().notNull(),
  },
  (t) => ({
    pk: primaryKey({ name: 'space_phone_notification_preferences_pk', columns: [t.userId, t.spaceId] }),
  })
);

/** The space's repo picker. */
export const spaceRepositories = pgTable(
  'space_repositories',
  {
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    repoFullName: text('repo_full_name').notNull(),
    githubRepoId: bigint('github_repo_id', { mode: 'number' }),
    addedByUserId: text('added_by_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.spaceId, t.repoFullName] }),
  })
);

// ---------- Usage billing (migration 0110) ----------
//
// The box-hour ledger and USD credits. Money is integer micro-dollars, usage
// is integer weighted seconds (see packages/shared/src/pricing.ts). Every
// table is backend-pool-only, like the team tables: RLS on, no policy, no
// talyn_backend grant. No jsonb anywhere, and budget reads are counters, so a
// hot path reads one row.

/**
 * One stretch of time a fleet box runs. At most one open interval per box
 * (the partial unique index), and `billed_through` is the charge step's CAS
 * cursor, so two replicas never bill the same seconds.
 */
export const usageIntervals = pgTable(
  'usage_intervals',
  {
    id: text('id').primaryKey(),
    // No FK, like billing_events: the audit must survive an account wipe.
    ownerId: text('owner_id').notNull(),
    workspaceId: text('workspace_id'),
    subjectKind: text('subject_kind').notNull(), // UsageSubjectKind
    subjectId: text('subject_id').notNull(),
    sandboxId: text('sandbox_id').notNull(),
    size: text('size').notNull(), // SandboxSize
    // SIZE_WEIGHT at open time, for audit. The charge math reads `size`.
    weight: numeric('weight', { precision: 4, scale: 2 }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'), // EndReason
    billedThrough: timestamp('billed_through', { withTimezone: true }).notNull(),
    billedWsec: bigint('billed_wsec', { mode: 'number' }).notNull().default(0),
    /** The highest memory the box used in this interval (MiB), raised by the usage sweep. Null: no reading yet. */
    peakMemUsedMib: integer('peak_mem_used_mib'),
    /** A teammate who prompted the session and pays for this interval. `ownerId` is then that teammate. */
    payerUserId: text('payer_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    openUq: uniqueIndex('uq_usage_intervals_open').on(t.sandboxId).where(sql`${t.endedAt} IS NULL`),
    ownerOpenIdx: index('idx_usage_intervals_owner_open').on(t.ownerId).where(sql`${t.endedAt} IS NULL`),
    unbilledIdx: index('idx_usage_intervals_unbilled')
      .on(t.ownerId)
      .where(sql`${t.endedAt} IS NULL OR ${t.billedThrough} < ${t.endedAt}`),
    ownerStartedIdx: index('idx_usage_intervals_owner_started').on(t.ownerId, t.startedAt),
  })
);

/** One owner's usage in one monthly period. Counters, stamped once per threshold. */
export const usagePeriods = pgTable(
  'usage_periods',
  {
    ownerId: text('owner_id').notNull(),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
    tier: text('tier').notNull(), // PlanTier
    includedWsec: bigint('included_wsec', { mode: 'number' }).notNull(),
    usedWsec: bigint('used_wsec', { mode: 'number' }).notNull().default(0),
    creditMicrosUsed: bigint('credit_micros_used', { mode: 'number' }).notNull().default(0),
    // Overage the credits could not cover (a turn or task that finished after
    // the budget ran out). Recorded, not billed.
    uncoveredMicros: bigint('uncovered_micros', { mode: 'number' }).notNull().default(0),
    // Weighted seconds that usage resets moved out of used_wsec this period.
    // used_wsec + reset_used_wsec is everything the period ran.
    resetUsedWsec: bigint('reset_used_wsec', { mode: 'number' }).notNull().default(0),
    alert50At: timestamp('alert_50_at', { withTimezone: true }),
    alert80At: timestamp('alert_80_at', { withTimezone: true }),
    alert100At: timestamp('alert_100_at', { withTimezone: true }),
    exhaustedAt: timestamp('exhausted_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'usage_periods_pkey', columns: [t.ownerId, t.periodStart] }),
  })
);

/**
 * One paid usage reset (a one-time Polar order). Unique on the order id, so a
 * redelivered `order.paid` resets once. A refund that arrives first leaves a
 * row with `period_start` NULL, so the late `order.paid` does nothing.
 */
export const usageResets = pgTable(
  'usage_resets',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    polarOrderId: text('polar_order_id').notNull(),
    tier: text('tier').notNull(), // UsageResetTier the order paid for
    periodStart: timestamp('period_start', { withTimezone: true }),
    usedBeforeWsec: bigint('used_before_wsec', { mode: 'number' }).notNull().default(0),
    includedWsec: bigint('included_wsec', { mode: 'number' }).notNull().default(0),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    polarOrderUq: uniqueIndex('uq_usage_resets_polar_order').on(t.polarOrderId),
    ownerPeriodIdx: index('idx_usage_resets_owner_period').on(t.ownerId, t.periodStart),
  })
);

/** USD credit from one purchase or grant, with its own expiry. */
export const creditLots = pgTable(
  'credit_lots',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    totalMicros: bigint('total_micros', { mode: 'number' }).notNull(),
    remainingMicros: bigint('remaining_micros', { mode: 'number' }).notNull(),
    source: text('source').notNull(), // CreditLotSource
    polarOrderId: text('polar_order_id'),
    purchasedAt: timestamp('purchased_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    polarOrderUq: uniqueIndex('uq_credit_lots_polar_order').on(t.polarOrderId),
    ownerLiveIdx: index('idx_credit_lots_owner_live')
      .on(t.ownerId, t.expiresAt)
      .where(sql`${t.remainingMicros} > 0`),
  })
);

/** Append-only audit of every credit movement. Never read on a hot path. */
export const creditLedger = pgTable(
  'credit_ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ownerId: text('owner_id').notNull(),
    lotId: text('lot_id').references(() => creditLots.id, { onDelete: 'set null' }),
    deltaMicros: bigint('delta_micros', { mode: 'number' }).notNull(),
    // 'purchase' | 'auto_topup' | 'grant' | 'burn' | 'expire' | 'refund'
    reason: text('reason').notNull(),
    intervalId: text('interval_id'),
    periodStart: timestamp('period_start', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    ownerIdx: index('idx_credit_ledger_owner').on(t.ownerId, t.createdAt),
  })
);

/** An owner's auto top-up policy and its monthly spend counter. */
export const autoTopupSettings = pgTable('auto_topup_settings', {
  ownerId: text('owner_id').primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  triggerMicros: bigint('trigger_micros', { mode: 'number' }).notNull().default(5_000_000),
  pack: text('pack').notNull().default('25'), // CreditPackId
  monthlyLimitMicros: bigint('monthly_limit_micros', { mode: 'number' }).notNull().default(100_000_000),
  // 'YYYY-MM' (UTC) that month_spent_micros belongs to.
  monthKey: text('month_key'),
  monthSpentMicros: bigint('month_spent_micros', { mode: 'number' }).notNull().default(0),
  // CAS claim: one charge at a time.
  inflightOrderId: text('inflight_order_id'),
  inflightStartedAt: timestamp('inflight_started_at', { withTimezone: true }),
  lastFailure: text('last_failure'),
  lastFailureAt: timestamp('last_failure_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------- Admin audit log (operator console) ----------
//
// One row per mutating action taken from admin.talyn.dev — and per read of
// another tenant's task transcript, which is the single most sensitive read
// on that surface. `is_admin` used to gate a read-only debug panel; it now
// gates draining a fleet host, comping an account and granting admin, and
// what makes that defensible is being able to answer "who, when, why"
// afterwards.
//
// Same backend-pool-only posture as billing_events: RLS on, no policy, no
// grant, so a JWT connection can never read it. `actor_id` has no FK and
// `actor_email` is denormalised so the trail outlives an account wipe and
// still names a person afterwards. See 0039 for the two write shapes
// (pending-then-settle for remote calls, one transaction for local ones).
export const adminAuditLog = pgTable(
  'admin_audit_log',
  {
    id: text('id').primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    actorId: text('actor_id').notNull(),
    actorEmail: text('actor_email').notNull(),
    // The AdminAuditAction union in @talyn/shared is this column's contract.
    action: text('action').notNull(),
    targetKind: text('target_kind').notNull(), // host|run|golden|user|workspace|task
    targetId: text('target_id').notNull(),
    reason: text('reason').notNull(),
    params: jsonb('params'),
    before: jsonb('before'),
    after: jsonb('after'),
    outcome: text('outcome').notNull(), // 'pending' | 'ok' | 'error'
    error: text('error'),
    durationMs: integer('duration_ms'),
    requestId: text('request_id'),
    ip: text('ip'),
    userAgent: text('user_agent'),
  },
  (t) => ({
    atIdx: index('idx_admin_audit_at').on(t.at),
    actorIdx: index('idx_admin_audit_actor').on(t.actorId, t.at),
    targetIdx: index('idx_admin_audit_target').on(t.targetKind, t.targetId, t.at),
  })
);

// ---------- Workspaces ----------

export const workspaces = pgTable(
  'workspaces',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    logo: jsonb('logo'),
    settings: jsonb('settings').notNull().default({}),
    // The owner's order for the workspace list (the context rail). Null sorts
    // last, by name, so a new workspace needs no position.
    position: integer('position'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    ownerIdx: index('idx_workspaces_owner').on(t.ownerId),
  })
);

// ---------- Repositories ----------

export const repositories = pgTable(
  'repositories',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    url: text('url').notNull(),
    defaultBranch: text('default_branch').notNull().default('main'),
    settings: jsonb('settings').$type<RepositorySettings>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workspaceIdx: index('idx_repositories_workspace').on(t.workspaceId),
  })
);

// ---------- Integrations ----------

export const integrations = pgTable(
  'integrations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    config: jsonb('config').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workspaceTypeUq: uniqueIndex('uq_integrations_workspace_type').on(t.workspaceId, t.type),
  })
);

// ---------- Fleet accounts ----------
//
// One Claude or Codex credential of a workspace's Talyn Fleet, in priority
// order (migration 0079). `credential` holds encrypted envelopes only and is
// never selected by a list: read it through `services/selfHosted/accounts.ts`,
// whose status projection leaves it out.
export const fleetAccounts = pgTable(
  'fleet_accounts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** 'claude' | 'codex'. */
    agent: text('agent').notNull(),
    /** 'claude_oauth' | 'anthropic_key' | 'codex_oauth' | 'openai_key'. */
    kind: text('kind').notNull(),
    label: text('label').notNull(),
    /** 1 is tried first. Not unique, so a reorder can rewrite every row in one statement. */
    priority: integer('priority').notNull(),
    credential: jsonb('credential').$type<FleetAccountCredential>().notNull(),
    reauthRequiredAt: timestamp('reauth_required_at', { withTimezone: true }),
    quotaExhausted: jsonb('quota_exhausted').$type<ExhaustedQuotaRecord | null>(),
    usage: jsonb('usage').$type<FleetAccountUsage | null>(),
    /** The models the credential can run, as the vendor listed them. Claude only. */
    models: jsonb('models').$type<FleetAccountModels | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workspaceAgentPriorityIdx: index('idx_fleet_accounts_workspace_agent_priority').on(
      t.workspaceId,
      t.agent,
      t.priority,
    ),
  })
);

// ---------- PostHog OAuth (PKCE) states ----------
//
// In-flight authorization codes for the PostHog Code OAuth connect flow. In
// Postgres rather than a process-local Map (which is what the older GitHub App
// flow uses) because the row holds the PKCE `code_verifier`: every deploy runs
// two instances at once, and a callback landing on the instance that didn't mint
// the state would have no way to redeem the code. Single-use and short-lived —
// PostHog expires the authorization code itself after 5 minutes.
export const posthogOauthStates = pgTable(
  'posthog_oauth_states',
  {
    /** The opaque `state` parameter — and the whole CSRF defence. */
    state: text('state').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Who consented. The callback carries no session, so this row is the only
     *  record of that, and it's who the cloud environment gets provisioned for. */
    userId: text('user_id').notNull(),
    /** PKCE verifier, encrypted (services/tokenCrypto.ts): useless alone, but it
     *  completes the exchange if paired with a leaked authorization code. */
    codeVerifierEnc: jsonb('code_verifier_enc').notNull(),
    /** The instance being authorized, pinned at start so the callback can't
     *  redirect the token exchange somewhere else. */
    host: text('host').notNull(),
    /** 'web' | 'desktop' — chooses how the flow ends, recorded server-side. */
    client: text('client').notNull().default('desktop'),
    /** The mobile app's allowlisted URL base, or null (migration 0127). */
    mobileReturn: text('mobile_return'),
    /** 'posthog_code' | 'posthog_inbox' — which connection the flow writes.
     *  Both flows share the callback URL; each refuses the other's state
     *  (migration 0138). */
    kind: text('kind').notNull().default('posthog_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    expiresAtIdx: index('idx_posthog_oauth_states_expires_at').on(t.expiresAt),
  })
);

// ---------- GitHub App installations ----------
//
// App-owned, NOT workspace-scoped: a single GitHub App installation (on a user
// or org) can back PRs across many workspaces/owners, and one webhook delivery
// must resolve its installation without a per-workspace scan. `installationId`
// is GitHub's numeric id, stored as text per the IDs-are-text convention.
// `repoFullNames` is the App's selected-repo allowlist for this installation —
// the webhook receiver's cheap ownership filter reads it to drop deliveries for
// repos nobody watches. `suspendedAt` set ⇒ delivery is dropped+acked (pause
// for inactive accounts, or GitHub-side suspension). No RLS: this is global
// infrastructure read by the webhook pipeline running as the privileged pool.
export const githubInstallations = pgTable('github_installations', {
  installationId: text('installation_id').primaryKey(),
  accountLogin: text('account_login').notNull(),
  accountType: text('account_type').notNull(), // 'User' | 'Organization'
  repoFullNames: jsonb('repo_full_names').notNull().default([]),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------- Environments ----------

// A cloud-only environment is a secret-free marker, one per connected
// cloud provider (auto-provisioned on integration connect). It carries no
// daemon state — the `type` (a CloudProviderType) is all a task needs to
// resolve its provider; per-workspace credentials live on `integrations`.
export const environments = pgTable(
  'environments',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // CloudProviderType: 'selfhosted' (Talyn Fleet) + 'posthog_code' (live),
    // 'codex_cloud' (deferred). See docs/CLOUD_PROVIDERS.md.
    type: text('type').notNull(),
    status: text('status').notNull().default('connected'),
    config: jsonb('config').notNull(),
    lastConnected: timestamp('last_connected', { withTimezone: true }),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    ownerIdx: index('idx_environments_owner').on(t.ownerId),
  })
);

// ---------- Tasks ----------

export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    type: text('type').notNull(), // 'code_writing' | 'pr_response' | 'pr_review'
    status: text('status').notNull().default('pending'),
    priority: text('priority').notNull().default('medium'),
    title: text('title').notNull(),
    description: text('description').notNull(),
    prompt: text('prompt'),
    // The cloud-marker env this task is delegated to (resolves its
    // provider). `set null` if the marker is removed.
    assignedEnvironmentId: text('assigned_environment_id').references(
      () => environments.id,
      { onDelete: 'set null' }
    ),
    repositoryId: text('repository_id').references(() => repositories.id, {
      onDelete: 'set null',
    }),
    /**
     * The pull request this task is working, when it has one.
     *
     * The authoritative link, and deliberately the reverse of
     * `pull_requests.task_id`: a PR accumulates MANY tasks over its life, and
     * that column holds only the most recent one (every dispatch overwrites
     * it). Asking "is anything already working this PR?" through a
     * one-to-one column can only answer for the last writer, which is how the
     * auto-keep watcher ended up firing three concurrent runs at the same PR.
     * Query this instead.
     *
     * `set null` rather than cascade: un-watching a PR deletes its row, and a
     * task record is the history of work that actually ran — it outlives the
     * PR being tracked.
     */
    // `AnyPgColumn` is required, not decorative: tasks and pull_requests now
    // reference each other, and without an explicit annotation on the cycle
    // TypeScript cannot infer either table's type (TS7022).
    pullRequestId: text('pull_request_id').references((): AnyPgColumn => pullRequests.id, {
      onDelete: 'set null',
    }),
    branch: text('branch'),
    /**
     * JSONL event log of `AgentEvent` objects (from @talyn/shared) —
     * the cloud run's transcript, ingested by the provider's streamer.
     */
    transcript: jsonb('transcript'),
    result: jsonb('result'),
    metadata: jsonb('metadata'),
    /** The space this task is in (migration 0116). Null: Personal. */
    spaceId: text('space_id').references((): AnyPgColumn => spaces.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => ({
    workspaceIdx: index('idx_tasks_workspace').on(t.workspaceId),
    spaceIdx: index('idx_tasks_space').on(t.spaceId).where(sql`${t.spaceId} IS NOT NULL`),
    statusIdx: index('idx_tasks_status').on(t.status),
    repositoryIdx: index('idx_tasks_repository').on(t.repositoryId),
    // Drives the "is a run already working this PR?" guard, which every
    // dispatch path consults before creating a task.
    pullRequestIdx: index('idx_tasks_pull_request').on(t.pullRequestId),
  })
);

// ---------- MCP tokens ----------
//
// Long-lived personal access tokens that authenticate the hosted MCP
// endpoint (`/api/v1/mcp`). Minted from the desktop "MCP server" settings
// page (gated behind the user's GitHub login) so a Claude client can drive
// FastOwl without pasting a short-lived Supabase JWT.
//
// We store only a SHA-256 hash of the token — the plaintext is shown to the
// user exactly once at creation. `token_prefix` is the human-readable head
// (e.g. `talyn_mcp_ab12`) kept for the settings list so a user can tell their
// tokens apart without us holding the secret.
export const mcpTokens = pgTable(
  'mcp_tokens',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    tokenHash: text('token_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => ({
    // The validate path looks tokens up by hash on the unscoped pool, so this
    // is the hot index. Unique so a hash collision can never authenticate two.
    tokenHashUq: uniqueIndex('uq_mcp_tokens_token_hash').on(t.tokenHash),
    ownerIdx: index('idx_mcp_tokens_owner').on(t.ownerId),
  })
);

// ---------- Public API tokens (migration 0100) ----------
//
// Personal access tokens for `/v1`. The SHA-256 of the token is stored, never
// the plaintext. Backend-pool-only (RLS on, no policy): the `/v1` requests have
// no JWT, and the management routes scope every query to the caller.

export const apiTokens = pgTable(
  'api_tokens',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    tokenHash: text('token_hash').notNull(),
    scopes: text('scopes').array().notNull(),
    // NULL: every workspace of the owner.
    workspaceIds: text('workspace_ids').array(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdByIp: text('created_by_ip'),
  },
  (t) => ({
    tokenHashUq: uniqueIndex('uq_api_tokens_token_hash').on(t.tokenHash),
    ownerIdx: index('idx_api_tokens_owner').on(t.ownerId),
  })
);

// One row per `Idempotency-Key` a token sent on a create. Expires after 24 h.
export const apiIdempotencyKeys = pgTable(
  'api_idempotency_keys',
  {
    tokenId: text('token_id')
      .notNull()
      .references(() => apiTokens.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    // 'in_progress' | 'completed'
    status: text('status').notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.tokenId, t.key], name: 'api_idempotency_keys_pkey' }),
    createdIdx: index('idx_api_idempotency_keys_created').on(t.createdAt),
  })
);

// ---------- Public API webhooks (migration 0101) ----------
//
// Outbound webhooks. Backend-pool-only like the token tables: the delivery
// worker and the dispatcher have no request to scope by. See
// services/apiWebhooks/.

export const apiWebhookEndpoints = pgTable(
  'api_webhook_endpoints',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // NULL: every workspace of the owner.
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    description: text('description'),
    // Empty: every event type.
    eventTypes: text('event_types').array().notNull().default(sql`'{}'::text[]`),
    secretEnc: jsonb('secret_enc').$type<EncryptedEnvelope>().notNull(),
    previousSecretEnc: jsonb('previous_secret_enc').$type<EncryptedEnvelope | null>(),
    previousSecretExpiresAt: timestamp('previous_secret_expires_at', { withTimezone: true }),
    enabled: boolean('enabled').notNull().default(true),
    disabledReason: text('disabled_reason'),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    failingSince: timestamp('failing_since', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    ownerIdx: index('idx_api_webhook_endpoints_owner').on(t.ownerId),
  })
);

export const apiWebhookDeliveries = pgTable(
  'api_webhook_deliveries',
  {
    id: text('id').primaryKey(),
    endpointId: text('endpoint_id')
      .notNull()
      .references(() => apiWebhookEndpoints.id, { onDelete: 'cascade' }),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    // 'pending' | 'succeeded' | 'failed' | 'abandoned'
    status: text('status').notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    // The schedule AND the lease: a claim moves it 60 seconds ahead.
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    claimToken: text('claim_token'),
    lastResponseStatus: integer('last_response_status'),
    lastError: text('last_error'),
    lastResponseMs: integer('last_response_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => ({
    endpointEventUq: uniqueIndex('uq_api_webhook_deliveries_endpoint_event').on(t.endpointId, t.eventId),
    dueIdx: index('idx_api_webhook_deliveries_due').on(t.nextAttemptAt).where(sql`${t.status} = 'pending'`),
    endpointCreatedIdx: index('idx_api_webhook_deliveries_endpoint_created').on(t.endpointId, t.createdAt, t.id),
    createdIdx: index('idx_api_webhook_deliveries_created').on(t.createdAt),
  })
);

// The last state announced for a session or a pull request: `session:<id>` / `pull_request:<id>`.
export const apiWebhookObjectStates = pgTable(
  'api_webhook_object_states',
  {
    objectKey: text('object_key').primaryKey(),
    fingerprint: text('fingerprint').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    updatedIdx: index('idx_api_webhook_object_states_updated').on(t.updatedAt),
  })
);

// ---------- Global settings (key/value) ----------

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------- Release notes ("What's new") ----------
//
// One row per published release, written ONCE by the publish workflow after
// electron-builder has created the GitHub release, and read by every client to
// decide whether to open the What's new modal.
//
// Global content, so no owner column and no workspace column: what shipped in
// 0.2.61 is the same fact for everybody. The read route runs pre-ownerScope
// for that reason.
//
// `highlights` is empty for a nightly that carried nothing user-facing. The row
// still exists — it is what keeps the `?since=` window honest and stops CI
// re-summarising a version it has already looked at.
export const releaseNotes = pgTable(
  'release_notes',
  {
    /** `X.Y.Z`, the release tag without the `v`. */
    version: text('version').primaryKey(),
    /** `versionSortKey(version)` from @talyn/shared — the orderable form.
     *  Stored rather than derived because `?since=` is a range scan and
     *  `"0.2.9" > "0.2.10"` as text. */
    sortKey: bigint('sort_key', { mode: 'number' }).notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
    highlights: jsonb('highlights').$type<ReleaseHighlight[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    sortKeyIdx: index('idx_release_notes_sort_key').on(t.sortKey),
  })
);

// ---------- Pull requests (DB-as-cache) ----------

/**
 * One row per user-authored open PR in a watched repo, plus any PR ever
 * opened by a task (kept after merge/close for filtering).
 *
 * This is a CACHE, not a source of truth — `last_polled_at` drives a
 * TTL the prCache layer enforces. Fresh row → return it; stale → fetch
 * from GitHub via the batched GraphQL helper, upsert, return.
 *
 * Only minimal fields are persisted. Per-check rows, file lists, and
 * raw GraphQL payloads are NOT stored — the detail-view tabs always
 * fetch fresh on open. Keeps row size bounded (~2 KB) and avoids an
 * "out of date forever" failure mode if the polling loop ever stalls.
 *
 * Event-cursor columns (`last_review_id`, etc.) survive backend restart
 * so review/comment/CI deltas don't false-fire after every deploy —
 * the in-memory state map the old prMonitor used baseline-reset on
 * boot, which is how a restart could lose unread events.
 */
export const pullRequests = pgTable(
  'pull_requests',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    repositoryId: text('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    /**
     * Set when this PR was opened by a FastOwl task. Lets the task
     * screen pill render off this row, and lets the user filter
     * "merged PRs from my old tasks" on the GitHub page.
     */
    taskId: text('task_id').references((): AnyPgColumn => tasks.id, {
      onDelete: 'set null',
    }),
    owner: text('owner').notNull(),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    state: text('state').notNull(), // 'open' | 'closed' | 'merged'
    /**
     * True when this PR is awaiting the connected user's review: they're a
     * requested reviewer (directly or via a team) AND haven't reviewed it
     * yet. The monitor reconciles this every poll, so it clears once the
     * user submits a review — which is what keeps an approved PR off the
     * GitHub page's "Review" list even when GitHub leaves a team review
     * request standing.
     */
    reviewRequested: boolean('review_requested').notNull().default(false),
    /**
     * When this PR ENTERED the review-requested cohort, and when it left.
     *
     * The honest basis for "how long have I been sitting on this": a PR opened
     * three weeks ago that a reviewer was added to yesterday has waited a day,
     * and `created_at` says three weeks. Adding a reviewer to an old PR is
     * routine, so that gap is the common case rather than an edge one.
     *
     * Written ONLY on the transition, in `reconcileRelationshipFlags` — a
     * `true -> true` tick must leave `firstSeenAt` alone, or every PR looks
     * brand new on every poll and the age signal collapses to zero for
     * everybody.
     *
     * `clearedAt` is the outcome half and is deliberately kept even though the
     * Reviews list never reads it: a cleared PR has left the list. It is the
     * only record that the review happened at all, because most reviews are
     * submitted on github.com and the app never sees them.
     */
    reviewRequestedFirstSeenAt: timestamp('review_requested_first_seen_at', {
      withTimezone: true,
    }),
    reviewRequestedClearedAt: timestamp('review_requested_cleared_at', {
      withTimezone: true,
    }),
    /**
     * True when the PR was opened by the connected user. Drives the "Mine"
     * tab independently of {@link reviewRequested} (a PR can be neither —
     * e.g. one the user already reviewed — and then belongs to neither tab).
     */
    authored: boolean('authored').notNull().default(false),
    /**
     * True when the user manually added this PR to their list to track its CI /
     * mergeable state — typically a PR someone ELSE authored. A separate column
     * from {@link authored} on purpose: `reconcileRelationshipFlags` rewrites
     * `authored`/`reviewRequested` from the GitHub searches on every poll, so a
     * faked `authored = true` would be cleared within one tick — and would also
     * arm the commit-pushing auto-keep-mergeable watcher on someone else's
     * branch (see prCache's upsertRow). Nothing in the monitor writes this
     * column; only the two /watch routes do.
     */
    watching: boolean('watching').notNull().default(false),
    /**
     * When the user hid this PR from the Reviews tab, or NULL when it is
     * visible. A timestamp rather than a boolean because it is the only record
     * of the choice: nothing else writes it, and "when did I decide to skip
     * this" is the question anyone asks when the count looks wrong.
     *
     * Hiding is STICKY — Tom's call. It does not touch {@link reviewRequested}
     * (the user is still a requested reviewer, and the monitor would rewrite
     * that flag within a tick anyway), and nothing clears it automatically: not
     * a re-request, not a new commit. Only the user, through the Reviews tab's
     * hidden list.
     *
     * The consequence is that this column must OUTLIVE the cohort. A row that
     * carries a hide is therefore treated as referenced by the un-watch route's
     * delete-when-unreferenced check — dropping it would forget the choice and
     * silently unhide the PR the next time GitHub asks.
     */
    reviewHiddenAt: timestamp('review_hidden_at', { withTimezone: true }),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
    /**
     * Drives the TTL: prCache returns this row if `last_polled_at` is
     * within the focused (30s) or unfocused (60s) window. Bumped on
     * every successful poll, regardless of whether anything changed.
     */
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * Lightweight summary for instant rendering on the GitHub page +
     * task pill. Shape:
     *   {
     *     title, author, draft,
     *     headBranch, baseBranch, headSha, updatedAt,
     *     mergeable, mergeStateStatus, reviewDecision,
     *     blockingReason: 'mergeable' | 'merge_conflicts'
     *                   | 'changes_requested' | 'checks_failed'
     *                   | 'checks_failed_optional' | 'blocked' | 'behind'
     *                   | 'needs_human' | 'unknown',
     *     ciStatus, humanGates,   (the CI picture alone — see checkVerdict.ts)
     *     checksTotal, checksPassed, checksFailed,
     *     checksInProgress, checksSkipped
     *   }
     */
    lastSummary: jsonb('last_summary').notNull().default({}),
    /**
     * The PR description, cached verbatim off the same GraphQL fetch that
     * fills {@link lastSummary}. Its own column rather than a key in that
     * blob: the watcher, the merge-queue broadcast/executor and the monitor
     * read `last_summary` on every tick and none of them want a description.
     * NULL until the first post-migration poll, and only ever re-written when
     * the text actually differs (see prCache's upsertRow).
     *
     * Read by the detail panel's description fetch, which is a pure row read
     * and therefore returns while the live fetch is still in flight. Not in
     * any list projection — one open panel must not cost every tracked PR's
     * description on every list load.
     */
    body: text('body'),
    /**
     * When true, a background watcher keeps this PR mergeable: it repeatedly
     * fires a cloud "fix every blocker" run whenever the PR has a blocker and
     * no run is in flight, indefinitely — including conflicts that surface days
     * later. Survives backend restarts (the watch can span days).
     */
    autoKeepMergeable: boolean('auto_keep_mergeable').notNull().default(false),
    /**
     * Watcher bookkeeping for the runaway guard. Shape:
     *   {
     *     attempts: number,        // consecutive auto-runs that left it un-mergeable
     *     lastAutoTaskId?: string, // the run the watcher most recently launched
     *     accounted?: boolean,     // whether lastAutoTaskId's result was folded in
     *     pausedAt?: string        // ISO time we paused after 3 failed attempts
     *   }
     * `attempts` resets to 0 once the PR is observed mergeable, so a problem
     * that appears after a clean state gets a fresh batch of attempts.
     */
    autoMergeState: jsonb('auto_merge_state'),
    /**
     * When true, this PR is in the FastOwl merge queue: the merge-queue
     * processor merges it (per {@link mergeMethod}) as soon as it's clean,
     * serialized per (repo, base branch). On conflict / behind / blocked it
     * fires the same cloud "fix every blocker" run the watcher uses, then
     * merges. The PR drops off the queue once merged.
     */
    mergeQueued: boolean('merge_queued').notNull().default(false),
    /**
     * FIFO ordering within a (repo, base) group — oldest queued first. NULL
     * when not queued. A timestamp rather than an explicit position so
     * add / remove / drop-on-merge never renumbers siblings.
     */
    mergeQueuedAt: timestamp('merge_queued_at', { withTimezone: true }),
    /** Merge method used when this PR's turn comes. */
    mergeMethod: text('merge_method').notNull().default('squash'),
    /**
     * Processor bookkeeping. Shape:
     *   {
     *     attempts: number,        // consecutive fix-runs that left it un-mergeable
     *     lastFixTaskId?: string,  // the run the processor most recently launched
     *     accounted?: boolean,     // whether lastFixTaskId's result was folded in
     *     status: 'waiting' | 'fixing' | 'merging' | 'blocked',
     *     lastError?: string,
     *     lastErrorAt?: string
     *   }
     */
    mergeQueueState: jsonb('merge_queue_state'),
    // Event cursors — NULL until the first poll has populated them.
    lastReviewId: text('last_review_id'),
    lastReviewCommentId: text('last_review_comment_id'),
    lastCommentId: text('last_comment_id'),
    /**
     * Hash of `head_sha + sorted check states` — bumps whenever a
     * push lands or any check transitions. Cheaper than diffing the
     * whole rollup payload.
     */
    lastCheckDigest: text('last_check_digest'),
    /**
     * SHA-1 of the `last_summary` blob + the four event cursors. Lets the
     * poller skip re-writing the ~2 KB TOASTed `last_summary` (and its cursor
     * columns) when a poll produced byte-identical content — it then bumps only
     * the TTL timestamp, avoiding the WAL + TOAST churn that was depleting the
     * Supabase disk-IO budget. NULL until the first post-migration poll.
     */
    lastSummaryDigest: text('last_summary_digest'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // One row per (workspace, repo, number). Upsert key for the
    // poller — same PR seen twice in one tick must not double-insert.
    repoNumberIdx: index('idx_pull_requests_repo_number').on(sql`lower(${t.owner})`, sql`lower(${t.repo})`, t.number),
    workspaceRepoNumberUq: uniqueIndex('uq_pull_requests_workspace_repo_number').on(
      t.workspaceId,
      t.repositoryId,
      t.number
    ),
    workspaceIdx: index('idx_pull_requests_workspace').on(t.workspaceId),
    repositoryIdx: index('idx_pull_requests_repository').on(t.repositoryId),
    taskIdx: index('idx_pull_requests_task').on(t.taskId),
    // Drives the scheduler's "fetch the stalest PR first" policy.
    stateLastPolledIdx: index('idx_pull_requests_state_last_polled').on(
      t.state,
      t.lastPolledAt
    ),
  })
);

/**
 * Per-check state for the incremental check-count fast path. One row per
 * (repo, head commit, check name) — a re-run of a name upserts in place, so the
 * table is self-deduping (mirrors `dedupeLatestCheckByName`). Fed by `check_run`
 * webhooks; a PR's pill counts are derived from a `GROUP BY` here instead of a
 * GraphQL `refreshPr`. Pruned on close/merge/force-push + a TTL sweep, so it
 * only ever holds checks for currently-open, currently-tracked PRs.
 *
 * Workspace-independent: checks belong to a commit, shared by every workspace
 * tracking the PR. Backend-derived state read by the privileged pool role —
 * never shipped to the desktop (only the derived counts are), so RLS stays off,
 * like the other infra tables. See docs/INCREMENTAL_CHECK_COUNTS.md.
 */
/**
 * The external merge queue's submit COMMAND, per repo. Durable because it is a
 * DOOR, not a cache: trunk names `/trunk merge` only while a PR is unsubmitted,
 * so on a PR whose comment has moved on this row is the only way to find it —
 * and a process-local memo is empty after every deploy. See migration 0044.
 */
export const externalQueueSubmitRoutes = pgTable('external_queue_submit_routes', {
  /** `owner/repo`, lowercased — the GitHub repo, workspace-independent. */
  repoFullName: text('repo_full_name').primaryKey(),
  /** ExternalQueueProvider — 'trunk' today. */
  provider: text('provider').notNull(),
  /** Verbatim comment body that submits a PR (e.g. `/trunk merge`). */
  command: text('command').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const prCheckStates = pgTable(
  'pr_check_states',
  {
    id: text('id').primaryKey(),
    /** `owner/repo`, lowercased — the GitHub repo, workspace-independent. */
    repoFullName: text('repo_full_name').notNull(),
    headSha: text('head_sha').notNull(),
    /** Check / status context name — the dedupe key (re-runs of a name win). */
    name: text('name').notNull(),
    source: text('source').notNull(), // 'check_run' | 'status' | 'snapshot' (a full-fetch reseed)
    /** GitHub check_run id / status context id — debugging only. */
    externalId: text('external_id'),
    /** Normalized CheckState: success | failure | pending | in_progress | skipped. */
    state: text('state').notNull(),
    /** GitHub's per-PR required-ness, from the last full fetch. NULL = not known. */
    required: boolean('required'),
    /** GitHub's own conclusion / state before normalisation (FAILURE, ERROR, TIMED_OUT…). */
    rawState: text('raw_state'),
    /** detailsUrl / targetUrl — where a person goes to act on the check. */
    url: text('url'),
    /** Latest activity time for this check — guards against out-of-order events. */
    ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // One row per check name on a commit — re-runs upsert in place.
    repoShaNameUq: uniqueIndex('uq_pr_check_states_repo_sha_name').on(
      t.repoFullName,
      t.headSha,
      t.name
    ),
    // Drives the count aggregate + sha-scoped pruning.
    repoShaIdx: index('idx_pr_check_states_repo_sha').on(t.repoFullName, t.headSha),
  })
);

// ---------- Merge queue v2 (first-class entries + audit log) ----------

/**
 * One row per merge-queue membership. Replaces the `mergeQueueState` jsonb
 * blob on pull_requests (kept through the dual-write migration window; see
 * services/mergeQueue/). At most ONE active (non-terminal) entry per PR —
 * terminal rows (`merged`/`removed`) are retained ~30 days as history so the
 * timeline outlives membership, and a re-queue mints a FRESH entry with fresh
 * budgets (the same semantics the old manual-requeue reset had).
 *
 * Budgets (`fix_attempts`/`rerun_attempts`/`resign_attempts`) are scoped to
 * `head_sha`: a new push resets all three — the self-healing mechanic.
 *
 * Queried BOTH from the pipeline (pool role, RLS-bypassing) and from request
 * context (dual-write, list decoration, timeline — inside withOwnerScope's
 * authenticated-role transaction), so it carries the standard workspace-owner
 * RLS policy + GRANTs (0033). NOT the billing_events pool-only pattern —
 * shipping it that way aborted every request that touched it (25P02 cascade).
 */
export const mergeQueueEntries = pgTable(
  'merge_queue_entries',
  {
    id: text('id').primaryKey(),
    pullRequestId: text('pull_request_id')
      .notNull()
      .references(() => pullRequests.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    repositoryId: text('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    /**
     * Group key, denormalized so grouping/positions never read the summary
     * jsonb. Written at enqueue, refreshed on re-arm, and reconciled against
     * the PR's live base at the top of every evaluation (`evaluateEntry`) —
     * a PR can be retargeted by the user, by GitHub's delete-branch
     * auto-retarget, or by the merge stack's own retarget, and a stale key
     * strands the entry in a group nothing walks.
     */
    baseBranch: text('base_branch').notNull().default(''),
    /** Snapshot of the user's merge-method preference at enqueue. */
    mergeMethod: text('merge_method').notNull().default('squash'),
    /** EntryStatus — see services/mergeQueue/types.ts. */
    status: text('status').notNull().default('queued'),
    /** BlockedCode when status is blocked/blocked_manual. */
    blockedCode: text('blocked_code'),
    /** Human sentence for the badge tooltip / notification. */
    blockedReason: text('blocked_reason'),
    /** FIFO ordering within the (repo, base) group. */
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }).notNull().defaultNow(),
    /** Head the budgets below are scoped to. '' until first observed. */
    headSha: text('head_sha').notNull().default(''),
    fixAttempts: integer('fix_attempts').notNull().default(0),
    rerunAttempts: integer('rerun_attempts').notNull().default(0),
    resignAttempts: integer('resign_attempts').notNull().default(0),
    /**
     * Submissions to an EXTERNAL merge queue (trunk.io / GitHub native) spent
     * on this head. The provider can eject a PR (its tests fail merging with
     * the base); this bounds the resubmit loop the same way fixAttempts bounds
     * fix runs.
     */
    submitAttempts: integer('submit_attempts').notNull().default(0),
    /** Submit attempts whose CALL failed (never reached the provider) — see
     *  migration 0045 for why this is not `submit_attempts`. */
    submitRetryAttempts: integer('submit_retry_attempts').notNull().default(0),
    /**
     * Every distinct blocker signature this head has been left with by a
     * COMPLETED remediation (`string[]`, lane-prefixed — see
     * `blockerSignature` / `queueSignature` in mergeQueue/decide.ts).
     *
     * This is what bounds remediation instead of a retry count. A run that
     * leaves a signature not in this list changed something, so the queue
     * keeps going; one that reproduces a signature already here has failed at
     * a problem it already failed at, and the entry blocks. That terminates
     * without a constant: the list only grows, and it can only grow as far as
     * the PR has distinct ways of being blocked.
     */
    seenSignatures: jsonb('seen_signatures'),
    /** How the live external submission was made: 'comment' | 'label' | 'auto_merge'. */
    externalSubmitVia: text('external_submit_via'),
    /** When it was made — the fallback for telling "not picked up yet" from
     *  "the provider ignored us" while the provider itself has said nothing. */
    externalSubmittedAt: timestamp('external_submitted_at', { withTimezone: true }),
    /** The provider's own last-observed answer (ExternalQueueState) — read off
     *  its PR comment, or its labels. Drives the desktop badge and R5b/R5c. */
    externalState: text('external_state'),
    /**
     * Merge stack, batch submission: the PR NUMBER of the rung whose external
     * submission is carrying this entry. Set on every rung below the submitted
     * one, null on the submitted rung itself and on everything unstacked.
     *
     * This is what makes a covered rung hands-off. The external queue ejects
     * the WHOLE batch when anything pushes to any member, so a covered rung
     * must not be fixed, updated, re-signed or merged while the batch is live
     * — and nothing else in the entry could say that, because a covered rung's
     * own base is the rung below it (an ordinary topic branch with no gate, no
     * queue comment, and nothing to ask). Cleared when the submission ends.
     */
    externalCoveredBy: integer('external_covered_by'),
    externalStateAt: timestamp('external_state_at', { withTimezone: true }),
    /** The queue's own most-recent fix run (replaces lastFixTaskId in the blob). */
    fixTaskId: text('fix_task_id').references(() => tasks.id, { onDelete: 'set null' }),
    fixTaskAccounted: boolean('fix_task_accounted').notNull().default(true),
    fixKind: text('fix_kind'), // 'blockers' | 'resign'
    /**
     * Merge stack: the PR this entry is — or was — stacked on. Set when the
     * entry parks in `awaiting_stack` (it feeds the badge's "Waiting for
     * #123") and KEPT through the retarget, where it becomes the record of
     * which PR's commits this branch may still redundantly carry after a
     * squash-merge. Never read to make a decision. The parent EDGE is derived
     * per evaluation from the summary jsonb, never persisted; a stored edge
     * would rot exactly the way base_branch did.
     */
    stackParentNumber: integer('stack_parent_number'),
    /**
     * Retargets attempted after a stack parent merged. Counts ACTIONS, not
     * successes, so a PATCH that keeps erroring is bounded too. Deliberately
     * NOT reset by a new head — a push that reset the loop guard defeats it.
     */
    retargetAttempts: integer('retarget_attempts').notNull().default(0),
    /** Signature-probe memo — valid only while it matches the current head. */
    signingCheckedSha: text('signing_checked_sha'),
    unsignedCount: integer('unsigned_count'),
    /** GitHub native auto-merge bookkeeping (Push E). */
    automergeArmedAt: timestamp('automerge_armed_at', { withTimezone: true }),
    automergeArmedBy: text('automerge_armed_by'), // 'talyn' | 'user'
    /** A Talyn-armed auto-merge we failed to disarm — the reconciler retries. */
    pendingDisarm: boolean('pending_disarm').notNull().default(false),
    /** Crash marker: set entering 'merging', before the REST call. */
    mergeStartedAt: timestamp('merge_started_at', { withTimezone: true }),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true }),
    /** Optimistic-concurrency guard — every transition is a CAS on this. */
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // One ACTIVE entry per PR; terminal entries are retained history.
    activePrUq: uniqueIndex('uq_mqe_active_pr')
      .on(t.pullRequestId)
      .where(sql`${t.status} NOT IN ('merged','removed')`),
    // The group walk: FIFO within (repo, base).
    groupIdx: index('idx_mqe_group')
      .on(t.repositoryId, t.baseBranch, t.enqueuedAt)
      .where(sql`${t.status} NOT IN ('merged','removed')`),
    // Reconciler scans + the free-plan entitlement count.
    activeWsIdx: index('idx_mqe_active_ws')
      .on(t.workspaceId)
      .where(sql`${t.status} NOT IN ('merged','removed')`),
    inflightIdx: index('idx_mqe_inflight')
      .on(t.status)
      .where(sql`${t.status} IN ('merging','automerge_armed','fixing')`),
  })
);

/**
 * Per-entry audit log — one row per status transition and per fired action
 * (fix run, re-run, arm/disarm, merge attempt/refusal, budget reset,
 * notification). Powers the desktop timeline (`GET
 * /pull-requests/:id/merge-queue/timeline`) and post-incident forensics.
 * `detail` is small structured metadata (shas, task ids, attempt counts) —
 * never payloads. Pruned with its entry (FK cascade + the 30-day sweep).
 */
export const mergeQueueEvents = pgTable(
  'merge_queue_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    entryId: text('entry_id')
      .notNull()
      .references(() => mergeQueueEntries.id, { onDelete: 'cascade' }),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    /** What caused it: 'webhook:check_run', 'task:terminal', 'user:enqueue', 'reconcile', … */
    trigger: text('trigger').notNull(),
    /** Machine code ('new_head_reset', 'app_refused_hard', 'rerun_fired', …). */
    code: text('code'),
    /** Human sentence for the timeline UI. */
    message: text('message').notNull().default(''),
    detail: jsonb('detail'),
  },
  (t) => ({
    entryAtIdx: index('idx_mqev_entry').on(t.entryId, t.at),
    // Insights counts landings in a window (migration 0111).
    mergedAtIdx: index('idx_merge_queue_events_merged_at').on(t.at).where(sql`${t.toStatus} = 'merged'`),
  })
);

// ---------- Skills ----------
//
// Agent skills (SKILL.md) saved to the Talyn platform, workspace-scoped.
// Repo skills are discovered live from GitHub and local skills live on the
// user's machine — neither is stored here. `content` is the table's big
// column: list queries must project it away (see SKILL_LIST_COLUMNS in
// routes/skills.ts) per the DB-egress rules.

export const skills = pgTable(
  'skills',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** Full SKILL.md text. Capped at SKILL_MAX_BYTES by the routes. */
    content: text('content').notNull(),
    /** Provenance when imported: { importedFrom: 'local'|'repo', originPath? }. */
    sourceInfo: jsonb('source_info'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workspaceIdx: index('idx_skills_workspace').on(t.workspaceId),
    workspaceNameUq: uniqueIndex('uq_skills_workspace_name').on(t.workspaceId, t.name),
  })
);

// Per-workspace usage counters that drive the skill picker's
// "frequently used" ordering. Keyed by the canonical SkillKey
// (repo:<owner>/<repo>:<name> | local:<name> | platform:<id>) so all three
// skill sources share one stats store.

export const skillUsage = pgTable(
  'skill_usage',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    skillKey: text('skill_key').notNull(),
    usageCount: integer('usage_count').notNull().default(0),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workspaceId, t.skillKey] }),
  })
);

// The self-hosted fleet's host registry (migration 0038).
//
// Hosts push a snapshot here every ~15s; the backend never dials them to ask.
// The fleet runs untrusted code on bare metal behind a private interface, and
// giving a hosted PaaS an inbound path to every such machine is the shape the
// whole design avoids. See the migration for the full reasoning.
export const fleetHosts = pgTable(
  'fleet_hosts',
  {
    /** The host's own name for itself. Natural key: a host that restarts or
     *  changes address is still the same host. */
    name: text('name').primaryKey(),
    /** Where the backend should dial this host's Fleet API — advertised BY the
     *  host, because only it knows which of its addresses is reachable. Null
     *  means observable but not dispatchable, which is what a host looks like
     *  before its private link is up. */
    apiEndpoint: text('api_endpoint'),
    version: text('version'),
    reportedAt: timestamp('reported_at', { withTimezone: true }).notNull(),

    draining: boolean('draining').notNull().default(false),
    runsLive: integer('runs_live').notNull().default(0),
    runsMax: integer('runs_max').notNull().default(0),
    memReservedMib: integer('mem_reserved_mib').notNull().default(0),
    memBudgetMib: integer('mem_budget_mib').notNull().default(0),
    diskFreeMib: integer('disk_free_mib').notNull().default(0),
    maxIdleSeconds: doublePrecision('max_idle_seconds').notNull().default(0),

    /** Opaque on purpose: the fleet ships on its own cadence and adding a
     *  counter there must not need a migration here. */
    metrics: jsonb('metrics'),
    activeRuns: jsonb('active_runs'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    reportedAtIdx: index('idx_fleet_hosts_reported_at').on(t.reportedAt),
  })
);

// ---------- Workflows ----------
//
// User-defined PR automation: "on these events, matching these conditions, do
// these actions". Config in `workflows`, an append-only run log in
// `workflow_runs` — the merge-queue pair's shape, for the same reason (a rule
// the user edits, plus a history that is queried by time window and appended to
// from any replica).
//
// The trigger taxonomy, the matcher and the validator all live in
// @talyn/shared's `workflows.ts`; these columns hold what it normalises.

export const workflows = pgTable(
  'workflows',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** `WorkflowIntegration`: 'github' | 'slack'. Every rule before 0130 is GitHub. */
    integration: text('integration').notNull().default('github'),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /** `WorkflowTriggerEvent[]`. */
    events: jsonb('events').notNull(),
    /** `WorkflowConditions` — `{}` means "every PR in the watched repos". */
    conditions: jsonb('conditions').notNull().default({}),
    /** `WorkflowAction[]`, run in order. */
    actions: jsonb('actions').notNull(),
    /** The loop breaker — see DEFAULT_WORKFLOW_RUNS_PER_PR_PER_HOUR. */
    maxRunsPerPrPerHour: integer('max_runs_per_pr_per_hour').notNull().default(5),
    /** Most runs in 24 hours. Null means no daily cap (migration 0134). */
    maxRunsPerDay: integer('max_runs_per_day'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workspaceIdx: index('idx_workflows_workspace').on(t.workspaceId),
    // How a Slack event finds its rules. Partial, so the lookup never reads a
    // GitHub rule. See migration 0130.
    slackTeamIdx: index('idx_workflows_slack_team')
      .on(sql`(${t.conditions} ->> 'slackTeamId')`)
      .where(sql`${t.integration} = 'slack' AND ${t.enabled}`),
    // How the PostHog Inbox poller finds the workspaces to poll. See migration 0134.
    posthogInboxIdx: index('idx_workflows_posthog_inbox')
      .on(t.workspaceId)
      .where(sql`${t.integration} = 'posthog_inbox' AND ${t.enabled}`),
  })
);

export const workflowRuns = pgTable(
  'workflow_runs',
  {
    id: text('id').primaryKey(),
    workflowId: text('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    /** `WorkflowIntegration` of the rule that ran. */
    integration: text('integration').notNull().default('github'),
    /**
     * What the run acted on: `pr:<owner/repo>#<number>` or
     * `slack:<team>:<channel>`. The rate cap counts runs per key. Null only on
     * rows the 0130 backfill could not key.
     */
    subjectKey: text('subject_key'),
    /** The subject as a person reads it: `owner/repo#12` or `#eng-bugs`. */
    subjectLabel: text('subject_label'),
    /** Nullable: a repo can be removed from the workspace after a run. */
    repositoryId: text('repository_id').references(() => repositories.id, {
      onDelete: 'set null',
    }),
    /** The PR, DENORMALISED — a workflow fires on PRs with no row at all, and
     *  un-watching a PR deletes the row it had. The history must outlive both.
     *  Null on a Slack run. */
    repoFullName: text('repo_full_name'),
    prNumber: integer('pr_number'),
    prTitle: text('pr_title').notNull().default(''),
    prUrl: text('pr_url').notNull().default(''),
    prAuthor: text('pr_author').notNull().default(''),
    pullRequestId: text('pull_request_id').references(() => pullRequests.id, {
      onDelete: 'set null',
    }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    /** The session a `start_session` action started. */
    workbenchId: text('workbench_id').references(() => workbenches.id, { onDelete: 'set null' }),
    /** `WorkflowTriggerEvent`. */
    event: text('event').notNull(),
    /** GitHub's `X-GitHub-Delivery`. Unique per workflow — the idempotency key
     *  that makes a redelivery a no-op instead of a second comment. */
    deliveryId: text('delivery_id').notNull(),
    /** `WorkflowRunStatus`: 'succeeded' | 'partial' | 'failed'. */
    status: text('status').notNull(),
    /** `WorkflowActionOutcome[]` — one entry per action, in order. */
    actions: jsonb('actions').notNull().default([]),
    error: text('error'),
    /**
     * When a parked run becomes due, or null when nothing is owed.
     *
     * Set only for `pending_retry` — a run whose action GitHub rate-limited. The
     * sweep reads exactly this column; everything else keeps it NULL forever,
     * which is why its index is partial.
     */
    retryAfter: timestamp('retry_after', { withTimezone: true }),
    /** How many times the actions have been attempted. Starts at 1. */
    attempts: integer('attempts').notNull().default(1),
    /**
     * `WorkflowFacts` — what the run was acting on.
     *
     * Kept so a retry is faithful: a `comment` action interpolates the PR's
     * branches, and the webhook payload is long gone by the time the gate clears.
     * Null on rows written before retries existed.
     */
    facts: jsonb('facts'),
    /** `WorkflowRunTrigger`: 'event' or 'manual' ("Run selected", migration 0141). */
    triggerSource: text('trigger_source').notNull().default('event'),
    /** A manual run: the user who started it, and their name or email then. */
    triggeredByUserId: text('triggered_by_user_id'),
    triggeredByLabel: text('triggered_by_label'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workbenchIdx: index('idx_workflow_runs_workbench').on(t.workbenchId).where(sql`${t.workbenchId} IS NOT NULL`),
    deliveryIdx: uniqueIndex('idx_workflow_runs_delivery').on(t.workflowId, t.deliveryId),
    workflowAtIdx: index('idx_workflow_runs_workflow_at').on(t.workflowId, t.createdAt),
    prIdx: index('idx_workflow_runs_pr').on(
      t.workflowId,
      t.repoFullName,
      t.prNumber,
      t.createdAt
    ),
    // The rate cap, per subject. See migration 0130.
    subjectAtIdx: index('idx_workflow_runs_subject_at').on(t.workflowId, t.subjectKey, t.createdAt),
  })
);

// ---------- Loops ----------
//
// Recurring prompts: "run this prompt, on this repository, with this agent,
// every weekday at 09:00". Config in `loops`, an append-only history in
// `loop_runs` — the workflows pair's shape, because it is the same problem (a
// rule the user edits, plus a history appended to from any replica).
//
// THE SCHEDULE IS A COLUMN, NOT A TIMER. `next_run_at` holds the next
// occurrence, so the schedule survives a deploy, a crash and a move to another
// replica — the same argument `workflow_runs.retry_after` makes. A timer in a
// process is lost the moment Railway rolls the deployment, which it does on
// every push.
//
// The cron arithmetic, the presets and the validator live in @talyn/shared's
// `loops.ts`; these columns hold what it normalises.

export const loops = pgTable(
  'loops',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /** The whole instruction the agent receives. */
    prompt: text('prompt').notNull(),
    /** Five-field cron. The one stored form of the schedule — presets are UI. */
    cron: text('cron').notNull(),
    /** IANA zone name. The first per-row timezone anywhere in Talyn. */
    timezone: text('timezone').notNull(),
    /** `LoopProvider` — the pinned provider. Never failed over; see dispatch.ts. */
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    /** `LoopTarget`: always `session`. Loops stopped starting cloud tasks (migration `0144`). */
    target: text('target').notNull().default('session'),
    /** `LoopConcurrency` — what a firing does when the last run is still going. */
    concurrency: text('concurrency').notNull().default('skip'),
    /**
     * Whether the run's sandbox may reach the internet.
     *
     * Off is the default and the safe one: the box reaches its repository and
     * its agent API through the credential proxy and has no route anywhere
     * else, so a prompt that has read untrusted text cannot post it out. On
     * asks the fleet for `policy.egress.mode: 'open'` — see selfHosted/executor.
     */
    internetAccess: boolean('internet_access').notNull().default(false),
    /**
     * `string[] | null` — MCP server ids this loop pins, or null to inherit the
     * workspace's enabled set.
     *
     * Null and `[]` are different answers and both are reachable: null is
     * "whatever the workspace has switched on", `[]` is "no MCP servers at
     * all". Collapsing them would make "run this one with no tools" the one
     * thing a loop could not say.
     */
    mcpServerIds: jsonb('mcp_server_ids').$type<string[] | null>(),
    /**
     * Nullable + set null, NOT cascade: removing a repository must not delete
     * the loop and its whole history. The scheduler re-resolves by
     * `repo_full_name` first, and only then records a skip and switches off.
     */
    repositoryId: text('repository_id').references(() => repositories.id, {
      onDelete: 'set null',
    }),
    /** Denormalised, and it outlives the FK: repo rows are re-minted on re-add. */
    repoFullName: text('repo_full_name').notNull(),
    /**
     * The team space each run's session goes to. Null is Personal. A run
     * checks the space again and starts in Personal when the owner cannot use
     * it any more (migration 0148).
     */
    spaceId: text('space_id').references((): AnyPgColumn => spaces.id, { onDelete: 'set null' }),
    /**
     * The next occurrence. The scheduler's whole read.
     *
     * Null only while disabled — an enabled loop always knows when it next
     * fires, and a schedule with no future occurrence is switched off with
     * `disabled_reason = 'never_fires'` rather than left with a null here.
     */
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    /** `LoopDisabledReason` when the ENGINE switched it off; null when the user did. */
    disabledReason: text('disabled_reason'),
    /** Reset to 0 on any success. At LOOP_FAILURE_LIMIT the loop switches off. */
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // idx_loops_due — the sweep's read — is PARTIAL (`WHERE enabled`) and so
    // lives only in 0054_loops.sql, the way 0053's partial retry index does.
    workspaceIdx: index('idx_loops_workspace').on(t.workspaceId),
  })
);

/**
 * A workspace's MCP servers, passed inline to the fleet on every dispatch.
 *
 * The credential lives HERE rather than on the fleet, and that is the design
 * rather than an accident: the fleet never persists an inline server's secret,
 * so we are the only party that still holds it — which is also why
 * `poller.recredential` and `runCredentials` have to hand it back after a
 * fleetd restart, or an adopted box keeps its MCP routes and 401s on every tool
 * call for the rest of the run.
 */
export const mcpServers = pgTable(
  'mcp_servers',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /**
     * The first label of a hostname inside the sandbox, so it carries the
     * fleet's integration-name charset: lowercase, digits, hyphens, <= 40.
     * `github` is refused — that name is the box's own GitHub REST API.
     */
    name: text('name').notNull(),
    /** What a human reads. Separate from `name`, which a DNS label makes a poor display string. */
    displayName: text('display_name'),
    /** The endpoint as typed, path and all. A bare host is refused: nothing to call. */
    url: text('url').notNull(),
    description: text('description'),
    /** The `MCP_CATALOG` entry this came from, if any. */
    catalogHandle: text('catalog_handle'),
    /** `McpAuthKind` — none | bearer | header | basic | query. The fleet's own vocabulary. */
    authKind: text('auth_kind').notNull().default('none'),
    /** `McpInjection` — the header/param details when `authKind` needs them. */
    inject: jsonb('inject').$type<McpInjection | EncryptedEnvelope | null>(),
    /** AES-256-GCM envelope. Never leaves the backend except on a dispatch. */
    secretEnc: jsonb('secret_enc').$type<EncryptedEnvelope | null>(),
    /** The grant, for a server connected by signing in. Absent means a pasted key. */
    oauth: jsonb('oauth').$type<McpOAuthGrant | null>(),
    /**
     * The tool allow-list, with three meaningful states: null is every tool the
     * server advertises, `[]` is none, and a list is exactly those. Nothing
     * downstream may collapse null and `[]` — reading "ticked nothing" as
     * "allow everything" is the worst available guess.
     */
    tools: jsonb('tools').$type<string[] | null>(),
    /**
     * The repository allow-list. Null means every repository, including ones
     * added later. An empty list means no repository. Repository-free threads
     * can use only servers with a null list.
     */
    repositoryIds: jsonb('repository_ids').$type<string[] | null>(),
    enabled: boolean('enabled').notNull().default(true),
    /** The last initialize/tools-list probe. Never a credential. */
    lastProbe: jsonb('last_probe').$type<McpProbeResult | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // Also the by-workspace read's index, `workspaceId` being leftmost, so
    // there is deliberately no second one.
    workspaceNameUq: uniqueIndex('uq_mcp_servers_workspace_name').on(t.workspaceId, t.name),
  })
);

export const loopRuns = pgTable(
  'loop_runs',
  {
    id: text('id').primaryKey(),
    loopId: text('loop_id')
      .notNull()
      .references(() => loops.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    /**
     * The occurrence this run stands for — and the idempotency key.
     *
     * A cron firing's "delivery id". Unlike GitHub's, it is DERIVED from shared
     * state (the loop's stored `next_run_at`), so two replicas that both think
     * a firing is owed necessarily compute the same value and the second insert
     * conflicts.
     */
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
    /** `LoopRunTrigger`: 'schedule' | 'manual'. */
    trigger: text('trigger').notNull().default('schedule'),
    repositoryId: text('repository_id').references(() => repositories.id, {
      onDelete: 'set null',
    }),
    repoFullName: text('repo_full_name').notNull(),
    /** Copied at fire time, so editing the loop cannot rewrite its history. */
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    /** `LoopTarget`, copied at fire time. Old runs can say `task`. */
    target: text('target').notNull().default('session'),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    /** The reviewable session this firing started, when `target = 'session'`. */
    workbenchId: text('workbench_id').references(() => workbenches.id, { onDelete: 'set null' }),
    /** Its first chat, used to settle the run after the first turn. */
    workbenchChatId: text('workbench_chat_id').references(() => workbenchChats.id, { onDelete: 'set null' }),
    /**
     * When this run's task was created — the fact `task_id` cannot carry.
     *
     * The FK is ON DELETE SET NULL, so deleting a task silently empties
     * `task_id` and a run that HAD a task becomes indistinguishable from one
     * that never got that far. The two need different answers: a deleted task
     * is the user's own doing and settles immediately, while a claim that was
     * never dispatched is a crash to be reaped after a grace period.
     */
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    /** `LoopRunStatus`. */
    status: text('status').notNull(),
    /** `LoopRunFailureCode` — the machine-readable why, so the UI can explain. */
    failureCode: text('failure_code'),
    error: text('error'),
    /**
     * Something the run did differently from the loop, such as a session
     * started in Personal because the loop's space was not usable. Unlike
     * `error`, settling the run does not clear it.
     */
    notice: text('notice'),
    /** When a `waiting_slot` run next re-attempts. Null for every other status. */
    retryAfter: timestamp('retry_after', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
  },
  (t) => ({
    workbenchIdx: index('idx_loop_runs_workbench').on(t.workbenchId).where(sql`${t.workbenchId} IS NOT NULL`),
    slotIdx: uniqueIndex('idx_loop_runs_slot').on(t.loopId, t.scheduledFor),
    historyIdx: index('idx_loop_runs_history').on(t.loopId, t.createdAt),
    // idx_loop_runs_active and idx_loop_runs_task are partial; see 0054_loops.sql.
  })
);

/**
 * A viewer's own review history — the training data for the Reviews tab's
 * Priority ordering.
 *
 * Per VIEWER, not per workspace: two people in one workspace have entirely
 * different reviewing habits, and averaging them produces a model that
 * describes neither.
 *
 * Note what is deliberately absent: any record of a PR's STATE at review time.
 * GitHub does not retain it, and "now" for a merged PR is green, mergeable and
 * approved by definition — so such a column would hold an artefact of merging
 * and the model would learn that green checks cause reviews. State stays in the
 * deterministic rules (`packages/shared/src/prPriority.ts`).
 */
export const reviewHistory = pgTable(
  'review_history',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    viewerLogin: text('viewer_login').notNull(),
    repoFullName: text('repo_full_name').notNull(),
    prNumber: integer('pr_number').notNull(),
    authorLogin: text('author_login').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }),
    /**
     * When the viewer reviewed it. NULL alongside a past `closedAt` is the
     * NEGATIVE class: a request that stood until the PR closed and was never
     * serviced.
     */
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /**
     * Whether the request named the viewer directly or reached them via a team.
     *
     * Stored but NOT a learned feature. GitHub clears an individual request the
     * moment you review, so the negative class skews heavily toward team
     * requests — a learned weight here would fit an artefact of how the labels
     * are collected rather than anything about the viewer. It is a
     * deterministic rule in the scorer instead.
     */
    direct: boolean('direct').notNull().default(false),
    additions: integer('additions'),
    deletions: integer('deletions'),
    /** Top-level directories the PR touched, for the path-familiarity feature. */
    dirs: text('dirs').array().notNull().default(sql`'{}'`),
    /**
     * Team slugs (`org/team`) whose review request put this PR in front of the
     * viewer. Empty is a real answer — an individually-requested PR names no
     * team — not a missing value.
     */
    teams: text('teams').array().notNull().default(sql`'{}'`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workspaceId, t.viewerLogin, t.repoFullName, t.prNumber] }),
    viewerIdx: index('idx_review_history_viewer').on(t.workspaceId, t.viewerLogin, t.reviewedAt),
  })
);

/**
 * One fitted (or refused) ranking model per viewer, plus the aggregates its
 * features are computed from.
 *
 * `profile` ships to the client whole, because scoring is client-side: the
 * ordering re-runs on every keystroke in the filter box and cannot be a
 * round-trip.
 *
 * `cvAccuracy` / `baselineAccuracy` / `refusedBecause` are written even when
 * the fit is REFUSED. "We looked and it was not worth it" is a fact with
 * evidence attached, and it is the only way to find out later whether this was
 * worth building.
 */
export const reviewRankModels = pgTable(
  'review_rank_models',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    viewerLogin: text('viewer_login').notNull(),
    version: integer('version').notNull().default(1),
    /** The weights in `REVIEW_RANK_FEATURES` order — the order IS the format. */
    weights: jsonb('weights').notNull().default(sql`'[]'::jsonb`),
    /** Per-feature mean and sd, so the client standardises exactly as the fit did. */
    featureStats: jsonb('feature_stats').notNull().default(sql`'{}'::jsonb`),
    profile: jsonb('profile').notNull().default(sql`'{}'::jsonb`),
    nEvents: integer('n_events').notNull().default(0),
    cvAccuracy: real('cv_accuracy'),
    baselineAccuracy: real('baseline_accuracy'),
    installed: boolean('installed').notNull().default(false),
    /** `ReviewRankFitResult['refusedBecause']` — why a refusal was a refusal. */
    refusedBecause: text('refused_because'),
    trainedAt: timestamp('trained_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the history backfill last completed. */
    backfilledAt: timestamp('backfilled_at', { withTimezone: true }),
    /**
     * Which RECIPE that backfill used — see `BACKFILL_VERSION`.
     *
     * A timestamp alone says "done" and cannot say "done, but to an older
     * shape". When the collected fields change, every viewer already marked
     * done would keep a history missing the new ones, the features reading them
     * would return zero for everybody, and nothing would report it. Comparing a
     * version makes that a one-line bump instead of a silent gap.
     */
    backfillVersion: integer('backfill_version').notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workspaceId, t.viewerLogin] }),
  })
);

export const reviewRankingParticipants = pgTable('review_ranking_participants', {
  workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  viewerLogin: text('viewer_login').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ pk: primaryKey({ columns: [t.workspaceId, t.userId] }) }));

export const reviewRankingEvents = pgTable('review_ranking_events', {
  workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  eventId: text('event_id').notNull(),
  event: text('event').notNull(),
  snapshotId: text('snapshot_id').notNull(),
  sessionId: text('session_id').notNull(),
  payload: jsonb('payload').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.workspaceId, t.userId, t.eventId] }),
  time: index('review_ranking_events_time').on(t.receivedAt),
  snapshot: index('review_ranking_events_snapshot').on(t.workspaceId, t.userId, t.snapshotId),
}));

export const reviewRankingOutcomes = pgTable('review_ranking_outcomes', {
  workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  reviewId: text('review_id').notNull(),
  lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  viewerLogin: text('viewer_login').notNull(),
  repo: text('repo').notNull(),
  prNumber: integer('pr_number').notNull(),
  state: text('state').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }),
  submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.workspaceId, t.reviewId] }),
  time: index('review_ranking_outcomes_time').on(t.submittedAt),
}));

// ---------- Code review ----------
//
// AI review of a pull request, with the findings shown in the app rather than
// posted on the PR. Mirrors migration 0068. See that file's header for why the
// units are not `tasks` rows and why there are two head-sha columns.
//
// Every index below is declared here as well as in the SQL, PARTIAL ONES
// INCLUDED — `merge_queue_entries` proves drizzle can express them, and a
// partial index that exists only in the SQL makes the next
// `drizzle-kit generate` emit a spurious drift diff.

/** One living review per pull request; a re-review bumps `cycle` on this row. */
export const prCodeReviews = pgTable(
  'pr_code_reviews',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    repositoryId: text('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    pullRequestId: text('pull_request_id')
      .notNull()
      .references((): AnyPgColumn => pullRequests.id, { onDelete: 'cascade' }),
    /**
     * Which attempt this is, and half of the unit claim key. Without it a second
     * cycle's units collide with the first's forever, so a failed review could
     * never be retried. The analogue of `loops.scheduled_for`.
     */
    cycle: integer('cycle').notNull().default(0),
    /** quick | standard | deep. Plain text, like `tasks.status`. */
    preset: text('preset').notNull().default('standard'),
    /** The preset's resolved shape, frozen at cycle start rather than re-read. */
    lensKeys: jsonb('lens_keys').$type<string[] | null>(),
    /**
     * The team's own reviewers on this cycle, frozen at cycle start. Names and
     * keys only, never the skill's content. NULL is a cycle started before the
     * column existed. See migration 0075.
     */
    customReviewers: jsonb('custom_reviewers').$type<
      { lensKey: string; skillKey: string; name: string }[] | null
    >(),
    sweep: boolean('sweep').notNull().default(false),
    validate: boolean('validate').notNull().default(false),
    chunkTotal: integer('chunk_total').notNull().default(1),
    /**
     * The progress denominator, and the only count that is persisted — it is a
     * decision taken at cycle start, not an aggregate. Finding counts are
     * aggregated on read, because a stored count drifts.
     */
    runsTotal: integer('runs_total').notNull().default(0),
    phase: text('phase').notNull().default('idle'),
    phaseStartedAt: timestamp('phase_started_at', { withTimezone: true }),
    /** What the in-flight cycle is reading. */
    targetHeadSha: text('target_head_sha').notNull().default(''),
    /** What the findings on screen belong to. Not the same question. */
    reviewedHeadSha: text('reviewed_head_sha').notNull().default(''),
    auto: boolean('auto').notNull().default(false),
    autoEnabled: boolean('auto_enabled').notNull().default(false),
    fixTaskId: text('fix_task_id').references((): AnyPgColumn => tasks.id, {
      onDelete: 'set null',
    }),
    fixStartedAt: timestamp('fix_started_at', { withTimezone: true }),
    startedBy: text('started_by').references(() => users.id, { onDelete: 'set null' }),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true }),
    /** Optimistic-concurrency guard — every phase transition is a CAS on this. */
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    prUq: uniqueIndex('uq_pr_code_reviews_pr').on(t.pullRequestId),
    // `ready` is outside the active set on purpose: a review resting with
    // findings on screen holds no plan slot; only `fixing` puts it back in
    // flight. That is what makes one gate cover "review and fix".
    activeIdx: index('idx_pr_code_reviews_active')
      .on(t.workspaceId)
      .where(sql`${t.phase} NOT IN ('idle','ready','failed','cancelled')`),
    staleIdx: index('idx_pr_code_reviews_stale')
      .on(t.lastEvaluatedAt)
      .where(sql`${t.phase} NOT IN ('idle','ready','failed','cancelled')`),
    fixTaskIdx: index('idx_pr_code_reviews_fix_task')
      .on(t.fixTaskId)
      .where(sql`${t.fixTaskId} IS NOT NULL`),
  })
);

/** One row per agent run a review spends: a lens, the sweep, the judge, a repair. */
export const prCodeReviewRuns = pgTable(
  'pr_code_review_runs',
  {
    id: text('id').primaryKey(),
    reviewId: text('review_id')
      .notNull()
      .references(() => prCodeReviews.id, { onDelete: 'cascade' }),
    /** Carried rather than joined: the per-workspace ceiling is read per dispatch. */
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    cycle: integer('cycle').notNull(),
    /** lens | sweep | validate | repair */
    kind: text('kind').notNull(),
    /**
     * NOT NULL with an empty sentinel, and that is load-bearing: Postgres treats
     * NULLs as distinct in a unique index, so a nullable column in the claim key
     * would dedupe nothing and every pass would boot another sweep.
     */
    lens: text('lens').notNull().default(''),
    chunkIndex: integer('chunk_index').notNull().default(0),
    chunkTotal: integer('chunk_total').notNull().default(1),
    status: text('status').notNull().default('claimed'),
    failureCode: text('failure_code'),
    /** The provider's own error sentence for a failed run. Capped at 500. */
    failureDetail: text('failure_detail'),
    /**
     * Where this unit moved away from. Set at most once: a fleet agent
     * (`claude`), or one fleet account as `fleet:<agent>:<accountId>`.
     */
    failedOverFrom: text('failed_over_from'),
    /** The fleet account (`fleet_accounts.id`) the unit's run used. Not a foreign key: an account can be removed while its runs stay. */
    fleetAccountId: text('fleet_account_id'),
    provider: text('provider'),
    model: text('model'),
    sandboxId: text('sandbox_id'),
    remoteTaskId: text('remote_task_id'),
    remoteRunId: text('remote_run_id'),
    /** An authorization input, not a label — see the migration. */
    host: text('host'),
    endpoint: text('endpoint'),
    /** The durable read cursor into the fleet's event log. */
    eventCursor: integer('event_cursor').notNull().default(0),
    findingCount: integer('finding_count').notNull().default(0),
    parseAttempts: integer('parse_attempts').notNull().default(0),
    /** Big: an excerpt of what would not parse. Never in a list projection. */
    parseError: text('parse_error'),
    costUsd: numeric('cost_usd', { precision: 10, scale: 4 }),
    inputTokens: bigint('input_tokens', { mode: 'number' }),
    outputTokens: bigint('output_tokens', { mode: 'number' }),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }),
    /** NULL separates "never got a sandbox" from "had one and it is gone". */
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    /**
     * When the unit began to wait for a free runner. One 30-minute bound
     * counts from here, also across a restart that resumes the wait.
     */
    capacityWaitSince: timestamp('capacity_wait_since', { withTimezone: true }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // THE CONCURRENCY DESIGN: the insert is the claim, so a unique violation
    // means somebody else owns this unit. No advisory lock in the fire path.
    claimUq: uniqueIndex('uq_pr_code_review_runs_claim').on(
      t.reviewId,
      t.cycle,
      t.kind,
      t.lens,
      t.chunkIndex
    ),
    activeIdx: index('idx_pr_code_review_runs_active')
      .on(t.reviewId, t.cycle, t.status)
      .where(sql`${t.status} IN ('claimed','dispatching','running','parsing')`),
    wsInflightIdx: index('idx_pr_code_review_runs_ws_inflight')
      .on(t.workspaceId, t.dispatchedAt)
      .where(sql`${t.status} IN ('dispatching','running','parsing')`),
    inflightIdx: index('idx_pr_code_review_runs_inflight')
      .on(t.dispatchedAt)
      .where(sql`${t.status} IN ('dispatching','running','parsing')`),
    sandboxIdx: index('idx_pr_code_review_runs_sandbox')
      .on(t.sandboxId)
      .where(sql`${t.sandboxId} IS NOT NULL`),
    workspaceSettledIdx: index('idx_pr_code_review_runs_workspace_settled').on(t.workspaceId, t.settledAt),
    workspaceCreatedIdx: index('idx_pr_code_review_runs_workspace_created').on(t.workspaceId, t.createdAt),
  })
);

/** What the review found — the product's whole output. */
export const prCodeReviewFindings = pgTable(
  'pr_code_review_findings',
  {
    id: text('id').primaryKey(),
    reviewId: text('review_id')
      .notNull()
      .references(() => prCodeReviews.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    pullRequestId: text('pull_request_id')
      .notNull()
      .references((): AnyPgColumn => pullRequests.id, { onDelete: 'cascade' }),
    /** The carry-forward key. Excludes the lens and the line numbers by design. */
    dedupeKey: text('dedupe_key').notNull(),
    /** blocker | major | minor | nit */
    severity: text('severity').notNull(),
    category: text('category').notNull().default(''),
    /** Which lenses reported it. Agreement is a signal, not a duplicate. */
    lenses: jsonb('lenses').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    filePath: text('file_path').notNull().default(''),
    lineStart: integer('line_start'),
    lineEnd: integer('line_end'),
    /** The verbatim source it is about — what survives a rebase. */
    anchor: text('anchor'),
    /** False means the agent paraphrased, or invented the path. */
    anchorVerified: boolean('anchor_verified').notNull().default(false),
    title: text('title').notNull(),
    /** The two big columns. Excluded from every list projection. */
    body: text('body').notNull().default(''),
    suggestion: text('suggestion'),
    confidence: integer('confidence'),
    /** unvalidated | confirmed | rejected | uncertain */
    verdict: text('verdict').notNull().default('unvalidated'),
    verdictReason: text('verdict_reason'),
    validatedByRunId: text('validated_by_run_id').references(
      (): AnyPgColumn => prCodeReviewRuns.id,
      { onDelete: 'set null' }
    ),
    sourceRunId: text('source_run_id').references((): AnyPgColumn => prCodeReviewRuns.id, {
      onDelete: 'set null',
    }),
    firstSeenHeadSha: text('first_seen_head_sha').notNull().default(''),
    lastSeenHeadSha: text('last_seen_head_sha').notNull().default(''),
    firstSeenCycle: integer('first_seen_cycle').notNull().default(0),
    lastSeenCycle: integer('last_seen_cycle').notNull().default(0),
    seenCount: integer('seen_count').notNull().default(1),
    /**
     * open | selected | dismissed | fixed | stale | discarded.
     *
     * `dismissed` is sticky across cycles, the way `reviewHiddenAt` is: a user
     * who said no must not be asked again on every commit. `fixed` and `stale`
     * are not — a key that reappears goes back to `open`, which is how the app
     * can say "it came back" rather than claim a fix that did not hold.
     */
    disposition: text('disposition').notNull().default('open'),
    /** One of four fixed reasons, so "which lens is wrong most often" is answerable. */
    dismissedReason: text('dismissed_reason'),
    dispositionAt: timestamp('disposition_at', { withTimezone: true }),
    dispositionBy: text('disposition_by').references(() => users.id, { onDelete: 'set null' }),
    fixTaskId: text('fix_task_id').references((): AnyPgColumn => tasks.id, {
      onDelete: 'set null',
    }),
    fixedAt: timestamp('fixed_at', { withTimezone: true }),
    /**
     * The commit the fix run produced, when it produced one.
     *
     * Null when the run completed without pushing — which happens, and naming
     * the head it started from instead would claim a change nobody made. Read
     * from GitHub at settle rather than from the cached summary, because the
     * push and the task's completion reach us by different routes and the cached
     * head is routinely still the old one.
     */
    fixedHeadSha: text('fixed_head_sha'),
    /**
     * When "Post to PR" wrote this finding onto the pull request.
     *
     * Set once and never cleared, including when a later cycle re-opens the
     * finding: the comment is still on GitHub, and posting it again would
     * duplicate it.
     */
    postedAt: timestamp('posted_at', { withTimezone: true }),
    /** The GitHub review that carries it. */
    postedReviewId: text('posted_review_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // An upsert on this is what makes a re-review MERGE into the finding that is
    // already there, preserving the user's dismissal and the history.
    dedupeUq: uniqueIndex('uq_pr_code_review_findings_dedupe').on(t.reviewId, t.dedupeKey),
    openIdx: index('idx_pr_code_review_findings_open')
      .on(t.reviewId, t.severity)
      .where(sql`${t.disposition} IN ('open','selected')`),
    fixTaskIdx: index('idx_pr_code_review_findings_fix_task')
      .on(t.fixTaskId)
      .where(sql`${t.fixTaskId} IS NOT NULL`),
    workspaceCreatedIdx: index('idx_pr_code_review_findings_workspace_created').on(t.workspaceId, t.createdAt),
  })
);

/**
 * The audit log — one row per phase transition and per fired action, appended in
 * the SAME transaction as the transition, so the timeline cannot lie. A mirror
 * of `merge_queue_events` in shape and in purpose. Append-only: no DELETE grant.
 */
export const prCodeReviewEvents = pgTable(
  'pr_code_review_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reviewId: text('review_id')
      .notNull()
      .references(() => prCodeReviews.id, { onDelete: 'cascade' }),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    fromPhase: text('from_phase'),
    toPhase: text('to_phase').notNull(),
    /** 'user:start', 'poller:unit_settled', 'task:terminal', 'reconcile', … */
    trigger: text('trigger').notNull(),
    /** Machine code ('unit_claimed', 'capacity_deferred', 'findings_ingested', …). */
    code: text('code'),
    message: text('message').notNull().default(''),
    detail: jsonb('detail'),
  },
  (t) => ({
    reviewAtIdx: index('idx_pr_code_review_events_review').on(t.reviewId, t.at),
  })
);

// ---------- Workbenches (migration 0076; see docs/WORKBENCHES.md) ----------

/**
 * One branch of one repository, with agent chats, a diff, a terminal and
 * scripts. A `sandbox` workbench lives in a long-lived fleet microVM the
 * backend drives; a `local` one in a git worktree the desktop drives.
 */
export const workbenches = pgTable(
  'workbenches',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Null for a thread (migration 0097): a thread has no repository. */
    repositoryId: text('repository_id')
      .references(() => repositories.id, { onDelete: 'cascade' }),
    /** `owner/name`. '' for a thread. */
    repoFullName: text('repo_full_name').notNull(),
    /** `WorkbenchKind`: 'session' or 'thread' (migration 0097). */
    kind: text('kind').notNull().default('session'),
    /** The thread this session belongs to. Null for a thread and for a session outside a thread. */
    threadId: text('thread_id').references((): AnyPgColumn => workbenches.id, { onDelete: 'set null' }),
    parentWorkbenchId: text('parent_workbench_id').references((): AnyPgColumn => workbenches.id, { onDelete: 'set null' }),
    notifyParent: boolean('notify_parent').notNull().default(false),
    name: text('name').notNull(),
    /** The display title (model-written or a person's). Null: show `name`. Never renames the branch. */
    title: text('title'),
    branch: text('branch').notNull(),
    baseBranch: text('base_branch').notNull(),
    /** `WorkbenchRuntimeKind`. */
    runtime: text('runtime').notNull(),
    /** `WorkbenchAgent`. The initial agent for new chats. */
    agent: text('agent').notNull(),
    model: text('model'),
    deviceId: text('device_id'),
    localPath: text('local_path'),
    sandboxId: text('sandbox_id'),
    sandboxGeneration: text('sandbox_generation'),
    /** `WorkbenchSandboxState`. */
    sandboxState: text('sandbox_state').notNull().default('none'),
    archivePendingAt: timestamp('archive_pending_at', { withTimezone: true }),
    archiveLeaseUntil: timestamp('archive_lease_until', { withTimezone: true }),
    archiveRetryAt: timestamp('archive_retry_at', { withTimezone: true }),
    restoreRequestedAt: timestamp('restore_requested_at', { withTimezone: true }),
    archiveFailures: integer('archive_failures').default(0).notNull(),
    memoryRestorePending: text('memory_restore_pending').$type<'lost' | 'archive'>(),
    /** The fleet host that took the sandbox — an authorization input for a credential pull. */
    fleetHost: text('fleet_host'),
    /** `WorkbenchStatus`. */
    status: text('status').notNull().default('provisioning'),
    statusMessage: text('status_message'),
    /** The step a sandbox start is on (migration 0125). Null when no start runs. Git's live percent is not stored. */
    startProgress: jsonb('start_progress').$type<Omit<WorkbenchStartProgress, 'percent' | 'detail'>>(),
    pullRequestId: text('pull_request_id').references(() => pullRequests.id, {
      onDelete: 'set null',
    }),
    pullRequestLinkedAt: timestamp('pull_request_linked_at', { withTimezone: true }),
    /** The link was chosen (a session started from the PR, or a manual link), not found by branch (migration 0135). */
    pullRequestLinkExplicit: boolean('pull_request_link_explicit').notNull().default(false),
    pushedHeadShas: text('pushed_head_shas').array().notNull().default([]),
    allocatedBranch: boolean('allocated_branch').notNull().default(false),
    /** When the one post-first-turn branch rename was decided (renamed or kept). Null: not yet. */
    branchNamedAt: timestamp('branch_named_at', { withTimezone: true }),
    settings: jsonb('settings').$type<WorkbenchSettings>().notNull().default({}),
    /** Where the session started, when not the app (migration 0092). Set once. */
    source: jsonb('source').$type<WorkbenchSource>(),
    diffStat: jsonb('diff_stat').$type<WorkbenchStoredDiffStat | null>(),
    /** The last checkpoint of unsaved work, kept in Talyn's storage (migration 0094). */
    workCheckpointSha: text('work_checkpoint_sha'),
    workCheckpointAt: timestamp('work_checkpoint_at', { withTimezone: true }),
    /** The checkpoint bundle's size, compressed. */
    workCheckpointBytes: integer('work_checkpoint_bytes'),
    /** When a save last confirmed that storage holds all of the box's work (migration 0105). */
    workCheckedAt: timestamp('work_checked_at', { withTimezone: true }),
    /** Commits GitHub lacks, as the last save counted them. Null: not known. */
    workUnpushedCommits: integer('work_unpushed_commits'),
    /** Saves that failed in a row. 0 after one works. */
    workSaveFailures: integer('work_save_failures').notNull().default(0),
    workSaveFailedAt: timestamp('work_save_failed_at', { withTimezone: true }),
    workSaveError: text('work_save_error'),
    /** When the newest stored copy of the changes was taken (migration 0107). The copy is in storage. */
    changesAt: timestamp('changes_at', { withTimezone: true }),
    /** The stored copy's etag. A client fetches the changes again when it moves. */
    changesEtag: text('changes_etag'),
    /** Activity the chat tables do not show: terminal input, a script start, a restore (migration 0108). */
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }),
    /** The space this session is in (migration 0116). Null: Personal. */
    spaceId: text('space_id').references((): AnyPgColumn => spaces.id, { onDelete: 'set null' }),
    /**
     * Unused. It held the `sessionAttentionKey` the owner saw when they last
     * opened the session (migration 0126). A session now counts on the
     * context rail until its alert is resolved, whether or not it was opened.
     */
    attentionAck: text('attention_ack'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workspaceIdx: index('idx_workbenches_workspace').on(t.workspaceId, t.createdAt),
    spaceIdx: index('idx_workbenches_space').on(t.spaceId).where(sql`${t.spaceId} IS NOT NULL`),
    allocatedBranchUq: uniqueIndex('uq_workbenches_allocated_branch').on(t.workspaceId, t.branch)
      .where(sql`${t.allocatedBranch}`),
    liveNameUq: uniqueIndex('uq_workbenches_workspace_name_live')
      .on(t.workspaceId, t.name)
      .where(sql`${t.archivedAt} IS NULL`),
    sandboxIdx: index('idx_workbenches_sandbox')
      .on(t.sandboxId)
      .where(sql`${t.sandboxId} IS NOT NULL`),
    archiveOnIdleIdx: index('idx_workbenches_archive_on_idle').on(t.id)
      .where(sql`${t.archivedAt} IS NULL AND ${t.settings} ->> 'archiveOnIdle' IS NOT NULL`),
    pullRequestIdx: index('idx_workbenches_pull_request')
      .on(t.pullRequestId)
      .where(sql`${t.archivedAt} IS NULL`),
    parentIdx: index('idx_workbenches_parent').on(t.parentWorkbenchId).where(sql`${t.parentWorkbenchId} IS NOT NULL`),
    threadIdx: index('idx_workbenches_thread')
      .on(t.threadId)
      .where(sql`${t.threadId} IS NOT NULL`),
  })
);

/**
 * One box of a repository's warm pool (migration 0112, `workbenches/warmPool.ts`):
 * booted, checked out at the default branch and set up before any session
 * asks. Until a session claims it, the box is fleet overhead and no usage
 * interval is open for it; the claim starts the session's own interval. Rows
 * stay after the box ends, so the overhead can be counted. No foreign keys,
 * like `usage_intervals`: the record must outlive a deleted repository.
 */
export const workbenchWarmBoxes = pgTable(
  'workbench_warm_boxes',
  {
    id: text('id').primaryKey(),
    sandboxId: text('sandbox_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    repositoryId: text('repository_id').notNull(),
    /** `WorkbenchAgent`: the initial agent used to match a warm box. */
    agent: text('agent').notNull(),
    /** `SandboxSize` the box was created at. */
    size: text('size').notNull(),
    internetAccess: boolean('internet_access').notNull(),
    baseBranch: text('base_branch').notNull(),
    /** The create inputs with the secrets left out. A change makes the box stale. */
    specHash: text('spec_hash').notNull(),
    /** filling | ready | claimed | discarding | ended. `ended_at` is set for claimed and ended. */
    status: text('status').notNull(),
    fleetHost: text('fleet_host'),
    fleetSandboxId: text('fleet_sandbox_id'),
    /** The fleet's layer fields from the create answer, and the legacy user step ids. */
    record: jsonb('record').$type<Record<string, unknown>>(),
    /** HEAD after the warm checkout: the default branch when the setup ran. */
    checkoutCommit: text('checkout_commit'),
    setupExit: integer('setup_exit'),
    /** From the create request to ready: the start a claim saves the person. */
    fillMs: integer('fill_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    /** The last keep-alive exec. */
    touchedAt: timestamp('touched_at', { withTimezone: true }),
    /** The last staleness check (spec and default branch). */
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    /** The session that took the box. No FK: the session may be deleted. */
    claimedBy: text('claimed_by'),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
  },
  (t) => ({
    sandboxUq: uniqueIndex('uq_workbench_warm_boxes_sandbox').on(t.sandboxId),
    liveIdx: index('idx_workbench_warm_boxes_live').on(t.repositoryId, t.status).where(sql`${t.endedAt} IS NULL`),
  })
);

export const workbenchChats = pgTable(
  'workbench_chats',
  {
    id: text('id').primaryKey(),
    workbenchId: text('workbench_id')
      .notNull()
      .references(() => workbenches.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    title: text('title').notNull(),
    agent: text('agent').notNull(),
    model: text('model'),
    effort: text('effort'),
    planMode: boolean('plan_mode').notNull().default(false),
    agentSessionId: text('agent_session_id'),
    backupLeaseUntil: timestamp('backup_lease_until', { withTimezone: true }),
    backupRetryAt: timestamp('backup_retry_at', { withTimezone: true }),
    backupFailures: integer('backup_failures').notNull().default(0),
    backupToken: text('backup_token'),
    agentBackupPending: boolean('agent_backup_pending').notNull().default(false),
    recapPending: boolean('recap_pending').notNull().default(false),
    agentBackup: jsonb('agent_backup').$type<{ sessionId: string; path: string; byteLen: number; generation: string; capped?: boolean; sha256?: string }>(),
    /** `WorkbenchChatStatus`. */
    status: text('status').notNull().default('idle'),
    resumeAt: timestamp('resume_at', { withTimezone: true }),
    resumeReason: text('resume_reason'),
    limitCount: integer('limit_count').notNull().default(0),
    resumeVersion: integer('resume_version').notNull().default(0),
    statusMessage: text('status_message'),
    queuedMessages: jsonb('queued_messages').$type<WorkbenchQueuedMessage[]>().notNull().default([]),
    turnCount: integer('turn_count').notNull().default(0),
    turnOwner: text('turn_owner'),
    turnHeartbeatAt: timestamp('turn_heartbeat_at', { withTimezone: true }),
    turnStartedAt: timestamp('turn_started_at', { withTimezone: true }),
    turnParser: jsonb('turn_parser').$type<AgentStreamSnapshot>(),
    drainPending: boolean('drain_pending').notNull().default(false),
    turnOffset: bigint('turn_offset', { mode: 'number' }).notNull().default(0),
    turnAttempt: integer('turn_attempt').notNull().default(0),
    turnMessage: jsonb('turn_message').$type<WorkbenchQueuedMessage>(),
    /** The teammate who pays for the chat's latest turn (Teams and Spaces). Null means the owner. */
    payerUserId: text('payer_user_id'),
    payerWorkspaceId: text('payer_workspace_id'),
    /** Set when the chat continues a local Claude Code conversation (`WorkbenchImportedFrom`). */
    importedFrom: jsonb('imported_from').$type<WorkbenchImportedFrom>(),
    /** The last event seq handed out. Bumped in the same statement as the insert. */
    nextSeq: bigint('next_seq', { mode: 'number' }).notNull().default(0),
    /** A closed tab. Its transcript stays; it drops out of the embedded chat list. */
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workbenchIdx: index('idx_workbench_chats_workbench').on(t.workbenchId, t.createdAt),
    resumeIdx: index('idx_workbench_chats_resume').on(t.resumeAt).where(sql`${t.resumeAt} IS NOT NULL`),
    runningIdx: index('idx_workbench_chats_running')
      .on(t.status)
      .where(sql`${t.status} = 'running'`),
  })
);

const backupBytes = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
  fromDriver: (value) => Buffer.from(value),
});

export const workbenchAgentBackups = pgTable(
  'workbench_agent_backups',
  {
    chatId: text('chat_id').notNull().references(() => workbenchChats.id, { onDelete: 'cascade' }),
    agent: text('agent').notNull(),
    sessionId: text('session_id').notNull(),
    seq: integer('seq').notNull(),
    startOffset: bigint('start_offset', { mode: 'number' }).notNull(),
    data: backupBytes('data').notNull(),
    byteLen: integer('byte_len').notNull(),
    sha256: text('sha256').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.chatId, t.sessionId, t.seq] }) }),
);

/** The transcript, append-only. The primary key is the paging index. */
export const workbenchEvents = pgTable(
  'workbench_events',
  {
    chatId: text('chat_id')
      .notNull()
      .references(() => workbenchChats.id, { onDelete: 'cascade' }),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    turn: integer('turn').notNull(),
    event: jsonb('event').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'workbench_events_pkey', columns: [t.chatId, t.seq] }),
  })
);

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

/**
 * The searchable text of a transcript (migration 0142): one row for each user
 * or assistant event with text blocks. A trigger on `workbench_events` writes
 * it; `transcriptSearch.ts` backfills older chats and reads it.
 */
export const workbenchSearchText = pgTable(
  'workbench_search_text',
  {
    chatId: text('chat_id')
      .notNull()
      .references(() => workbenchChats.id, { onDelete: 'cascade' }),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    workbenchId: text('workbench_id')
      .notNull()
      .references(() => workbenches.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    /** `user` or `assistant`. */
    role: text('role').notNull(),
    body: text('body').notNull(),
    tsv: tsvector('tsv').generatedAlwaysAs(
      sql`to_tsvector('simple'::regconfig, "body") || to_tsvector('simple'::regconfig, regexp_replace("body", '[^[:alnum:]]+', ' ', 'g'))`
    ),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'workbench_search_text_pkey', columns: [t.chatId, t.seq] }),
    tsvIdx: index('idx_workbench_search_text_tsv').using('gin', t.tsv),
    workspaceIdx: index('idx_workbench_search_text_workspace').on(t.workspaceId, t.createdAt),
    workbenchIdx: index('idx_workbench_search_text_workbench').on(t.workbenchId),
  })
);

/** One turn's time report (migration 0099). Written once, when the turn ends. */
export const workbenchTurnTimings = pgTable(
  'workbench_turn_timings',
  {
    chatId: text('chat_id')
      .notNull()
      .references(() => workbenchChats.id, { onDelete: 'cascade' }),
    turn: integer('turn').notNull(),
    workbenchId: text('workbench_id')
      .notNull()
      .references(() => workbenches.id, { onDelete: 'cascade' }),
    startMs: bigint('start_ms', { mode: 'number' }),
    initMs: bigint('init_ms', { mode: 'number' }),
    wallMs: bigint('wall_ms', { mode: 'number' }).notNull(),
    toolMs: bigint('tool_ms', { mode: 'number' }).notNull(),
    modelMs: bigint('model_ms', { mode: 'number' }).notNull(),
    calls: integer('calls').notNull().default(0),
    categories: jsonb('categories').$type<Partial<Record<TurnTimeCategory, TurnTimeBucket>>>().notNull().default({}),
    slowest: jsonb('slowest').$type<TurnSlowCall[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'workbench_turn_timings_pkey', columns: [t.chatId, t.turn] }),
    workbenchIdx: index('idx_workbench_turn_timings_workbench').on(t.workbenchId, t.createdAt),
  })
);

/**
 * One turn's token use for one model (migration 0111). Written when the turn's
 * result event is stored, and by the one-off backfill. Insights reads this,
 * never the transcript. Turn-level columns are set on the main model's row
 * (`isPrimary`) only. No FK to the session or chat: a deleted session still
 * counts in the window it ran in.
 */
export const workbenchTurnUsage = pgTable(
  'workbench_turn_usage',
  {
    chatId: text('chat_id').notNull(),
    turn: integer('turn').notNull(),
    model: text('model').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    workbenchId: text('workbench_id').notNull(),
    /** `WorkbenchAgent`. */
    agent: text('agent').notNull(),
    isPrimary: boolean('is_primary').notNull().default(true),
    /** Input tokens not read from the prompt cache. */
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }).notNull().default(0),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }).notNull().default(0),
    /** The agent's own estimate at API prices. Null: the agent reported none. */
    costEstimateMicros: bigint('cost_estimate_micros', { mode: 'number' }),
    durationMs: bigint('duration_ms', { mode: 'number' }),
    agentSteps: integer('agent_steps'),
    firstReplyMs: bigint('first_reply_ms', { mode: 'number' }),
    isError: boolean('is_error').notNull().default(false),
    endedAt: timestamp('ended_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'workbench_turn_usage_pkey', columns: [t.chatId, t.turn, t.model] }),
    workspaceEndedIdx: index('idx_workbench_turn_usage_workspace_ended').on(t.workspaceId, t.endedAt),
    workbenchEndedIdx: index('idx_workbench_turn_usage_workbench_ended').on(t.workbenchId, t.endedAt),
  })
);

/** A box start or a successful wake, mirrored from its `boot_metric` event (migration 0111). */
export const workbenchBootSamples = pgTable(
  'workbench_boot_samples',
  {
    chatId: text('chat_id').notNull(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    workbenchId: text('workbench_id').notNull(),
    /** 'box_start' | 'wake'. */
    kind: text('kind').notNull(),
    ms: bigint('ms', { mode: 'number' }).notNull(),
    cause: text('cause'),
    layer: text('layer'),
    /** For a wake: 'host' or 'storage'. */
    source: text('source'),
    at: timestamp('at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ name: 'workbench_boot_samples_pkey', columns: [t.chatId, t.seq] }),
    workspaceAtIdx: index('idx_workbench_boot_samples_workspace_at').on(t.workspaceId, t.kind, t.at),
  })
);

/** The cursor of the one-off Insights backfill (migration 0111). */
export const usageInsightsBackfill = pgTable('usage_insights_backfill', {
  name: text('name').primaryKey(),
  cursor: text('cursor'),
  chatsDone: integer('chats_done').notNull().default(0),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** The setup recipe before the Setup list (migration 0099). Not written since 0106; dropped in a later migration. */
export const repositorySetupSteps = pgTable(
  'repository_setup_steps',
  {
    id: text('id').primaryKey(),
    repositoryId: text('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    /** sha256 of kind and command. */
    stepKey: text('step_key').notNull(),
    ordinal: bigserial('ordinal', { mode: 'number' }).notNull(),
    command: text('command').notNull(),
    /** `SetupStepKind`. */
    kind: text('kind').notNull(),
    /** `SetupStepPhase`. */
    phase: text('phase').notNull(),
    why: text('why'),
    /** `SetupStepSource`. */
    source: text('source').notNull(),
    sourceWorkbenchId: text('source_workbench_id'),
    seenCount: integer('seen_count').notNull().default(1),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    disabledReason: text('disabled_reason'),
    bakeDisabledAt: timestamp('bake_disabled_at', { withTimezone: true }),
    bakeDisabledReason: text('bake_disabled_reason'),
    /** Distinct sessions in `repository_setup_step_sessions`. */
    sessionCount: integer('session_count').notNull().default(0),
    /** When the step went live (`setupStepVerdict`). Null: waiting, it does not run. */
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    /** Box setups in a row where the step failed. */
    boxFailureCount: integer('box_failure_count').notNull().default(0),
    boxLastFailure: text('box_last_failure'),
    /** Set after `SETUP_STEP_MAX_BOX_FAILURES` failures: the step no longer runs. */
    boxDisabledAt: timestamp('box_disabled_at', { withTimezone: true }),
    boxDisabledReason: text('box_disabled_reason'),
    /** The step's time in the newest box setup that measured it (migration 0104). */
    lastDurationMs: integer('last_duration_ms'),
    /** A rolling mean of the step's time, `SETUP_STEP_TYPICAL_WEIGHT`. */
    typicalDurationMs: integer('typical_duration_ms'),
    measuredBoxes: integer('measured_boxes').notNull().default(0),
  },
  (t) => ({
    keyUq: uniqueIndex('uq_repository_setup_steps_key').on(t.repositoryId, t.stepKey),
  })
);

/**
 * The Setup list (migration 0106): one ordered list per repository, and one
 * per workspace (`repositoryId` null). See `packages/shared/src/setupLayers.ts`.
 */
export const setupSteps = pgTable(
  'setup_steps',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    repositoryId: text('repository_id').references(() => repositories.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    /** sha256 of kind and command for a learned step; '' for a person's step. */
    stepKey: text('step_key').notNull().default(''),
    name: text('name').notNull(),
    command: text('command').notNull(),
    /** `SetupStepKind`. */
    kind: text('kind').notNull(),
    /** `SetupStepRunOn`. */
    runOn: text('run_on').notNull(),
    /** `SetupStepOrigin`. */
    origin: text('origin').notNull(),
    /** `SetupStepStatus`. */
    status: text('status').notNull(),
    statusReason: text('status_reason'),
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }),
    /** `SetupStepAcceptedBy`. */
    acceptedBy: text('accepted_by'),
    timeoutSec: integer('timeout_sec'),
    why: text('why'),
    sourceWorkbenchId: text('source_workbench_id'),
    seenCount: integer('seen_count').notNull().default(1),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    sessionCount: integer('session_count').notNull().default(0),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    /** When the step went into the image spec. A learned step waits `SETUP_RECIPE_SETTLE_MS`. */
    imageAppliedAt: timestamp('image_applied_at', { withTimezone: true }),
    imageFailedAt: timestamp('image_failed_at', { withTimezone: true }),
    imageFailureReason: text('image_failure_reason'),
    boxFailureCount: integer('box_failure_count').notNull().default(0),
    boxLastFailure: text('box_last_failure'),
    lastDurationMs: integer('last_duration_ms'),
    typicalDurationMs: integer('typical_duration_ms'),
    measuredBoxes: integer('measured_boxes').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    repositoryIdx: index('idx_setup_steps_repository').on(t.repositoryId, t.position),
  })
);

/** One row per (step, session) that recorded the step, so a step counts each session once. */
export const repositorySetupStepSessions = pgTable(
  'repository_setup_step_sessions',
  {
    /** A `setup_steps` id since migration 0106 (the same ids as before). */
    stepId: text('step_id')
      .notNull()
      .references(() => setupSteps.id, { onDelete: 'cascade' }),
    /** No foreign key: the count stays when the session is deleted. */
    workbenchId: text('workbench_id').notNull(),
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.stepId, t.workbenchId] }),
  })
);

export const workbenchCheckpoints = pgTable(
  'workbench_checkpoints',
  {
    chatId: text('chat_id')
      .notNull()
      .references(() => workbenchChats.id, { onDelete: 'cascade' }),
    turn: integer('turn').notNull(),
    ref: text('ref').notNull(),
    sha: text('sha').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: 'workbench_checkpoints_pkey', columns: [t.chatId, t.turn] }),
  })
);

/** Instruction files from the user's machine, copied into sandbox sessions (migration 0077). */
export const workbenchInstructionFiles = pgTable(
  'workbench_instruction_files',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    agent: text('agent').notNull(),
    target: text('target').notNull(),
    repoFullName: text('repo_full_name'),
    sourcePath: text('source_path').notNull(),
    /** Imports inlined. Empty while switched off. Never selected by a list. */
    content: text('content').notNull().default(''),
    contentHash: text('content_hash').notNull().default(''),
    bytes: integer('bytes').notNull().default(0),
    enabled: boolean('enabled').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workspaceKeyUq: uniqueIndex('uq_workbench_instruction_files_workspace_key').on(t.workspaceId, t.key),
  })
);

export const workbenchScriptRuns = pgTable('workbench_script_runs', {
  id: text('id').primaryKey(),
  workbenchId: text('workbench_id').notNull().references(() => workbenches.id, { onDelete: 'cascade' }),
  workspaceId: text('workspace_id').notNull(),
  sandboxId: text('sandbox_id').notNull(),
  sandboxGeneration: text('sandbox_generation'),
  name: text('name').notNull(),
  generation: text('generation').notNull(),
  owner: text('owner').notNull(),
  heartbeat: timestamp('heartbeat', { withTimezone: true }).notNull().defaultNow(),
  offset: bigint('offset', { mode: 'number' }).notNull().default(0),
  output: text('output').notNull().default(''),
  running: boolean('running').notNull().default(true),
  exitCode: integer('exit_code'),
  /** When the run started (migration 0105). Null on older rows. */
  startedAt: timestamp('started_at', { withTimezone: true }),
}, (t) => ({
  runningWorkbenchIdx: index('idx_workbench_script_runs_running_workbench').on(t.workbenchId).where(sql`${t.running}`),
}));

// ---------- Slack sessions (migration 0090) ----------
//
// Backend-only, like the team tables: RLS on, no policy, no talyn_backend
// grant. Every read and write is on the pool; the routes authorise explicitly.

/** One row per Slack workspace (team) with the Talyn app installed. */
export const slackInstallations = pgTable('slack_installations', {
  teamId: text('team_id').primaryKey(),
  teamName: text('team_name'),
  teamUrl: text('team_url'),
  appId: text('app_id').notNull(),
  botUserId: text('bot_user_id').notNull(),
  botName: text('bot_name'),
  scope: text('scope'),
  // Token rotation is on, so both rotate. Null after Slack refuses a refresh.
  accessTokenEnc: jsonb('access_token_enc').$type<EncryptedEnvelope>(),
  refreshTokenEnc: jsonb('refresh_token_enc').$type<EncryptedEnvelope>(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  // Slack's own error code when a refresh was refused for good. Recorded so
  // later callers stop retrying a dead refresh token and the UI can say so.
  tokenError: text('token_error'),
  tokenErrorAt: timestamp('token_error_at', { withTimezone: true }),
  // Cross-replica refresh lease: a refresh token is single-use, so only the
  // replica holding this may spend it. A lease rather than a lock, so no pool
  // connection waits across the HTTP call.
  refreshLeaseUntil: timestamp('refresh_lease_until', { withTimezone: true }),
  installedByUserId: text('installed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A Talyn user's verified Slack identity in one team. */
export const slackUserLinks = pgTable(
  'slack_user_links',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    slackUserId: text('slack_user_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Where new sessions go. SET NULL rather than cascade: deleting a workspace
    // must not silently unlink Slack; null means "the first workspace".
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    triggerEmojis: text('trigger_emojis').array().notNull().default(sql`'{}'`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    teamSlackUserUq: uniqueIndex('uq_slack_user_links_team_slack_user').on(t.teamId, t.slackUserId),
    teamUserUq: uniqueIndex('uq_slack_user_links_team_user').on(t.teamId, t.userId),
    userIdx: index('idx_slack_user_links_user').on(t.userId),
  })
);

/** Every Events API delivery, keyed by Slack's event id for idempotency. */
export const slackEvents = pgTable('slack_events', {
  eventId: text('event_id').primaryKey(),
  teamId: text('team_id'),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  outcome: text('outcome'), // 'handled' | 'ignored' | 'failed'
  attempts: integer('attempts').notNull().default(0),
  error: text('error'),
});

/** A pending Slack OAuth flow. Single use: the callback deletes the row. */
export const slackOauthStates = pgTable(
  'slack_oauth_states',
  {
    // sha256 of the `state` parameter, so a leaked table row cannot finish a flow.
    stateHash: text('state_hash').primaryKey(),
    flow: text('flow').notNull(), // 'install' | 'link'
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    codeVerifierEnc: jsonb('code_verifier_enc').$type<EncryptedEnvelope>().notNull(),
    client: text('client').notNull().default('desktop'),
    /** The mobile app's allowlisted URL base, or null (migration 0127). */
    mobileReturn: text('mobile_return'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    expiresAtIdx: index('idx_slack_oauth_states_expires_at').on(t.expiresAt),
  })
);

// ---------- Slack sessions, phase 2 (migration 0092) ----------

/** A Slack thread Talyn acted on, and the session it belongs to. */
export const slackThreads = pgTable(
  'slack_threads',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    channelId: text('channel_id').notNull(),
    threadTs: text('thread_ts').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    workbenchId: text('workbench_id').references(() => workbenches.id, { onDelete: 'set null' }),
    /** 'starting' | 'needs_repository' | 'started' | 'failed' */
    phase: text('phase').notNull(),
    triggerMessageTs: text('trigger_message_ts').notNull(),
    /** The one reaction Talyn set on `trigger_message_ts`. */
    statusReaction: text('status_reaction'),
    /** The `SlackStatusState` that reaction shows. */
    lastState: text('last_state'),
    pendingPrompt: text('pending_prompt'),
    pendingSource: jsonb('pending_source').$type<SlackSessionSource>(),
    pendingCandidates: jsonb('pending_candidates').$type<SlackRepoCandidate[]>(),
    pendingNamingText: text('pending_naming_text'),
    repoReason: text('repo_reason'),
    repoReasonDetail: text('repo_reason_detail'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    threadUq: uniqueIndex('uq_slack_threads_thread').on(t.teamId, t.channelId, t.threadTs),
    workbenchIdx: index('idx_slack_threads_workbench').on(t.workbenchId).where(sql`${t.workbenchId} IS NOT NULL`),
    pendingUserIdx: index('idx_slack_threads_pending_user').on(t.userId).where(sql`${t.phase} = 'needs_repository'`),
  })
);

/** A message that already triggered something; the key is the guard. */
export const slackTriggerMessages = pgTable(
  'slack_trigger_messages',
  {
    teamId: text('team_id').notNull(),
    channelId: text('channel_id').notNull(),
    messageTs: text('message_ts').notNull(),
    eventId: text('event_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.teamId, t.channelId, t.messageTs] }),
  })
);

/** Which repositories a channel's Slack sessions used, for choosing the next one. */
export const slackRepoMemory = pgTable(
  'slack_repo_memory',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    channelId: text('channel_id').notNull(),
    repositoryId: text('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    uses: integer('uses').notNull().default(0),
    /** A person picked or changed the repository: weighs double. */
    corrections: integer('corrections').notNull().default(0),
    corrected: boolean('corrected').notNull().default(false),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    memoryUq: uniqueIndex('uq_slack_repo_memory').on(t.teamId, t.channelId, t.repositoryId),
  })
);

/**
 * Talyn's own MCP credential for one session's sandbox (migration 0093).
 * Pool-only: the plaintext is recoverable (encrypted) because a fleetd restart
 * re-pulls it, and the row goes with its session.
 */
export const sessionMcpTokens = pgTable(
  'session_mcp_tokens',
  {
    id: text('id').primaryKey(),
    workbenchId: text('workbench_id')
      .notNull()
      .references(() => workbenches.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    tokenCiphertext: jsonb('token_ciphertext').$type<EncryptedEnvelope>().notNull(),
    parentWorkbenchId: text('parent_workbench_id').references(() => workbenches.id, {
      onDelete: 'set null',
    }),
    spawnDepth: integer('spawn_depth').notNull().default(0),
    createsWindowStartedAt: timestamp('creates_window_started_at', { withTimezone: true }),
    createsInWindow: integer('creates_in_window').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => ({
    workbenchUq: uniqueIndex('uq_session_mcp_tokens_workbench').on(t.workbenchId),
    tokenHashUq: uniqueIndex('uq_session_mcp_tokens_token_hash').on(t.tokenHash),
  })
);

/**
 * Instructions written in Talyn for one repository (migration 0095). Pool-only.
 * A delete empties `body` and keeps the row, so the next turn removes the files.
 */
export const repositoryInstructions = pgTable(
  'repository_instructions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    repositoryId: text('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    body: text('body').notNull().default(''),
    agents: text('agents').notNull().default('both'),
    bytes: integer('bytes').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    repositoryUq: uniqueIndex('uq_repository_instructions_repository').on(t.repositoryId),
    workspaceIdx: index('idx_repository_instructions_workspace').on(t.workspaceId),
  })
);

/**
 * Workspace memory (migration 0096). Pool-only. A forget sets `forgottenAt`
 * and keeps the row. The live-name unique index and the scope CHECK are in the
 * migration: `uq_workspace_memories_live_name` is on expressions
 * (`coalesce`, `lower`) with a `WHERE`, so the upsert in
 * `services/workbenches/memory.ts` is raw SQL.
 */
export const workspaceMemories = pgTable(
  'workspace_memories',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** `MemoryScope`. */
    scope: text('scope').notNull(),
    repositoryId: text('repository_id').references(() => repositories.id, { onDelete: 'cascade' }),
    threadId: text('thread_id').references(() => workbenches.id, { onDelete: 'cascade' }),
    /** `MemoryType`. */
    type: text('type').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    body: text('body').notNull(),
    bytes: integer('bytes').notNull().default(0),
    source: jsonb('source').$type<MemorySource>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    forgottenAt: timestamp('forgotten_at', { withTimezone: true }),
    /** `MemoryForgottenReason` (migration 0143): `evicted` when Talyn forgot it at the cap. */
    forgottenReason: text('forgotten_reason').$type<MemoryForgottenReason>(),
    /** How many times `talyn_memory_read` returned the entry (migration 0143). */
    useCount: integer('use_count').notNull().default(0),
    /** The last read. Null: nobody read it. */
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => ({
    liveNameUq: uniqueIndex('uq_workspace_memories_live_name')
      .on(
        t.workspaceId,
        t.scope,
        sql`coalesce(${t.repositoryId}, '')`,
        sql`coalesce(${t.threadId}, '')`,
        sql`lower(${t.name})`,
      )
      .where(sql`${t.forgottenAt} IS NULL`),
    workspaceLiveIdx: index('idx_workspace_memories_workspace_live')
      .on(t.workspaceId)
      .where(sql`${t.forgottenAt} IS NULL`),
  })
);

/**
 * Which session or thread saved or read which memory entry (migration 0120).
 * Pool-only, like `workspace_memories`. The thread work panel lists from it.
 */
export const workspaceMemoryUses = pgTable(
  'workspace_memory_uses',
  {
    memoryId: text('memory_id')
      .notNull()
      .references(() => workspaceMemories.id, { onDelete: 'cascade' }),
    workbenchId: text('workbench_id')
      .notNull()
      .references(() => workbenches.id, { onDelete: 'cascade' }),
    wrote: boolean('wrote').notNull().default(false),
    read: boolean('read').notNull().default(false),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.memoryId, t.workbenchId] }),
    workbenchIdx: index('idx_workspace_memory_uses_workbench').on(t.workbenchId, t.lastUsedAt),
  })
);

/**
 * Hosted preview links (migration 0098). Pool-only. A host maps a random id to
 * one session port. Tickets and cookies are stored as SHA-256 hashes. See
 * `services/preview/previewLinks.ts`.
 */
export const workbenchPreviewHosts = pgTable(
  'workbench_preview_hosts',
  {
    id: text('id').primaryKey(),
    workbenchId: text('workbench_id')
      .notNull()
      .references(() => workbenches.id, { onDelete: 'cascade' }),
    port: integer('port').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    workbenchPortUq: uniqueIndex('uq_workbench_preview_hosts_workbench_port').on(t.workbenchId, t.port),
  })
);

export const workbenchPreviewTickets = pgTable(
  'workbench_preview_tickets',
  {
    tokenHash: text('token_hash').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => workbenchPreviewHosts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    expiresIdx: index('idx_workbench_preview_tickets_expires').on(t.expiresAt),
  })
);

export const workbenchPreviewSessions = pgTable(
  'workbench_preview_sessions',
  {
    tokenHash: text('token_hash').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => workbenchPreviewHosts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    expiresIdx: index('idx_workbench_preview_sessions_expires').on(t.expiresAt),
  })
);

/**
 * Session background jobs (migration 0119). A command an agent started in its
 * session's sandbox, run by the durable supervisor so it outlives the turn.
 * `sandboxId` is the box it started on: another box means the job is lost.
 * Backend-pool-only.
 */
export const workbenchBackgroundJobs = pgTable(
  'workbench_background_jobs',
  {
    id: text('id').primaryKey(),
    workbenchId: text('workbench_id')
      .notNull()
      .references(() => workbenches.id, { onDelete: 'cascade' }),
    chatId: text('chat_id')
      .notNull()
      .references(() => workbenchChats.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    sandboxId: text('sandbox_id').notNull(),
    name: text('name').notNull(),
    command: text('command').notNull(),
    cwd: text('cwd').notNull(),
    /** `WorkbenchBackgroundJobStatus`. */
    status: text('status').notNull().default('running'),
    exitCode: integer('exit_code'),
    detail: text('detail'),
    durableKey: text('durable_key').notNull(),
    marker: text('marker').notNull(),
    keepAwakeUntil: timestamp('keep_awake_until', { withTimezone: true }),
    notifyOnExit: boolean('notify_on_exit').notNull().default(true),
    payerUserId: text('payer_user_id'),
    payerWorkspaceId: text('payer_workspace_id'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  },
  (t) => ({
    runningIdx: index('idx_workbench_background_jobs_running').on(t.lastCheckedAt).where(sql`${t.status} = 'running'`),
    workbenchIdx: index('idx_workbench_background_jobs_workbench').on(t.workbenchId, t.startedAt),
  })
);

/**
 * Session wake-ups (migration 0119). A turn Talyn sends into a chat at
 * `wakeAt`, claimed by the sweep with `status = 'scheduled'`. A CI wake-up
 * (`ci_pull_request_id` set) fires sooner when its checks settle. `prompt` holds a
 * job exit's message with its log tail; null means the text comes from
 * `reason`. Backend-pool-only.
 */
export const workbenchWakeups = pgTable(
  'workbench_wakeups',
  {
    id: text('id').primaryKey(),
    workbenchId: text('workbench_id')
      .notNull()
      .references(() => workbenches.id, { onDelete: 'cascade' }),
    chatId: text('chat_id')
      .notNull()
      .references(() => workbenchChats.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    wakeAt: timestamp('wake_at', { withTimezone: true }).notNull(),
    reason: text('reason').notNull(),
    prompt: text('prompt'),
    /** `WorkbenchWakeupStatus`. */
    status: text('status').notNull().default('scheduled'),
    failureDetail: text('failure_detail'),
    /** `WorkbenchWakeupCreatedBy`. */
    createdBy: text('created_by').notNull().default('agent'),
    payerUserId: text('payer_user_id'),
    payerWorkspaceId: text('payer_workspace_id'),
    sourceJobId: text('source_job_id').references(() => workbenchBackgroundJobs.id, { onDelete: 'set null' }),
    /** A CI wake-up (migration 0129): the pull request it waits on. Null on a timed one. */
    ciPullRequestId: text('ci_pull_request_id'),
    /** The commit whose checks it waits for. */
    ciHeadSha: text('ci_head_sha'),
    /** The PR row's head when it was scheduled. Until the push webhook lands, it can name the commit before. */
    ciPrHeadAtSchedule: text('ci_pr_head_at_schedule'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** A fired wake-up with no timestamp is still delivering its message. */
    firedAt: timestamp('fired_at', { withTimezone: true }),
  },
  (t) => ({
    dueIdx: index('idx_workbench_wakeups_due').on(t.wakeAt).where(sql`${t.status} = 'scheduled'`),
    ciIdx: index('idx_workbench_wakeups_ci')
      .on(t.ciPullRequestId)
      .where(sql`${t.status} = 'scheduled' AND ${t.ciPullRequestId} IS NOT NULL`),
    workbenchIdx: index('idx_workbench_wakeups_workbench').on(t.workbenchId, t.createdAt),
    sourceJobUq: uniqueIndex('uq_workbench_wakeups_source_job').on(t.sourceJobId).where(sql`${t.sourceJobId} IS NOT NULL`),
  })
);

/**
 * Resource samples of a session's box (migration 0121). The usage sweep writes
 * one row per running session box each minute and deletes rows older than
 * `SAMPLE_RETENTION_MS`. `cpu_seconds` is the fleet's cumulative VMM CPU time;
 * the Sandbox panel charts the change between rows. Backend-pool-only.
 */
export const workbenchResourceSamples = pgTable(
  'workbench_resource_samples',
  {
    workbenchId: text('workbench_id')
      .notNull()
      .references(() => workbenches.id, { onDelete: 'cascade' }),
    sampledAt: timestamp('sampled_at', { withTimezone: true }).notNull(),
    sandboxId: text('sandbox_id').notNull(),
    memUsedMib: integer('mem_used_mib'),
    memLimitMib: integer('mem_limit_mib'),
    cpuSeconds: doublePrecision('cpu_seconds'),
    vcpus: real('vcpus'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workbenchId, t.sampledAt] }),
    sampledIdx: index('idx_workbench_resource_samples_sampled').on(t.sampledAt),
  })
);

/**
 * Memory review runs (migration 0123): one row per review thread that Talyn
 * started, or failed to start. `periodStart` is the scheduled key; see
 * `services/workbenches/memoryReview.ts`.
 */
export const memoryReviewRuns = pgTable(
  'memory_review_runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    /** `MemoryReviewTrigger`. */
    trigger: text('trigger').notNull(),
    /** `MemoryReviewStatus`. */
    status: text('status').notNull(),
    workbenchId: text('workbench_id').references(() => workbenches.id, { onDelete: 'set null' }),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    periodUq: uniqueIndex('uq_memory_review_runs_period').on(t.workspaceId, t.periodStart),
    recentIdx: index('idx_memory_review_runs_recent').on(t.workspaceId, t.createdAt),
  })
);

// Mobile push data is backend-only. No direct Data API grants or RLS policies.
export const mobileInstallations = pgTable('mobile_installations', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(),
  tokenEnvelope: jsonb('token_envelope').$type<EncryptedEnvelope>().notNull(),
  tokenFingerprint: text('token_fingerprint').notNull(),
  platform: text('platform').notNull(),
  environment: text('environment').notNull(),
  appIdentity: text('app_identity').notNull(),
  appVersion: text('app_version').notNull(),
  locale: text('locale').notNull(),
  timezone: text('timezone').notNull(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  failureState: text('failure_state'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  tokenUq: uniqueIndex('uq_mobile_installations_active_token').on(t.provider, t.tokenFingerprint).where(sql`${t.disabledAt} IS NULL`),
  ownerIdx: index('idx_mobile_installations_owner').on(t.ownerId),
  fingerprintIdx: index('idx_mobile_installations_fingerprint').on(t.tokenFingerprint),
  lastSeenIdx: index('idx_mobile_installations_last_seen').on(t.lastSeenAt),
}));

export const mobileNotificationPreferences = pgTable('mobile_notification_preferences', {
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  // Rows saved before `onlyWhenAway` existed lack it; read through normalizeMobileNotificationPreferences.
  preferences: jsonb('preferences').$type<import('@talyn/shared').MobileNotificationPreferencesInput>().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ pk: primaryKey({ columns: [t.ownerId, t.workspaceId] }) }));

export const mobileNotificationOutbox = pgTable('mobile_notification_outbox', {
  id: text('id').primaryKey(),
  eventId: text('event_id').notNull(),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  installationId: text('installation_id').notNull().references(() => mobileInstallations.id, { onDelete: 'cascade' }),
  tokenFingerprint: text('token_fingerprint').notNull(),
  category: text('category').$type<import('@talyn/shared').MobileNotificationCategory>().notNull(),
  destination: jsonb('destination').$type<import('@talyn/shared').MobileNotificationDestination>().notNull(),
  deduplicationKey: text('deduplication_key').notNull(),
  notBefore: timestamp('not_before', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  attempts: integer('attempts').notNull().default(0),
  state: text('state').notNull().default('pending'),
  leaseId: text('lease_id'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  providerTicketId: text('provider_ticket_id'),
  receiptState: text('receipt_state').notNull().default('none'),
  receiptAttempts: integer('receipt_attempts').notNull().default(0),
  receiptAfter: timestamp('receipt_after', { withTimezone: true }),
  lastErrorClass: text('last_error_class'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  dedupUq: uniqueIndex('uq_mobile_notification_outbox_dedup').on(t.ownerId, t.installationId, t.deduplicationKey),
  claimIdx: index('idx_mobile_notification_outbox_claim').on(t.state, t.notBefore, t.leaseUntil),
  expiryIdx: index('idx_mobile_notification_outbox_expiry').on(t.expiresAt),
  receiptIdx: index('idx_mobile_notification_outbox_receipts').on(t.receiptState, t.receiptAfter),
  ownerIdx: index('idx_mobile_notification_outbox_owner').on(t.ownerId, t.eventId),
}));

export const mobileNotificationAudit = pgTable('mobile_notification_audit', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  action: text('action').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ ownerIdx: index('idx_mobile_notification_audit_owner').on(t.ownerId, t.createdAt) }));

// This journal records only category and opaque destination identifiers.
export const mobileNotificationSourceEvents = pgTable('mobile_notification_source_events', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  category: text('category').notNull().$type<import('@talyn/shared').MobileNotificationCategory>(),
  destinationKind: text('destination_kind').notNull().$type<import('@talyn/shared').MobileNotificationDestination['kind']>(),
  entityId: text('entity_id').notNull(),
  deduplicationKey: text('deduplication_key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  claim: index('idx_mobile_notification_source_events_claim').on(t.createdAt, t.id),
  owner: index('idx_mobile_notification_source_events_owner').on(t.ownerId, t.workspaceId),
  dedup: uniqueIndex('uq_mobile_notification_source_events_dedup').on(t.ownerId, t.deduplicationKey),
}));

/**
 * Inbound connections (migration 0131): one source of requests to Talyn. The
 * generic webhook has one per rule (`ruleId`) and keeps only the sha256 of its
 * URL token (`tokenHash`). `secretEnc` is the HMAC signing secret. Later
 * vendors set `externalAccountId` and the write-back credential.
 * Backend-pool-only.
 */
export const inboundConnections = pgTable(
  'inbound_connections',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** `InboundKind`: 'webhook', 'linear' or 'posthog_inbox' today; 'jira' | 'sentry' | 'posthog_errors' later. */
    kind: text('kind').notNull(),
    externalAccountId: text('external_account_id'),
    tokenHash: text('token_hash'),
    secretEnc: jsonb('secret_enc').$type<EncryptedEnvelope>(),
    credentialEnc: jsonb('credential_enc').$type<EncryptedEnvelope>(),
    credentialMeta: jsonb('credential_meta').$type<Record<string, unknown>>().notNull().default({}),
    ruleId: text('rule_id').references(() => workflows.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    /** kind 'posthog_inbox' only: the PostHog webhook destination Talyn created (migration 0140), or null. */
    posthogDestinationId: text('posthog_destination_id'),
    /** When PostHog last took the URL and the secret. */
    posthogDestinationSyncedAt: timestamp('posthog_destination_synced_at', { withTimezone: true }),
    /** Set when Talyn changed the URL but could not update the destination: it is out of date. */
    posthogDestinationError: text('posthog_destination_error'),
  },
  (t) => ({
    accountUq: uniqueIndex('uq_inbound_connections_account').on(t.workspaceId, t.kind, t.externalAccountId),
    ruleUq: uniqueIndex('uq_inbound_connections_rule').on(t.ruleId).where(sql`${t.ruleId} IS NOT NULL`),
  })
);

/**
 * Inbound deliveries (migration 0131): each request, stored before it is
 * processed. UNIQUE (connection_id, delivery_id) is the idempotency. Deleted
 * 7 days after it arrived. Backend-pool-only.
 */
export const inboundDeliveries = pgTable(
  'inbound_deliveries',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => inboundConnections.id, { onDelete: 'cascade' }),
    deliveryId: text('delivery_id').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload'),
    headers: jsonb('headers').$type<Record<string, string>>().notNull().default({}),
    payloadBytes: integer('payload_bytes').notNull().default(0),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    /** 'handled' | 'ignored' | 'failed', null while waiting. */
    outcome: text('outcome'),
    error: text('error'),
    /** The delivery row this one replays. */
    replayOf: text('replay_of'),
  },
  (t) => ({
    deliveryUq: uniqueIndex('uq_inbound_deliveries_delivery').on(t.connectionId, t.deliveryId),
    connectionReceivedIdx: index('idx_inbound_deliveries_connection_received').on(t.connectionId, t.receivedAt),
    pendingIdx: index('idx_inbound_deliveries_pending').on(t.receivedAt).where(sql`${t.processedAt} IS NULL`),
    receivedIdx: index('idx_inbound_deliveries_received').on(t.receivedAt),
  })
);

/**
 * The work an issue rule started on one issue (migration 0132). The partial
 * UNIQUE on active rows is what refuses a second start on the same issue.
 * Backend-pool-only.
 */
export const externalIssueLinks = pgTable(
  'external_issue_links',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** `IssueWorkflowIntegration`: 'linear' | 'github_issues'. */
    integration: text('integration').notNull(),
    connectionId: text('connection_id').references(() => inboundConnections.id, { onDelete: 'set null' }),
    workflowId: text('workflow_id').references(() => workflows.id, { onDelete: 'set null' }),
    runId: text('run_id'),
    externalId: text('external_id').notNull(),
    externalKey: text('external_key').notNull(),
    externalUrl: text('external_url').notNull().default(''),
    /** The issue facts, for the merge write-back. */
    facts: jsonb('facts'),
    taskId: text('task_id').references((): AnyPgColumn => tasks.id, { onDelete: 'set null' }),
    workbenchId: text('workbench_id').references((): AnyPgColumn => workbenches.id, { onDelete: 'set null' }),
    pullRequestId: text('pull_request_id').references((): AnyPgColumn => pullRequests.id, { onDelete: 'set null' }),
    ourCommentIds: jsonb('our_comment_ids').$type<string[]>().notNull().default([]),
    /** 'active' | 'done' | 'failed'. */
    status: text('status').notNull().default('active'),
    statusReason: text('status_reason'),
    /**
     * PostHog Inbox only (migration 0139): Talyn's claim on the report in
     * PostHog. `posthogClaimState` is a `PostHogClaimState`, NULL on a link
     * that made no PostHog claim. `posthogClaimNextCheckAt` is when the claim
     * sweep looks again; NULL means nothing is owed.
     */
    posthogClaimId: text('posthog_claim_id'),
    posthogClaimState: text('posthog_claim_state'),
    posthogClaimPrUrl: text('posthog_claim_pr_url'),
    posthogClaimReason: text('posthog_claim_reason'),
    posthogClaimNextCheckAt: timestamp('posthog_claim_next_check_at', { withTimezone: true }),
    posthogClaimAttempts: integer('posthog_claim_attempts').notNull().default(0),
    posthogClaimError: text('posthog_claim_error'),
    posthogClaimUpdatedAt: timestamp('posthog_claim_updated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
  },
  (t) => ({
    posthogClaimDueIdx: index('idx_external_issue_links_posthog_claim_due')
      .on(t.posthogClaimNextCheckAt)
      .where(sql`${t.posthogClaimNextCheckAt} IS NOT NULL`),
    posthogRunIdx: index('idx_external_issue_links_posthog_run')
      .on(t.runId)
      .where(sql`${t.integration} = 'posthog_inbox'`),
    activeUq: uniqueIndex('uq_external_issue_links_active')
      .on(t.workspaceId, t.integration, t.externalId)
      .where(sql`${t.status} = 'active'`),
    issueIdx: index('idx_external_issue_links_issue').on(t.integration, t.externalId),
    taskIdx: index('idx_external_issue_links_task').on(t.taskId).where(sql`${t.taskId} IS NOT NULL`),
    workbenchIdx: index('idx_external_issue_links_workbench')
      .on(t.workbenchId)
      .where(sql`${t.workbenchId} IS NOT NULL`),
    pullRequestIdx: index('idx_external_issue_links_pull_request')
      .on(t.pullRequestId)
      .where(sql`${t.pullRequestId} IS NOT NULL`),
  })
);

/**
 * The PostHog Inbox poller's state, one row per PostHog connection
 * (migration 0134). `next_poll_at` + `lease_until` are the cross-replica
 * claim; `cursor_updated_at` is PostHog's own timestamp text. Backend-pool-only.
 */
export const posthogInboxPollers = pgTable(
  'posthog_inbox_pollers',
  {
    integrationId: text('integration_id')
      .primaryKey()
      .references(() => integrations.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    cursorUpdatedAt: text('cursor_updated_at'),
    cursorReportIds: jsonb('cursor_report_ids').$type<string[]>().notNull().default([]),
    nextPollAt: timestamp('next_poll_at', { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    lastError: text('last_error'),
    lastErrorStatus: integer('last_error_status'),
    /** The newest push whose report Talyn read (migration 0137). Slows the poll to a reconcile for 24 h. */
    lastPushAt: timestamp('last_push_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    nextPollIdx: index('idx_posthog_inbox_pollers_next_poll').on(t.nextPollAt),
    workspaceIdx: index('idx_posthog_inbox_pollers_workspace').on(t.workspaceId),
  })
);

/** One pending OAuth sign-in for an inbound vendor (migration 0132). Single use. */
export const inboundOauthStates = pgTable(
  'inbound_oauth_states',
  {
    stateHash: text('state_hash').primaryKey(),
    kind: text('kind').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    codeVerifierEnc: jsonb('code_verifier_enc').$type<EncryptedEnvelope>().notNull(),
    client: text('client').notNull().default('desktop'),
    mobileReturn: text('mobile_return'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    expiresIdx: index('idx_inbound_oauth_states_expires').on(t.expiresAt),
  })
);
