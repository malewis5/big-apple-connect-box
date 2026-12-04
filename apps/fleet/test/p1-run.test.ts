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
} from "@bac/fleet-db";
import type { AlertEmail } from "../src/lib/p1/alerts";
import { createAlertEmailSenderFromEnv, runP1Tick } from "../src/lib/p1/run";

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
  overrides: Partial<typeof releases.$inferInsert> = {},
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
    status: "built",
    createdAt: new Date(BASE_MS),
    ...overrides,
  });
}

describe("P1 tick orchestrator (runP1Tick)", () => {
  it("runs rollouts -> alerts -> retention sequentially and is idempotent on repeat", async () => {
    const { client, db } = await setupDb();
    try {
      // Seed 12 releases so builds 1 and 2 fall outside the 10-other retention window.
      for (let b = 1; b <= 12; b += 1) {
        await insertRelease(db, b, { createdAt: new Date(BASE_MS + b * 60_000) });
      }

      const d1 = deviceId(1);
      await db.insert(devices).values({
        id: d1,
        publicKey: "pk_1",
        label: "BX-001",
        status: "active",
        channel: "stable",
        activeBuild: 11,
        lastSeenAt: new Date(BASE_MS),
        createdAt: new Date(BASE_MS),
      });

      // Active rollout on build 12 with a device stuck silent in `trial` past 24h soak:
      // Phase 1 halts it -> Phase 2 immediately alerts on the halted rollout + offline device ->
      // Phase 3 prunes build 1 and keeps build 12 (live/halted rollout) and builds 2..11.
      await db.insert(rollouts).values({
        id: "ro_e2e",
        channel: "stable",
        releaseBuild: 12,
        stages: [{ pct: 100 }],
        currentStage: 0,
        stageStartedAt: new Date(BASE_MS),
        soakHours: 24,
        status: "active",
        createdAt: new Date(BASE_MS),
        updatedAt: new Date(BASE_MS),
      });

      await db.insert(updateAttempts).values({
        id: "at_e2e_trial",
        deviceId: d1,
        releaseBuild: 12,
        rolloutId: "ro_e2e",
        state: "trial",
        createdAt: new Date(BASE_MS),
        updatedAt: new Date(BASE_MS),
      });

      const sentEmails: AlertEmail[] = [];
      const deletedBlobs: string[] = [];
      const tickMs = BASE_MS + 25 * HOUR_MS;

      const first = await runP1Tick({
        db,
        nowMs: tickMs,
        sendEmail: async (email) => {
          sentEmails.push(email);
        },
        deleteBlob: async (pathname) => {
          deletedBlobs.push(pathname);
        },
      });

      assert.equal(first.ok, true);
      assert.equal(first.rollouts.ok, true);
      assert.equal(first.alerts.ok, true);
      assert.equal(first.retention.ok, true);

      if (first.rollouts.ok) {
        assert.equal(first.rollouts.result.evaluated, 1);
        assert.equal(first.rollouts.result.actions[0]?.outcome, "halted");
      }
      if (first.alerts.ok) {
        assert.ok(first.alerts.result.triggered.includes("rollout_halted:ro_e2e"));
        assert.ok(first.alerts.result.triggered.includes(`device_offline:${d1}`));
      }
      if (first.retention.ok) {
        assert.deepEqual(first.retention.result.pruned, [1, 2]);
      }

      assert.deepEqual(deletedBlobs, ["bundles/pi4/1.rugixb", "bundles/pi4/2.rugixb"]);
      const [rel1] = await db.select().from(releases).where(eq(releases.build, 1));
      assert.ok(rel1?.bundlePrunedAt);

      const emailCountAfterFirst = sentEmails.length;
      assert.ok(emailCountAfterFirst >= 2);

      // Second tick at the same timestamp must be a clean no-op across all 3 phases.
      const second = await runP1Tick({
        db,
        nowMs: tickMs,
        sendEmail: async (email) => {
          sentEmails.push(email);
        },
        deleteBlob: async (pathname) => {
          deletedBlobs.push(pathname);
        },
      });

      assert.equal(second.ok, true);
      assert.equal(sentEmails.length, emailCountAfterFirst);
      assert.deepEqual(deletedBlobs, ["bundles/pi4/1.rugixb", "bundles/pi4/2.rugixb"]);
      if (second.rollouts.ok) {
        assert.equal(second.rollouts.result.evaluated, 0);
      }
      if (second.alerts.ok) {
        assert.deepEqual(second.alerts.result.triggered, []);
        assert.deepEqual(second.alerts.result.recovered, []);
      }
      if (second.retention.ok) {
        assert.deepEqual(second.retention.result.pruned, []);
        assert.deepEqual(second.retention.result.skippedAlreadyPruned, [1, 2]);
      }
    } finally {
      await client.close();
    }
  });

  it("isolates errors per phase so one failing phase never blocks the others", async () => {
    const { client, db } = await setupDb();
    try {
      await insertRelease(db, 10, { status: "good" });
      await insertRelease(db, 20, { status: "built" });
      await db.update(channels).set({ currentBuild: 10 }).where(eq(channels.name, "stable"));

      // Phase 1 fails -> phases 2 and 3 still execute and succeed.
      const r1Fail = await runP1Tick({
        db,
        nowMs: BASE_MS + HOUR_MS,
        sendEmail: async () => {},
        deleteBlob: async () => {},
        phases: {
          evaluateRollouts: async () => {
            throw new Error("rollouts boom");
          },
        },
      });
      assert.equal(r1Fail.ok, false);
      assert.equal(r1Fail.rollouts.ok, false);
      if (!r1Fail.rollouts.ok) {
        assert.match(r1Fail.rollouts.error, /rollouts boom/);
      }
      assert.equal(r1Fail.alerts.ok, true);
      assert.equal(r1Fail.retention.ok, true);

      // Phase 2 fails -> phases 1 and 3 still execute and succeed.
      const r2Fail = await runP1Tick({
        db,
        nowMs: BASE_MS + HOUR_MS,
        sendEmail: async () => {},
        deleteBlob: async () => {},
        phases: {
          evaluateAlerts: async () => {
            throw new Error("alerts boom");
          },
        },
      });
      assert.equal(r2Fail.ok, false);
      assert.equal(r2Fail.rollouts.ok, true);
      assert.equal(r2Fail.alerts.ok, false);
      if (!r2Fail.alerts.ok) {
        assert.match(r2Fail.alerts.error, /alerts boom/);
      }
      assert.equal(r2Fail.retention.ok, true);

      // Phase 3 fails -> phases 1 and 2 still execute and succeed.
      const r3Fail = await runP1Tick({
        db,
        nowMs: BASE_MS + HOUR_MS,
        sendEmail: async () => {},
        deleteBlob: async () => {},
        phases: {
          pruneOldBundles: async () => {
            throw new Error("retention boom");
          },
        },
      });
      assert.equal(r3Fail.ok, false);
      assert.equal(r3Fail.rollouts.ok, true);
      assert.equal(r3Fail.alerts.ok, true);
      assert.equal(r3Fail.retention.ok, false);
      if (!r3Fail.retention.ok) {
        assert.match(r3Fail.retention.error, /retention boom/);
      }
    } finally {
      await client.close();
    }
  });

  it("createAlertEmailSenderFromEnv gracefully no-ops when Resend env vars are unset", async () => {
    const unconfigured = createAlertEmailSenderFromEnv({});
    assert.equal(unconfigured.configured, false);
    await assert.doesNotReject(
      unconfigured.sender({ subject: "test", text: "preview no-op" }),
    );

    const configured = createAlertEmailSenderFromEnv({
      RESEND_API_KEY: "re_test_123",
      ALERT_EMAIL_FROM: "alerts@bigappleconnect.com",
      ALERT_EMAIL_TO: "ops@bigappleconnect.com, backup@bigappleconnect.com",
    });
    assert.equal(configured.configured, true);
  });
});
