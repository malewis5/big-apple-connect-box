import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  channels,
  devices,
  releases,
  rollouts,
  updateAttempts,
  type AnyFleetDb,
  type ChannelName,
  type RolloutStage,
} from "@bac/fleet-db";
import type { CheckinRequest, Directive } from "@bac/fleet-protocol";

const SIGNER_EXPIRY_BUFFER_MS = 24 * 60 * 60 * 1000;
export const OPEN_ATTEMPT_STATES = ["offered", "downloading", "staged", "trial"] as const;

/**
 * Rollback reasons caused by connectivity rather than a broken build. These
 * halt a rollout for review instead of permanently excluding the box.
 */
export const NETWORK_ROLLBACK_REASONS: ReadonlySet<string> = new Set([
  "checkin_failed_on_new",
  "checkin_unreachable_max_retries",
]);

/**
 * A prior `rolled_back` attempt blocks re-offering the same build forever,
 * unless its reason is network-only: then it blocks only within the same
 * rollout (or pin, when both rollout ids are null), so starting a new rollout
 * retries the box without looping it through repeated trials.
 */
export function blocksReoffer(
  rollback: { reason: string | null; rolloutId: string | null },
  currentRolloutId: string | null,
): boolean {
  if (rollback.reason === null || !NETWORK_ROLLBACK_REASONS.has(rollback.reason)) {
    return true;
  }
  return rollback.rolloutId === currentRolloutId;
}

export type SignBundleUrl = (pathname: string, nowMs: number) => Promise<string>;

export interface DeviceOfferContext {
  id: string;
  channel: ChannelName;
  pinnedBuild: number | null;
  hold: boolean;
  committedFloor: number;
}

/**
 * Checks whether `deviceId` belongs to `stage`. Percentage stages rank
 * `eligibleDeviceIds` deterministically by SHA-256(rolloutId:deviceId) and take
 * the top ceil(N * pct / 100), guaranteeing at least one device when N > 0.
 */
export function isDeviceInRolloutStage(
  deviceId: string,
  rolloutId: string,
  stage: RolloutStage,
  eligibleDeviceIds: readonly string[],
): boolean {
  if ("device_id" in stage) {
    return stage.device_id === deviceId;
  }
  if (stage.pct <= 0 || eligibleDeviceIds.length === 0) {
    return false;
  }
  if (stage.pct >= 100) {
    return eligibleDeviceIds.includes(deviceId);
  }
  const count = Math.min(
    eligibleDeviceIds.length,
    Math.ceil((eligibleDeviceIds.length * stage.pct) / 100),
  );
  const ranked = [...eligibleDeviceIds]
    .map((id) => ({
      id,
      rank: createHash("sha256").update(`${rolloutId}:${id}`).digest("hex"),
    }))
    .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.id.localeCompare(b.id)));
  return ranked.slice(0, count).some((entry) => entry.id === deviceId);
}

