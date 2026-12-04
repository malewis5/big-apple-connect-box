import assert from "node:assert/strict";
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
  rollouts,
  schema,
  seedDefaultChannels,
  type ReleaseStatus,
} from "@bac/fleet-db";
import {
  createResendEmailSender,
  evaluateAlerts,
  LOW_DISK_THRESHOLD_BYTES,
  NO_BUILD_THRESHOLD_MS,
  OFFLINE_THRESHOLD_MS,
  SIGNER_EXPIRY_WINDOW_MS,
  type AlertEmail,
} from "../src/lib/p1/alerts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BASE_NOW_MS = Date.parse("2026-06-15T12:00:00Z");

async function setupDb() {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: resolveDrizzleMigrationsDir() });
  await seedDefaultChannels(db);
  return { client, db };
}

function makeReleaseRow(params: {
  build: number;
  status?: ReleaseStatus;
  createdAt?: Date;
  signerExpiresAt?: Date;
}) {
  return {
    build: params.build,
    board: "pi4",
    version: `v0.1.${params.build}+b${params.build}`,
    commitSha: "1234567890abcdef1234567890abcdef12345678",
    bundlePath: `bundles/pi4/${params.build}.rugixb`,
    imagePath: `images/pi4/${params.build}.img.xz`,
    sizeBytes: 400_000_000,
    bundleFileSha256: "a".repeat(64),
    bundleHeaderHash: "b".repeat(64),
    signerSubject: `CN=Signer-${params.build}`,
    signerExpiresAt: params.signerExpiresAt ?? new Date(BASE_NOW_MS + 180 * DAY_MS),
    floor: 0,
    status: params.status ?? "built",
    createdAt: params.createdAt ?? new Date(BASE_NOW_MS - 2 * DAY_MS),
  };
}

