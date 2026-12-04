import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  channels,
  devices,
  releases,
  rollouts,
  updateAttempts,
  type AnyFleetDb,
  type ChannelName,
  type ReleaseStatus,
  type RolloutStage,
} from "@bac/fleet-db";

const LABEL_RE = /^[A-Za-z0-9._-]{1,32}$/;
const OPEN_ATTEMPT_STATES = ["offered", "downloading", "staged", "trial"] as const;
const MAX_SOAK_HOURS = 168;

/** Expected validation or state-transition error safe to display in the UI. */
export class AdminInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminInputError";
  }
}

function audit(action: string, details: Record<string, unknown>) {
  console.info(JSON.stringify({ event: "admin_action", action, ...details }));
}

export async function openEnrollmentWindow(
  db: AnyFleetDb,
  nowMs = Date.now(),
): Promise<Date> {
  const until = new Date(nowMs + 10 * 60 * 1000);
  const updated = await db
    .update(channels)
    .set({ enrollmentOpenUntil: until })
    .where(eq(channels.name, "canary"))
    .returning({ name: channels.name });
  if (updated.length === 0) {
    throw new AdminInputError("Default canary channel not found (seed channels first)");
  }
  audit("open_enrollment", { channel: "canary", until: until.toISOString() });
  return until;
}

export async function closeEnrollmentWindow(db: AnyFleetDb): Promise<void> {
  const updated = await db
    .update(channels)
    .set({ enrollmentOpenUntil: null })
    .where(eq(channels.name, "canary"))
    .returning({ name: channels.name });
  if (updated.length === 0) {
    throw new AdminInputError("Default canary channel not found");
  }
  audit("close_enrollment", { channel: "canary" });
}

export async function approvePendingDevice(
  db: AnyFleetDb,
  params: { deviceId: string; label: string },
): Promise<void> {
  const label = params.label.trim();
  if (!LABEL_RE.test(label)) {
    throw new AdminInputError("Label must be an opaque code matching ^[A-Za-z0-9._-]{1,32}$ (e.g. BX-014)");
  }
  const updated = await db
    .update(devices)
    .set({ status: "active", label })
    .where(and(eq(devices.id, params.deviceId), eq(devices.status, "pending")))
    .returning({ id: devices.id });

  if (updated.length === 0) {
    throw new AdminInputError("Pending device not found");
  }
  audit("approve_device", { device_id: params.deviceId, label });
}

export async function rejectPendingDevice(db: AnyFleetDb, deviceId: string): Promise<void> {
  const deleted = await db
    .delete(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.status, "pending")))
    .returning({ id: devices.id });

  if (deleted.length === 0) {
    throw new AdminInputError("Pending device not found");
  }
  audit("reject_device", { device_id: deviceId });
}

export async function updateDeviceSettings(
  db: AnyFleetDb,
  params: {
    deviceId: string;
    label?: string;
    channel?: ChannelName;
    pinnedBuild?: number | null;
    hold?: boolean;
  },
): Promise<void> {
  const patch: Partial<typeof devices.$inferInsert> = {};
  if (params.label !== undefined) {
    const trimmed = params.label.trim();
    if (!LABEL_RE.test(trimmed)) {
      throw new AdminInputError("Label must match ^[A-Za-z0-9._-]{1,32}$");
    }
    patch.label = trimmed;
  }
  if (params.channel !== undefined) {
    patch.channel = params.channel;
  }
  if (params.pinnedBuild !== undefined) {
    if (params.pinnedBuild !== null) {
      if (!Number.isInteger(params.pinnedBuild) || params.pinnedBuild < 1) {
        throw new AdminInputError("Invalid pinned build");
      }
      const [rel] = await db
        .select({ build: releases.build })
        .from(releases)
        .where(eq(releases.build, params.pinnedBuild))
        .limit(1);
      if (!rel) throw new AdminInputError(`Release build ${params.pinnedBuild} not found`);
    }
    patch.pinnedBuild = params.pinnedBuild;
  }
  if (params.hold !== undefined) {
    patch.hold = params.hold;
  }

  if (Object.keys(patch).length === 0) return;

  const updated = await db
    .update(devices)
    .set(patch)
    .where(and(eq(devices.id, params.deviceId), eq(devices.status, "active")))
    .returning({ id: devices.id });
  if (updated.length === 0) {
    throw new AdminInputError("Active device not found");
  }
  audit("update_device", { device_id: params.deviceId, ...patch });
}

