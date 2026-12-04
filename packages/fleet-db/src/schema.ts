import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const PENDING_ENROLLMENT_STATUSES = [
  "pending",
  "approved",
  "rejected",
] as const;
export type PendingEnrollmentStatus =
  (typeof PENDING_ENROLLMENT_STATUSES)[number];

export const DEVICE_STATUSES = ["active", "retired"] as const;
export type DeviceStatus = (typeof DEVICE_STATUSES)[number];

export const ACTIVE_SLOTS = ["A", "B"] as const;
export type ActiveSlot = (typeof ACTIVE_SLOTS)[number];

export const RELEASE_STATUSES = ["built", "good", "bad"] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

export const CHANNEL_NAMES = ["canary", "stable"] as const;
export type ChannelName = (typeof CHANNEL_NAMES)[number];

export const ROLLOUT_STATUSES = [
  "pending",
  "running",
  "paused",
  "halted",
  "completed",
  "aborted",
] as const;
export type RolloutStatus = (typeof ROLLOUT_STATUSES)[number];

export const ATTEMPT_STATES = [
  "offered",
  "downloading",
  "staged",
  "trial",
  "committed",
  "rolled_back",
  "inconclusive",
  "failed",
  "expired",
] as const;
export type AttemptState = (typeof ATTEMPT_STATES)[number];

export const ALERT_TYPES = [
  "enrolled_never_seen",
  "device_offline",
  "dark_after_update",
  "rollout_halted",
  "low_disk",
  "under_voltage",
  "unit_failing",
  "signer_expiring",
  "stale_builds",
] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

