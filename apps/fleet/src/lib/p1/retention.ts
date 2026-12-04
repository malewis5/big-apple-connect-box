import { and, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  channels,
  devices,
  releases,
  rollouts,
  type AnyFleetDb,
} from "@bac/fleet-db";

export const KEEP_STABLE_RELEASES = 3;
export const KEEP_OTHER_RELEASES = 10;
export const LIVE_ROLLOUT_STATUSES = ["active", "paused", "halted"] as const;

export type DeleteBlob = (pathname: string) => Promise<void>;

export interface PruneOldBundlesOptions {
  nowMs?: number;
  deleteBlob: DeleteBlob;
}

export interface PruneFailure {
  build: number;
  bundlePath: string;
  error: string;
}

export interface PruneOldBundlesResult {
  pruned: number[];
  skippedAlreadyPruned: number[];
  kept: number[];
  failed: PruneFailure[];
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Deletes older OTA bundles from Vercel Blob and marks `releases.bundle_pruned_at`.
 *
 * Retention policy:
 * - Keep the latest 3 `stable` releases (builds with a completed `stable` rollout
 *   or currently set as `channels('stable').current_build`).
 * - Keep the latest 10 remaining builds.
 * - Never prune any channel's `current_build`, any device's `pinned_build`, or
 *   any live (`active`, `paused`, `halted`) rollout's `release_build`.
 */
export async function pruneOldBundles(
  db: AnyFleetDb,
  options: PruneOldBundlesOptions,
): Promise<PruneOldBundlesResult> {
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const { deleteBlob } = options;

  const [allReleases, allChannels, pinnedDevices, liveRollouts, completedStableRollouts] =
    await Promise.all([
      db
        .select({
          build: releases.build,
          bundlePath: releases.bundlePath,
          bundlePrunedAt: releases.bundlePrunedAt,
        })
        .from(releases)
        .orderBy(desc(releases.build)),
      db
        .select({
          name: channels.name,
          currentBuild: channels.currentBuild,
        })
        .from(channels),
      db
        .select({ pinnedBuild: devices.pinnedBuild })
        .from(devices)
        .where(isNotNull(devices.pinnedBuild)),
      db
        .select({ releaseBuild: rollouts.releaseBuild })
        .from(rollouts)
        .where(inArray(rollouts.status, [...LIVE_ROLLOUT_STATUSES])),
      db
        .select({ releaseBuild: rollouts.releaseBuild })
        .from(rollouts)
        .where(and(eq(rollouts.channel, "stable"), eq(rollouts.status, "completed"))),
    ]);

  const stableBuilds = new Set<number>();
  for (const row of completedStableRollouts) {
    stableBuilds.add(row.releaseBuild);
  }
  for (const ch of allChannels) {
    if (ch.name === "stable" && ch.currentBuild !== null) {
      stableBuilds.add(ch.currentBuild);
    }
  }

  const protectedBuilds = new Set<number>();
  for (const ch of allChannels) {
    if (ch.currentBuild !== null) {
      protectedBuilds.add(ch.currentBuild);
    }
  }
  for (const dev of pinnedDevices) {
    if (dev.pinnedBuild !== null) {
      protectedBuilds.add(dev.pinnedBuild);
    }
  }
  for (const ro of liveRollouts) {
    protectedBuilds.add(ro.releaseBuild);
  }

  // Retention window: top 3 stable releases, then top 10 remaining builds (all by build DESC).
  const keptBuilds = new Set<number>();
  let keptStableCount = 0;
  for (const rel of allReleases) {
    if (stableBuilds.has(rel.build)) {
      keptBuilds.add(rel.build);
      keptStableCount += 1;
      if (keptStableCount >= KEEP_STABLE_RELEASES) break;
    }
  }

  let keptOtherCount = 0;
  for (const rel of allReleases) {
    if (keptBuilds.has(rel.build)) continue;
    keptBuilds.add(rel.build);
    keptOtherCount += 1;
    if (keptOtherCount >= KEEP_OTHER_RELEASES) break;
  }

  for (const build of protectedBuilds) {
    keptBuilds.add(build);
  }

  const kept: number[] = [];
  const prunable: typeof allReleases = [];
  for (const rel of allReleases) {
    if (keptBuilds.has(rel.build)) {
      kept.push(rel.build);
    } else {
      prunable.push(rel);
    }
  }

  // Process prunable releases oldest-first for deterministic ordering.
  prunable.reverse();

  const pruned: number[] = [];
  const skippedAlreadyPruned: number[] = [];
  const failed: PruneFailure[] = [];

  for (const rel of prunable) {
    if (rel.bundlePrunedAt !== null) {
      skippedAlreadyPruned.push(rel.build);
      continue;
    }

    try {
      await deleteBlob(rel.bundlePath);
    } catch (err) {
      failed.push({
        build: rel.build,
        bundlePath: rel.bundlePath,
        error: formatError(err),
      });
      continue;
    }

    await db
      .update(releases)
      .set({ bundlePrunedAt: now })
      .where(and(eq(releases.build, rel.build), isNull(releases.bundlePrunedAt)));
    pruned.push(rel.build);
  }

  return {
    pruned,
    skippedAlreadyPruned,
    kept,
    failed,
  };
}
