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
  type ReleaseStatus,
  type RolloutStatus,
} from "@bac/fleet-db";
import { pruneOldBundles } from "../src/lib/p1/retention";

const BASE_NOW_MS = Date.parse("2026-12-04T12:00:00Z");

async function setupDb() {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: resolveDrizzleMigrationsDir() });
  await seedDefaultChannels(db);
  return { client, db };
}

function makeReleaseRow(
  build: number,
  overrides: {
    status?: ReleaseStatus;
    bundlePrunedAt?: Date | null;
  } = {},
) {
  return {
    build,
    board: "pi4",
    version: `v0.1.${build}+b${build}`,
    commitSha: `${build}`.padStart(40, "a"),
    bundlePath: `bundles/pi4/${build}.rugixb`,
    imagePath: `images/pi4/${build}.img.xz`,
    sizeBytes: 420_000_000,
    bundleFileSha256: `${build}`.padStart(64, "b"),
    bundleHeaderHash: `${build}`.padStart(64, "c"),
    signerSubject: "CN=Big Apple Connect OTA Signer 2026",
    signerExpiresAt: new Date("2029-12-31T23:59:59Z"),
    floor: 0,
    status: overrides.status ?? ("built" as const),
    bundlePrunedAt: overrides.bundlePrunedAt ?? null,
  };
}

function makeRolloutRow(params: {
  id: string;
  channel: "canary" | "stable";
  releaseBuild: number;
  status: RolloutStatus;
}) {
  return {
    id: params.id,
    channel: params.channel,
    releaseBuild: params.releaseBuild,
    stages: [{ pct: 100 }],
    currentStage: 0,
    status: params.status,
  };
}

