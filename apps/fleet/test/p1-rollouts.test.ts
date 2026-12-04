import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  channels,
  devices,
  releases,
  resolveDrizzleMigrationsDir,
  rollouts,
  schema,
  seedDefaultChannels,
  updateAttempts,
  type AnyFleetDb,
  type ChannelName,
  type RolloutStage,
} from "@bac/fleet-db";
import { evaluateRollouts, selectStageCohort } from "../src/lib/p1/rollouts";

const HOUR_MS = 60 * 60 * 1000;
const BASE_MS = Date.parse("2026-06-01T00:00:00Z");
const COMMIT_SHA = "1234567890abcdef1234567890abcdef12345678";
const BUNDLE_SHA = "a".repeat(64);
const HEADER_SHA = "b".repeat(64);

function deviceId(n: number): string {
  return n.toString(16).padStart(64, "0");
}

async function setupDb() {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: resolveDrizzleMigrationsDir() });
  await seedDefaultChannels(db);
  return { client, db };
}

async function insertRelease(
  db: AnyFleetDb,
  build: number,
  status: "built" | "good" | "bad" = "built",
) {
  await db.insert(releases).values({
    build,
    board: "pi4",
    version: `v0.1.0+b${build}`,
    commitSha: COMMIT_SHA,
    bundlePath: `bundles/pi4/${build}.rugixb`,
    imagePath: `images/pi4/${build}.img.xz`,
    sizeBytes: 400_000_000,
    bundleFileSha256: BUNDLE_SHA,
    bundleHeaderHash: HEADER_SHA,
    signerSubject: "CN=Signer",
    signerExpiresAt: new Date("2029-12-31T23:59:59Z"),
    floor: 0,
    status,
  });
}

async function insertDevice(
  db: AnyFleetDb,
  n: number,
  overrides: Partial<typeof devices.$inferInsert> = {},
): Promise<string> {
  const id = overrides.id ?? deviceId(n);
  await db.insert(devices).values({
    id,
    publicKey: `pk_${n}`,
    label: `BX-${String(n).padStart(3, "0")}`,
    status: "active",
    channel: "stable",
    activeBuild: 10,
    hold: false,
    pinnedBuild: null,
    lastSeenAt: new Date(BASE_MS),
    ...overrides,
  });
  return id;
}

async function insertRollout(
  db: AnyFleetDb,
  params: {
    id: string;
    channel?: ChannelName;
    releaseBuild: number;
    stages: RolloutStage[];
    currentStage?: number;
    stageStartedAt?: Date;
    soakHours?: number;
    status?: "active" | "paused" | "halted" | "completed" | "aborted";
  },
) {
  const startedAt = params.stageStartedAt ?? new Date(BASE_MS);
  await db.insert(rollouts).values({
    id: params.id,
    channel: params.channel ?? "stable",
    releaseBuild: params.releaseBuild,
    stages: params.stages,
    currentStage: params.currentStage ?? 0,
    stageStartedAt: startedAt,
    soakHours: params.soakHours ?? 24,
    status: params.status ?? "active",
    createdAt: startedAt,
    updatedAt: startedAt,
  });
}

