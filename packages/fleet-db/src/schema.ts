import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export type DeviceStatus = "pending" | "active" | "retired";
export type ActiveSlot = "A" | "B";
export type ChannelName = "canary" | "stable";
export type ReleaseStatus = "built" | "good" | "bad";
export type RolloutStatus = "active" | "paused" | "halted" | "completed" | "aborted";
export type AttemptState =
  | "offered"
  | "downloading"
  | "staged"
  | "trial"
  | "committed"
  | "rolled_back"
  | "inconclusive"
  | "failed"
  | "expired";

export type RolloutStage = { device_id: string } | { pct: number };
export type RebootWindowUtc = { start: string; end: string };

export const releases = pgTable(
  "releases",
  {
    build: integer("build").primaryKey(),
    board: text("board").notNull(),
    version: text("version").notNull(),
    commitSha: text("commit_sha").notNull(),
    bundlePath: text("bundle_path").notNull().unique(),
    imagePath: text("image_path").notNull().unique(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    bundleFileSha256: text("bundle_file_sha256").notNull(),
    bundleHeaderHash: text("bundle_header_hash").notNull(),
    signerSubject: text("signer_subject").notNull(),
    signerExpiresAt: timestamp("signer_expires_at", { withTimezone: true }).notNull(),
    attestationUrl: text("attestation_url"),
    floor: integer("floor").notNull().default(0),
    status: text("status").$type<ReleaseStatus>().notNull().default("built"),
    bundlePrunedAt: timestamp("bundle_pruned_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("releases_build_positive", sql`${t.build} > 0`),
    check("releases_floor_valid", sql`${t.floor} >= 0 AND ${t.floor} <= ${t.build}`),
    check("releases_size_positive", sql`${t.sizeBytes} > 0`),
    check("releases_status_valid", sql`${t.status} IN ('built', 'good', 'bad')`),
  ],
);

export const channels = pgTable(
  "channels",
  {
    name: text("name").$type<ChannelName>().primaryKey(),
    currentBuild: integer("current_build").references(() => releases.build),
    rebootWindowUtc: jsonb("reboot_window_utc").$type<RebootWindowUtc>(),
    enrollmentOpenUntil: timestamp("enrollment_open_until", { withTimezone: true }),
  },
  (t) => [check("channels_name_valid", sql`${t.name} IN ('canary', 'stable')`)],
);

export const devices = pgTable(
  "devices",
  {
    id: text("id").primaryKey(),
    publicKey: text("public_key").notNull().unique(),
    label: text("label"),
    status: text("status").$type<DeviceStatus>().notNull().default("pending"),
    channel: text("channel")
      .$type<ChannelName>()
      .notNull()
      .default("canary")
      .references(() => channels.name),
    pinnedBuild: integer("pinned_build").references(() => releases.build),
    hold: boolean("hold").notNull().default(false),
    activeBuild: integer("active_build"),
    activeSlot: text("active_slot").$type<ActiveSlot>(),
    committedFloor: integer("committed_floor").notNull().default(0),
    health: jsonb("health").$type<Record<string, unknown>>(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    lastCheckinTsMs: bigint("last_checkin_ts_ms", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("devices_status_valid", sql`${t.status} IN ('pending', 'active', 'retired')`),
    check(
      "devices_active_slot_valid",
      sql`${t.activeSlot} IS NULL OR ${t.activeSlot} IN ('A', 'B')`,
    ),
    check("devices_floor_nonnegative", sql`${t.committedFloor} >= 0`),
    check("devices_ts_nonnegative", sql`${t.lastCheckinTsMs} >= 0`),
    index("devices_channel_status_idx").on(t.channel, t.status),
  ],
);

export const rollouts = pgTable(
  "rollouts",
  {
    id: text("id").primaryKey(),
    channel: text("channel")
      .$type<ChannelName>()
      .notNull()
      .references(() => channels.name),
    releaseBuild: integer("release_build")
      .notNull()
      .references(() => releases.build),
    allowDowngrade: boolean("allow_downgrade").notNull().default(false),
    stages: jsonb("stages").$type<RolloutStage[]>().notNull(),
    currentStage: integer("current_stage").notNull().default(0),
    stageStartedAt: timestamp("stage_started_at", { withTimezone: true }).notNull().defaultNow(),
    soakHours: integer("soak_hours").notNull().default(24),
    status: text("status").$type<RolloutStatus>().notNull().default("active"),
    haltReason: text("halt_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "rollouts_status_valid",
      sql`${t.status} IN ('active', 'paused', 'halted', 'completed', 'aborted')`,
    ),
    check("rollouts_stage_nonnegative", sql`${t.currentStage} >= 0`),
    check("rollouts_soak_nonnegative", sql`${t.soakHours} >= 0`),
    uniqueIndex("rollouts_one_live_per_channel")
      .on(t.channel)
      .where(sql`${t.status} IN ('active', 'paused', 'halted')`),
  ],
);

export const updateAttempts = pgTable(
  "update_attempts",
  {
    id: text("id").primaryKey(),
    deviceId: text("device_id")
      .notNull()
      .references(() => devices.id),
    releaseBuild: integer("release_build")
      .notNull()
      .references(() => releases.build),
    rolloutId: text("rollout_id").references(() => rollouts.id),
    state: text("state").$type<AttemptState>().notNull().default("offered"),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "update_attempts_state_valid",
      sql`${t.state} IN ('offered', 'downloading', 'staged', 'trial', 'committed', 'rolled_back', 'inconclusive', 'failed', 'expired')`,
    ),
    uniqueIndex("update_attempts_one_open_per_device")
      .on(t.deviceId)
      .where(sql`${t.state} IN ('offered', 'downloading', 'staged', 'trial')`),
    index("update_attempts_rollout_state_idx").on(t.rolloutId, t.state),
    index("update_attempts_device_build_idx").on(t.deviceId, t.releaseBuild),
  ],
);

export const alertState = pgTable("alert_state", {
  key: text("key").primaryKey(),
  active: boolean("active").notNull().default(false),
  lastNotifiedAt: timestamp("last_notified_at", { withTimezone: true }),
});

export const schema = {
  releases,
  channels,
  devices,
  rollouts,
  updateAttempts,
  alertState,
};
