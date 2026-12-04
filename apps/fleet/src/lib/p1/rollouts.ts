import { createHash } from "node:crypto";
import { and, eq, inArray, ne } from "drizzle-orm";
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

export const OPEN_ATTEMPT_STATES = ["offered", "downloading", "staged", "trial"] as const;
export const IN_PROGRESS_ATTEMPT_STATES = ["downloading", "staged", "trial"] as const;

/**
 * Connectivity-only rollback reasons halt a rollout for review without marking
 * the release `bad`. Mirrors `apps/checkin/src/lib/offer.ts`.
 */
export const NETWORK_ROLLBACK_REASONS: ReadonlySet<string> = new Set([
  "checkin_failed_on_new",
  "checkin_unreachable_max_retries",
]);

/**
 * Non-network rollback reasons that indicate a broken build. Two distinct
 * devices reporting these mark `releases.status = 'bad'`.
 */
export const NON_NETWORK_ROLLBACK_REASONS: ReadonlySet<string> = new Set([
  "local_check_failed",
  "trial_aborted_max_retries",
]);

/**
 * Expiration reasons that represent administrative or cohort changes rather
 * than update failures, excluded from failure-rate halt calculations.
 */
export const NON_FAILURE_EXPIRED_REASONS: ReadonlySet<string> = new Set([
  "cohort_drift",
  "device_retired",
  "superseded",
]);

const FAILURE_RATE_THRESHOLD = 0.25;
const FAILURE_MIN_COUNT = 2;
const BAD_RELEASE_MIN_DEVICES = 2;
const MIN_SILENT_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_MIN_OPEN_ATTEMPT_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface EvaluateRolloutsOptions {
  nowMs?: number;
  openAttemptTimeoutMs?: number;
}

export interface RolloutEvaluationAction {
  rolloutId: string;
  channel: ChannelName;
  releaseBuild: number;
  fromStage: number;
  outcome: "unchanged" | "advanced" | "completed" | "halted";
  toStage?: number;
  haltReason?: string;
  markedReleaseBad: boolean;
  expiredCohortDrift: number;
  expiredTimeout: number;
}

export interface RolloutEvaluationSummary {
  evaluated: number;
  actions: RolloutEvaluationAction[];
}

/**
 * Selects the deterministic cohort for a single rollout stage, mirroring
 * `apps/checkin/src/lib/offer.ts`: SHA-256(rolloutId:deviceId), top
 * ceil(N * pct / 100) over active, unheld, unpinned devices in the channel.
 */
export function selectStageCohort(
  rolloutId: string,
  stage: RolloutStage,
  eligibleDeviceIds: readonly string[],
): string[] {
  if ("device_id" in stage) {
    return eligibleDeviceIds.includes(stage.device_id) ? [stage.device_id] : [];
  }
  if (stage.pct <= 0 || eligibleDeviceIds.length === 0) {
    return [];
  }
  if (stage.pct >= 100) {
    return [...eligibleDeviceIds];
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
  return ranked.slice(0, count).map((entry) => entry.id);
}

/**
 * Computes the union of devices selected across stages `0..currentStage`.
 */
export function selectCumulativeCohort(
  rolloutId: string,
  stages: readonly RolloutStage[],
  currentStage: number,
  eligibleDeviceIds: readonly string[],
): Set<string> {
  const cohort = new Set<string>();
  const activeStages = stages.slice(0, currentStage + 1);
  for (const stage of activeStages) {
    for (const id of selectStageCohort(rolloutId, stage, eligibleDeviceIds)) {
      cohort.add(id);
    }
  }
  return cohort;
}

async function haltRolloutConditionally(
  db: AnyFleetDb,
  params: {
    rolloutId: string;
    currentStage: number;
    releaseBuild: number;
    haltReason: string;
    markReleaseBad: boolean;
    now: Date;
  },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(rollouts)
      .set({
        status: "halted",
        haltReason: params.haltReason,
        updatedAt: params.now,
      })
      .where(
        and(
          eq(rollouts.id, params.rolloutId),
          eq(rollouts.status, "active"),
          eq(rollouts.currentStage, params.currentStage),
        ),
      )
      .returning({ id: rollouts.id });

    if (updated.length === 0) {
      return false;
    }

    if (params.markReleaseBad) {
      await tx
        .update(releases)
        .set({ status: "bad" })
        .where(eq(releases.build, params.releaseBuild));
    }

    return true;
  });
}