describe("P1 staged rollout evaluator", () => {
  it("advances stage only after soak elapsed, >= 1 committed device, and no open attempts", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, "good");
      await insertRelease(db, 20, "built");
      const d1 = await insertDevice(db, 1);
      await insertDevice(db, 2);

      await insertRollout(db, {
        id: "ro_soak",
        releaseBuild: 20,
        stages: [{ device_id: d1 }, { pct: 100 }],
        soakHours: 24,
        stageStartedAt: new Date(BASE_MS),
      });

      // Even after soak, 0 committed devices with new eligible devices does not advance.
      const beforeCommit = await evaluateRollouts(db, { nowMs: BASE_MS + 25 * HOUR_MS });
      assert.equal(beforeCommit.actions[0]?.outcome, "unchanged");

      // Device d1 commits at T+1h; before 24h soak elapses, stage does not advance.
      await db.insert(updateAttempts).values({
        id: "at_d1",
        deviceId: d1,
        releaseBuild: 20,
        rolloutId: "ro_soak",
        state: "committed",
        createdAt: new Date(BASE_MS + HOUR_MS),
        updatedAt: new Date(BASE_MS + HOUR_MS),
      });
      await db.update(devices).set({ activeBuild: 20 }).where(eq(devices.id, d1));

      const tooEarly = await evaluateRollouts(db, { nowMs: BASE_MS + 23 * HOUR_MS });
      assert.equal(tooEarly.actions[0]?.outcome, "unchanged");

      // Once 24h soak has elapsed, stage advances from 0 to 1.
      const afterSoak = await evaluateRollouts(db, { nowMs: BASE_MS + 24 * HOUR_MS });
      assert.equal(afterSoak.actions[0]?.outcome, "advanced");
      assert.equal(afterSoak.actions[0]?.toStage, 1);

      const [ro] = await db.select().from(rollouts).where(eq(rollouts.id, "ro_soak"));
      assert.equal(ro?.currentStage, 1);
      assert.equal(ro?.status, "active");
      assert.equal(ro?.stageStartedAt.getTime(), BASE_MS + 24 * HOUR_MS);
    } finally {
      await client.close();
    }
  });

  it("advances immediately when a percentage stage adds 0 new eligible devices beyond those already committed", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, "good");
      await insertRelease(db, 20, "built");

      const ids: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        ids.push(await insertDevice(db, i));
      }

      const rolloutId = "ro_zero_new";
      // Find the exact device that `{ pct: 10 }` (top ceil(5 * 0.1) = 1) selects.
      const [firstRanked] = selectStageCohort(rolloutId, { pct: 10 }, ids);
      assert.ok(firstRanked);

      await insertRollout(db, {
        id: rolloutId,
        releaseBuild: 20,
        stages: [{ device_id: firstRanked }, { pct: 10 }, { pct: 50 }, { pct: 100 }],
        currentStage: 1,
        stageStartedAt: new Date(BASE_MS + 24 * HOUR_MS),
        soakHours: 24,
      });

      // firstRanked already committed during stage 0 (before stage 1 started).
      await db.insert(updateAttempts).values({
        id: "at_stage0_commit",
        deviceId: firstRanked,
        releaseBuild: 20,
        rolloutId,
        state: "committed",
        createdAt: new Date(BASE_MS + HOUR_MS),
        updatedAt: new Date(BASE_MS + HOUR_MS),
      });
      await db.update(devices).set({ activeBuild: 20 }).where(eq(devices.id, firstRanked));

      // Only 15 minutes into stage 1 (well before 24h soak), stage 1 adds 0 new devices -> advances immediately.
      const res = await evaluateRollouts(db, { nowMs: BASE_MS + 24 * HOUR_MS + 15 * 60 * 1000 });
      assert.equal(res.actions[0]?.outcome, "advanced");
      assert.equal(res.actions[0]?.fromStage, 1);
      assert.equal(res.actions[0]?.toStage, 2);

      const [ro] = await db.select().from(rollouts).where(eq(rollouts.id, rolloutId));
      assert.equal(ro?.currentStage, 2);
      assert.equal(ro?.status, "active");
    } finally {
      await client.close();
    }
  });

  it("completes final stage, sets channels.current_build, and NEVER auto-sets releases.status = good", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, "good");
      await insertRelease(db, 20, "built");
      const d1 = await insertDevice(db, 1);

      await insertRollout(db, {
        id: "ro_complete",
        channel: "stable",
        releaseBuild: 20,
        stages: [{ pct: 100 }],
        currentStage: 0,
        stageStartedAt: new Date(BASE_MS),
        soakHours: 24,
      });

      await db.insert(updateAttempts).values({
        id: "at_c1",
        deviceId: d1,
        releaseBuild: 20,
        rolloutId: "ro_complete",
        state: "committed",
        createdAt: new Date(BASE_MS + HOUR_MS),
        updatedAt: new Date(BASE_MS + HOUR_MS),
      });
      await db.update(devices).set({ activeBuild: 20 }).where(eq(devices.id, d1));

      const res = await evaluateRollouts(db, { nowMs: BASE_MS + 24 * HOUR_MS });
      assert.equal(res.actions[0]?.outcome, "completed");

      const [ro] = await db.select().from(rollouts).where(eq(rollouts.id, "ro_complete"));
      assert.equal(ro?.status, "completed");

      const [ch] = await db.select().from(channels).where(eq(channels.name, "stable"));
      assert.equal(ch?.currentBuild, 20);

      // Release status must remain `built` (manual Releases-page action only).
      const [rel] = await db.select().from(releases).where(eq(releases.build, 20));
      assert.equal(rel?.status, "built");
    } finally {
      await client.close();
    }
  });

  it("halts on a single network rollback without marking the release bad", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, "good");
      await insertRelease(db, 20, "built");
      const d1 = await insertDevice(db, 1);
      const d2 = await insertDevice(db, 2);

      await insertRollout(db, {
        id: "ro_net_rb",
        releaseBuild: 20,
        stages: [{ pct: 100 }],
        soakHours: 24,
      });

      await db.insert(updateAttempts).values([
        {
          id: "at_net_1",
          deviceId: d1,
          releaseBuild: 20,
          rolloutId: "ro_net_rb",
          state: "rolled_back",
          reason: "checkin_failed_on_new",
          createdAt: new Date(BASE_MS + HOUR_MS),
          updatedAt: new Date(BASE_MS + HOUR_MS),
        },
        {
          id: "at_net_2",
          deviceId: d2,
          releaseBuild: 20,
          rolloutId: "ro_net_rb",
          state: "rolled_back",
          reason: "checkin_unreachable_max_retries",
          createdAt: new Date(BASE_MS + HOUR_MS),
          updatedAt: new Date(BASE_MS + HOUR_MS),
        },
      ]);

      const res = await evaluateRollouts(db, { nowMs: BASE_MS + 2 * HOUR_MS });
      assert.equal(res.actions[0]?.outcome, "halted");
      assert.equal(res.actions[0]?.markedReleaseBad, false);

      const [ro] = await db.select().from(rollouts).where(eq(rollouts.id, "ro_net_rb"));
      assert.equal(ro?.status, "halted");
      assert.equal(ro?.haltReason, "rollback_detected");

      const [rel] = await db.select().from(releases).where(eq(releases.build, 20));
      assert.equal(rel?.status, "built");
    } finally {
      await client.close();
    }
  });

  it("marks release bad when two distinct devices report non-network rollbacks (but not for one device)", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, "good");
      await insertRelease(db, 20, "built");
      await insertRelease(db, 21, "built");
      const d1 = await insertDevice(db, 1);
      const d2 = await insertDevice(db, 2);

      // Case A: single device with local_check_failed -> halts, does NOT mark bad.
      await insertRollout(db, {
        id: "ro_one_local",
        channel: "canary",
        releaseBuild: 20,
        stages: [{ pct: 100 }],
      });
      await db.insert(updateAttempts).values({
        id: "at_loc_only1",
        deviceId: d1,
        releaseBuild: 20,
        rolloutId: "ro_one_local",
        state: "rolled_back",
        reason: "local_check_failed",
      });

      // Case B: two distinct devices with non-network rollbacks -> halts AND marks release bad.
      await insertRollout(db, {
        id: "ro_two_local",
        channel: "stable",
        releaseBuild: 21,
        stages: [{ pct: 100 }],
      });
      await db.insert(updateAttempts).values([
        {
          id: "at_loc_d1",
          deviceId: d1,
          releaseBuild: 21,
          rolloutId: "ro_two_local",
          state: "rolled_back",
          reason: "local_check_failed",
        },
        {
          id: "at_loc_d2",
          deviceId: d2,
          releaseBuild: 21,
          rolloutId: "ro_two_local",
          state: "rolled_back",
          reason: "trial_aborted_max_retries",
        },
      ]);

      const res = await evaluateRollouts(db, { nowMs: BASE_MS + HOUR_MS });
      const actionA = res.actions.find((a) => a.rolloutId === "ro_one_local");
      const actionB = res.actions.find((a) => a.rolloutId === "ro_two_local");

      assert.equal(actionA?.outcome, "halted");
      assert.equal(actionA?.markedReleaseBad, false);
      const [rel20] = await db.select().from(releases).where(eq(releases.build, 20));
      assert.equal(rel20?.status, "built");

      assert.equal(actionB?.outcome, "halted");
      assert.equal(actionB?.markedReleaseBad, true);
      const [rel21] = await db.select().from(releases).where(eq(releases.build, 21));
      assert.equal(rel21?.status, "bad");

      const [roB] = await db.select().from(rollouts).where(eq(rollouts.id, "ro_two_local"));
      assert.equal(roB?.status, "halted");
      assert.equal(roB?.haltReason, "non_network_rollback_threshold");
    } finally {
      await client.close();
    }
  });

  it("halts when a device in trial has gone silent past the soak window", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, "good");
      await insertRelease(db, 20, "built");
      const d1 = await insertDevice(db, 1, { lastSeenAt: new Date(BASE_MS) });

      await insertRollout(db, {
        id: "ro_silent",
        releaseBuild: 20,
        stages: [{ pct: 100 }],
        soakHours: 24,
        stageStartedAt: new Date(BASE_MS),
      });

      await db.insert(updateAttempts).values({
        id: "at_trial",
        deviceId: d1,
        releaseBuild: 20,
        rolloutId: "ro_silent",
        state: "trial",
        createdAt: new Date(BASE_MS),
        updatedAt: new Date(BASE_MS),
      });

      // Within soak window: still active, unchanged.
      const withinSoak = await evaluateRollouts(db, { nowMs: BASE_MS + 23 * HOUR_MS });
      assert.equal(withinSoak.actions[0]?.outcome, "unchanged");

      // Past soak window without check-in: halts immediately.
      const pastSoak = await evaluateRollouts(db, { nowMs: BASE_MS + 25 * HOUR_MS });
      assert.equal(pastSoak.actions[0]?.outcome, "halted");
      assert.equal(pastSoak.actions[0]?.haltReason, "silent_device_in_progress");

      const [ro] = await db.select().from(rollouts).where(eq(rollouts.id, "ro_silent"));
      assert.equal(ro?.status, "halted");
      assert.equal(ro?.haltReason, "silent_device_in_progress");
    } finally {
      await client.close();
    }
  });

  it("expires cohort-drift offered attempts without counting them as failures or blocking advance", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, "good");
      await insertRelease(db, 20, "built");
      const d1 = await insertDevice(db, 1);
      const d2 = await insertDevice(db, 2, { hold: true }); // left cohort via hold
      const d3 = await insertDevice(db, 3, { pinnedBuild: 10 }); // left cohort via pin

      await insertRollout(db, {
        id: "ro_drift",
        releaseBuild: 20,
        stages: [{ pct: 100 }],
        soakHours: 24,
        stageStartedAt: new Date(BASE_MS),
      });

      await db.insert(updateAttempts).values([
        {
          id: "at_ok",
          deviceId: d1,
          releaseBuild: 20,
          rolloutId: "ro_drift",
          state: "committed",
          createdAt: new Date(BASE_MS + HOUR_MS),
          updatedAt: new Date(BASE_MS + HOUR_MS),
        },
        {
          id: "at_drift_hold",
          deviceId: d2,
          releaseBuild: 20,
          rolloutId: "ro_drift",
          state: "offered",
          createdAt: new Date(BASE_MS + HOUR_MS),
          updatedAt: new Date(BASE_MS + HOUR_MS),
        },
        {
          id: "at_drift_pin",
          deviceId: d3,
          releaseBuild: 20,
          rolloutId: "ro_drift",
          state: "offered",
          createdAt: new Date(BASE_MS + HOUR_MS),
          updatedAt: new Date(BASE_MS + HOUR_MS),
        },
      ]);
      await db.update(devices).set({ activeBuild: 20 }).where(eq(devices.id, d1));

      // 2 cohort-drift expirations out of 3 attempts would exceed 25% if mistakenly counted as failures.
      const res = await evaluateRollouts(db, { nowMs: BASE_MS + 24 * HOUR_MS });
      assert.equal(res.actions[0]?.expiredCohortDrift, 2);
      assert.equal(res.actions[0]?.outcome, "completed");

      const [a2] = await db
        .select()
        .from(updateAttempts)
        .where(eq(updateAttempts.id, "at_drift_hold"));
      const [a3] = await db
        .select()
        .from(updateAttempts)
        .where(eq(updateAttempts.id, "at_drift_pin"));
      assert.equal(a2?.state, "expired");
      assert.equal(a2?.reason, "cohort_drift");
      assert.equal(a3?.state, "expired");
      assert.equal(a3?.reason, "cohort_drift");
    } finally {
      await client.close();
    }
  });

  it("halts when failed/expired failure rate reaches >= 25% with >= 2 failures", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, "good");
      await insertRelease(db, 20, "built");
      const ids: string[] = [];
      for (let i = 1; i <= 8; i += 1) {
        ids.push(await insertDevice(db, i));
      }

      await insertRollout(db, {
        id: "ro_fail_rate",
        releaseBuild: 20,
        stages: [{ pct: 100 }],
        soakHours: 24,
      });

      // 6 committed + 2 failed = 2/8 = 25% -> halts.
      const rows = ids.map((id, idx) => ({
        id: `at_fr_${idx}`,
        deviceId: id,
        releaseBuild: 20,
        rolloutId: "ro_fail_rate",
        state: (idx < 2 ? "failed" : "committed") as "failed" | "committed",
        reason: idx < 2 ? "download_error" : null,
      }));
      await db.insert(updateAttempts).values(rows);

      const res = await evaluateRollouts(db, { nowMs: BASE_MS + 2 * HOUR_MS });
      assert.equal(res.actions[0]?.outcome, "halted");
      assert.equal(res.actions[0]?.haltReason, "failure_rate_exceeded");
    } finally {
      await client.close();
    }
  });

  it("is idempotent across repeated evaluations at the same timestamp", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, "good");
      await insertRelease(db, 20, "built");
      const d1 = await insertDevice(db, 1);
      await insertDevice(db, 2);

      await insertRollout(db, {
        id: "ro_idem",
        releaseBuild: 20,
        stages: [{ device_id: d1 }, { pct: 100 }],
        soakHours: 24,
        stageStartedAt: new Date(BASE_MS),
      });

      await db.insert(updateAttempts).values({
        id: "at_idem_1",
        deviceId: d1,
        releaseBuild: 20,
        rolloutId: "ro_idem",
        state: "committed",
        createdAt: new Date(BASE_MS + HOUR_MS),
        updatedAt: new Date(BASE_MS + HOUR_MS),
      });
      await db.update(devices).set({ activeBuild: 20 }).where(eq(devices.id, d1));

      const evalMs = BASE_MS + 24 * HOUR_MS;
      const first = await evaluateRollouts(db, { nowMs: evalMs });
      assert.equal(first.actions[0]?.outcome, "advanced");
      assert.equal(first.actions[0]?.toStage, 1);

      // Re-running at the exact same timestamp must be a no-op (stage 1 has new eligible device d2).
      const second = await evaluateRollouts(db, { nowMs: evalMs });
      assert.equal(second.actions[0]?.outcome, "unchanged");

      const [ro] = await db.select().from(rollouts).where(eq(rollouts.id, "ro_idem"));
      assert.equal(ro?.currentStage, 1);
      assert.equal(ro?.status, "active");
    } finally {
      await client.close();
    }
  });

  it("marks release bad when a second device reports a local rollback after the rollout already halted", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 21, "built");
      const d1 = await insertDevice(db, 1);
      const d2 = await insertDevice(db, 2);

      await insertRollout(db, {
        id: "ro_late_bad",
        releaseBuild: 21,
        stages: [{ pct: 100 }],
        soakHours: 24,
        stageStartedAt: new Date(BASE_MS),
      });

      // First device rolls back -> tick 1 halts the rollout, release stays `built`.
      await db.insert(updateAttempts).values({
        id: "at_late_1",
        deviceId: d1,
        releaseBuild: 21,
        rolloutId: "ro_late_bad",
        state: "rolled_back",
        reason: "local_check_failed",
        createdAt: new Date(BASE_MS + HOUR_MS),
        updatedAt: new Date(BASE_MS + HOUR_MS),
      });

      const tick1 = await evaluateRollouts(db, { nowMs: BASE_MS + 2 * HOUR_MS });
      assert.equal(tick1.actions[0]?.outcome, "halted");
      assert.equal(tick1.actions[0]?.markedReleaseBad, false);
      const [relAfter1] = await db.select().from(releases).where(eq(releases.build, 21));
      assert.equal(relAfter1?.status, "built");

      // Second device reports a local rollback after the rollout is already halted.
      await db.insert(updateAttempts).values({
        id: "at_late_2",
        deviceId: d2,
        releaseBuild: 21,
        rolloutId: "ro_late_bad",
        state: "rolled_back",
        reason: "trial_aborted_max_retries",
        createdAt: new Date(BASE_MS + 3 * HOUR_MS),
        updatedAt: new Date(BASE_MS + 3 * HOUR_MS),
      });

      const tick2 = await evaluateRollouts(db, { nowMs: BASE_MS + 4 * HOUR_MS });
      assert.equal(tick2.actions.length, 1);
      assert.equal(tick2.actions[0]?.markedReleaseBad, true);
      const [relAfter2] = await db.select().from(releases).where(eq(releases.build, 21));
      assert.equal(relAfter2?.status, "bad");

      // Subsequent tick is a no-op once already marked bad.
      const tick3 = await evaluateRollouts(db, { nowMs: BASE_MS + 5 * HOUR_MS });
      assert.equal(tick3.actions.length, 0);
    } finally {
      await client.close();
    }
  });
});
