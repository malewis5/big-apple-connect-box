import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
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
  resolveRolesSqlPath,
  rollouts,
  schema,
  seedDefaultChannels,
  updateAttempts,
} from "@bac/fleet-db";
import {
  CONTENT_TYPE_JOSE,
  deriveDeviceId,
  PATH_CHECKIN,
  PATH_ENROLL,
  signRequestJws,
} from "@bac/fleet-protocol";
import { handleCheckin, handleEnroll, type CheckinDeps } from "../src/lib/handlers";
import { blocksReoffer, isDeviceInRolloutStage } from "../src/lib/offer";

function makeDeviceKey(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const priv = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
  const pubDer = createPublicKey(priv).export({ format: "der", type: "spki" });
  const pubRaw = new Uint8Array(pubDer.subarray(pubDer.length - 32));
  const publicKeyB64 = Buffer.from(pubRaw).toString("base64");
  const deviceId = deriveDeviceId(pubRaw);
  return { seed, pubRaw, publicKeyB64, deviceId };
}

function makeJoseReq(path: string, compact: string, contentType = CONTENT_TYPE_JOSE) {
  return new Request(`https://checkin.bigappleconnect.com${path}`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: compact,
  });
}

function sampleCheckinPayload(overrides: Record<string, unknown> = {}) {
  return {
    board: "pi4",
    build: 10,
    version: "v0.1.0+b10",
    active_slot: "A",
    slot_committed: true,
    committed_floor: 0,
    update_state: "idle",
    health: {
      uptime_s: 3600,
      data_free_bytes: 10_000_000_000,
      mem_available_bytes: 2_000_000_000,
      cpu_temp_millic: 48000,
      throttled_flags: 0,
    },
    units: [
      {
        name: "big-apple-connect-box.service",
        active_state: "inactive",
        last_ran_at_ms: 1_796_390_000_000,
        program_failed: false,
      },
    ],
    ...overrides,
  };
}

function sampleRelease(build: number, overrides: Record<string, unknown> = {}) {
  return {
    build,
    board: "pi4",
    version: `v0.1.0+b${build}`,
    commitSha: `${build}`.padStart(40, "a"),
    bundlePath: `bundles/pi4/${build}.rugixb`,
    imagePath: `images/pi4/${build}.img.xz`,
    sizeBytes: 420_000_000,
    bundleFileSha256: `${build}`.padStart(64, "b"),
    bundleHeaderHash: `${build}`.padStart(64, "c"),
    signerSubject: "CN=Big Apple Connect OTA Signer 2026",
    signerExpiresAt: new Date("2029-12-31T23:59:59Z"),
    floor: 0,
    status: "good" as const,
    ...overrides,
  };
}

async function setupEnv() {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: resolveDrizzleMigrationsDir() });
  await seedDefaultChannels(db);
  await client.exec(readFileSync(resolveRolesSqlPath(), "utf8"));

  let nowMs = Date.now();
  let flags = { otaPaused: false, checkinIntervalS: 900 };

  const asAdmin = async <T>(fn: () => Promise<T>): Promise<T> => {
    await client.exec("RESET ROLE");
    try {
      return await fn();
    } finally {
      await client.exec("SET ROLE bac_checkin");
    }
  };

  await client.exec("SET ROLE bac_checkin");

  const deps: CheckinDeps = {
    db,
    signBundleUrl: async (pathname, ts) => `https://blob.example/${pathname}?exp=${ts + 8_100_000}`,
    getFlags: async () => flags,
    nowMs: () => nowMs,
  };

  return {
    client,
    db,
    deps,
    asAdmin,
    nowMs: () => nowMs,
    setNow: (ts: number) => {
      nowMs = ts;
    },
    setFlags: (next: Partial<typeof flags>) => {
      flags = { ...flags, ...next };
    },
  };
}