describe("apps/fleet P1 retention", () => {
  it("keeps the last 3 stable releases plus the last 10 other builds and prunes older bundles", async () => {
    const { client, db } = await setupDb();
    try {
      // Create 18 builds (1..18).
      // Builds 2, 4, 6, 8 had completed stable rollouts -> last 3 stable are 8, 6, 4 (build 2 is 4th stable).
      // Remaining builds: 18, 17, 16, 15, 14, 13, 12, 11, 10, 9 (last 10 other).
      // Prunable builds: 1, 2, 3, 5, 7.
      await db
        .insert(releases)
        .values(Array.from({ length: 18 }, (_, i) => makeReleaseRow(i + 1)));

      await db.insert(rollouts).values([
        makeRolloutRow({ id: "ro_s2", channel: "stable", releaseBuild: 2, status: "completed" }),
        makeRolloutRow({ id: "ro_s4", channel: "stable", releaseBuild: 4, status: "completed" }),
        makeRolloutRow({ id: "ro_s6", channel: "stable", releaseBuild: 6, status: "completed" }),
        makeRolloutRow({ id: "ro_s8", channel: "stable", releaseBuild: 8, status: "completed" }),
      ]);

      const deleted: string[] = [];
      const result = await pruneOldBundles(db, {
        nowMs: BASE_NOW_MS,
        deleteBlob: async (pathname) => {
          deleted.push(pathname);
        },
      });

      assert.deepEqual(result.pruned, [1, 2, 3, 5, 7]);
      assert.deepEqual(result.skippedAlreadyPruned, []);
      assert.deepEqual(result.failed, []);
      assert.deepEqual(deleted, [
        "bundles/pi4/1.rugixb",
        "bundles/pi4/2.rugixb",
        "bundles/pi4/3.rugixb",
        "bundles/pi4/5.rugixb",
        "bundles/pi4/7.rugixb",
      ]);

      // Verify DB state: pruned rows have bundlePrunedAt === BASE_NOW_MS, kept rows remain null.
      const rows = await db
        .select({ build: releases.build, bundlePrunedAt: releases.bundlePrunedAt })
        .from(releases);
      const byBuild = new Map(rows.map((r) => [r.build, r.bundlePrunedAt]));

      for (const build of [1, 2, 3, 5, 7]) {
        assert.equal(byBuild.get(build)?.getTime(), BASE_NOW_MS, `expected build ${build} pruned`);
      }
      for (const build of [4, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]) {
        assert.equal(byBuild.get(build), null, `expected build ${build} kept`);
      }
    } finally {
      await client.close();
    }
  });

  it("never prunes channel current_build, device pinned_build, or live rollout release_build", async () => {
    const { client, db } = await setupDb();
    try {
      // Builds 1..18, all non-stable except current_build on stable.
      // Builds 9..18 are in the last-10 window. Builds 1..8 would be prunable unless protected:
      // - build 1: canary current_build
      // - build 2: stable current_build (also counts as a stable release)
      // - build 3: device pinned_build
      // - build 4: active rollout release_build (canary)
      // - build 5: paused rollout release_build (stable)
      // - build 6: aborted rollout release_build (NOT live -> prunable)
      // - build 7: halted rollout release_build (test separately below)
      // - build 8: unprotected -> prunable
      await db
        .insert(releases)
        .values(Array.from({ length: 18 }, (_, i) => makeReleaseRow(i + 1)));

      await db
        .update(channels)
        .set({ currentBuild: 1 })
        .where(eq(channels.name, "canary"));
      await db
        .update(channels)
        .set({ currentBuild: 2 })
        .where(eq(channels.name, "stable"));

      await db.insert(devices).values({
        id: "dev_pinned",
        publicKey: "pk_pinned",
        status: "active",
        channel: "stable",
        pinnedBuild: 3,
      });

      await db.insert(rollouts).values([
        makeRolloutRow({ id: "ro_active", channel: "canary", releaseBuild: 4, status: "active" }),
        makeRolloutRow({ id: "ro_paused", channel: "stable", releaseBuild: 5, status: "paused" }),
        makeRolloutRow({ id: "ro_aborted", channel: "canary", releaseBuild: 6, status: "aborted" }),
      ]);

      const deleted1: string[] = [];
      const res1 = await pruneOldBundles(db, {
        nowMs: BASE_NOW_MS,
        deleteBlob: async (pathname) => {
          deleted1.push(pathname);
        },
      });

      assert.deepEqual(res1.pruned, [6, 7, 8]);
      assert.deepEqual(res1.failed, []);
      assert.deepEqual(deleted1, [
        "bundles/pi4/6.rugixb",
        "bundles/pi4/7.rugixb",
        "bundles/pi4/8.rugixb",
      ]);

      // Also verify halted rollout protects its release_build:
      // Reset build 7 to unpruned and attach a halted rollout to it (aborting paused stable first).
      await db
        .update(releases)
        .set({ bundlePrunedAt: null })
        .where(eq(releases.build, 7));
      await db
        .update(rollouts)
        .set({ status: "aborted" })
        .where(eq(rollouts.id, "ro_paused"));
      await db.insert(rollouts).values(
        makeRolloutRow({ id: "ro_halted", channel: "stable", releaseBuild: 7, status: "halted" }),
      );

      const deleted2: string[] = [];
      const res2 = await pruneOldBundles(db, {
        nowMs: BASE_NOW_MS + 60_000,
        deleteBlob: async (pathname) => {
          deleted2.push(pathname);
        },
      });

      // Now build 5 (previously paused, now aborted) is prunable, while build 7 (halted) is protected.
      assert.deepEqual(res2.pruned, [5]);
      assert.deepEqual(res2.skippedAlreadyPruned, [6, 8]);
      assert.deepEqual(deleted2, ["bundles/pi4/5.rugixb"]);
    } finally {
      await client.close();
    }
  });

  it("skips already-pruned releases without calling deleteBlob again", async () => {
    const { client, db } = await setupDb();
    try {
      const earlier = new Date(BASE_NOW_MS - 86_400_000);
      await db.insert(releases).values([
        makeReleaseRow(1, { bundlePrunedAt: earlier }),
        makeReleaseRow(2),
        ...Array.from({ length: 10 }, (_, i) => makeReleaseRow(i + 3)),
      ]);

      const deleted: string[] = [];
      const result = await pruneOldBundles(db, {
        nowMs: BASE_NOW_MS,
        deleteBlob: async (pathname) => {
          deleted.push(pathname);
        },
      });

      assert.deepEqual(result.pruned, [2]);
      assert.deepEqual(result.skippedAlreadyPruned, [1]);
      assert.deepEqual(deleted, ["bundles/pi4/2.rugixb"]);

      // Build 1 keeps its original bundlePrunedAt timestamp.
      const [rel1] = await db
        .select({ bundlePrunedAt: releases.bundlePrunedAt })
        .from(releases)
        .where(eq(releases.build, 1));
      assert.equal(rel1?.bundlePrunedAt?.getTime(), earlier.getTime());
    } finally {
      await client.close();
    }
  });

  it("records deleteBlob failures without setting bundlePrunedAt or aborting remaining releases", async () => {
    const { client, db } = await setupDb();
    try {
      // Builds 1..13: builds 1, 2, 3 are prunable; builds 4..13 are kept (last 10).
      await db
        .insert(releases)
        .values(Array.from({ length: 13 }, (_, i) => makeReleaseRow(i + 1)));

      const attempted: string[] = [];
      const result = await pruneOldBundles(db, {
        nowMs: BASE_NOW_MS,
        deleteBlob: async (pathname) => {
          attempted.push(pathname);
          if (pathname === "bundles/pi4/2.rugixb") {
            throw new Error("blob 503 unavailable");
          }
        },
      });

      assert.deepEqual(attempted, [
        "bundles/pi4/1.rugixb",
        "bundles/pi4/2.rugixb",
        "bundles/pi4/3.rugixb",
      ]);
      assert.deepEqual(result.pruned, [1, 3]);
      assert.equal(result.failed.length, 1);
      assert.deepEqual(result.failed[0], {
        build: 2,
        bundlePath: "bundles/pi4/2.rugixb",
        error: "blob 503 unavailable",
      });

      const rows = await db
        .select({ build: releases.build, bundlePrunedAt: releases.bundlePrunedAt })
        .from(releases);
      const byBuild = new Map(rows.map((r) => [r.build, r.bundlePrunedAt]));

      assert.equal(byBuild.get(1)?.getTime(), BASE_NOW_MS);
      assert.equal(byBuild.get(2), null);
      assert.equal(byBuild.get(3)?.getTime(), BASE_NOW_MS);
    } finally {
      await client.close();
    }
  });
});