export const ALERT_SEVERITIES = ["info", "warning", "critical"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

export const ALERT_STATUSES = ["open", "resolved"] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

export interface RolloutStage {
  name?: string;
  deviceId?: string;
  percentage?: number;
  soakMinutes: number;
}

export interface UnitHealthSnapshot {
  name: string;
  active_state: string;
  sub_state?: string | null;
  last_ran_at_ms: number | null;
  program_failed: boolean;
}

export interface HealthSnapshot {
  uptime_s: number;
  data_free_bytes: number;
  data_total_bytes?: number | null;
  mem_available_bytes: number;
  mem_total_bytes?: number | null;
  cpu_temp_millic: number | null;
  throttled_flags: number | null;
  units?: UnitHealthSnapshot[];
}

export const enrollmentWindows = pgTable(
  "enrollment_windows",
  {
    id: text("id").primaryKey(),
    openedBy: text("opened_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "enrollment_windows_expires_after_created",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
    check(
      "enrollment_windows_closed_after_created",
      sql`${table.closedAt} IS NULL OR ${table.closedAt} >= ${table.createdAt}`,
    ),
    index("idx_enrollment_windows_open")
      .on(table.expiresAt.desc())
      .where(sql`${table.closedAt} IS NULL`),
  ],
);

export const pendingEnrollments = pgTable(
  "pending_enrollments",
  {
    id: text("id").primaryKey(),
    windowId: text("window_id")
      .notNull()
      .unique()
      .references(() => enrollmentWindows.id, { onDelete: "restrict" }),
    deviceId: text("device_id").notNull(),
    publicKey: text("public_key").notNull(),
    board: text("board").notNull(),
    initialBuild: integer("initial_build").notNull(),
    status: text("status", { enum: PENDING_ENROLLMENT_STATUSES })
      .notNull()
      .default("pending"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("pending_enrollments_initial_build_pos", sql`${table.initialBuild} > 0`),
    check(
      "pending_enrollments_status_valid",
      sql`${table.status} IN ('pending', 'approved', 'rejected')`,
    ),
    check(
      "pending_enrollments_resolution_consistent",
      sql`(${table.status} = 'pending' AND ${table.resolvedAt} IS NULL AND ${table.resolvedBy} IS NULL) OR (${table.status} <> 'pending' AND ${table.resolvedAt} IS NOT NULL AND ${table.resolvedBy} IS NOT NULL)`,
    ),
    uniqueIndex("idx_pending_enrollments_pending_device")
      .on(table.deviceId)
      .where(sql`${table.status} = 'pending'`),
    uniqueIndex("idx_pending_enrollments_pending_public_key")
      .on(table.publicKey)
      .where(sql`${table.status} = 'pending'`),
  ],
);

export const releases = pgTable(
  "releases",
  {
    id: text("id").primaryKey(),
    board: text("board").notNull(),
    build: integer("build").notNull(),
    version: text("version").notNull(),
    commitSha: text("commit_sha").notNull(),
    bundlePath: text("bundle_path").notNull(),
    imagePath: text("image_path"),
    bundleSizeBytes: bigint("bundle_size_bytes", { mode: "number" }).notNull(),
    imageSizeBytes: bigint("image_size_bytes", { mode: "number" }),
    bundleFileSha256: text("bundle_file_sha256").notNull(),
    bundleHeaderHash: text("bundle_header_hash").notNull(),
    signer: text("signer").notNull(),
    signerExpiresAt: timestamp("signer_expires_at", {
      withTimezone: true,
    }).notNull(),
    attestationUrl: text("attestation_url"),
    floor: integer("floor").notNull(),
    status: text("status", { enum: RELEASE_STATUSES })
      .notNull()
      .default("built"),
    promotedToStableAt: timestamp("promoted_to_stable_at", {
      withTimezone: true,
    }),
    bundleDeletedAt: timestamp("bundle_deleted_at", { withTimezone: true }),
    markedBadReason: text("marked_bad_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("releases_board_build_unique").on(table.board, table.build),
    check("releases_build_pos", sql`${table.build} > 0`),
    check("releases_commit_sha_hex", sql`${table.commitSha} ~ '^[0-9a-f]{40}$'`),
    check("releases_bundle_size_pos", sql`${table.bundleSizeBytes} > 0`),
    check(
      "releases_image_size_pos",
      sql`${table.imageSizeBytes} IS NULL OR ${table.imageSizeBytes} > 0`,
    ),
    check(
      "releases_bundle_file_sha256_hex",
      sql`${table.bundleFileSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "releases_floor_range",
      sql`${table.floor} >= 0 AND ${table.floor} <= ${table.build}`,
    ),
    check("releases_status_valid", sql`${table.status} IN ('built', 'good', 'bad')`),
    index("idx_releases_board_status_build").on(
      table.board,
      table.status,
      table.build.desc(),
    ),
    index("idx_releases_signer_expires_at")
      .on(table.signerExpiresAt)
      .where(sql`${table.bundleDeletedAt} IS NULL`),
  ],
);

export const channels = pgTable(
  "channels",
  {
    name: text("name", { enum: CHANNEL_NAMES }).primaryKey(),
    currentReleaseId: text("current_release_id").references(() => releases.id, {
      onDelete: "restrict",
    }),
    rebootWindowStartUtc: text("reboot_window_start_utc").notNull(),
    rebootWindowEndUtc: text("reboot_window_end_utc").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("channels_name_valid", sql`${table.name} IN ('canary', 'stable')`),
    check(
      "channels_reboot_start_hhmm",
      sql`${table.rebootWindowStartUtc} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`,
    ),
    check(
      "channels_reboot_end_hhmm",
      sql`${table.rebootWindowEndUtc} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`,
    ),
  ],
);

export const devices = pgTable(
  "devices",
  {
    id: text("id").primaryKey(),
    publicKey: text("public_key").notNull().unique(),
    board: text("board").notNull(),
    label: text("label").notNull().unique(),
    status: text("status", { enum: DEVICE_STATUSES })
      .notNull()
      .default("active"),
    channel: text("channel", { enum: CHANNEL_NAMES })
      .notNull()
      .default("stable")
      .references(() => channels.name, { onDelete: "restrict" }),
    pinnedBuild: integer("pinned_build"),
    onHold: boolean("on_hold").notNull().default(false),
    approvedBy: text("approved_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      columns: [table.board, table.pinnedBuild],
      foreignColumns: [releases.board, releases.build],
      name: "devices_board_pinned_build_fkey",
    }).onDelete("restrict"),
    check("devices_status_valid", sql`${table.status} IN ('active', 'retired')`),
    check(
      "devices_pinned_build_pos",
      sql`${table.pinnedBuild} IS NULL OR ${table.pinnedBuild} > 0`,
    ),
    index("idx_devices_channel_status").on(table.channel, table.status),
  ],
);

export const rollouts = pgTable(
  "rollouts",
  {
    id: text("id").primaryKey(),
    releaseId: text("release_id")
      .notNull()
      .references(() => releases.id, { onDelete: "restrict" }),
    channel: text("channel", { enum: CHANNEL_NAMES })
      .notNull()
      .references(() => channels.name, { onDelete: "restrict" }),
    stages: jsonb("stages").$type<RolloutStage[]>().notNull(),
    currentStage: integer("current_stage").notNull().default(0),
    status: text("status", { enum: ROLLOUT_STATUSES })
      .notNull()
      .default("running"),
    haltReason: text("halt_reason"),
    workflowRunId: text("workflow_run_id"),
    createdBy: text("created_by").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    stageStartedAt: timestamp("stage_started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    haltedAt: timestamp("halted_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("rollouts_current_stage_nonneg", sql`${table.currentStage} >= 0`),
    check(
      "rollouts_status_valid",
      sql`${table.status} IN ('pending', 'running', 'paused', 'halted', 'completed', 'aborted')`,
    ),
    uniqueIndex("idx_rollouts_one_active_per_channel")
      .on(table.channel)
      .where(sql`${table.status} IN ('pending', 'running', 'paused', 'halted')`),
    index("idx_rollouts_release_id").on(table.releaseId),
  ],
);

export const updateAttempts = pgTable(
  "update_attempts",
  {
    id: text("id").primaryKey(),
    deviceId: text("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    releaseId: text("release_id")
      .notNull()
      .references(() => releases.id, { onDelete: "restrict" }),
    rolloutId: text("rollout_id").references(() => rollouts.id, {
      onDelete: "set null",
    }),
    state: text("state", { enum: ATTEMPT_STATES }).notNull().default("offered"),
    reason: text("reason"),
    retryCount: integer("retry_count").notNull().default(0),
    offeredAt: timestamp("offered_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    downloadingAt: timestamp("downloading_at", { withTimezone: true }),
    stagedAt: timestamp("staged_at", { withTimezone: true }),
    trialAt: timestamp("trial_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("update_attempts_id_device_unique").on(table.id, table.deviceId),
    check(
      "update_attempts_state_valid",
      sql`${table.state} IN ('offered', 'downloading', 'staged', 'trial', 'committed', 'rolled_back', 'inconclusive', 'failed', 'expired')`,
    ),
    check("update_attempts_retry_nonneg", sql`${table.retryCount} >= 0`),
    index("idx_update_attempts_device_release_state").on(
      table.deviceId,
      table.releaseId,
      table.state,
    ),
    index("idx_update_attempts_rollout_state")
      .on(table.rolloutId, table.state)
      .where(sql`${table.rolloutId} IS NOT NULL`),
    index("idx_update_attempts_device_offered").on(
      table.deviceId,
      table.offeredAt.desc(),
    ),
  ],
);

export const deviceRuntime = pgTable(
  "device_runtime",
  {
    deviceId: text("device_id")
      .primaryKey()
      .references(() => devices.id, { onDelete: "cascade" }),
    activeBuild: integer("active_build"),
    activeVersion: text("active_version"),
    activeSlot: text("active_slot", { enum: ACTIVE_SLOTS }),
    committedFloor: integer("committed_floor").notNull().default(0),
    updateState: text("update_state"),
    currentAttemptId: text("current_attempt_id"),
    healthSnapshot: jsonb("health_snapshot")
      .$type<HealthSnapshot>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastCheckinTsMs: bigint("last_checkin_ts_ms", { mode: "number" })
      .notNull()
      .default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.currentAttemptId, table.deviceId],
      foreignColumns: [updateAttempts.id, updateAttempts.deviceId],
      name: "device_runtime_current_attempt_device_fkey",
    }).onDelete("set null"),
    check(
      "device_runtime_active_build_pos",
      sql`${table.activeBuild} IS NULL OR ${table.activeBuild} > 0`,
    ),
    check(
      "device_runtime_active_slot_valid",
      sql`${table.activeSlot} IS NULL OR ${table.activeSlot} IN ('A', 'B')`,
    ),
    check("device_runtime_committed_floor_nonneg", sql`${table.committedFloor} >= 0`),
    check(
      "device_runtime_last_checkin_ts_ms_nonneg",
      sql`${table.lastCheckinTsMs} >= 0`,
    ),
    index("idx_device_runtime_last_seen_at").on(table.lastSeenAt),
    index("idx_device_runtime_active_build").on(table.activeBuild),
  ],
);

export const deviceEvents = pgTable(
  "device_events",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    deviceId: text("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    clientEventId: text("client_event_id"),
    attemptId: text("attempt_id").references(() => updateAttempts.id, {
      onDelete: "set null",
    }),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("device_events_device_client_event_unique").on(
      table.deviceId,
      table.clientEventId,
    ),
    index("idx_device_events_device_occurred").on(
      table.deviceId,
      table.occurredAt.desc(),
      table.id.desc(),
    ),
  ],
);

export const checkins = pgTable(
  "checkins",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    deviceId: text("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    requestTsMs: bigint("request_ts_ms", { mode: "number" }).notNull(),
    activeBuild: integer("active_build"),
    activeVersion: text("active_version"),
    activeSlot: text("active_slot", { enum: ACTIVE_SLOTS }),
    committedFloor: integer("committed_floor"),
    updateState: text("update_state"),
    attemptId: text("attempt_id").references(() => updateAttempts.id, {
      onDelete: "set null",
    }),
    healthSnapshot: jsonb("health_snapshot")
      .$type<HealthSnapshot>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    directiveAction: text("directive_action"),
    offeredReleaseId: text("offered_release_id").references(() => releases.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("checkins_request_ts_ms_pos", sql`${table.requestTsMs} > 0`),
    check(
      "checkins_active_build_pos",
      sql`${table.activeBuild} IS NULL OR ${table.activeBuild} > 0`,
    ),
    check(
      "checkins_active_slot_valid",
      sql`${table.activeSlot} IS NULL OR ${table.activeSlot} IN ('A', 'B')`,
    ),
    check(
      "checkins_committed_floor_nonneg",
      sql`${table.committedFloor} IS NULL OR ${table.committedFloor} >= 0`,
    ),
    index("idx_checkins_device_created").on(
      table.deviceId,
      table.createdAt.desc(),
    ),
    index("idx_checkins_created_at").on(table.createdAt),
  ],
);

export const alerts = pgTable(
  "alerts",
  {
    id: text("id").primaryKey(),
    alertType: text("alert_type", { enum: ALERT_TYPES }).notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    severity: text("severity", { enum: ALERT_SEVERITIES })
      .notNull()
      .default("warning"),
    status: text("status", { enum: ALERT_STATUSES }).notNull().default("open"),
    deviceId: text("device_id").references(() => devices.id, {
      onDelete: "cascade",
    }),
    rolloutId: text("rollout_id").references(() => rollouts.id, {
      onDelete: "set null",
    }),
    releaseId: text("release_id").references(() => releases.id, {
      onDelete: "set null",
    }),
    summary: text("summary").notNull(),
    details: jsonb("details")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    openedAt: timestamp("opened_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "alerts_type_valid",
      sql`${table.alertType} IN ('enrolled_never_seen', 'device_offline', 'dark_after_update', 'rollout_halted', 'low_disk', 'under_voltage', 'unit_failing', 'signer_expiring', 'stale_builds')`,
    ),
    check(
      "alerts_severity_valid",
      sql`${table.severity} IN ('info', 'warning', 'critical')`,
    ),
    check("alerts_status_valid", sql`${table.status} IN ('open', 'resolved')`),
    uniqueIndex("idx_alerts_open_dedupe")
      .on(table.alertType, table.dedupeKey)
      .where(sql`${table.status} = 'open'`),
    index("idx_alerts_status_opened").on(table.status, table.openedAt.desc()),
  ],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    beforeState: jsonb("before_state").$type<Record<string, unknown> | null>(),
    afterState: jsonb("after_state").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("idx_audit_log_created_at").on(table.createdAt.desc(), table.id.desc()),
    index("idx_audit_log_target").on(
      table.targetType,
      table.targetId,
      table.createdAt.desc(),
    ),
  ],
);

export const schema = {
  enrollmentWindows,
  pendingEnrollments,
  releases,
  channels,
  devices,
  rollouts,
  updateAttempts,
  deviceRuntime,
  deviceEvents,
  checkins,
  alerts,
  auditLog,
} as const;

export type EnrollmentWindow = typeof enrollmentWindows.$inferSelect;
export type NewEnrollmentWindow = typeof enrollmentWindows.$inferInsert;
export type PendingEnrollment = typeof pendingEnrollments.$inferSelect;
export type NewPendingEnrollment = typeof pendingEnrollments.$inferInsert;
export type Release = typeof releases.$inferSelect;
export type NewRelease = typeof releases.$inferInsert;
export type Channel = typeof channels.$inferSelect;
export type NewChannel = typeof channels.$inferInsert;
export type Device = typeof devices.$inferSelect;
export type NewDevice = typeof devices.$inferInsert;
export type Rollout = typeof rollouts.$inferSelect;
export type NewRollout = typeof rollouts.$inferInsert;
export type UpdateAttempt = typeof updateAttempts.$inferSelect;
export type NewUpdateAttempt = typeof updateAttempts.$inferInsert;
export type DeviceRuntime = typeof deviceRuntime.$inferSelect;
export type NewDeviceRuntime = typeof deviceRuntime.$inferInsert;
export type DeviceEvent = typeof deviceEvents.$inferSelect;
export type NewDeviceEvent = typeof deviceEvents.$inferInsert;
export type Checkin = typeof checkins.$inferSelect;
export type NewCheckin = typeof checkins.$inferInsert;
export type Alert = typeof alerts.$inferSelect;
export type NewAlert = typeof alerts.$inferInsert;
export type AuditLogEntry = typeof auditLog.$inferSelect;
export type NewAuditLogEntry = typeof auditLog.$inferInsert;