export async function retireDevice(
  db: AnyFleetDb,
  deviceId: string,
  nowMs = Date.now(),
): Promise<void> {
  const now = new Date(nowMs);
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(devices)
      .set({ status: "retired", hold: true })
      .where(and(eq(devices.id, deviceId), eq(devices.status, "active")))
      .returning({ id: devices.id });
    if (updated.length === 0) {
      throw new AdminInputError("Active device not found");
    }
    // Close any open attempt so a retired box never trips P1's silent-device halt gate.
    await tx
      .update(updateAttempts)
      .set({ state: "expired", reason: "device_retired", updatedAt: now })
      .where(
        and(
          eq(updateAttempts.deviceId, deviceId),
          inArray(updateAttempts.state, [...OPEN_ATTEMPT_STATES]),
        ),
      );
  });
  audit("retire_device", { device_id: deviceId });
}

export async function reactivateDevice(db: AnyFleetDb, deviceId: string): Promise<void> {
  // Keep hold = true so a reactivated box does not immediately take updates
  // until the admin explicitly unholds it.
  const updated = await db
    .update(devices)
    .set({ status: "active", hold: true })
    .where(and(eq(devices.id, deviceId), eq(devices.status, "retired")))
    .returning({ id: devices.id });
  if (updated.length === 0) {
    throw new AdminInputError("Retired device not found");
  }
  audit("reactivate_device", { device_id: deviceId });
}

export async function setReleaseStatus(
  db: AnyFleetDb,
  params: { build: number; status: Extract<ReleaseStatus, "good" | "bad"> },
  nowMs = Date.now(),
): Promise<void> {
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(releases)
      .set({ status: params.status })
      .where(eq(releases.build, params.build))
      .returning({ build: releases.build });
    if (updated.length === 0) {
      throw new AdminInputError(`Release ${params.build} not found`);
    }
    if (params.status === "bad") {
      await tx
        .update(rollouts)
        .set({
          status: "halted",
          haltReason: "release_marked_bad",
          updatedAt: new Date(nowMs),
        })
        .where(
          and(
            eq(rollouts.releaseBuild, params.build),
            inArray(rollouts.status, ["active", "paused"]),
          ),
        );
    }
  });
  audit("set_release_status", { build: params.build, status: params.status });
}

