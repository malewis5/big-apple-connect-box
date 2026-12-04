import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { FleetDb, FleetTransactionalDb } from "./client.js";
import {
  deviceRuntime,
  devices,
  enrollmentWindows,
  pendingEnrollments,
  releases,
  type ActiveSlot,
  type ChannelName,
  type Device,
  type DeviceRuntime,
  type HealthSnapshot,
  type NewRelease,
  type PendingEnrollment,
  type Release,
} from "./schema.js";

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
 * Atomically enrolls a box into an open, unused enrollment window using only
 * `SELECT` on `enrollment_windows` and `devices`, and `SELECT`/`INSERT` on
 * `pending_enrollments` (compatible with `apps/checkin`'s least-privilege role).
 *
 * `pending_enrollments` rows are never deleted on approval or rejection
 * (their `status` transitions instead and `window_id` remains unconditionally
 * `UNIQUE`), so a claimed window can never be reused by a second box.
 */
export async function enrollDeviceAtomically(
  db: FleetDb,
  input: EnrollDeviceInput,
): Promise<EnrollDeviceResult> {
  const now = input.now ?? new Date();

  const existingDevice = await db
    .select()
    .from(devices)
    .where(eq(devices.id, input.deviceId))
    .limit(1);

  if (existingDevice[0]) {
    return { status: "already_enrolled", device: existingDevice[0] };
  }

  const existing = await db
    .select()
    .from(pendingEnrollments)
    .where(
      and(
        eq(pendingEnrollments.deviceId, input.deviceId),
        eq(pendingEnrollments.status, "pending"),
      ),
    )
    .limit(1);

  if (existing[0]) {
    return { status: "existing", enrollment: existing[0] };
  }

  const unusedWindows = await db
    .select()
    .from(enrollmentWindows)
    .where(
      and(
        isNull(enrollmentWindows.closedAt),
        gt(enrollmentWindows.expiresAt, now),
        sql`NOT EXISTS (
          SELECT 1 FROM ${pendingEnrollments}
          WHERE ${pendingEnrollments.windowId} = ${enrollmentWindows.id}
        )`,
      ),
    )
    .orderBy(desc(enrollmentWindows.expiresAt))
    .limit(1);

  const openWindow = unusedWindows[0];
  if (!openWindow) {
    const anyOpenWindow = await db
      .select({ id: enrollmentWindows.id })
      .from(enrollmentWindows)
      .where(
        and(
          isNull(enrollmentWindows.closedAt),
          gt(enrollmentWindows.expiresAt, now),
        ),
      )
      .limit(1);

    return anyOpenWindow[0]
      ? { status: "window_already_claimed" }
      : { status: "no_open_window" };
  }

  const inserted = await db
    .insert(pendingEnrollments)
    .values({
      id: input.id,
      windowId: openWindow.id,
      deviceId: input.deviceId,
      publicKey: input.publicKey,
      board: input.board,
      initialBuild: input.initialBuild,
      status: "pending",
    })
    .onConflictDoNothing()
    .returning();

  if (inserted[0]) {
    return { status: "created", enrollment: inserted[0] };
  }

  // Re-check whether this device won a concurrent retry or another box claimed the window.
  const retryExisting = await db
    .select()
    .from(pendingEnrollments)
    .where(
      and(
        eq(pendingEnrollments.deviceId, input.deviceId),
        eq(pendingEnrollments.status, "pending"),
      ),
    )
    .limit(1);

  if (retryExisting[0]) {
    return { status: "existing", enrollment: retryExisting[0] };
  }

  return { status: "window_already_claimed" };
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
  | { status: "not_pending" };

/**
 * Atomically approves a pending enrollment: marks the row `approved` (never
 * deleting it, so `UNIQUE(window_id)` stays occupied), closes the associated
 * enrollment window, and promotes the box into `devices`.
 */
export async function approvePendingEnrollmentAtomically(
  db: FleetTransactionalDb,
  input: ApprovePendingEnrollmentInput,
): Promise<ApprovePendingEnrollmentResult> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(pendingEnrollments)
      .set({
        status: "approved",
        resolvedAt: now,
        resolvedBy: input.approvedBy,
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
        closedAt: sql`COALESCE(${enrollmentWindows.closedAt}, GREATEST(${enrollmentWindows.createdAt}, ${now}))`,
      })
      .where(eq(enrollmentWindows.id, updated.windowId));

    const [device] = await tx
      .insert(devices)
      .values({
        id: updated.deviceId,
        publicKey: updated.publicKey,
        board: updated.board,
        label: input.label,
        channel: input.channel ?? "stable",
        approvedBy: input.approvedBy,
      })
      .returning();

    if (!device) {
      throw new Error(
        `Failed to insert approved device ${updated.deviceId} from pending enrollment ${updated.id}`,
      );
    }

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
 */
export async function rejectPendingEnrollmentAtomically(
  db: FleetTransactionalDb,
  input: RejectPendingEnrollmentInput,
): Promise<RejectPendingEnrollmentResult> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(pendingEnrollments)
      .set({
        status: "rejected",
        resolvedAt: now,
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
        closedAt: sql`COALESCE(${enrollmentWindows.closedAt}, GREATEST(${enrollmentWindows.createdAt}, ${now}))`,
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
  | { accepted: false };

/**
 * Atomically updates `device_runtime` if and only if `requestTsMs` is strictly
 * greater than `device_runtime.last_checkin_ts_ms` (replay protection).
 */
export async function recordCheckinRuntimeAtomically(
  db: FleetDb,
  input: RecordCheckinRuntimeInput,
): Promise<RecordCheckinRuntimeResult> {
  const now = input.now ?? new Date();
  const committedFloor = input.committedFloor ?? 0;
  const healthSnapshot = input.healthSnapshot ?? {};

  const rows = await db
    .insert(deviceRuntime)
    .values({
      deviceId: input.deviceId,
      activeBuild: input.activeBuild ?? null,
      activeVersion: input.activeVersion ?? null,
      activeSlot: input.activeSlot ?? null,
      committedFloor,
      updateState: input.updateState ?? null,
      currentAttemptId: input.currentAttemptId ?? null,
      healthSnapshot,
      lastSeenAt: now,
      lastCheckinTsMs: input.requestTsMs,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: deviceRuntime.deviceId,
      set: {
        activeBuild: input.activeBuild ?? null,
        activeVersion: input.activeVersion ?? null,
        activeSlot: input.activeSlot ?? null,
        committedFloor: sql`GREATEST(${deviceRuntime.committedFloor}, ${committedFloor})`,
        updateState: input.updateState ?? null,
        currentAttemptId: input.currentAttemptId ?? null,
        healthSnapshot,
        lastSeenAt: now,
        lastCheckinTsMs: input.requestTsMs,
        updatedAt: now,
      },
      setWhere: lt(deviceRuntime.lastCheckinTsMs, input.requestTsMs),
    })
    .returning();

  if (rows[0]) {
    return { accepted: true, runtime: rows[0] };
  }
  return { accepted: false };
}

/**
 * Idempotently registers a release per `(board, build)`. If a release for the
 * same `(board, build)` already exists, returns the existing row unchanged.
 */
export async function registerReleaseIdempotent(
  db: FleetDb,
  input: NewRelease,
): Promise<{ created: boolean; release: Release }> {
  const inserted = await db
    .insert(releases)
    .values(input)
    .onConflictDoNothing({ target: [releases.board, releases.build] })
    .returning();

  if (inserted[0]) {
    return { created: true, release: inserted[0] };
  }

  const existing = await db
    .select()
    .from(releases)
    .where(and(eq(releases.board, input.board), eq(releases.build, input.build)))
    .limit(1);

  if (!existing[0]) {
    throw new Error(
      `Release (${input.board}, ${input.build}) conflicted on insert but was not found`,
    );
  }

  return { created: false, release: existing[0] };
}

export interface ResignReleaseInput {
  board: string;
  build: number;
  expectedBundleHeaderHash: string;
  bundlePath: string;
  bundleSizeBytes: number;
  bundleFileSha256: string;
  signer: string;
  signerExpiresAt: Date;
  now?: Date;
}

/**
 * Updates a release after re-signing a kept `stable` bundle, enforcing that
 * `bundle_header_hash` matches the original release (invariant across re-signing).
 */
export async function resignRelease(
  db: FleetDb,
  input: ResignReleaseInput,
): Promise<Release | null> {
  const now = input.now ?? new Date();

  const updated = await db
    .update(releases)
    .set({
      bundlePath: input.bundlePath,
      bundleSizeBytes: input.bundleSizeBytes,
      bundleFileSha256: input.bundleFileSha256,
      signer: input.signer,
      signerExpiresAt: input.signerExpiresAt,
      updatedAt: now,
    })
    .where(
      and(
        eq(releases.board, input.board),
        eq(releases.build, input.build),
        eq(releases.bundleHeaderHash, input.expectedBundleHeaderHash),
      ),
    )
    .returning();

  return updated[0] ?? null;
}
