import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { PgTransaction, type PgQueryResultHKT } from "drizzle-orm/pg-core";
import type {
  FleetDb,
  FleetTransaction,
  FleetTransactionalDb,
} from "./client.js";
import {
  deviceRuntime,
  devices,
  enrollmentWindows,
  pendingEnrollments,
  releases,
  updateAttempts,
  type ActiveSlot,
  type ChannelName,
  type Device,
  type DeviceRuntime,
  type HealthSnapshot,
  type NewRelease,
  type PendingEnrollment,
  type PendingEnrollmentStatus,
  type Release,
} from "./schema.js";

function nowSql(now?: Date) {
  return now
    ? sql<Date>`CAST(${now.toISOString()} AS TIMESTAMPTZ)`
    : sql<Date>`now()`;
}

async function withFleetTransaction<
  TQueryResult extends PgQueryResultHKT,
  TResult,
>(
  dbOrTx: FleetTransactionalDb<TQueryResult>,
  fn: (tx: FleetTransaction<TQueryResult>) => Promise<TResult>,
): Promise<TResult> {
  if (dbOrTx instanceof PgTransaction) {
    return fn(dbOrTx as FleetTransaction<TQueryResult>);
  }
  return dbOrTx.transaction(fn);
}

export interface EnrollDeviceInput {
  id: string;
  deviceId: string;
  publicKey: string;
  board: string;
  initialBuild: number;
  now?: Date;
}

export type EnrollDeviceResult =
  | { status: "created"; enrollment: PendingEnrollment }
  | { status: "existing"; enrollment: PendingEnrollment }
  | { status: "already_enrolled"; device: Device }
  | { status: "no_open_window" }
  | { status: "window_already_claimed" };

/**
 * Atomically enrolls a box into an open, unused enrollment window in a single
 * `INSERT INTO pending_enrollments (...) SELECT ... FROM enrollment_windows ... ON CONFLICT DO NOTHING RETURNING *`
 * statement using DB `now()` by default (or an optional injected `now` for
 * deterministic tests).
 *
 * Compatible with `apps/checkin`'s least-privilege role (`SELECT` on
 * `enrollment_windows`, `devices`, `pending_enrollments`; `INSERT` on
 * `pending_enrollments`).
 */
export async function enrollDeviceAtomically<
  TQueryResult extends PgQueryResultHKT,
>(
  db: FleetDb<TQueryResult>,
  input: EnrollDeviceInput,
): Promise<EnrollDeviceResult> {
  const nowExpr = nowSql(input.now);

  const inserted = await db
    .insert(pendingEnrollments)
    .select((qb) =>
      qb
        .select({
          id: sql<string>`CAST(${input.id} AS TEXT)`.as("id"),
          windowId: enrollmentWindows.id,
          deviceId: sql<string>`CAST(${input.deviceId} AS TEXT)`.as("device_id"),
          publicKey: sql<string>`CAST(${input.publicKey} AS TEXT)`.as(
            "public_key",
          ),
          board: sql<string>`CAST(${input.board} AS TEXT)`.as("board"),
          initialBuild: sql<number>`CAST(${input.initialBuild} AS INTEGER)`.as(
            "initial_build",
          ),
          status:
            sql<PendingEnrollmentStatus>`CAST('pending' AS TEXT)`.as("status"),
          resolvedAt: sql<Date | null>`CAST(NULL AS TIMESTAMPTZ)`.as(
            "resolved_at",
          ),
          resolvedBy: sql<string | null>`CAST(NULL AS TEXT)`.as("resolved_by"),
          createdAt: sql<Date>`${nowExpr}`.as("created_at"),
        })
        .from(enrollmentWindows)
        .where(
          and(
            isNull(enrollmentWindows.closedAt),
            sql`${enrollmentWindows.expiresAt} > ${nowExpr}`,
            sql`NOT EXISTS (
              SELECT 1 FROM ${pendingEnrollments} pe
              WHERE pe.window_id = "enrollment_windows"."id"
            )`,
            sql`NOT EXISTS (
              SELECT 1 FROM ${devices} d
              WHERE d.id = ${input.deviceId} OR d.public_key = ${input.publicKey}
            )`,
            sql`NOT EXISTS (
              SELECT 1 FROM ${pendingEnrollments} pe
              WHERE pe.status = 'pending'
                AND (pe.device_id = ${input.deviceId} OR pe.public_key = ${input.publicKey})
            )`,
          ),
        )
        .orderBy(desc(enrollmentWindows.expiresAt))
        .limit(1),
    )
    .onConflictDoNothing()
    .returning();

  if (inserted[0]) {
    return { status: "created", enrollment: inserted[0] };
  }

  const [existingDevice] = await db
    .select()
    .from(devices)
    .where(
      or(eq(devices.id, input.deviceId), eq(devices.publicKey, input.publicKey)),
    )
    .limit(1);

  if (existingDevice) {
    return { status: "already_enrolled", device: existingDevice };
  }

  const [existingPending] = await db
    .select()
    .from(pendingEnrollments)
    .where(
      and(
        eq(pendingEnrollments.deviceId, input.deviceId),
        eq(pendingEnrollments.status, "pending"),
      ),
    )
    .limit(1);

  if (existingPending) {
    return { status: "existing", enrollment: existingPending };
  }

  const [anyOpenWindow] = await db
    .select({ id: enrollmentWindows.id })
    .from(enrollmentWindows)
    .where(
      and(
        isNull(enrollmentWindows.closedAt),
        sql`${enrollmentWindows.expiresAt} > ${nowExpr}`,
      ),
    )
    .limit(1);

  return anyOpenWindow
    ? { status: "window_already_claimed" }
    : { status: "no_open_window" };
}