describe("apps/fleet P1 alerts", () => {
  it("evaluates active device offline, low disk, and under-voltage conditions", async () => {
    const { client, db } = await setupDb();
    try {
      await db.insert(devices).values([
        // Active, offline via lastSeenAt > 24h
        {
          id: "dev_offline_seen",
          publicKey: "pk_1",
          label: "BX-001",
          status: "active",
          channel: "stable",
          lastSeenAt: new Date(BASE_NOW_MS - OFFLINE_THRESHOLD_MS - 1000),
          createdAt: new Date(BASE_NOW_MS - 10 * DAY_MS),
          health: { data_free_bytes: LOW_DISK_THRESHOLD_BYTES, throttled_flags: 0 },
        },
        // Active, never seen, createdAt > 24h
        {
          id: "dev_offline_created",
          publicKey: "pk_2",
          label: "BX-002",
          status: "active",
          channel: "canary",
          lastSeenAt: null,
          createdAt: new Date(BASE_NOW_MS - OFFLINE_THRESHOLD_MS - 60_000),
          health: null,
        },
        // Active, healthy online, low disk + bit 0 under-voltage
        {
          id: "dev_disk_uv0",
          publicKey: "pk_3",
          label: "BX-003",
          status: "active",
          channel: "stable",
          lastSeenAt: new Date(BASE_NOW_MS - HOUR_MS),
          createdAt: new Date(BASE_NOW_MS - 5 * DAY_MS),
          health: { data_free_bytes: LOW_DISK_THRESHOLD_BYTES - 1, throttled_flags: 0x1 },
        },
        // Active, healthy online, bit 16 historical under-voltage
        {
          id: "dev_uv16",
          publicKey: "pk_4",
          status: "active",
          channel: "stable",
          lastSeenAt: new Date(BASE_NOW_MS - HOUR_MS),
          createdAt: new Date(BASE_NOW_MS - 5 * DAY_MS),
          health: { data_free_bytes: 2 * 1024 * 1024 * 1024, throttled_flags: 0x10000 },
        },
        // Active, healthy online, non-under-voltage throttled flag (0x2) -> should NOT alert
        {
          id: "dev_healthy",
          publicKey: "pk_5",
          status: "active",
          channel: "stable",
          lastSeenAt: new Date(BASE_NOW_MS - OFFLINE_THRESHOLD_MS),
          createdAt: new Date(BASE_NOW_MS - 5 * DAY_MS),
          health: { data_free_bytes: LOW_DISK_THRESHOLD_BYTES, throttled_flags: 0x2 },
        },
        // Pending and retired devices should be ignored even when offline/low-disk/under-voltage
        {
          id: "dev_pending",
          publicKey: "pk_6",
          status: "pending",
          channel: "canary",
          lastSeenAt: null,
          createdAt: new Date(BASE_NOW_MS - 10 * DAY_MS),
          health: { data_free_bytes: 100, throttled_flags: 0x10001 },
        },
        {
          id: "dev_retired",
          publicKey: "pk_7",
          status: "retired",
          channel: "stable",
          lastSeenAt: new Date(BASE_NOW_MS - 10 * DAY_MS),
          createdAt: new Date(BASE_NOW_MS - 10 * DAY_MS),
          health: { data_free_bytes: 100, throttled_flags: 0x10001 },
        },
      ]);

      const sent: AlertEmail[] = [];
      const res = await evaluateAlerts(db, {
        nowMs: BASE_NOW_MS,
        sendEmail: async (email) => {
          sent.push(email);
        },
      });

      const expectedKeys = [
        "device_low_disk:dev_disk_uv0",
        "device_offline:dev_offline_created",
        "device_offline:dev_offline_seen",
        "device_under_voltage:dev_disk_uv0",
        "device_under_voltage:dev_uv16",
      ];
      assert.deepEqual(res.triggered, expectedKeys);
      assert.deepEqual(res.active, expectedKeys);
      assert.deepEqual(res.recovered, []);
      assert.deepEqual(res.failed, []);
      assert.equal(sent.length, expectedKeys.length);
    } finally {
      await client.close();
    }
  });

  it("evaluates halted rollouts, signer expiry (latest + current stable + last 3 good), and no-new-build > 14d", async () => {
    const { client, db } = await setupDb();
    try {
      // Zero releases -> no_recent_build must NOT trigger.
      const emptySent: AlertEmail[] = [];
      const emptyRes = await evaluateAlerts(db, {
        nowMs: BASE_NOW_MS,
        sendEmail: async (email) => {
          emptySent.push(email);
        },
      });
      assert.deepEqual(emptyRes.active, []);
      assert.equal(emptySent.length, 0);

      const oldCreatedAt = new Date(BASE_NOW_MS - NO_BUILD_THRESHOLD_MS - HOUR_MS);
      const expiringSoon = new Date(BASE_NOW_MS + SIGNER_EXPIRY_WINDOW_MS - HOUR_MS);
      const farExpiry = new Date(BASE_NOW_MS + SIGNER_EXPIRY_WINDOW_MS + 10 * DAY_MS);

      await db.insert(releases).values([
        // Build 1: current stable channel build, expiring soon -> MUST alert
        makeReleaseRow({
          build: 1,
          status: "good",
          createdAt: new Date(oldCreatedAt.getTime() - 10 * DAY_MS),
          signerExpiresAt: expiringSoon,
        }),
        // Build 2: older good release (4th most recent good, not current stable, not latest) -> MUST NOT alert
        makeReleaseRow({
          build: 2,
          status: "good",
          createdAt: new Date(oldCreatedAt.getTime() - 9 * DAY_MS),
          signerExpiresAt: expiringSoon,
        }),
        // Build 3: 3rd most recent good, expiring soon -> MUST alert
        makeReleaseRow({
          build: 3,
          status: "good",
          createdAt: new Date(oldCreatedAt.getTime() - 8 * DAY_MS),
          signerExpiresAt: expiringSoon,
        }),
        // Build 4: 2nd most recent good, far expiry -> MUST NOT alert
        makeReleaseRow({
          build: 4,
          status: "good",
          createdAt: new Date(oldCreatedAt.getTime() - 7 * DAY_MS),
          signerExpiresAt: farExpiry,
        }),
        // Build 5: 1st most recent good, far expiry -> MUST NOT alert
        makeReleaseRow({
          build: 5,
          status: "good",
          createdAt: new Date(oldCreatedAt.getTime() - 6 * DAY_MS),
          signerExpiresAt: farExpiry,
        }),
        // Build 6: latest release (status='built'), expiring soon -> MUST alert
        makeReleaseRow({
          build: 6,
          status: "built",
          createdAt: oldCreatedAt,
          signerExpiresAt: expiringSoon,
        }),
      ]);

      await db
        .update(channels)
        .set({ currentBuild: 1 })
        .where(eq(channels.name, "stable"));

      await db.insert(rollouts).values([
        {
          id: "ro_halted",
          channel: "stable",
          releaseBuild: 5,
          stages: [{ pct: 10 }, { pct: 100 }],
          status: "halted",
          haltReason: "rollback_threshold_exceeded",
        },
        {
          id: "ro_active",
          channel: "canary",
          releaseBuild: 6,
          stages: [{ pct: 100 }],
          status: "active",
        },
      ]);

      const sent: AlertEmail[] = [];
      const res = await evaluateAlerts(db, {
        nowMs: BASE_NOW_MS,
        sendEmail: async (email) => {
          sent.push(email);
        },
      });

      const expected = [
        "no_recent_build",
        "rollout_halted:ro_halted",
        "signer_expiring:1",
        "signer_expiring:3",
        "signer_expiring:6",
      ];
      assert.deepEqual(res.triggered, expected);
      assert.deepEqual(res.active, expected);
      assert.equal(sent.length, expected.length);
    } finally {
      await client.close();
    }
  });

  it("deduplicates repeated runs and sends one recovery email when conditions clear", async () => {
    const { client, db } = await setupDb();
    try {
      await db.insert(devices).values({
        id: "dev_flaky",
        publicKey: "pk_flaky",
        label: "BX-010",
        status: "active",
        channel: "stable",
        lastSeenAt: new Date(BASE_NOW_MS - 30 * HOUR_MS),
        createdAt: new Date(BASE_NOW_MS - 10 * DAY_MS),
      });

      const sent: AlertEmail[] = [];
      const sendEmail = async (email: AlertEmail) => {
        sent.push(email);
      };

      // Run 1: false -> true sends 1 alert email.
      const run1 = await evaluateAlerts(db, { nowMs: BASE_NOW_MS, sendEmail });
      assert.deepEqual(run1.triggered, ["device_offline:dev_flaky"]);
      assert.equal(sent.length, 1);

      const [state1] = await db
        .select()
        .from(alertState)
        .where(eq(alertState.key, "device_offline:dev_flaky"));
      assert.equal(state1?.active, true);
      assert.equal(state1?.lastNotifiedAt?.getTime(), BASE_NOW_MS);

      // Run 2 (15 min later): steady active -> 0 emails, lastNotifiedAt unchanged.
      const run2Now = BASE_NOW_MS + 15 * 60 * 1000;
      const run2 = await evaluateAlerts(db, { nowMs: run2Now, sendEmail });
      assert.deepEqual(run2.triggered, []);
      assert.deepEqual(run2.recovered, []);
      assert.deepEqual(run2.active, ["device_offline:dev_flaky"]);
      assert.equal(sent.length, 1);

      const [state2] = await db
        .select()
        .from(alertState)
        .where(eq(alertState.key, "device_offline:dev_flaky"));
      assert.equal(state2?.lastNotifiedAt?.getTime(), BASE_NOW_MS);

      // Device checks in -> condition clears.
      const run3Now = BASE_NOW_MS + 30 * 60 * 1000;
      await db
        .update(devices)
        .set({ lastSeenAt: new Date(run3Now - 60_000) })
        .where(eq(devices.id, "dev_flaky"));

      // Run 3: true -> false sends 1 recovery email.
      const run3 = await evaluateAlerts(db, { nowMs: run3Now, sendEmail });
      assert.deepEqual(run3.triggered, []);
      assert.deepEqual(run3.recovered, ["device_offline:dev_flaky"]);
      assert.deepEqual(run3.active, []);
      assert.equal(sent.length, 2);
      assert.match(sent[1]!.subject, /Resolved/i);

      const [state3] = await db
        .select()
        .from(alertState)
        .where(eq(alertState.key, "device_offline:dev_flaky"));
      assert.equal(state3?.active, false);
      assert.equal(state3?.lastNotifiedAt?.getTime(), run3Now);

      // Run 4: steady inactive -> 0 emails.
      const run4Now = BASE_NOW_MS + 45 * 60 * 1000;
      const run4 = await evaluateAlerts(db, { nowMs: run4Now, sendEmail });
      assert.deepEqual(run4.triggered, []);
      assert.deepEqual(run4.recovered, []);
      assert.equal(sent.length, 2);

      // Run 5 (25h later): device goes offline again -> false -> true re-triggers.
      const run5Now = run3Now + 25 * HOUR_MS;
      const run5 = await evaluateAlerts(db, { nowMs: run5Now, sendEmail });
      assert.deepEqual(run5.triggered, ["device_offline:dev_flaky"]);
      assert.equal(sent.length, 3);
    } finally {
      await client.close();
    }
  });

  it("retries trigger and recovery on next run when sendEmail throws", async () => {
    const { client, db } = await setupDb();
    try {
      await db.insert(devices).values({
        id: "dev_retry",
        publicKey: "pk_retry",
        status: "active",
        channel: "stable",
        lastSeenAt: new Date(BASE_NOW_MS - 30 * HOUR_MS),
        createdAt: new Date(BASE_NOW_MS - 10 * DAY_MS),
      });

      let shouldFail = true;
      const sent: AlertEmail[] = [];
      const flakySender = async (email: AlertEmail) => {
        if (shouldFail) throw new Error("Resend 503");
        sent.push(email);
      };

      // Trigger fails -> alert_state must NOT be flipped to active.
      const failTrigger = await evaluateAlerts(db, {
        nowMs: BASE_NOW_MS,
        sendEmail: flakySender,
      });
      assert.deepEqual(failTrigger.triggered, []);
      assert.equal(failTrigger.failed.length, 1);
      assert.equal(failTrigger.failed[0]?.key, "device_offline:dev_retry");
      assert.equal(failTrigger.failed[0]?.transition, "trigger");
      assert.equal(sent.length, 0);

      const rowsAfterFail = await db.select().from(alertState);
      assert.equal(rowsAfterFail.length, 0);

      // Next run succeeds -> alert_state flips to active=true.
      shouldFail = false;
      const retryTrigger = await evaluateAlerts(db, {
        nowMs: BASE_NOW_MS + 15 * 60 * 1000,
        sendEmail: flakySender,
      });
      assert.deepEqual(retryTrigger.triggered, ["device_offline:dev_retry"]);
      assert.deepEqual(retryTrigger.failed, []);
      assert.equal(sent.length, 1);

      const [activeRow] = await db
        .select()
        .from(alertState)
        .where(eq(alertState.key, "device_offline:dev_retry"));
      assert.equal(activeRow?.active, true);

      // Clear condition, but fail recovery email -> alert_state must remain active=true.
      const recoveryNow = BASE_NOW_MS + 30 * 60 * 1000;
      await db
        .update(devices)
        .set({ lastSeenAt: new Date(recoveryNow - 1000) })
        .where(eq(devices.id, "dev_retry"));

      shouldFail = true;
      const failRecover = await evaluateAlerts(db, {
        nowMs: recoveryNow,
        sendEmail: flakySender,
      });
      assert.deepEqual(failRecover.recovered, []);
      assert.equal(failRecover.failed.length, 1);
      assert.equal(failRecover.failed[0]?.transition, "recover");

      const [stillActiveRow] = await db
        .select()
        .from(alertState)
        .where(eq(alertState.key, "device_offline:dev_retry"));
      assert.equal(stillActiveRow?.active, true);

      // Next run succeeds -> recovery email sent and active flips to false.
      shouldFail = false;
      const retryRecover = await evaluateAlerts(db, {
        nowMs: recoveryNow + 15 * 60 * 1000,
        sendEmail: flakySender,
      });
      assert.deepEqual(retryRecover.recovered, ["device_offline:dev_retry"]);
      assert.deepEqual(retryRecover.failed, []);
      assert.equal(sent.length, 2);

      const [recoveredRow] = await db
        .select()
        .from(alertState)
        .where(eq(alertState.key, "device_offline:dev_retry"));
      assert.equal(recoveredRow?.active, false);
    } finally {
      await client.close();
    }
  });

  it("createResendEmailSender posts to Resend API and surfaces HTTP errors", async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const okFetch: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(JSON.stringify({ id: "re_123" }), { status: 200 });
    };

    const sender = createResendEmailSender({
      apiKey: "re_test_key",
      from: "alerts@bigappleconnect.com",
      to: "ops@bigappleconnect.com",
      fetchImpl: okFetch,
    });

    await sender({ subject: "Test alert", text: "Body text" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, "https://api.resend.com/emails");
    assert.equal(requests[0]?.init?.method, "POST");
    const headers = requests[0]?.init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer re_test_key");
    assert.equal(headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
      from: "alerts@bigappleconnect.com",
      to: ["ops@bigappleconnect.com"],
      subject: "Test alert",
      text: "Body text",
    });

    const errorSender = createResendEmailSender({
      apiKey: "re_test_key",
      from: "alerts@bigappleconnect.com",
      to: ["ops@bigappleconnect.com"],
      fetchImpl: async () => new Response("rate limited", { status: 429 }),
    });
    await assert.rejects(
      errorSender({ subject: "Fail", text: "Body" }),
      /Resend API error \(429\): rate limited/,
    );

    assert.throws(() =>
      createResendEmailSender({ apiKey: "", from: "a@b.com", to: "c@d.com" }),
    );
  });

  it("alerts on signer expiry for a retained previous stable build that remains `built`", async () => {
    const { client, db } = await setupDb();
    try {
      const nowMs = Date.parse("2026-12-04T12:00:00Z");
      const dayMs = 24 * 60 * 60 * 1000;
      const farFuture = new Date(nowMs + 365 * dayMs);
      const soonExpiry = new Date(nowMs + 20 * dayMs);

      await db.insert(releases).values([
        {
          build: 10,
          board: "box-pi4",
          version: "v0.1.0+b10",
          commitSha: "a".repeat(40),
          bundlePath: "bundles/box-pi4/10.rugixb",
          imagePath: "images/box-pi4/10.img.xz",
          sizeBytes: 1000,
          bundleFileSha256: "b".repeat(64),
          bundleHeaderHash: "c".repeat(64),
          signerSubject: "CN=Old Signer",
          signerExpiresAt: soonExpiry,
          floor: 0,
          status: "built",
          createdAt: new Date(nowMs - 5 * dayMs),
        },
        {
          build: 11,
          board: "box-pi4",
          version: "v0.1.0+b11",
          commitSha: "d".repeat(40),
          bundlePath: "bundles/box-pi4/11.rugixb",
          imagePath: "images/box-pi4/11.img.xz",
          sizeBytes: 1000,
          bundleFileSha256: "e".repeat(64),
          bundleHeaderHash: "f".repeat(64),
          signerSubject: "CN=New Signer",
          signerExpiresAt: farFuture,
          floor: 0,
          status: "built",
          createdAt: new Date(nowMs - dayMs),
        },
      ]);

      // Build 10 completed a stable rollout, then build 11 became current stable; both stay `built`.
      await db.insert(rollouts).values([
        {
          id: "ro_stable_10",
          channel: "stable",
          releaseBuild: 10,
          stages: [{ pct: 100 }],
          status: "completed",
        },
        {
          id: "ro_stable_11",
          channel: "stable",
          releaseBuild: 11,
          stages: [{ pct: 100 }],
          status: "completed",
        },
      ]);
      await db.update(channels).set({ currentBuild: 11 }).where(eq(channels.name, "stable"));

      const sent: AlertEmail[] = [];
      const res = await evaluateAlerts(db, {
        nowMs,
        sendEmail: async (email) => {
          sent.push(email);
        },
      });

      assert.deepEqual(res.triggered, ["signer_expiring:10"]);
      assert.equal(sent.length, 1);
    } finally {
      await client.close();
    }
  });
});