describe("apps/checkin (under SET ROLE bac_checkin)", () => {
  it("enforces atomic single-box enrollment window, idempotent retries, and input guards", async () => {
    const env = await setupEnv();
    try {
      const dev1 = makeDeviceKey(1);
      const dev2 = makeDeviceKey(2);
      const now = env.nowMs();

      const wrongCt = await handleEnroll(
        makeJoseReq(PATH_ENROLL, "not-jose", "application/json"),
        env.deps,
      );
      assert.equal(wrongCt.status, 415);

      const tooBig = await handleEnroll(
        makeJoseReq(PATH_ENROLL, randomBytes(17 * 1024).toString("hex")),
        env.deps,
      );
      assert.equal(tooBig.status, 413);

      const jws1 = await signRequestJws({
        seed: dev1.seed,
        publicKey: dev1.pubRaw,
        path: PATH_ENROLL,
        iatMs: now,
        payload: { public_key: dev1.publicKeyB64, board: "pi4", build: 10 },
      });
      const closed = await handleEnroll(makeJoseReq(PATH_ENROLL, jws1), env.deps);
      assert.equal(closed.status, 403);
      assert.equal(((await closed.json()) as { error: string }).error, "enrollment_closed");

      // Open 10-minute window relative to DB clock.
      await env.asAdmin(async () => {
        await env.db
          .update(channels)
          .set({ enrollmentOpenUntil: new Date(Date.now() + 600_000) })
          .where(eq(channels.name, "canary"));
      });

      const ok1 = await handleEnroll(makeJoseReq(PATH_ENROLL, jws1), env.deps);
      assert.equal(ok1.status, 200);
      const body1 = (await ok1.json()) as { status: string; device_id: string };
      assert.equal(body1.status, "pending");
      assert.equal(body1.device_id, dev1.deviceId);

      // Second device cannot reuse the already-claimed window.
      const jws2 = await signRequestJws({
        seed: dev2.seed,
        publicKey: dev2.pubRaw,
        path: PATH_ENROLL,
        iatMs: now + 1000,
        payload: { public_key: dev2.publicKeyB64, board: "pi4", build: 10 },
      });
      const rejected2 = await handleEnroll(makeJoseReq(PATH_ENROLL, jws2), env.deps);
      assert.equal(rejected2.status, 403);

      // Retry by the already-pending dev1 is idempotent.
      const retry1 = await handleEnroll(makeJoseReq(PATH_ENROLL, jws1), env.deps);
      assert.equal(retry1.status, 200);
      assert.equal(((await retry1.json()) as { status: string }).status, "pending");
    } finally {
      await env.client.close();
    }
  });

  it("blocks pending/rejected/retired boxes, rejects bad/replayed/overflow tokens, and respects ota-paused, NaN interval, & hold", async () => {
    const env = await setupEnv();
    try {
      const dev = makeDeviceKey(3);
      const unknown = makeDeviceKey(99);
      const now = env.nowMs();

      const unknownJws = await signRequestJws({
        seed: unknown.seed,
        publicKey: unknown.pubRaw,
        path: PATH_CHECKIN,
        iatMs: now,
        payload: sampleCheckinPayload(),
      });
      const unknownRes = await handleCheckin(makeJoseReq(PATH_CHECKIN, unknownJws), env.deps);
      assert.equal(unknownRes.status, 403);
      assert.equal(((await unknownRes.json()) as { error: string }).error, "rejected");

      await env.asAdmin(async () => {
        await env.db.insert(releases).values([sampleRelease(10), sampleRelease(11)]);
        await env.db
          .update(channels)
          .set({ currentBuild: 11 })
          .where(eq(channels.name, "canary"));
        await env.db.insert(devices).values({
          id: dev.deviceId,
          publicKey: dev.publicKeyB64,
          status: "pending",
          channel: "canary",
        });
      });

      const validJws = await signRequestJws({
        seed: dev.seed,
        publicKey: dev.pubRaw,
        path: PATH_CHECKIN,
        iatMs: now,
        payload: sampleCheckinPayload(),
      });

      // Tampered signature against pending box returns 401 (does not leak pending status).
      const tamperedRes = await handleCheckin(
        makeJoseReq(PATH_CHECKIN, `${validJws.slice(0, -4)}AAAA`),
        env.deps,
      );
      assert.equal(tamperedRes.status, 401);

      // Valid signature from pending box returns 403 { error: "pending" }.
      const pendingRes = await handleCheckin(makeJoseReq(PATH_CHECKIN, validJws), env.deps);
      assert.equal(pendingRes.status, 403);
      assert.equal(((await pendingRes.json()) as { error: string }).error, "pending");

      // Approve box; check-in succeeds and offers build 11.
      await env.asAdmin(async () => {
        await env.db
          .update(devices)
          .set({ status: "active", label: "BX-001" })
          .where(eq(devices.id, dev.deviceId));
      });

      const okRes = await handleCheckin(makeJoseReq(PATH_CHECKIN, validJws), env.deps);
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as {
        checkin_interval_s: number;
        directive: { action: string; attempt_id?: string; release?: { build: number } };
      };
      assert.equal(okBody.checkin_interval_s, 900);
      assert.equal(okBody.directive.action, "update");
      assert.equal(okBody.directive.release?.build, 11);

      // Exact replay rejected with 409.
      assert.equal((await handleCheckin(makeJoseReq(PATH_CHECKIN, validJws), env.deps)).status, 409);

      // Out-of-range int32 (3e9) returns 400 (not Postgres 22003 500).
      const overflowJws = await signRequestJws({
        seed: dev.seed,
        publicKey: dev.pubRaw,
        path: PATH_CHECKIN,
        iatMs: now + 500,
        payload: sampleCheckinPayload({ committed_floor: 3_000_000_000 }),
      });
      assert.equal((await handleCheckin(makeJoseReq(PATH_CHECKIN, overflowJws), env.deps)).status, 400);

      // ota-paused suppresses offers and NaN interval falls back to 900 (never null).
      env.setFlags({ otaPaused: true, checkinIntervalS: Number.NaN });
      const pausedRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: dev.seed,
            publicKey: dev.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 1000,
            payload: sampleCheckinPayload(),
          }),
        ),
        env.deps,
      );
      const pausedBody = (await pausedRes.json()) as {
        checkin_interval_s: number;
        directive: { action: string };
      };
      assert.equal(pausedBody.checkin_interval_s, 900);
      assert.equal(pausedBody.directive.action, "none");

      // Unpause, set hold = true -> still offers none.
      env.setFlags({ otaPaused: false, checkinIntervalS: 900 });
      await env.asAdmin(async () => {
        await env.db.update(devices).set({ hold: true }).where(eq(devices.id, dev.deviceId));
      });
      const heldRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: dev.seed,
            publicKey: dev.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 1500,
            payload: sampleCheckinPayload(),
          }),
        ),
        env.deps,
      );
      assert.equal(((await heldRes.json()) as { directive: { action: string } }).directive.action, "none");

      // Retire device -> 403 { error: "retired" }.
      await env.asAdmin(async () => {
        await env.db.update(devices).set({ status: "retired" }).where(eq(devices.id, dev.deviceId));
      });
      const retiredRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: dev.seed,
            publicKey: dev.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 2000,
            payload: sampleCheckinPayload(),
          }),
        ),
        env.deps,
      );
      assert.equal(retiredRes.status, 403);
      assert.equal(((await retiredRes.json()) as { error: string }).error, "retired");
    } finally {
      await env.client.close();
    }
  });

  it("guards attempt_event against late/terminal updates, handles supersede, and blocks re-offers after rolled_back", async () => {
    const env = await setupEnv();
    try {
      const box = makeDeviceKey(21);
      const now = env.nowMs();

      await env.asAdmin(async () => {
        await env.db
          .insert(releases)
          .values([sampleRelease(10), sampleRelease(11), sampleRelease(12)]);
        await env.db
          .update(channels)
          .set({ currentBuild: 11 })
          .where(eq(channels.name, "canary"));
        await env.db.insert(devices).values({
          id: box.deviceId,
          publicKey: box.publicKeyB64,
          status: "active",
          channel: "canary",
        });
      });

      // Offer build 11 -> attempt A.
      const resA = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box.seed,
            publicKey: box.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now,
            payload: sampleCheckinPayload({ build: 10 }),
          }),
        ),
        env.deps,
      );
      const attemptA = ((await resA.json()) as { directive: { attempt_id: string } }).directive
        .attempt_id;

      // Advance channel to build 12 -> supersedes attempt A to expired and creates attempt B.
      await env.asAdmin(async () => {
        await env.db
          .update(channels)
          .set({ currentBuild: 12 })
          .where(eq(channels.name, "canary"));
      });
      const resB = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box.seed,
            publicKey: box.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 1000,
            payload: sampleCheckinPayload({ build: 10 }),
          }),
        ),
        env.deps,
      );
      const bodyB = (await resB.json()) as {
        directive: { attempt_id: string; release?: { build: number } };
      };
      const attemptB = bodyB.directive.attempt_id;
      assert.equal(bodyB.directive.release?.build, 12);
      assert.notEqual(attemptB, attemptA);

      // Late downloading event for already-expired attempt A must NOT 500 or reopen A!
      const lateRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box.seed,
            publicKey: box.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 2000,
            payload: sampleCheckinPayload({
              build: 10,
              attempt_event: {
                attempt_id: attemptA,
                state: "downloading",
                timestamp_ms: now + 1900,
                build: 11,
              },
            }),
          }),
        ),
        env.deps,
      );
      assert.equal(lateRes.status, 200);
      const [rowA] = await env.db
        .select()
        .from(updateAttempts)
        .where(eq(updateAttempts.id, attemptA));
      assert.equal(rowA?.state, "expired");

      // A late terminal rolled_back event for superseded attempt A IS still recorded
      // so rollback signals aren't lost during canary auto-rollouts.
      const lateRbA = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box.seed,
            publicKey: box.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 2500,
            payload: sampleCheckinPayload({
              build: 10,
              attempt_event: {
                attempt_id: attemptA,
                state: "rolled_back",
                timestamp_ms: now + 2400,
                build: 11,
                reason: "local_check_failed",
              },
            }),
          }),
        ),
        env.deps,
      );
      assert.equal(lateRbA.status, 200);
      const [rowA2] = await env.db
        .select()
        .from(updateAttempts)
        .where(eq(updateAttempts.id, attemptA));
      assert.equal(rowA2?.state, "rolled_back");

      // Report rolled_back on attempt B -> build 12 is no longer offered.
      const rbRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box.seed,
            publicKey: box.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 3000,
            payload: sampleCheckinPayload({
              build: 10,
              attempt_event: {
                attempt_id: attemptB,
                state: "rolled_back",
                timestamp_ms: now + 2900,
                build: 12,
                reason: "local_check_failed",
              },
            }),
          }),
        ),
        env.deps,
      );
      assert.equal(((await rbRes.json()) as { directive: { action: string } }).directive.action, "none");

      // Late failed event on already rolled_back attempt B must NOT overwrite rolled_back or re-offer 12!
      const lateFail = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box.seed,
            publicKey: box.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 4000,
            payload: sampleCheckinPayload({
              build: 10,
              attempt_event: {
                attempt_id: attemptB,
                state: "failed",
                timestamp_ms: now + 3900,
                build: 12,
                reason: "late_err",
              },
            }),
          }),
        ),
        env.deps,
      );
      assert.equal(lateFail.status, 200);
      assert.equal(
        ((await lateFail.json()) as { directive: { action: string } }).directive.action,
        "none",
      );
      const [rowB] = await env.db
        .select()
        .from(updateAttempts)
        .where(eq(updateAttempts.id, attemptB));
      assert.equal(rowB?.state, "rolled_back");
      assert.equal(rowB?.reason, "local_check_failed");

      // Aborting a rollout and starting a new rollout for the same build must
      // supersede the old attempt rather than attributing outcomes to the aborted rollout.
      const box2 = makeDeviceKey(22);
      await env.asAdmin(async () => {
        await env.db.insert(devices).values({
          id: box2.deviceId,
          publicKey: box2.publicKeyB64,
          status: "active",
          channel: "stable",
        });
        await env.db.insert(rollouts).values({
          id: "ro_first",
          channel: "stable",
          releaseBuild: 11,
          stages: [{ pct: 100 }],
          status: "active",
        });
      });

      const firstOffer = (await (
        await handleCheckin(
          makeJoseReq(
            PATH_CHECKIN,
            await signRequestJws({
              seed: box2.seed,
              publicKey: box2.pubRaw,
              path: PATH_CHECKIN,
              iatMs: now,
              payload: sampleCheckinPayload({ build: 10 }),
            }),
          ),
          env.deps,
        )
      ).json()) as { directive: { attempt_id: string } };

      await env.asAdmin(async () => {
        await env.db
          .update(rollouts)
          .set({ status: "aborted" })
          .where(eq(rollouts.id, "ro_first"));
        await env.db.insert(rollouts).values({
          id: "ro_second",
          channel: "stable",
          releaseBuild: 11,
          stages: [{ pct: 100 }],
          status: "active",
        });
      });

      const secondOffer = (await (
        await handleCheckin(
          makeJoseReq(
            PATH_CHECKIN,
            await signRequestJws({
              seed: box2.seed,
              publicKey: box2.pubRaw,
              path: PATH_CHECKIN,
              iatMs: now + 1000,
              payload: sampleCheckinPayload({ build: 10 }),
            }),
          ),
          env.deps,
        )
      ).json()) as { directive: { attempt_id: string } };

      assert.notEqual(secondOffer.directive.attempt_id, firstOffer.directive.attempt_id);
      const [oldRow] = await env.db
        .select()
        .from(updateAttempts)
        .where(eq(updateAttempts.id, firstOffer.directive.attempt_id));
      const [newRow] = await env.db
        .select()
        .from(updateAttempts)
        .where(eq(updateAttempts.id, secondOffer.directive.attempt_id));
      assert.equal(oldRow?.state, "expired");
      assert.equal(newRow?.rolloutId, "ro_second");
      assert.equal(newRow?.state, "offered");
    } finally {
      await env.client.close();
    }
  });

  it("blocksReoffer: local failures block forever, network-only rollbacks block only within the same rollout", () => {
    assert.equal(blocksReoffer({ reason: "local_check_failed", rolloutId: "ro_a" }, "ro_b"), true);
    assert.equal(blocksReoffer({ reason: "trial_aborted_max_retries", rolloutId: null }, "ro_b"), true);
    assert.equal(blocksReoffer({ reason: null, rolloutId: "ro_a" }, "ro_b"), true);
    assert.equal(blocksReoffer({ reason: "some_future_reason", rolloutId: "ro_a" }, "ro_b"), true);
    assert.equal(blocksReoffer({ reason: "checkin_failed_on_new", rolloutId: "ro_a" }, "ro_a"), true);
    assert.equal(blocksReoffer({ reason: "checkin_failed_on_new", rolloutId: null }, null), true);
    assert.equal(blocksReoffer({ reason: "checkin_failed_on_new", rolloutId: "ro_a" }, "ro_b"), false);
    assert.equal(
      blocksReoffer({ reason: "checkin_unreachable_max_retries", rolloutId: "ro_a" }, null),
      false,
    );
  });

  it("re-offers a build after a network-only rollback only in a new rollout, never after a local failure", async () => {
    const env = await setupEnv();
    try {
      const box = makeDeviceKey(41);
      let iat = env.nowMs();
      const checkin = async (overrides: Record<string, unknown> = {}) => {
        iat += 1000;
        const res = await handleCheckin(
          makeJoseReq(
            PATH_CHECKIN,
            await signRequestJws({
              seed: box.seed,
              publicKey: box.pubRaw,
              path: PATH_CHECKIN,
              iatMs: iat,
              payload: sampleCheckinPayload({ build: 10, ...overrides }),
            }),
          ),
          env.deps,
        );
        assert.equal(res.status, 200);
        return ((await res.json()) as {
          directive: { action: string; attempt_id?: string; release?: { build: number } };
        }).directive;
      };
      const rollBack = (attemptId: string, reason: string) =>
        checkin({
          attempt_event: {
            attempt_id: attemptId,
            state: "rolled_back",
            timestamp_ms: iat,
            build: 11,
            reason,
          },
        });
      const startRollout = (id: string, abortId?: string) =>
        env.asAdmin(async () => {
          if (abortId) {
            await env.db.update(rollouts).set({ status: "aborted" }).where(eq(rollouts.id, abortId));
          }
          await env.db.insert(rollouts).values({
            id,
            channel: "stable",
            releaseBuild: 11,
            stages: [{ pct: 100 }],
            status: "active",
          });
        });

      await env.asAdmin(async () => {
        await env.db.insert(releases).values([sampleRelease(10), sampleRelease(11)]);
        await env.db.update(channels).set({ currentBuild: 10 }).where(eq(channels.name, "stable"));
        await env.db.insert(devices).values({
          id: box.deviceId,
          publicKey: box.publicKeyB64,
          status: "active",
          channel: "stable",
        });
      });
      await startRollout("ro_net1");

      const first = await checkin();
      assert.equal(first.release?.build, 11);

      // Network-only rollback: no re-offer within the same rollout (no trial loop).
      assert.equal((await rollBack(first.attempt_id!, "checkin_failed_on_new")).action, "none");
      assert.equal((await checkin()).action, "none");

      // A new rollout of the same build retries the box.
      await startRollout("ro_net2", "ro_net1");
      const retry = await checkin();
      assert.equal(retry.action, "update");
      assert.equal(retry.release?.build, 11);
      assert.notEqual(retry.attempt_id, first.attempt_id);

      // A local failure blocks the build permanently, even in yet another rollout.
      assert.equal((await rollBack(retry.attempt_id!, "local_check_failed")).action, "none");
      await startRollout("ro_net3", "ro_net2");
      assert.equal((await checkin()).action, "none");
    } finally {
      await env.client.close();
    }
  });

  it("handles pct stages, halted/paused downgrade guards, allow_downgrade rollouts, and release eligibility filters", async () => {
    const env = await setupEnv();
    try {
      const box1 = makeDeviceKey(31);
      const box2 = makeDeviceKey(32);
      const now = env.nowMs();

      await env.asAdmin(async () => {
        await env.db.insert(releases).values([
          sampleRelease(10),
          sampleRelease(11),
          sampleRelease(12, { status: "bad" }),
          sampleRelease(13, { signerExpiresAt: new Date(now + 60 * 60 * 1000) }), // <24h
          sampleRelease(14, { board: "pi5" }),
        ]);
        await env.db
          .update(channels)
          .set({ currentBuild: 10 })
          .where(eq(channels.name, "stable"));
        await env.db.insert(devices).values([
          { id: box1.deviceId, publicKey: box1.publicKeyB64, status: "active", channel: "stable" },
          { id: box2.deviceId, publicKey: box2.publicKeyB64, status: "active", channel: "stable" },
        ]);
        // Active 50% stage over 2 boxes must pick exactly 1 box deterministically.
        await env.db.insert(rollouts).values({
          id: "ro_pct",
          channel: "stable",
          releaseBuild: 11,
          stages: [{ pct: 50 }, { pct: 100 }],
          currentStage: 0,
          status: "active",
        });
      });

      const r1 = (await (
        await handleCheckin(
          makeJoseReq(
            PATH_CHECKIN,
            await signRequestJws({
              seed: box1.seed,
              publicKey: box1.pubRaw,
              path: PATH_CHECKIN,
              iatMs: now,
              payload: sampleCheckinPayload({ build: 10 }),
            }),
          ),
          env.deps,
        )
      ).json()) as { directive: { action: string } };
      const r2 = (await (
        await handleCheckin(
          makeJoseReq(
            PATH_CHECKIN,
            await signRequestJws({
              seed: box2.seed,
              publicKey: box2.pubRaw,
              path: PATH_CHECKIN,
              iatMs: now,
              payload: sampleCheckinPayload({ build: 10 }),
            }),
          ),
          env.deps,
        )
      ).json()) as { directive: { action: string } };
      assert.deepEqual([r1.directive.action, r2.directive.action].sort(), ["none", "update"]);

      // Halting the rollout must NOT downgrade a box already on build 11 back to channel build 10.
      await env.asAdmin(async () => {
        await env.db
          .update(rollouts)
          .set({ status: "halted", haltReason: "test" })
          .where(eq(rollouts.id, "ro_pct"));
      });
      const haltedRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box1.seed,
            publicKey: box1.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 1000,
            payload: sampleCheckinPayload({ build: 11 }),
          }),
        ),
        env.deps,
      );
      assert.equal(
        ((await haltedRes.json()) as { directive: { action: string } }).directive.action,
        "none",
      );

      // Explicit allow_downgrade rollout offers action: "rollback" (when above floor).
      await env.asAdmin(async () => {
        await env.db
          .update(rollouts)
          .set({ status: "aborted" })
          .where(eq(rollouts.id, "ro_pct"));
        await env.db.insert(rollouts).values({
          id: "ro_rb",
          channel: "stable",
          releaseBuild: 10,
          allowDowngrade: true,
          stages: [{ pct: 100 }],
          currentStage: 0,
          status: "active",
        });
      });
      const rbRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box1.seed,
            publicKey: box1.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 2000,
            payload: sampleCheckinPayload({ build: 11, committed_floor: 10 }),
          }),
        ),
        env.deps,
      );
      assert.equal(
        ((await rbRes.json()) as { directive: { action: string } }).directive.action,
        "rollback",
      );

      // Floor > target build (11 > 10) blocks rollback.
      const flooredRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box1.seed,
            publicKey: box1.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 3000,
            payload: sampleCheckinPayload({ build: 11, committed_floor: 11 }),
          }),
        ),
        env.deps,
      );
      assert.equal(
        ((await flooredRes.json()) as { directive: { action: string } }).directive.action,
        "none",
      );

      // Bad release (12), expiring signer (13), and wrong board (14) are all skipped.
      for (const [idx, pinnedBuild] of [12, 13, 14].entries()) {
        await env.asAdmin(async () => {
          await env.db
            .update(devices)
            .set({ pinnedBuild })
            .where(eq(devices.id, box2.deviceId));
        });
        const res = await handleCheckin(
          makeJoseReq(
            PATH_CHECKIN,
            await signRequestJws({
              seed: box2.seed,
              publicKey: box2.pubRaw,
              path: PATH_CHECKIN,
              iatMs: now + 4000 + idx * 1000,
              payload: sampleCheckinPayload({ build: 10 }),
            }),
          ),
          env.deps,
        );
        assert.equal(
          ((await res.json()) as { directive: { action: string } }).directive.action,
          "none",
          `expected release ${pinnedBuild} to be skipped`,
        );
      }
    } finally {
      await env.client.close();
    }
  });

  it("does not offer a pruned release even when current or pinned", async () => {
    const env = await setupEnv();
    try {
      const box = makeDeviceKey(31);
      const now = env.nowMs();

      await env.asAdmin(async () => {
        await env.db.insert(releases).values([
          sampleRelease(10),
          sampleRelease(11, { bundlePrunedAt: new Date("2026-12-01T00:00:00Z") }),
        ]);
        await env.db
          .update(channels)
          .set({ currentBuild: 11 })
          .where(eq(channels.name, "canary"));
        await env.db.insert(devices).values({
          id: box.deviceId,
          publicKey: box.publicKeyB64,
          status: "active",
          channel: "canary",
        });
      });

      // Pruned release as channel currentBuild -> action: "none".
      const currentRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box.seed,
            publicKey: box.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now,
            payload: sampleCheckinPayload({ build: 10 }),
          }),
        ),
        env.deps,
      );
      assert.equal(currentRes.status, 200);
      assert.equal(
        ((await currentRes.json()) as { directive: { action: string } }).directive.action,
        "none",
      );

      // Pruned release as device pinnedBuild -> action: "none".
      await env.asAdmin(async () => {
        await env.db
          .update(devices)
          .set({ pinnedBuild: 11 })
          .where(eq(devices.id, box.deviceId));
      });
      const pinnedRes = await handleCheckin(
        makeJoseReq(
          PATH_CHECKIN,
          await signRequestJws({
            seed: box.seed,
            publicKey: box.pubRaw,
            path: PATH_CHECKIN,
            iatMs: now + 1000,
            payload: sampleCheckinPayload({ build: 10 }),
          }),
        ),
        env.deps,
      );
      assert.equal(pinnedRes.status, 200);
      assert.equal(
        ((await pinnedRes.json()) as { directive: { action: string } }).directive.action,
        "none",
      );
    } finally {
      await env.client.close();
    }
  });

  it("ranks percentage stages deterministically with ceil(N * pct / 100)", () => {
    const ids = ["a", "b", "c", "d"];
    const selected10 = ids.filter((id) => isDeviceInRolloutStage(id, "ro_x", { pct: 10 }, ids));
    assert.equal(selected10.length, 1);

    const selected50 = ids.filter((id) => isDeviceInRolloutStage(id, "ro_x", { pct: 50 }, ids));
    assert.equal(selected50.length, 2);
    assert.ok(selected50.includes(selected10[0]!));
  });
});