export interface ApprovePendingEnrollmentInput {
  pendingEnrollmentId: string;
  label: string;
  approvedBy: string;
  channel?: ChannelName;
  now?: Date;
}

export type ApprovePendingEnrollmentResult =
  | { status: "approved"; enrollment: PendingEnrollment; device: Device }
  | { status: "not_pending" }
  | { status: "label_taken" }
  | { status: "already_enrolled"; device: Device };

/**
 * Atomically approves a pending enrollment: marks the row `approved` (never
 * deleting it, so `UNIQUE(window_id)` stays occupied), closes the associated
 * enrollment window, and promotes the box into `devices`.
 *
 * Accepts either a transactional DB (`FleetTransactionalDb`) or an existing
 * Drizzle transaction (`tx`) so callers can write `audit_log` in the same
 * transaction. Returns typed conflict states instead of throwing raw `23505`.
 */
export async function approvePendingEnrollmentAtomically<
  TQueryResult extends PgQueryResultHKT,
>(
  dbOrTx: FleetTransactionalDb<TQueryResult>,
  input: ApprovePendingEnrollmentInput,
): Promise<ApprovePendingEnrollmentResult> {
  const nowExpr = nowSql(input.now);

  return withFleetTransaction(dbOrTx, async (tx) => {
    const [pending] = await tx
      .select()
      .from(pendingEnrollments)
      .where(
        and(
          eq(pendingEnrollments.id, input.pendingEnrollmentId),
          eq(pendingEnrollments.status, "pending"),
        ),
      )
      .for("update")
      .limit(1);

    if (!pending) {
      return { status: "not_pending" as const };
    }

    // Attempt device insert BEFORE mutating pending_enrollments / enrollment_windows
    // using ON CONFLICT DO NOTHING so duplicate label / identity never aborts
    // a caller-owned outer transaction and leaves pending_enrollments untouched.
    const [device] = await tx
      .insert(devices)
      .values({
        id: pending.deviceId,
        publicKey: pending.publicKey,
        board: pending.board,
        label: input.label,
        channel: input.channel ?? "stable",
        approvedBy: input.approvedBy,
      })
      .onConflictDoNothing()
      .returning();

    if (!device) {
      const [existingByIdentity] = await tx
        .select()
        .from(devices)
        .where(
          or(
            eq(devices.id, pending.deviceId),
            eq(devices.publicKey, pending.publicKey),
          ),
        )
        .limit(1);

      if (existingByIdentity) {
        return {
          status: "already_enrolled" as const,
          device: existingByIdentity,
        };
      }

      const [existingByLabel] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(eq(devices.label, input.label))
        .limit(1);

      if (existingByLabel) {
        return { status: "label_taken" as const };
      }

      throw new Error(
        `Failed to insert approved device ${pending.deviceId} from pending enrollment ${pending.id} due to unexpected unique conflict`,
      );
    }

    const [updated] = await tx
      .update(pendingEnrollments)
      .set({
        status: "approved",
        resolvedAt: nowExpr,
        resolvedBy: input.approvedBy,
      })
      .where(
        and(
          eq(pendingEnrollments.id, pending.id),
          eq(pendingEnrollments.status, "pending"),
        ),
      )
      .returning();

    if (!updated) {
      throw new Error(
        `Pending enrollment ${pending.id} changed status while locked for approval`,
      );
    }

    await tx
      .update(enrollmentWindows)
      .set({
        closedAt: sql`COALESCE(${enrollmentWindows.closedAt}, GREATEST(${enrollmentWindows.createdAt}, ${nowExpr}))`,
      })
      .where(eq(enrollmentWindows.id, updated.windowId));

    return {
      status: "approved" as const,
      enrollment: updated,
      device,
    };
  });
}