export async function startRollout(
  db: AnyFleetDb,
  params: {
    channel: ChannelName;
    releaseBuild: number;
    allowDowngrade?: boolean;
    firstDeviceId?: string;
    soakHours?: number;
  },
  nowMs = Date.now(),
): Promise<string> {
  if (!Number.isInteger(params.releaseBuild) || params.releaseBuild < 1) {
    throw new AdminInputError("Invalid release build");
  }
  const soakHours = Math.trunc(params.soakHours ?? 24);
  if (!Number.isFinite(soakHours) || soakHours < 0 || soakHours > MAX_SOAK_HOURS) {
    throw new AdminInputError(`soakHours must be between 0 and ${MAX_SOAK_HOURS}`);
  }

  const [rel] = await db
    .select({ build: releases.build, status: releases.status })
    .from(releases)
    .where(eq(releases.build, params.releaseBuild))
    .limit(1);

  if (!rel) {
    throw new AdminInputError(`Release ${params.releaseBuild} not found`);
  }
  if (rel.status === "bad") {
    throw new AdminInputError(`Cannot start rollout for release ${params.releaseBuild} marked bad`);
  }

  const [live] = await db
    .select({ id: rollouts.id, status: rollouts.status })
    .from(rollouts)
    .where(
      and(
        eq(rollouts.channel, params.channel),
        inArray(rollouts.status, ["active", "paused", "halted"]),
      ),
    )
    .limit(1);

  if (live) {
    throw new AdminInputError(
      `Channel ${params.channel} already has a ${live.status} rollout (${live.id}); abort it first`,
    );
  }

  let stages: RolloutStage[];
  if (params.channel === "canary") {
    stages = [{ pct: 100 }];
  } else {
    const first = params.firstDeviceId?.trim();
    if (first) {
      const [dev] = await db
        .select({
          id: devices.id,
          status: devices.status,
          channel: devices.channel,
          hold: devices.hold,
          pinnedBuild: devices.pinnedBuild,
        })
        .from(devices)
        .where(eq(devices.id, first))
        .limit(1);
      if (
        !dev ||
        dev.status !== "active" ||
        dev.channel !== params.channel ||
        dev.hold ||
        dev.pinnedBuild !== null
      ) {
        throw new AdminInputError(
          `First box must be an active, unheld, unpinned device on the ${params.channel} channel`,
        );
      }
      stages = [{ device_id: first }, { pct: 10 }, { pct: 50 }, { pct: 100 }];
    } else {
      stages = [{ pct: 10 }, { pct: 50 }, { pct: 100 }];
    }
  }

  const now = new Date(nowMs);
  const id = `ro_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db.insert(rollouts).values({
    id,
    channel: params.channel,
    releaseBuild: params.releaseBuild,
    allowDowngrade: Boolean(params.allowDowngrade),
    stages,
    currentStage: 0,
    stageStartedAt: now,
    soakHours,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  audit("start_rollout", {
    rollout_id: id,
    channel: params.channel,
    release_build: params.releaseBuild,
    allow_downgrade: Boolean(params.allowDowngrade),
    soak_hours: soakHours,
  });
  return id;
}

export async function transitionRollout(
  db: AnyFleetDb,
  params: { rolloutId: string; transition: "pause" | "resume" | "abort" },
  nowMs = Date.now(),
): Promise<void> {
  const now = new Date(nowMs);
  let fromStates: Array<"active" | "paused" | "halted">;
  let toState: "active" | "paused" | "aborted";

  if (params.transition === "pause") {
    fromStates = ["active"];
    toState = "paused";
  } else if (params.transition === "resume") {
    fromStates = ["paused", "halted"];
    toState = "active";
  } else {
    fromStates = ["active", "paused", "halted"];
    toState = "aborted";
  }

  await db.transaction(async (tx) => {
    if (params.transition === "resume") {
      const [ro] = await tx
        .select({ releaseBuild: rollouts.releaseBuild })
        .from(rollouts)
        .where(eq(rollouts.id, params.rolloutId))
        .limit(1);
      if (!ro) throw new AdminInputError(`Rollout ${params.rolloutId} not found`);
      const [rel] = await tx
        .select({ status: releases.status })
        .from(releases)
        .where(eq(releases.build, ro.releaseBuild))
        .limit(1);
      if (!rel || rel.status === "bad") {
        throw new AdminInputError(`Cannot resume rollout for release ${ro.releaseBuild} marked bad`);
      }
    }

    const updated = await tx
      .update(rollouts)
      .set({
        status: toState,
        ...(params.transition === "resume" ? { haltReason: null, stageStartedAt: now } : {}),
        updatedAt: now,
      })
      .where(and(eq(rollouts.id, params.rolloutId), inArray(rollouts.status, fromStates)))
      .returning({ id: rollouts.id });

    if (updated.length === 0) {
      throw new AdminInputError(
        `Cannot ${params.transition} rollout ${params.rolloutId} from its current state`,
      );
    }
  });
  audit("transition_rollout", {
    rollout_id: params.rolloutId,
    transition: params.transition,
    to: toState,
  });
}