async function evaluateSingleRollout(
  db: AnyFleetDb,
  rollout: typeof rollouts.$inferSelect,
  nowMs: number,
  options: EvaluateRolloutsOptions,
): Promise<RolloutEvaluationAction> {
  const now = new Date(nowMs);
  const baseAction = {
    rolloutId: rollout.id,
    channel: rollout.channel,
    releaseBuild: rollout.releaseBuild,
    fromStage: rollout.currentStage,
    markedReleaseBad: false,
    expiredCohortDrift: 0,
    expiredTimeout: 0,
  };

  const [release] = await db
    .select({ build: releases.build, status: releases.status })
    .from(releases)
    .where(eq(releases.build, rollout.releaseBuild))
    .limit(1);

  if (!release || release.status === "bad") {
    const halted = await haltRolloutConditionally(db, {
      rolloutId: rollout.id,
      currentStage: rollout.currentStage,
      releaseBuild: rollout.releaseBuild,
      haltReason: "release_marked_bad",
      markReleaseBad: false,
      now,
    });
    return halted
      ? { ...baseAction, outcome: "halted", haltReason: "release_marked_bad" }
      : { ...baseAction, outcome: "unchanged" };
  }

  const channelDevices = await db
    .select({
      id: devices.id,
      status: devices.status,
      hold: devices.hold,
      pinnedBuild: devices.pinnedBuild,
      activeBuild: devices.activeBuild,
      committedFloor: devices.committedFloor,
      lastSeenAt: devices.lastSeenAt,
    })
    .from(devices)
    .where(eq(devices.channel, rollout.channel));

  const deviceById = new Map(channelDevices.map((d) => [d.id, d]));
  const eligibleDevices = channelDevices.filter(
    (d) => d.status === "active" && !d.hold && d.pinnedBuild === null,
  );
  const eligibleDeviceIds = eligibleDevices.map((d) => d.id);

  const cohortIds = selectCumulativeCohort(
    rollout.id,
    rollout.stages,
    rollout.currentStage,
    eligibleDeviceIds,
  );

  const attempts = await db
    .select()
    .from(updateAttempts)
    .where(eq(updateAttempts.rolloutId, rollout.id));

  // Load any devices referenced by attempts that have since moved to another channel.
  const missingDeviceIds = [
    ...new Set(attempts.map((a) => a.deviceId).filter((id) => !deviceById.has(id))),
  ];
  if (missingDeviceIds.length > 0) {
    const extraDevices = await db
      .select({
        id: devices.id,
        status: devices.status,
        hold: devices.hold,
        pinnedBuild: devices.pinnedBuild,
        activeBuild: devices.activeBuild,
        committedFloor: devices.committedFloor,
        lastSeenAt: devices.lastSeenAt,
      })
      .from(devices)
      .where(inArray(devices.id, missingDeviceIds));
    for (const d of extraDevices) {
      deviceById.set(d.id, d);
    }
  }

  // 1. Expire stale `offered` attempts whose device left the current cohort.
  let expiredCohortDrift = 0;
  for (const attempt of attempts) {
    if (attempt.state === "offered" && !cohortIds.has(attempt.deviceId)) {
      const updated = await db
        .update(updateAttempts)
        .set({ state: "expired", reason: "cohort_drift", updatedAt: now })
        .where(and(eq(updateAttempts.id, attempt.id), eq(updateAttempts.state, "offered")))
        .returning({ id: updateAttempts.id });
      if (updated.length > 0) {
        attempt.state = "expired";
        attempt.reason = "cohort_drift";
        attempt.updatedAt = now;
        expiredCohortDrift += 1;
      }
    }
  }
  baseAction.expiredCohortDrift = expiredCohortDrift;

  // 2. Halt immediately if any attempt in the rollout is `rolled_back`.
  const hasRollback = attempts.some((a) => a.state === "rolled_back");
  if (hasRollback) {
    const releaseRollbacks = await db
      .select({ deviceId: updateAttempts.deviceId, reason: updateAttempts.reason })
      .from(updateAttempts)
      .where(
        and(
          eq(updateAttempts.releaseBuild, rollout.releaseBuild),
          eq(updateAttempts.state, "rolled_back"),
        ),
      );

    const nonNetworkRollbackDevices = new Set<string>();
    for (const rb of releaseRollbacks) {
      if (rb.reason !== null && NON_NETWORK_ROLLBACK_REASONS.has(rb.reason)) {
        nonNetworkRollbackDevices.add(rb.deviceId);
      }
    }
    const markReleaseBad = nonNetworkRollbackDevices.size >= BAD_RELEASE_MIN_DEVICES;
    const haltReason = markReleaseBad ? "non_network_rollback_threshold" : "rollback_detected";

    const halted = await haltRolloutConditionally(db, {
      rolloutId: rollout.id,
      currentStage: rollout.currentStage,
      releaseBuild: rollout.releaseBuild,
      haltReason,
      markReleaseBad,
      now,
    });
    return halted
      ? { ...baseAction, outcome: "halted", haltReason, markedReleaseBad: markReleaseBad }
      : { ...baseAction, outcome: "unchanged" };
  }

  // 3. Halt immediately if any device in `downloading`/`staged`/`trial` has gone silent past soak.
  const soakMs = rollout.soakHours * 60 * 60 * 1000;
  const silentWindowMs = rollout.soakHours > 0 ? soakMs : MIN_SILENT_WINDOW_MS;

  for (const attempt of attempts) {
    if ((IN_PROGRESS_ATTEMPT_STATES as readonly string[]).includes(attempt.state)) {
      const device = deviceById.get(attempt.deviceId);
      const lastSeenMs = device?.lastSeenAt
        ? device.lastSeenAt.getTime()
        : attempt.updatedAt.getTime();
      if (nowMs - lastSeenMs > silentWindowMs) {
        const halted = await haltRolloutConditionally(db, {
          rolloutId: rollout.id,
          currentStage: rollout.currentStage,
          releaseBuild: rollout.releaseBuild,
          haltReason: "silent_device_in_progress",
          markReleaseBad: false,
          now,
        });
        return halted
          ? { ...baseAction, outcome: "halted", haltReason: "silent_device_in_progress" }
          : { ...baseAction, outcome: "unchanged" };
      }
    }
  }

  // 4. Expire open attempts past timeout.
  const openTimeoutMs =
    options.openAttemptTimeoutMs ?? Math.max(soakMs * 2, DEFAULT_MIN_OPEN_ATTEMPT_TIMEOUT_MS);
  let expiredTimeout = 0;
  for (const attempt of attempts) {
    if (
      (OPEN_ATTEMPT_STATES as readonly string[]).includes(attempt.state) &&
      nowMs - attempt.updatedAt.getTime() > openTimeoutMs
    ) {
      const prevState = attempt.state;
      const updated = await db
        .update(updateAttempts)
        .set({ state: "expired", reason: "attempt_timeout", updatedAt: now })
        .where(and(eq(updateAttempts.id, attempt.id), eq(updateAttempts.state, prevState)))
        .returning({ id: updateAttempts.id });
      if (updated.length > 0) {
        attempt.state = "expired";
        attempt.reason = "attempt_timeout";
        attempt.updatedAt = now;
        expiredTimeout += 1;
      }
    }
  }
  baseAction.expiredTimeout = expiredTimeout;

  // 5. Halt if `failed`/`expired` (excluding non-failure expirations) exceeds threshold.
  let failureCount = 0;
  let totalCount = 0;
  for (const attempt of attempts) {
    if (
      attempt.state === "expired" &&
      attempt.reason !== null &&
      NON_FAILURE_EXPIRED_REASONS.has(attempt.reason)
    ) {
      continue;
    }
    totalCount += 1;
    if (attempt.state === "failed" || attempt.state === "expired") {
      failureCount += 1;
    }
  }
  if (
    failureCount >= FAILURE_MIN_COUNT &&
    totalCount > 0 &&
    failureCount / totalCount >= FAILURE_RATE_THRESHOLD
  ) {
    const halted = await haltRolloutConditionally(db, {
      rolloutId: rollout.id,
      currentStage: rollout.currentStage,
      releaseBuild: rollout.releaseBuild,
      haltReason: "failure_rate_exceeded",
      markReleaseBad: false,
      now,
    });
    return halted
      ? { ...baseAction, outcome: "halted", haltReason: "failure_rate_exceeded" }
      : { ...baseAction, outcome: "unchanged" };
  }

  // 6. Do not advance while any attempt in this rollout is still open.
  const hasOpenAttempt = attempts.some((a) =>
    (OPEN_ATTEMPT_STATES as readonly string[]).includes(a.state),
  );
  if (hasOpenAttempt) {
    return { ...baseAction, outcome: "unchanged" };
  }

  // 7. Determine committed devices and whether the current stage adds new eligible devices.
  const stageStartedMs = rollout.stageStartedAt.getTime();
  const committedInCurrentStageIds = new Set<string>();
  const committedBeforeCurrentStageIds = new Set<string>();

  for (const attempt of attempts) {
    if (attempt.state !== "committed") continue;
    if (rollout.currentStage === 0 || attempt.updatedAt.getTime() >= stageStartedMs) {
      committedInCurrentStageIds.add(attempt.deviceId);
    } else {
      committedBeforeCurrentStageIds.add(attempt.deviceId);
    }
  }

  for (const deviceId of cohortIds) {
    if (committedInCurrentStageIds.has(deviceId)) continue;
    const device = deviceById.get(deviceId);
    if (device && device.activeBuild === rollout.releaseBuild) {
      committedBeforeCurrentStageIds.add(deviceId);
    }
  }

  const newEligibleForStage = [...cohortIds].filter((deviceId) => {
    if (committedBeforeCurrentStageIds.has(deviceId)) return false;
    const device = deviceById.get(deviceId);
    if (!device) return false;
    if (device.committedFloor > rollout.releaseBuild) return false;
    if (
      !rollout.allowDowngrade &&
      device.activeBuild !== null &&
      device.activeBuild > rollout.releaseBuild
    ) {
      return false;
    }
    return true;
  });

  const currentStageSpec = rollout.stages[rollout.currentStage];
  const isPctStage = currentStageSpec !== undefined && "pct" in currentStageSpec;
  const soakElapsed = nowMs - stageStartedMs >= soakMs;

  const canAdvanceImmediately = isPctStage && newEligibleForStage.length === 0;
  const canAdvanceAfterSoak =
    soakElapsed && (newEligibleForStage.length === 0 || committedInCurrentStageIds.size >= 1);

  if (!canAdvanceImmediately && !canAdvanceAfterSoak) {
    return { ...baseAction, outcome: "unchanged" };
  }

  const nextStage = rollout.currentStage + 1;
  if (nextStage < rollout.stages.length) {
    const updated = await db
      .update(rollouts)
      .set({
        currentStage: nextStage,
        stageStartedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(rollouts.id, rollout.id),
          eq(rollouts.status, "active"),
          eq(rollouts.currentStage, rollout.currentStage),
        ),
      )
      .returning({ id: rollouts.id });

    return updated.length > 0
      ? { ...baseAction, outcome: "advanced", toStage: nextStage }
      : { ...baseAction, outcome: "unchanged" };
  }

  // Final stage complete: mark rollout completed and update `channels.current_build`,
  // intentionally leaving `releases.status` unchanged (manual Releases-page action only).
  const completed = await db.transaction(async (tx) => {
    const updated = await tx
      .update(rollouts)
      .set({ status: "completed", updatedAt: now })
      .where(
        and(
          eq(rollouts.id, rollout.id),
          eq(rollouts.status, "active"),
          eq(rollouts.currentStage, rollout.currentStage),
        ),
      )
      .returning({ id: rollouts.id });

    if (updated.length === 0) {
      return false;
    }

    await tx
      .update(channels)
      .set({ currentBuild: rollout.releaseBuild })
      .where(eq(channels.name, rollout.channel));

    return true;
  });

  return completed
    ? { ...baseAction, outcome: "completed" }
    : { ...baseAction, outcome: "unchanged" };
}