export interface RejectPendingEnrollmentInput {
  pendingEnrollmentId: string;
  rejectedBy: string;
  now?: Date;
}

export type RejectPendingEnrollmentResult =
  | { status: "rejected"; enrollment: PendingEnrollment }
  | { status: "not_pending" };

/**
 * Atomically rejects a pending enrollment: marks the row `rejected` (never
 * deleting it, so `UNIQUE(window_id)` stays occupied) and closes the associated
 * enrollment window so no other box can reuse it.
 *
 * Accepts either a transactional DB (`FleetTransactionalDb`) or an existing
 * Drizzle transaction (`tx`) so callers can write `audit_log` in the same
 * transaction.
 */
export async function rejectPendingEnrollmentAtomically<
  TQueryResult extends PgQueryResultHKT,
>(
  dbOrTx: FleetTransactionalDb<TQueryResult>,
  input: RejectPendingEnrollmentInput,
): Promise<RejectPendingEnrollmentResult> {
  const nowExpr = nowSql(input.now);

  return withFleetTransaction(dbOrTx, async (tx) => {
    const [updated] = await tx
      .update(pendingEnrollments)
      .set({
        status: "rejected",
        resolvedAt: nowExpr,
        resolvedBy: input.rejectedBy,
      })
      .where(
        and(
          eq(pendingEnrollments.id, input.pendingEnrollmentId),
          eq(pendingEnrollments.status, "pending"),
        ),
      )
      .returning();

    if (!updated) {
      return { status: "not_pending" as const };
    }

    await tx
      .update(enrollmentWindows)
      .set({
        closedAt: sql`COALESCE(${enrollmentWindows.closedAt}, GREATEST(${enrollmentWindows.createdAt}, ${nowExpr}))`,
      })
      .where(eq(enrollmentWindows.id, updated.windowId));

    return {
      status: "rejected" as const,
      enrollment: updated,
    };
  });
}

export interface RecordCheckinRuntimeInput {
  deviceId: string;
  requestTsMs: number;
  activeBuild?: number | null;
  activeVersion?: string | null;
  activeSlot?: ActiveSlot | null;
  committedFloor?: number;
  updateState?: string | null;
  currentAttemptId?: string | null;
  healthSnapshot?: HealthSnapshot;
  now?: Date;
}

export type RecordCheckinRuntimeResult =
  | { accepted: true; runtime: DeviceRuntime }
  | { accepted: false; reason: "device_not_active" | "stale_timestamp" };

/**
 * Atomically updates `device_runtime` if and only if:
 * 1. The device exists in `devices` with `status = 'active'` (retired or
 *    unknown devices return `{ accepted: false, reason: "device_not_active" }`), and
 * 2. `requestTsMs` is strictly greater than `device_runtime.last_checkin_ts_ms`
 *    (replay protection).
 *
 * Any unknown or cross-device `currentAttemptId` is resolved to `null` inside
 * the statement instead of throwing a raw FK `23503` error.
 */
export async function recordCheckinRuntimeAtomically<
  TQueryResult extends PgQueryResultHKT,
