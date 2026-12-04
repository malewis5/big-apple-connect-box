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
  schema,
  seedDefaultChannels,
  updateAttempts,
} from "@bac/fleet-db";
import {
  approvePendingDevice,
  closeEnrollmentWindow,
  openEnrollmentWindow,
  reactivateDevice,
  rejectPendingDevice,
  retireDevice,
  setReleaseStatus,
  startRollout,
  transitionRollout,
  updateDeviceSettings,
} from "../src/lib/admin";

const COMMIT_SHA = "1234567890abcdef1234567890abcdef12345678";
const BUNDLE_SHA = "a".repeat(64);
const HEADER_SHA = "b".repeat(64);

async function setupDb() {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: resolveDrizzleMigrationsDir() });
  await seedDefaultChannels(db);
  return { client, db };
}

describe("apps/fleet admin actions", () => {
  it("enforces enrollment, retirement attempt cleanup + reactivation, first-box eligibility, and bad-release resume guard", async () => {
    const { client, db } = await setupDb();
    try {
      await openEnrollmentWindow(db);
      const [ch1] = await db.select().from(channels).where(eq(channels.name, "canary"));
      assert.ok(ch1?.enrollmentOpenUntil && ch1.enrollmentOpenUntil.getTime() > Date.now());
      await closeEnrollmentWindow(db);

      const devA = "a".repeat(64);
      const devB = "b".repeat(64);
      await db.insert(devices).values([
        { id: devA, publicKey: "pkA", status: "pending", channel: "canary" },
        { id: devB, publicKey: "pkB", status: "pending", channel: "canary" },
      ]);

      await approvePendingDevice(db, { deviceId: devA, label: "BX-001" });
      await rejectPendingDevice(db, devB);

      // Unknown device throws instead of silently succeeding.
      await assert.rejects(updateDeviceSettings(db, { deviceId: "c".repeat(64), hold: true }));

      await db.insert(releases).values({
        build: 20,
        board: "pi4",
        version: "v0.2.0+b20",
        commitSha: COMMIT_SHA,
        bundlePath: "bundles/pi4/20.rugixb",
        imagePath: "images/pi4/20.img.xz",
        sizeBytes: 400_000_000,
        bundleFileSha256: BUNDLE_SHA,
        bundleHeaderHash: HEADER_SHA,
        signerSubject: "CN=Signer",
        signerExpiresAt: new Date("2029-12-31T23:59:59Z"),
        floor: 0,
        status: "good",
      });

      // First box on wrong channel (canary) rejected for a stable rollout.
      await assert.rejects(
        startRollout(db, { channel: "stable", releaseBuild: 20, firstDeviceId: devA }),
      );

      // Move devA to stable, verify held or pinned box is rejected as first box.
      await updateDeviceSettings(db, { deviceId: devA, channel: "stable", hold: true });
      await assert.rejects(
        startRollout(db, { channel: "stable", releaseBuild: 20, firstDeviceId: devA }),
      );
      await updateDeviceSettings(db, { deviceId: devA, hold: false, pinnedBuild: 20 });
      await assert.rejects(
        startRollout(db, { channel: "stable", releaseBuild: 20, firstDeviceId: devA }),
      );

      // Unpinned, unheld stable box succeeds.
      await updateDeviceSettings(db, { deviceId: devA, pinnedBuild: null });
      const roId = await startRollout(db, {
        channel: "stable",
        releaseBuild: 20,
        firstDeviceId: devA,
        soakHours: 12,
      });

      // Open attempt on devA is closed when devA is retired; reactivation keeps hold=true.
      await db.insert(updateAttempts).values({
        id: "at_live",
        deviceId: devA,
        releaseBuild: 20,
        rolloutId: roId,
        state: "downloading",
      });
      await retireDevice(db, devA);
      const [closedAttempt] = await db
        .select()
        .from(updateAttempts)
        .where(eq(updateAttempts.id, "at_live"));
      assert.equal(closedAttempt?.state, "expired");
      assert.equal(closedAttempt?.reason, "device_retired");

      await reactivateDevice(db, devA);
      const [reactivated] = await db.select().from(devices).where(eq(devices.id, devA));
      assert.equal(reactivated?.status, "active");
      assert.equal(reactivated?.hold, true);

      // Pause, mark release bad (auto-halts), verify resume is blocked for bad release, then abort.
      await transitionRollout(db, { rolloutId: roId, transition: "pause" });
      await setReleaseStatus(db, { build: 20, status: "bad" });
      await assert.rejects(transitionRollout(db, { rolloutId: roId, transition: "resume" }));
      await transitionRollout(db, { rolloutId: roId, transition: "abort" });
    } finally {
      await client.close();
    }
  });
});