export async function selectOffer(
  db: AnyFleetDb,
  params: {
    device: DeviceOfferContext;
    payload: CheckinRequest;
    otaPaused: boolean;
    nowMs: number;
    signBundleUrl: SignBundleUrl;
  },
): Promise<Directive> {
  const { device, payload, otaPaused, nowMs, signBundleUrl } = params;
  if (otaPaused || device.hold) {
    return { action: "none" };
  }

  const [channel] = await db
    .select()
    .from(channels)
    .where(eq(channels.name, device.channel))
    .limit(1);

  let targetBuild: number | null = null;
  let allowDowngrade = false;
  let rolloutId: string | null = null;

  if (device.pinnedBuild !== null) {
    targetBuild = device.pinnedBuild;
    allowDowngrade = true;
  } else {
    const [activeRollout] = await db
      .select()
      .from(rollouts)
      .where(and(eq(rollouts.channel, device.channel), eq(rollouts.status, "active")))
      .limit(1);

    if (activeRollout && activeRollout.stages.length > 0) {
      const activeStages = activeRollout.stages.slice(0, activeRollout.currentStage + 1);
      const needsRanking = activeStages.some((s) => "pct" in s && s.pct > 0 && s.pct < 100);
      let eligibleIds: string[] = [device.id];

      if (needsRanking) {
        const rows = await db
          .select({ id: devices.id, pinnedBuild: devices.pinnedBuild, hold: devices.hold })
          .from(devices)
          .where(and(eq(devices.channel, device.channel), eq(devices.status, "active")));
        eligibleIds = rows
          .filter((r) => !r.hold && r.pinnedBuild === null)
          .map((r) => r.id);
      }

      const inCohort = activeStages.some((stage) =>
        isDeviceInRolloutStage(device.id, activeRollout.id, stage, eligibleIds),
      );
      if (inCohort) {
        targetBuild = activeRollout.releaseBuild;
        allowDowngrade = activeRollout.allowDowngrade;
        rolloutId = activeRollout.id;
      }
    }

    if (targetBuild === null && channel?.currentBuild != null) {
      targetBuild = channel.currentBuild;
      allowDowngrade = false;
    }
  }

  if (targetBuild === null || targetBuild === payload.build) {
    return { action: "none" };
  }
  if (!allowDowngrade && targetBuild < payload.build) {
    return { action: "none" };
  }

  const effectiveFloor = Math.max(device.committedFloor, payload.committed_floor);
  if (targetBuild < effectiveFloor) {
    return { action: "none" };
  }

  const [release] = await db
    .select()
    .from(releases)
    .where(eq(releases.build, targetBuild))
    .limit(1);

  if (
    !release ||
    release.board !== payload.board ||
    release.status === "bad" ||
    release.bundlePrunedAt !== null ||
    release.signerExpiresAt.getTime() <= nowMs + SIGNER_EXPIRY_BUFFER_MS
  ) {
    return { action: "none" };
  }

  const priorRollbacks = await db
    .select({ reason: updateAttempts.reason, rolloutId: updateAttempts.rolloutId })
    .from(updateAttempts)
    .where(
      and(
        eq(updateAttempts.deviceId, device.id),
        eq(updateAttempts.releaseBuild, release.build),
        eq(updateAttempts.state, "rolled_back"),
      ),
    );

  if (priorRollbacks.some((rb) => blocksReoffer(rb, rolloutId))) {
    return { action: "none" };
  }

  // Atomically reuse, supersede, or create the single open attempt for this device.
  const attemptId = await db.transaction(async (tx) => {
    const [openAttempt] = await tx
      .select({
        id: updateAttempts.id,
        releaseBuild: updateAttempts.releaseBuild,
        rolloutId: updateAttempts.rolloutId,
      })
      .from(updateAttempts)
      .where(
        and(
          eq(updateAttempts.deviceId, device.id),
          inArray(updateAttempts.state, [...OPEN_ATTEMPT_STATES]),
        ),
      )
      .limit(1);

    if (
      openAttempt &&
      openAttempt.releaseBuild === release.build &&
      openAttempt.rolloutId === rolloutId
    ) {
      return openAttempt.id;
    }

    const now = new Date(nowMs);
    if (openAttempt) {
      await tx
        .update(updateAttempts)
        .set({ state: "expired", reason: "superseded", updatedAt: now })
        .where(
          and(
            eq(updateAttempts.id, openAttempt.id),
            inArray(updateAttempts.state, [...OPEN_ATTEMPT_STATES]),
          ),
        );
    }

    const candidateId = `at_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const inserted = await tx
      .insert(updateAttempts)
      .values({
        id: candidateId,
        deviceId: device.id,
        releaseBuild: release.build,
        rolloutId,
        state: "offered",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: updateAttempts.id });

    if (inserted[0]) {
      return inserted[0].id;
    }

    // Concurrent check-in won the open-attempt slot; reuse only if it matches this build and rollout.
    const [winner] = await tx
      .select({
        id: updateAttempts.id,
        releaseBuild: updateAttempts.releaseBuild,
        rolloutId: updateAttempts.rolloutId,
      })
      .from(updateAttempts)
      .where(
        and(
          eq(updateAttempts.deviceId, device.id),
          inArray(updateAttempts.state, [...OPEN_ATTEMPT_STATES]),
        ),
      )
      .limit(1);
    return winner && winner.releaseBuild === release.build && winner.rolloutId === rolloutId
      ? winner.id
      : null;
  });

  if (!attemptId) {
    return { action: "none" };
  }

  const url = await signBundleUrl(release.bundlePath, nowMs);
  const directive: Directive = {
    action: release.build < payload.build ? "rollback" : "update",
    attempt_id: attemptId,
    release: {
      build: release.build,
      version: release.version,
      url,
      size_bytes: release.sizeBytes,
    },
    ...(channel?.rebootWindowUtc ? { reboot_window_utc: channel.rebootWindowUtc } : {}),
  };
  return directive;
}