>(
  db: FleetDb<TQueryResult>,
  input: RecordCheckinRuntimeInput,
): Promise<RecordCheckinRuntimeResult> {
  const nowExpr = nowSql(input.now);
  const committedFloor = input.committedFloor ?? 0;

  const resolvedAttemptExpr = input.currentAttemptId
    ? sql<string | null>`(
        SELECT ua.id
        FROM ${updateAttempts} ua
        WHERE ua.id = ${input.currentAttemptId}
          AND ua.device_id = "devices"."id"
        LIMIT 1
      )`.as("current_attempt_id")
    : sql<string | null>`CAST(NULL AS TEXT)`.as("current_attempt_id");

  const healthSnapshotExpr =
    input.healthSnapshot !== undefined
      ? sql<HealthSnapshot>`CAST(${JSON.stringify(input.healthSnapshot)} AS JSONB)`.as(
          "health_snapshot",
        )
      : sql<HealthSnapshot>`'{}'::jsonb`.as("health_snapshot");

  const rows = await db
    .insert(deviceRuntime)
    .select((qb) =>
      qb
        .select({
          deviceId: devices.id,
          activeBuild: sql<number | null>`CAST(${input.activeBuild ?? null} AS INTEGER)`.as(
            "active_build",
          ),
          activeVersion: sql<string | null>`CAST(${input.activeVersion ?? null} AS TEXT)`.as(
            "active_version",
          ),
          activeSlot: sql<ActiveSlot | null>`CAST(${input.activeSlot ?? null} AS TEXT)`.as(
            "active_slot",
          ),
          committedFloor: sql<number>`CAST(${committedFloor} AS INTEGER)`.as(
            "committed_floor",
          ),
          updateState: sql<string | null>`CAST(${input.updateState ?? null} AS TEXT)`.as(
            "update_state",
          ),
          currentAttemptId: resolvedAttemptExpr,
          healthSnapshot: healthSnapshotExpr,
          lastSeenAt: sql<Date>`${nowExpr}`.as("last_seen_at"),
          lastCheckinTsMs: sql<number>`CAST(${input.requestTsMs} AS BIGINT)`.as(
            "last_checkin_ts_ms",
          ),
          updatedAt: sql<Date>`${nowExpr}`.as("updated_at"),
        })
        .from(devices)
        .where(and(eq(devices.id, input.deviceId), eq(devices.status, "active"))),
    )
    .onConflictDoUpdate({
      target: deviceRuntime.deviceId,
      set: {
        activeBuild: sql`EXCLUDED.active_build`,
        activeVersion: sql`EXCLUDED.active_version`,
        activeSlot: sql`EXCLUDED.active_slot`,
        committedFloor: sql`GREATEST(${deviceRuntime.committedFloor}, EXCLUDED.committed_floor)`,
        updateState: sql`EXCLUDED.update_state`,
        currentAttemptId: sql`EXCLUDED.current_attempt_id`,
        healthSnapshot: sql`EXCLUDED.health_snapshot`,
        lastSeenAt: sql`EXCLUDED.last_seen_at`,
        lastCheckinTsMs: sql`EXCLUDED.last_checkin_ts_ms`,
        updatedAt: sql`EXCLUDED.updated_at`,
      },
      setWhere: sql`${deviceRuntime.lastCheckinTsMs} < EXCLUDED.last_checkin_ts_ms`,
    })
    .returning();

  if (rows[0]) {
    return { accepted: true, runtime: rows[0] };
  }

  const [activeDevice] = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.id, input.deviceId), eq(devices.status, "active")))
    .limit(1);

  if (!activeDevice) {
    return { accepted: false, reason: "device_not_active" };
  }

  return { accepted: false, reason: "stale_timestamp" };
}

export type RegisterReleaseResult =
  | { status: "created"; release: Release }
  | { status: "existing"; release: Release }
  | { status: "conflict"; existing: Release };

/**
 * Idempotently registers a release per `(board, build)`.
 *
 * On conflict with an existing `(board, build)` row, compares `commitSha`,
 * `bundleFileSha256`, and `bundleHeaderHash`:
 * - If all three match, returns `{ status: "existing", release }`.
 * - If any differ, returns `{ status: "conflict", existing }` instead of
 *   silently ignoring mismatched release artifacts.
 */
export async function registerReleaseIdempotent<
  TQueryResult extends PgQueryResultHKT,
