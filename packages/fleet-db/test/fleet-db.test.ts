import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  alertState,
  channels,
  devices,
  releases,
  resolveDrizzleMigrationsDir,
  resolveRolesSqlPath,
  rollouts,
  schema,
  seedDefaultChannels,
  updateAttempts,
} from "../src/index.js";

async function setupTestDb() {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: resolveDrizzleMigrationsDir() });
  await seedDefaultChannels(db);
  return { client, db };
}

const SAMPLE_RELEASE = {
  build: 10,
  board: "pi4",
  version: "v0.1.0+b10",
  commitSha: "a".repeat(40),
  bundlePath: "bundles/pi4/10.rugixb",
  imagePath: "images/pi4/10.img.xz",
  sizeBytes: 420_000_000,
  bundleFileSha256: "b".repeat(64),
  bundleHeaderHash: "c".repeat(64),
  signerSubject: "CN=Big Apple Connect OTA Signer 2026",
  signerExpiresAt: new Date("2029-12-31T23:59:59Z"),
  floor: 0,
  status: "good" as const,
};

describe("@bac/fleet-db", () => {
  it("applies drizzle-kit migrations idempotently and seeds channels", async () => {
    const { client, db } = await setupTestDb();
    try {
      await migrate(db, { migrationsFolder: resolveDrizzleMigrationsDir() });
      await seedDefaultChannels(db);

      const rows = await db.select().from(channels);
      assert.deepEqual(rows.map((r) => r.name).sort(), ["canary", "stable"]);
    } finally {
      await client.close();
    }
  });

  it("enforces floor <= build and partial unique indexes on rollouts and attempts", async () => {
    const { client, db } = await setupTestDb();
    try {
      await db.insert(releases).values(SAMPLE_RELEASE);

      await assert.rejects(
        db.insert(releases).values({
          ...SAMPLE_RELEASE,
          build: 11,
          bundlePath: "bundles/pi4/11.rugixb",
          imagePath: "images/pi4/11.img.xz",
          floor: 12,
        }),
      );

      // Only one live rollout per channel.
      await db.insert(rollouts).values({
        id: "ro_1",
        channel: "stable",
        releaseBuild: 10,
        stages: [{ device_id: "dev_1" }, { pct: 10 }, { pct: 100 }],
      });
      await assert.rejects(
        db.insert(rollouts).values({
          id: "ro_2",
          channel: "stable",
          releaseBuild: 10,
          stages: [{ pct: 100 }],
          status: "paused",
        }),
      );
      await db
        .update(rollouts)
        .set({ status: "completed" })
        .where(eq(rollouts.id, "ro_1"));
      await db.insert(rollouts).values({
        id: "ro_2",
        channel: "stable",
        releaseBuild: 10,
        stages: [{ pct: 100 }],
      });

      // Only one open update attempt per device.
      await db.insert(devices).values({
        id: "d".repeat(64),
        publicKey: "pk_1",
        status: "active",
      });
      await db.insert(updateAttempts).values({
        id: "at_1",
        deviceId: "d".repeat(64),
        releaseBuild: 10,
        rolloutId: "ro_2",
        state: "offered",
      });
      await assert.rejects(
        db.insert(updateAttempts).values({
          id: "at_2",
          deviceId: "d".repeat(64),
          releaseBuild: 10,
          rolloutId: "ro_2",
          state: "trial",
        }),
      );
      await db
        .update(updateAttempts)
        .set({ state: "committed" })
        .where(eq(updateAttempts.id, "at_1"));
      await db.insert(updateAttempts).values({
        id: "at_2",
        deviceId: "d".repeat(64),
        releaseBuild: 10,
        rolloutId: "ro_2",
        state: "offered",
      });
    } finally {
      await client.close();
    }
  });

  it("enforces column-scoped least-privilege grants for bac_checkin (S6)", async () => {
    const { client, db } = await setupTestDb();
    try {
      const rolesSql = readFileSync(resolveRolesSqlPath(), "utf8");
      // Applying roles.sql twice must be idempotent.
      await client.exec(rolesSql);
      await client.exec(rolesSql);

      await db.insert(releases).values(SAMPLE_RELEASE);
      const [insertedRelease] = await db
        .select({ bundlePrunedAt: releases.bundlePrunedAt })
        .from(releases)
        .where(eq(releases.build, 10));
      assert.equal(insertedRelease?.bundlePrunedAt, null);

      const prunedAt = new Date("2026-12-01T00:00:00Z");
      await db
        .update(releases)
        .set({ bundlePrunedAt: prunedAt })
        .where(eq(releases.build, 10));
      await db
        .update(channels)
        .set({ enrollmentOpenUntil: new Date(Date.now() + 600_000) })
        .where(eq(channels.name, "canary"));
      await db.insert(alertState).values({ key: "signer_expiry", active: false });

      await client.exec("SET ROLE bac_checkin");
      try {
        // Allowed: read releases including bundle_pruned_at.
        const releaseRow = await client.query<{ bundle_pruned_at: Date | null }>(
          "SELECT bundle_pruned_at FROM public.releases WHERE build = 10",
        );
        assert.equal(releaseRow.rows[0]?.bundle_pruned_at?.toISOString(), prunedAt.toISOString());

        // Allowed: atomically claim enrollment window.
        const claimed = await client.query<{ name: string }>(
          "UPDATE public.channels SET enrollment_open_until = NULL WHERE name = 'canary' AND enrollment_open_until > now() RETURNING name",
        );
        assert.equal(claimed.rows.length, 1);

        // Allowed: insert a new device without status (forces DEFAULT 'pending').
        const devId = "e".repeat(64);
        const inserted = await client.query<{ status: string }>(
          "INSERT INTO public.devices (id, public_key, channel, active_build) VALUES ($1, $2, 'canary', 10) RETURNING status",
          [devId, "pk_enrolled"],
        );
        assert.equal(inserted.rows[0]?.status, "pending");

        // Denied: self-approving on insert or updating admin-owned columns.
        await assert.rejects(
          client.query(
            "INSERT INTO public.devices (id, public_key, status) VALUES ($1, $2, 'active')",
            ["f".repeat(64), "pk_bad"],
          ),
        );
        await assert.rejects(
          client.query("UPDATE public.devices SET status = 'active' WHERE id = $1", [devId]),
        );
        await assert.rejects(
          client.query("UPDATE public.devices SET public_key = 'pk_hijack' WHERE id = $1", [devId]),
        );
        await assert.rejects(
          client.query("UPDATE public.devices SET hold = true WHERE id = $1", [devId]),
        );
        await assert.rejects(
          client.query("UPDATE public.channels SET current_build = 10 WHERE name = 'canary'"),
        );

        // Allowed: updating device runtime fields and tracking update_attempts.
        await client.query(
          `UPDATE public.devices
           SET active_build = 10, active_slot = 'A', committed_floor = 0,
               health = '{"uptime_s":42}'::jsonb, last_seen_at = now(), last_checkin_ts_ms = 1700000000000
           WHERE id = $1`,
          [devId],
        );
        await client.query(
          "INSERT INTO public.update_attempts (id, device_id, release_build, state) VALUES ('at_ok', $1, 10, 'offered')",
          [devId],
        );
        await client.query(
          "UPDATE public.update_attempts SET state = 'committed' WHERE id = 'at_ok'",
        );

        // Denied: DELETE anywhere, or any access to alert_state / releases writes.
        await assert.rejects(client.query("DELETE FROM public.devices WHERE id = $1", [devId]));
        await assert.rejects(client.query("DELETE FROM public.update_attempts WHERE id = 'at_ok'"));
        await assert.rejects(client.query("SELECT * FROM public.alert_state"));
        await assert.rejects(client.query("UPDATE public.releases SET status = 'bad' WHERE build = 10"));
        await assert.rejects(
          client.query("UPDATE public.releases SET bundle_pruned_at = now() WHERE build = 10"),
        );
      } finally {
        await client.exec("RESET ROLE");
      }
    } finally {
      await client.close();
    }
  });
});