/**
 * Evaluates all `active` rollouts using conditional stage/status updates.
 * Pure DB evaluator designed to be called from the 15-minute P1 schedule.
 */
export async function evaluateRollouts(
  db: AnyFleetDb,
  options: EvaluateRolloutsOptions = {},
): Promise<RolloutEvaluationSummary> {
  const nowMs = options.nowMs ?? Date.now();
  const activeRollouts = await db
    .select()
    .from(rollouts)
    .where(eq(rollouts.status, "active"));

  const actions: RolloutEvaluationAction[] = [];
  for (const rollout of activeRollouts) {
    const action = await evaluateSingleRollout(db, rollout, nowMs, options);
    actions.push(action);
  }

  // Also check halted rollouts so a second device's late non-network rollback
  // arriving after the first rollback halted the rollout still marks the release bad.
  const haltedRollouts = await db
    .select()
    .from(rollouts)
    .where(eq(rollouts.status, "halted"));

  for (const rollout of haltedRollouts) {
    const rolledBackAttempts = await db
      .select({
        deviceId: updateAttempts.deviceId,
        reason: updateAttempts.reason,
      })
      .from(updateAttempts)
      .where(
        and(
          eq(updateAttempts.rolloutId, rollout.id),
          eq(updateAttempts.state, "rolled_back"),
        ),
      );

    const nonNetworkDevices = new Set(
      rolledBackAttempts
        .filter((a) => a.reason !== null && NON_NETWORK_ROLLBACK_REASONS.has(a.reason))
        .map((a) => a.deviceId),
    );

    if (nonNetworkDevices.size >= BAD_RELEASE_MIN_DEVICES) {
      const updated = await db
        .update(releases)
        .set({ status: "bad" })
        .where(and(eq(releases.build, rollout.releaseBuild), ne(releases.status, "bad")))
        .returning({ build: releases.build });

      if (updated.length > 0) {
        actions.push({
          rolloutId: rollout.id,
          channel: rollout.channel,
          releaseBuild: rollout.releaseBuild,
          fromStage: rollout.currentStage,
          outcome: "unchanged",
          markedReleaseBad: true,
          expiredCohortDrift: 0,
          expiredTimeout: 0,
        });
      }
    }
  }

  return {
    evaluated: activeRollouts.length,
    actions,
  };
}