>(
  db: FleetDb<TQueryResult>,
  input: NewRelease,
): Promise<RegisterReleaseResult> {
  const inserted = await db
    .insert(releases)
    .values(input)
    .onConflictDoNothing({ target: [releases.board, releases.build] })
    .returning();

  if (inserted[0]) {
    return { status: "created", release: inserted[0] };
  }

  const [existing] = await db
    .select()
    .from(releases)
    .where(and(eq(releases.board, input.board), eq(releases.build, input.build)))
    .limit(1);

  if (!existing) {
    throw new Error(
      `Release (${input.board}, ${input.build}) conflicted on insert but was not found`,
    );
  }

  if (
    existing.commitSha !== input.commitSha ||
    existing.bundleFileSha256 !== input.bundleFileSha256 ||
    existing.bundleHeaderHash !== input.bundleHeaderHash
  ) {
    return { status: "conflict", existing };
  }

  return { status: "existing", release: existing };
}

export interface ResignReleaseInput {
  board: string;
  build: number;
  expectedBundleHeaderHash: string;
  previousBundleFileSha256?: string;
  bundlePath: string;
  bundleSizeBytes: number;
  bundleFileSha256: string;
  signer: string;
  signerExpiresAt: Date;
  now?: Date;
}

export type ResignReleaseNotResignableReason =
  | "bundle_deleted"
  | "marked_bad"
  | "signer_expired"
  | "previous_sha_mismatch";

export type ResignReleaseResult =
  | { status: "updated"; release: Release }
  | { status: "not_found" }
  | { status: "header_hash_mismatch"; release: Release }
  | {
      status: "not_resignable";
      reason: ResignReleaseNotResignableReason;
      release: Release;
    };

/**
 * Atomically updates a release after re-signing a kept bundle, enforcing:
 * - `bundle_deleted_at IS NULL` and `status <> 'bad'`
 * - `signerExpiresAt > now`
 * - Compare-and-set on `bundle_header_hash` (invariant across re-signing) and
 *   optional `previousBundleFileSha256`.
 */
export async function resignRelease<TQueryResult extends PgQueryResultHKT>(
  db: FleetDb<TQueryResult>,
  input: ResignReleaseInput,
): Promise<ResignReleaseResult> {
  const nowExpr = nowSql(input.now);
  const signerExpiresExpr = sql<Date>`CAST(${input.signerExpiresAt.toISOString()} AS TIMESTAMPTZ)`;

  const conditions = [
    eq(releases.board, input.board),
    eq(releases.build, input.build),
    isNull(releases.bundleDeletedAt),
    ne(releases.status, "bad"),
    sql`${signerExpiresExpr} > ${nowExpr}`,
    eq(releases.bundleHeaderHash, input.expectedBundleHeaderHash),
  ];

  if (input.previousBundleFileSha256 !== undefined) {
    conditions.push(
      eq(releases.bundleFileSha256, input.previousBundleFileSha256),
    );
  }

  const [updated] = await db
    .update(releases)
    .set({
      bundlePath: input.bundlePath,
      bundleSizeBytes: input.bundleSizeBytes,
      bundleFileSha256: input.bundleFileSha256,
      signer: input.signer,
      signerExpiresAt: input.signerExpiresAt,
      updatedAt: nowExpr,
    })
    .where(and(...conditions))
    .returning();

  if (updated) {
    return { status: "updated", release: updated };
  }

  const [row] = await db
    .select({
      release: releases,
      signerExpiresAfterNow: sql<boolean>`${signerExpiresExpr} > ${nowExpr}`,
    })
    .from(releases)
    .where(and(eq(releases.board, input.board), eq(releases.build, input.build)))
    .limit(1);

  if (!row) {
    return { status: "not_found" };
  }

  const { release, signerExpiresAfterNow } = row;

  if (release.bundleDeletedAt !== null) {
    return { status: "not_resignable", reason: "bundle_deleted", release };
  }
  if (release.status === "bad") {
    return { status: "not_resignable", reason: "marked_bad", release };
  }
  if (!signerExpiresAfterNow) {
    return { status: "not_resignable", reason: "signer_expired", release };
  }
  if (release.bundleHeaderHash !== input.expectedBundleHeaderHash) {
    return { status: "header_hash_mismatch", release };
  }

  return { status: "not_resignable", reason: "previous_sha_mismatch", release };
}
