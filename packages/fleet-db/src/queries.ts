import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { FleetDb } from "./client.js";
import {
  deviceRuntime,
  enrollmentWindows,
  pendingEnrollments,
  releases,
  type ActiveSlot,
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
  | { status: "no_open_window" }
  | { status: "window_already_claimed" };

/**
 * Atomically enrolls a box into an open, unused enrollment window using only
 * `SELECT` on `enrollment_windows` and `SELECT`/`INSERT` on `pending_enrollments`
 * (compatible with `apps/checkin`'s least-privilege role).
 */
export async function enrollDeviceAtomically(
  db: FleetDb,
  input: EnrollDeviceInput,
): Promise<EnrollDeviceResult> {
  const now = input.now ?? new Date();

  const existing = await db
    .select()
    .from(pendingEnrollments)
    .where(eq(pendingEnrollments.deviceId, input.deviceId))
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
    .where(eq(pendingEnrollments.deviceId, input.deviceId))
    .limit(1);

  if (retryExisting[0]) {
    return { status: "existing", enrollment: retryExisting[0] };
  }

  return { status: "window_already_claimed" };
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
