import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import {
  ALL_DOMAIN_TABLES,
  ATTEMPT_STATES,
  DEFAULT_ADMIN_ROLE,
  DEFAULT_CHECKIN_ROLE,
  MIGRATIONS_TABLE,
  alerts,
  applyRoleSetup,
  approvePendingEnrollmentAtomically,
  assertValidPgIdentifier,
  auditLog,
  channels,
  checkins,
  createPgliteDb,
  createPgliteExecutor,
  deviceEvents,
  deviceRuntime,
  devices,
  enrollDeviceAtomically,
  enrollmentWindows,
  pendingEnrollments,
  recordCheckinRuntimeAtomically,
  registerReleaseIdempotent,
  rejectPendingEnrollmentAtomically,
  releases,
  renderRoleSetupSql,
  resignRelease,
  rollouts,
  runMigrations,
  splitSqlStatements,
  updateAttempts,
  type SqlExecutor,
} from "../src/index.js";

const COMMIT_SHA_1 = "a".repeat(40);
const COMMIT_SHA_2 = "b".repeat(40);
const FILE_SHA_1 = "1".repeat(64);
const FILE_SHA_2 = "2".repeat(64);
const HEADER_HASH_1 = "sha256:header-hash-build-142";
const HEADER_HASH_2 = "sha256:header-hash-build-143";

function getPgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const err = error as { code?: unknown; cause?: unknown };
  if (typeof err.code === "string") {
    return err.code;
  }
  return getPgErrorCode(err.cause);
}

async function assertPgError(
  fn: () => Promise<unknown>,
  expectedCode: string,
  label: string,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    const code = getPgErrorCode(error);
    assert.equal(
      code,
      expectedCode,
      `${label}: expected PG error code ${expectedCode}, got ${String(code)} (${String(error)})`,
    );
    return;
  }
  assert.fail(`${label}: expected PG error ${expectedCode}, but query succeeded`);
}

async function setupMigratedDb() {
  const pglite = new PGlite();
  const executor = createPgliteExecutor(pglite);
  const result = await runMigrations(executor);
  const db = createPgliteDb(pglite);
  return { pglite, executor, db, result };
}

async function seedRelease(
  db: ReturnType<typeof createPgliteDb>,
  overrides: Partial<typeof releases.$inferInsert> = {},
) {
  const build = overrides.build ?? 142;
  const row: typeof releases.$inferInsert = {
    id: overrides.id ?? `rel_pi4_${build}`,
    board: overrides.board ?? "pi4",
    build,
    version: overrides.version ?? `v0.1.0+b${build}`,
    commitSha: overrides.commitSha ?? COMMIT_SHA_1,
    bundlePath: overrides.bundlePath ?? `bundles/pi4/${build}-aaaaaaaa.rugixb`,
    imagePath: overrides.imagePath ?? `images/pi4/${build}-aaaaaaaa.img.xz`,
    bundleSizeBytes: overrides.bundleSizeBytes ?? 412_000_000,
    imageSizeBytes: overrides.imageSizeBytes ?? 520_000_000,
    bundleFileSha256: overrides.bundleFileSha256 ?? FILE_SHA_1,
    bundleHeaderHash: overrides.bundleHeaderHash ?? HEADER_HASH_1,
    signer: overrides.signer ?? "bac-prod-signer-2026",
    signerExpiresAt:
      overrides.signerExpiresAt ?? new Date("2029-12-01T00:00:00.000Z"),
    attestationUrl:
      overrides.attestationUrl ??
      "https://github.com/malewis5/big-apple-connect-box/attestations/1",
    floor: overrides.floor ?? 100,
    status: overrides.status ?? "built",
    ...overrides,
  };
  const [inserted] = await db.insert(releases).values(row).returning();
  assert.ok(inserted);
  return inserted;
}

async function seedDevice(
  db: ReturnType<typeof createPgliteDb>,
  overrides: Partial<typeof devices.$inferInsert> = {},
) {
  const id = overrides.id ?? "dev_001";
  const row: typeof devices.$inferInsert = {
    id,
    publicKey: overrides.publicKey ?? `ed25519:pub:${id}`,
    board: overrides.board ?? "pi4",
    label: overrides.label ?? `BX-${id}`,
    status: overrides.status ?? "active",
    channel: overrides.channel ?? "stable",
    approvedBy: overrides.approvedBy ?? "usr_admin_1",
    ...overrides,
  };
  const [inserted] = await db.insert(devices).values(row).returning();
  assert.ok(inserted);
  return inserted;
}

describe("migrations", () => {
  it("applies cleanly, creates all 12 tables, seeds channels, and is idempotent", async () => {
    const { pglite, executor, db, result } = await setupMigratedDb();
    try {
      assert.deepEqual(result.applied, ["0001_initial_schema.sql"]);
      assert.deepEqual(result.skipped, []);

      const tables = await pglite.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
      );
      const tableNames = tables.rows.map((r) => r.tablename);
      for (const expectedTable of ALL_DOMAIN_TABLES) {
        assert.ok(
          tableNames.includes(expectedTable),
          `Expected table ${expectedTable} to exist`,
        );
      }
      assert.ok(tableNames.includes(MIGRATIONS_TABLE));

      const seededChannels = await db.select().from(channels);
      assert.equal(seededChannels.length, 2);
      assert.deepEqual(
        seededChannels.map((c) => c.name).sort(),
        ["canary", "stable"],
      );
      for (const ch of seededChannels) {
        assert.equal(ch.rebootWindowStartUtc, "07:00");
        assert.equal(ch.rebootWindowEndUtc, "10:00");
      }

      // Second run is a clean no-op.
      const second = await runMigrations(executor);
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, ["0001_initial_schema.sql"]);
    } finally {
      await pglite.close();
    }
  });

  it("works statement-by-statement without exec() (Neon HTTP compatibility)", async () => {
    const pglite = new PGlite();
    const queryOnlyExecutor: SqlExecutor = {
      query: (sqlText, params) =>
        pglite.query(sqlText, params ? [...params] : undefined),
    };

    try {
      const migResult = await runMigrations(queryOnlyExecutor);
      assert.deepEqual(migResult.applied, ["0001_initial_schema.sql"]);

      await applyRoleSetup(queryOnlyExecutor);
      // Re-running role setup statement-by-statement is also idempotent.
      await applyRoleSetup(queryOnlyExecutor);

      const roles = await pglite.query<{ rolname: string }>(
        `SELECT rolname FROM pg_roles WHERE rolname IN ($1, $2) ORDER BY rolname`,
        [DEFAULT_CHECKIN_ROLE, DEFAULT_ADMIN_ROLE],
      );
      assert.deepEqual(
        roles.rows.map((r) => r.rolname),
        [DEFAULT_CHECKIN_ROLE, DEFAULT_ADMIN_ROLE],
      );
    } finally {
      await pglite.close();
    }
  });

  it("detects migration checksum tampering", async () => {
    const { pglite, executor } = await setupMigratedDb();
    try {
      await pglite.query(
        `UPDATE ${MIGRATIONS_TABLE} SET checksum = 'tampered' WHERE id = '0001_initial_schema.sql'`,
      );
      await assert.rejects(
        () => runMigrations(executor),
        /Migration checksum mismatch/,
      );
    } finally {
      await pglite.close();
    }
  });

  it("splitSqlStatements preserves dollar-quoted blocks and quoted semicolons", () => {
    const sqlText = `
      -- leading comment
      CREATE TABLE foo (a TEXT DEFAULT 'x;y');
      DO $tag$
      BEGIN
        PERFORM 1;
        PERFORM 2;
      END
      $tag$;
      /* block comment; with semicolon */
      SELECT 1;
    `;
    const statements = splitSqlStatements(sqlText);
    assert.equal(statements.length, 3);
    assert.match(statements[0]!, /DEFAULT 'x;y'/);
    assert.match(statements[1]!, /^DO \$tag\$/);
    assert.match(statements[2]!, /SELECT 1$/);
  });
});

describe("schema constraints and invariants", () => {
  it("enforces unique window_id, unique device_id, and FK on pending_enrollments", async () => {
    const { pglite, db } = await setupMigratedDb();
    try {
      const createdAt = new Date("2026-12-04T12:00:00.000Z");
      const expiresAt = new Date("2026-12-04T12:10:00.000Z");

      // Invalid window expiry <= created_at
      await assertPgError(
        () =>
          db.insert(enrollmentWindows).values({
            id: "ew_bad",
            openedBy: "usr_admin",
            createdAt,
            expiresAt: createdAt,
          }),
        "23514",
        "enrollment_windows expires_at <= created_at",
      );

      await db.insert(enrollmentWindows).values([
        { id: "ew_1", openedBy: "usr_admin", createdAt, expiresAt },
        { id: "ew_2", openedBy: "usr_admin", createdAt, expiresAt },
      ]);

      // Unknown window_id rejected by FK
      await assertPgError(
        () =>
          db.insert(pendingEnrollments).values({
            id: "pe_bad_fk",
            windowId: "ew_missing",
            deviceId: "dev_x",
            publicKey: "pub_x",
            board: "pi4",
            initialBuild: 100,
          }),
        "23503",
        "pending_enrollments FK window_id",
      );

      // Invalid initial_build <= 0 rejected by CHECK
      await assertPgError(
        () =>
          db.insert(pendingEnrollments).values({
            id: "pe_bad_build",
            windowId: "ew_1",
            deviceId: "dev_x",
            publicKey: "pub_x",
            board: "pi4",
            initialBuild: 0,
          }),
        "23514",
        "pending_enrollments initial_build <= 0",
      );

      await db.insert(pendingEnrollments).values({
        id: "pe_1",
        windowId: "ew_1",
        deviceId: "dev_1",
        publicKey: "pub_1",
        board: "pi4",
        initialBuild: 142,
      });

      // Second device cannot claim the same window_id
      await assertPgError(
        () =>
          db.insert(pendingEnrollments).values({
            id: "pe_2",
            windowId: "ew_1",
            deviceId: "dev_2",
            publicKey: "pub_2",
            board: "pi4",
            initialBuild: 142,
          }),
        "23505",
        "pending_enrollments unique window_id",
      );

      // Same device cannot enroll twice even in another window
      await assertPgError(
        () =>
          db.insert(pendingEnrollments).values({
            id: "pe_3",
            windowId: "ew_2",
            deviceId: "dev_1",
            publicKey: "pub_3",
            board: "pi4",
            initialBuild: 142,
          }),
        "23505",
        "pending_enrollments unique device_id",
      );
    } finally {
      await pglite.close();
    }
  });

  it("enforces releases (board, build) uniqueness, check constraints, idempotent registration, and re-sign header-hash match", async () => {
    const { pglite, db } = await setupMigratedDb();
    try {
      const first = await registerReleaseIdempotent(db, {
        id: "rel_pi4_142",
        board: "pi4",
        build: 142,
        version: "v0.1.0+b142",
        commitSha: COMMIT_SHA_1,
        bundlePath: "bundles/pi4/142-aaaa.rugixb",
        bundleSizeBytes: 400_000_000,
        bundleFileSha256: FILE_SHA_1,
        bundleHeaderHash: HEADER_HASH_1,
        signer: "signer-2026",
        signerExpiresAt: new Date("2029-12-01T00:00:00.000Z"),
        floor: 120,
      });
      assert.equal(first.created, true);

      // Idempotent re-registration returns existing release
      const duplicate = await registerReleaseIdempotent(db, {
        id: "rel_pi4_142_retry",
        board: "pi4",
        build: 142,
        version: "v0.1.0+b142",
        commitSha: COMMIT_SHA_1,
        bundlePath: "bundles/pi4/142-aaaa.rugixb",
        bundleSizeBytes: 400_000_000,
        bundleFileSha256: FILE_SHA_1,
        bundleHeaderHash: HEADER_HASH_1,
        signer: "signer-2026",
        signerExpiresAt: new Date("2029-12-01T00:00:00.000Z"),
        floor: 120,
      });
      assert.equal(duplicate.created, false);
      assert.equal(duplicate.release.id, "rel_pi4_142");

      // Direct duplicate (board, build) insert rejected
      await assertPgError(
        () => seedRelease(db, { id: "rel_dup", board: "pi4", build: 142 }),
        "23505",
        "releases unique (board, build)",
      );

      // Different board with same build is allowed
      await seedRelease(db, { id: "rel_pi5_142", board: "pi5", build: 142 });

      // Invalid status
      await assertPgError(
        () =>
          pglite.query(
            `UPDATE releases SET status = 'broken' WHERE id = 'rel_pi4_142'`,
          ),
        "23514",
        "releases invalid status",
      );

      // Floor > build rejected
      await assertPgError(
        () =>
          seedRelease(db, {
            id: "rel_bad_floor",
            build: 150,
            floor: 151,
          }),
        "23514",
        "releases floor > build",
      );

      // Bad bundle_file_sha256 rejected
      await assertPgError(
        () =>
          seedRelease(db, {
            id: "rel_bad_sha",
            build: 151,
            bundleFileSha256: "not-a-sha256",
          }),
        "23514",
        "releases invalid bundle_file_sha256",
      );

      // Re-sign fails if bundle_header_hash mismatches
      const badResign = await resignRelease(db, {
        board: "pi4",
        build: 142,
        expectedBundleHeaderHash: "sha256:wrong-header",
        bundlePath: "bundles/pi4/142-resigned.rugixb",
        bundleSizeBytes: 400_001_024,
        bundleFileSha256: FILE_SHA_2,
        signer: "signer-2028",
        signerExpiresAt: new Date("2031-12-01T00:00:00.000Z"),
      });
      assert.equal(badResign, null);

      // Re-sign succeeds when bundle_header_hash matches; commit_sha stays intact
      const goodResign = await resignRelease(db, {
        board: "pi4",
        build: 142,
        expectedBundleHeaderHash: HEADER_HASH_1,
        bundlePath: "bundles/pi4/142-resigned.rugixb",
        bundleSizeBytes: 400_001_024,
        bundleFileSha256: FILE_SHA_2,
        signer: "signer-2028",
        signerExpiresAt: new Date("2031-12-01T00:00:00.000Z"),
      });
      assert.ok(goodResign);
      assert.equal(goodResign.bundleFileSha256, FILE_SHA_2);
      assert.equal(goodResign.bundleHeaderHash, HEADER_HASH_1);
      assert.equal(goodResign.commitSha, COMMIT_SHA_1);
      assert.equal(goodResign.signer, "signer-2028");
    } finally {
      await pglite.close();
    }
  });

  it("enforces device, channel, rollout, update_attempts, runtime, events, checkins, and alerts constraints", async () => {
    const { pglite, db } = await setupMigratedDb();
    try {
      const rel142 = await seedRelease(db, { build: 142 });
      const rel143 = await seedRelease(db, {
        id: "rel_pi4_143",
        build: 143,
        commitSha: COMMIT_SHA_2,
        bundleFileSha256: FILE_SHA_2,
        bundleHeaderHash: HEADER_HASH_2,
      });

      // Invalid channel name & reboot window
      await assertPgError(
        () =>
          pglite.query(
            `INSERT INTO channels (name, reboot_window_start_utc, reboot_window_end_utc) VALUES ('beta', '07:00', '10:00')`,
          ),
        "23514",
        "channels invalid name",
      );
      await assertPgError(
        () =>
          pglite.query(
            `UPDATE channels SET reboot_window_start_utc = '25:00' WHERE name = 'stable'`,
          ),
        "23514",
        "channels invalid reboot_window_start_utc",
      );

      // Device pinning enforces composite FK (board, pinned_build) -> releases(board, build)
      await assertPgError(
        () => seedDevice(db, { id: "dev_bad_pin", pinnedBuild: 999 }),
        "23503",
        "devices composite FK pinned_build",
      );

      const dev1 = await seedDevice(db, { id: "dev_1", pinnedBuild: 142 });
      assert.equal(dev1.pinnedBuild, 142);

      // Invalid device status rejected
      await assertPgError(
        () =>
          pglite.query(
            `UPDATE devices SET status = 'suspended' WHERE id = 'dev_1'`,
          ),
        "23514",
        "devices invalid status",
      );

      // Rollout: at most one active rollout per channel
      const [ro1] = await db
        .insert(rollouts)
        .values({
          id: "ro_1",
          releaseId: rel142.id,
          channel: "stable",
          stages: [{ percentage: 100, soakMinutes: 60 }],
          status: "running",
          createdBy: "usr_admin",
        })
        .returning();
      assert.ok(ro1);

      await assertPgError(
        () =>
          db.insert(rollouts).values({
            id: "ro_2",
            releaseId: rel143.id,
            channel: "stable",
            stages: [{ percentage: 10, soakMinutes: 60 }],
            status: "paused",
            createdBy: "usr_admin",
          }),
        "23505",
        "rollouts one active per channel",
      );

      // Canary can run concurrently while stable has an active rollout
      await db.insert(rollouts).values({
        id: "ro_canary_1",
        releaseId: rel143.id,
        channel: "canary",
        stages: [{ percentage: 100, soakMinutes: 30 }],
        status: "running",
        createdBy: "system:ci",
      });

      // Completing ro_1 frees stable for a new rollout
      await db
        .update(rollouts)
        .set({ status: "completed", completedAt: new Date() })
        .where(eq(rollouts.id, "ro_1"));
      await db.insert(rollouts).values({
        id: "ro_3",
        releaseId: rel143.id,
        channel: "stable",
        stages: [{ percentage: 100, soakMinutes: 60 }],
        status: "running",
        createdBy: "usr_admin",
      });

      // Update attempts accept all 9 spec states and reject unknown ones
      for (const state of ATTEMPT_STATES) {
        await db.insert(updateAttempts).values({
          id: `at_${state}`,
          deviceId: dev1.id,
          releaseId: rel142.id,
          rolloutId: ro1.id,
          state,
        });
      }
      await assertPgError(
        () =>
          pglite.query(
            `INSERT INTO update_attempts (id, device_id, release_id, state) VALUES ('at_bad', 'dev_1', 'rel_pi4_142', 'unknown')`,
          ),
        "23514",
        "update_attempts invalid state",
      );

      // Atomic monotonic last_checkin_ts_ms and non-decreasing committed_floor
      const r1 = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev1.id,
        requestTsMs: 1_700_000_001_000,
        activeBuild: 142,
        activeSlot: "A",
        committedFloor: 120,
        healthSnapshot: { uptimeSeconds: 600, cpuTempMilliC: 48_500 },
      });
      assert.equal(r1.accepted, true);
      assert.equal(r1.runtime.lastCheckinTsMs, 1_700_000_001_000);

      // Equal timestamp (replay) rejected
      const rReplay = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev1.id,
        requestTsMs: 1_700_000_001_000,
        activeBuild: 142,
        committedFloor: 120,
      });
      assert.equal(rReplay.accepted, false);

      // Older timestamp rejected
      const rOlder = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev1.id,
        requestTsMs: 1_700_000_000_500,
        activeBuild: 142,
        committedFloor: 120,
      });
      assert.equal(rOlder.accepted, false);

      // Newer timestamp accepted, and committedFloor never regresses
      const rNewer = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev1.id,
        requestTsMs: 1_700_000_002_000,
        activeBuild: 143,
        activeSlot: "B",
        committedFloor: 100,
      });
      assert.equal(rNewer.accepted, true);
      assert.equal(rNewer.runtime.committedFloor, 120);
      assert.equal(rNewer.runtime.activeSlot, "B");

      const [storedRuntime] = await db
        .select()
        .from(deviceRuntime)
        .where(eq(deviceRuntime.deviceId, dev1.id));
      assert.ok(storedRuntime);
      assert.equal(storedRuntime.lastCheckinTsMs, 1_700_000_002_000);
      assert.equal(storedRuntime.committedFloor, 120);

      // device_events deduplicates non-null client_event_id per device, allows multiple NULLs
      await db.insert(deviceEvents).values([
        { deviceId: dev1.id, clientEventId: "ev_1", eventType: "staged" },
        { deviceId: dev1.id, clientEventId: null, eventType: "approved" },
        { deviceId: dev1.id, clientEventId: null, eventType: "channel_changed" },
      ]);
      await assertPgError(
        () =>
          db.insert(deviceEvents).values({
            deviceId: dev1.id,
            clientEventId: "ev_1",
            eventType: "staged",
          }),
        "23505",
        "device_events unique (device_id, client_event_id)",
      );

      // alerts deduplicate open alerts per (alert_type, dedupe_key)
      await db.insert(alerts).values({
        id: "al_1",
        alertType: "device_offline",
        dedupeKey: `device:${dev1.id}`,
        summary: "Box BX-dev_1 offline > 24h",
        deviceId: dev1.id,
      });
      await assertPgError(
        () =>
          db.insert(alerts).values({
            id: "al_2",
            alertType: "device_offline",
            dedupeKey: `device:${dev1.id}`,
            summary: "Duplicate open alert",
            deviceId: dev1.id,
          }),
        "23505",
        "alerts unique open (alert_type, dedupe_key)",
      );
      // Resolving al_1 allows opening a new alert later
      await db
        .update(alerts)
        .set({ status: "resolved", resolvedAt: new Date() })
        .where(eq(alerts.id, "al_1"));
      await db.insert(alerts).values({
        id: "al_3",
        alertType: "device_offline",
        dedupeKey: `device:${dev1.id}`,
        summary: "Box offline again",
        deviceId: dev1.id,
      });

      // audit_log stores before/after snapshots
      const [auditRow] = await db
        .insert(auditLog)
        .values({
          actorId: "usr_admin",
          action: "device.pin",
          targetType: "device",
          targetId: dev1.id,
          beforeState: { pinnedBuild: null },
          afterState: { pinnedBuild: 142 },
        })
        .returning();
      assert.ok(auditRow);
      assert.equal(auditRow.actorId, "usr_admin");
    } finally {
      await pglite.close();
    }
  });
});

describe("SQL roles and least-privilege table grants", () => {
  it("validates role and schema identifiers against injection", () => {
    assert.equal(assertValidPgIdentifier("bac_checkin", "role"), "bac_checkin");
    assert.throws(() =>
      renderRoleSetupSql({ checkinRole: "bac; DROP TABLE devices;--" }),
    );
    assert.throws(() =>
      renderRoleSetupSql({ adminRole: "bac_checkin", checkinRole: "bac_checkin" }),
    );
    assert.throws(() => renderRoleSetupSql({ checkinPassword: "" }));
  });

  it("supports provisionAdminRole: false with password-quoted checkin role (Neon owner workflow)", async () => {
    const { pglite, executor } = await setupMigratedDb();
    try {
      const sqlText = renderRoleSetupSql({
        provisionAdminRole: false,
        checkinRole: "bac_checkin_neon",
        checkinPassword: "p'ass\"word",
      });
      assert.doesNotMatch(sqlText, /bac_fleet_admin/);
      assert.match(sqlText, /PASSWORD 'p''ass"word'/);

      await applyRoleSetup(executor, {
        provisionAdminRole: false,
        checkinRole: "bac_checkin_neon",
        checkinPassword: "p'ass\"word",
      });

      const roles = await pglite.query<{ rolname: string }>(
        `SELECT rolname FROM pg_roles WHERE rolname IN ('bac_checkin_neon', 'bac_fleet_admin')`,
      );
      assert.deepEqual(
        roles.rows.map((r) => r.rolname),
        ["bac_checkin_neon"],
      );
    } finally {
      await pglite.close();
    }
  });

  it("handles closed, expired, and newly opened enrollment windows atomically", async () => {
    const { pglite, db } = await setupMigratedDb();
    try {
      const t0 = new Date("2026-12-04T12:00:00.000Z");
      const t5 = new Date("2026-12-04T12:05:00.000Z");
      const t15 = new Date("2026-12-04T12:15:00.000Z");

      // No window at all
      const rNone = await enrollDeviceAtomically(db, {
        id: "pe_a",
        deviceId: "dev_a",
        publicKey: "pub_a",
        board: "pi4",
        initialBuild: 142,
        now: t5,
      });
      assert.equal(rNone.status, "no_open_window");

      // Closed window is ignored
      await db.insert(enrollmentWindows).values({
        id: "ew_closed",
        openedBy: "usr_admin",
        createdAt: t0,
        expiresAt: new Date("2026-12-04T12:10:00.000Z"),
        closedAt: t0,
      });
      const rClosed = await enrollDeviceAtomically(db, {
        id: "pe_a",
        deviceId: "dev_a",
        publicKey: "pub_a",
        board: "pi4",
        initialBuild: 142,
        now: t5,
      });
      assert.equal(rClosed.status, "no_open_window");

      // Open window expired at t15
      await db.insert(enrollmentWindows).values({
        id: "ew_1",
        openedBy: "usr_admin",
        createdAt: t0,
        expiresAt: new Date("2026-12-04T12:10:00.000Z"),
      });
      const rExpired = await enrollDeviceAtomically(db, {
        id: "pe_a",
        deviceId: "dev_a",
        publicKey: "pub_a",
        board: "pi4",
        initialBuild: 142,
        now: t15,
      });
      assert.equal(rExpired.status, "no_open_window");

      // Claim ew_1 at t5, then open ew_2 so a second box can enroll while ew_1 hasn't expired yet
      const rClaim1 = await enrollDeviceAtomically(db, {
        id: "pe_a",
        deviceId: "dev_a",
        publicKey: "pub_a",
        board: "pi4",
        initialBuild: 142,
        now: t5,
      });
      assert.equal(rClaim1.status, "created");

      await db.insert(enrollmentWindows).values({
        id: "ew_2",
        openedBy: "usr_admin",
        createdAt: t5,
        expiresAt: new Date("2026-12-04T12:08:00.000Z"),
      });
      const rClaim2 = await enrollDeviceAtomically(db, {
        id: "pe_b",
        deviceId: "dev_b",
        publicKey: "pub_b",
        board: "pi4",
        initialBuild: 142,
        now: t5,
      });
      assert.equal(rClaim2.status, "created");
      assert.equal(rClaim2.enrollment.windowId, "ew_2");

      // Approving pe_a closes ew_1 and keeps the pending_enrollments row so ew_1 can never be reused.
      const approved = await approvePendingEnrollmentAtomically(db, {
        pendingEnrollmentId: "pe_a",
        label: "BX-A",
        approvedBy: "usr_admin",
        now: t5,
      });
      assert.equal(approved.status, "approved");
      assert.equal(approved.enrollment.status, "approved");
      assert.equal(approved.device.id, "dev_a");

      // Re-approving an already resolved enrollment returns not_pending.
      const reApprove = await approvePendingEnrollmentAtomically(db, {
        pendingEnrollmentId: "pe_a",
        label: "BX-A-2",
        approvedBy: "usr_admin",
        now: t5,
      });
      assert.equal(reApprove.status, "not_pending");

      // Already-approved device attempting to enroll again returns already_enrolled.
      const reEnrollApproved = await enrollDeviceAtomically(db, {
        id: "pe_a_again",
        deviceId: "dev_a",
        publicKey: "pub_a",
        board: "pi4",
        initialBuild: 142,
        now: t5,
      });
      assert.equal(reEnrollApproved.status, "already_enrolled");

      // Even if someone left ew_1 open (closed_at IS NULL), another box cannot reuse ew_1
      // because pe_a remains in pending_enrollments with UNIQUE(window_id).
      await db
        .update(enrollmentWindows)
        .set({ closedAt: null })
        .where(eq(enrollmentWindows.id, "ew_1"));
      const rogueOnApprovedWindow = await enrollDeviceAtomically(db, {
        id: "pe_rogue_1",
        deviceId: "dev_rogue_1",
        publicKey: "pub_rogue_1",
        board: "pi4",
        initialBuild: 142,
        now: t5,
      });
      assert.equal(rogueOnApprovedWindow.status, "window_already_claimed");

      // Rejecting pe_b closes ew_2 and keeps the row so ew_2 cannot be reused by another box.
      const rejected = await rejectPendingEnrollmentAtomically(db, {
        pendingEnrollmentId: "pe_b",
        rejectedBy: "usr_admin",
        now: t5,
      });
      assert.equal(rejected.status, "rejected");
      assert.equal(rejected.enrollment.status, "rejected");

      await db
        .update(enrollmentWindows)
        .set({ closedAt: null })
        .where(eq(enrollmentWindows.id, "ew_2"));
      const rogueOnRejectedWindow = await enrollDeviceAtomically(db, {
        id: "pe_rogue_2",
        deviceId: "dev_rogue_2",
        publicKey: "pub_rogue_2",
        board: "pi4",
        initialBuild: 142,
        now: t5,
      });
      assert.equal(rogueOnRejectedWindow.status, "window_already_claimed");

      // However, the rejected box CAN re-enroll cleanly when a brand-new window is opened.
      await db.insert(enrollmentWindows).values({
        id: "ew_3",
        openedBy: "usr_admin",
        createdAt: new Date("2026-12-04T12:04:00.000Z"),
        expiresAt: new Date("2026-12-04T12:14:00.000Z"),
      });
      const retryRejectedDevice = await enrollDeviceAtomically(db, {
        id: "pe_b_retry",
        deviceId: "dev_b",
        publicKey: "pub_b",
        board: "pi4",
        initialBuild: 142,
        now: t5,
      });
      assert.equal(retryRejectedDevice.status, "created");
      assert.equal(retryRejectedDevice.enrollment.windowId, "ew_3");
    } finally {
      await pglite.close();
    }
  });

  it("creates non-superuser SQL roles and enforces exact apps/checkin least-privilege boundaries via SET ROLE", async () => {
    const { pglite, executor, db } = await setupMigratedDb();
    try {
      await applyRoleSetup(executor);
      // Idempotent second application
      await applyRoleSetup(executor);

      // Verify neither role is superuser / createdb / createrole
      const roleMeta = await pglite.query<{
        rolname: string;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolcanlogin: boolean;
      }>(
        `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin
         FROM pg_roles
         WHERE rolname IN ($1, $2)
         ORDER BY rolname`,
        [DEFAULT_CHECKIN_ROLE, DEFAULT_ADMIN_ROLE],
      );
      assert.equal(roleMeta.rows.length, 2);
      for (const r of roleMeta.rows) {
        assert.equal(r.rolsuper, false, `${r.rolname} must not be superuser`);
        assert.equal(r.rolcreatedb, false, `${r.rolname} must not have createdb`);
        assert.equal(
          r.rolcreaterole,
          false,
          `${r.rolname} must not have createrole`,
        );
        assert.equal(r.rolcanlogin, true, `${r.rolname} must allow login`);
      }

      // Seed fixtures as owner/admin before switching roles
      const rel = await seedRelease(db, { build: 142 });
      const dev = await seedDevice(db, { id: "dev_box_1", label: "BX-001" });
      await db.insert(enrollmentWindows).values({
        id: "ew_open_1",
        openedBy: "usr_admin",
        createdAt: new Date("2026-12-04T12:00:00.000Z"),
        expiresAt: new Date("2026-12-04T12:10:00.000Z"),
      });
      await db.insert(rollouts).values({
        id: "ro_stable_1",
        releaseId: rel.id,
        channel: "stable",
        stages: [{ percentage: 100, soakMinutes: 60 }],
        status: "running",
        createdBy: "usr_admin",
      });
      await db.insert(alerts).values({
        id: "al_secret",
        alertType: "stale_builds",
        dedupeKey: "fleet:builds",
        summary: "No new build in 14 days",
      });
      await db.insert(auditLog).values({
        actorId: "usr_admin",
        action: "enrollment_window.open",
        targetType: "enrollment_window",
        targetId: "ew_open_1",
        beforeState: null,
        afterState: { id: "ew_open_1" },
      });

      // Switch session to the restricted apps/checkin role
      await pglite.query(`SET ROLE ${DEFAULT_CHECKIN_ROLE}`);

      try {
        // 1. Allowed SELECTs succeed
        const readableTables = [
          "enrollment_windows",
          "pending_enrollments",
          "devices",
          "releases",
          "channels",
          "rollouts",
          "device_runtime",
          "checkins",
          "update_attempts",
          "device_events",
        ] as const;
        for (const tbl of readableTables) {
          await pglite.query(`SELECT count(*) FROM ${tbl}`);
        }

        // 2. Allowed atomic enrollment workflow under restricted role
        const enrollTime = new Date("2026-12-04T12:05:00.000Z");
        const enroll1 = await enrollDeviceAtomically(db, {
          id: "pe_box_2",
          deviceId: "dev_box_2",
          publicKey: "ed25519:pub:dev_box_2",
          board: "pi4",
          initialBuild: 142,
          now: enrollTime,
        });
        assert.equal(enroll1.status, "created");

        // Retry from same box is idempotent
        const enroll1Retry = await enrollDeviceAtomically(db, {
          id: "pe_box_2_retry",
          deviceId: "dev_box_2",
          publicKey: "ed25519:pub:dev_box_2",
          board: "pi4",
          initialBuild: 142,
          now: enrollTime,
        });
        assert.equal(enroll1Retry.status, "existing");
        assert.equal(enroll1Retry.enrollment.id, "pe_box_2");

        // Second box in same window is rejected atomically
        const enroll2 = await enrollDeviceAtomically(db, {
          id: "pe_box_3",
          deviceId: "dev_box_3",
          publicKey: "ed25519:pub:dev_box_3",
          board: "pi4",
          initialBuild: 142,
          now: enrollTime,
        });
        assert.equal(enroll2.status, "window_already_claimed");

        // 3. Allowed writes on device_runtime, update_attempts, checkins, device_events
        const rt1 = await recordCheckinRuntimeAtomically(db, {
          deviceId: dev.id,
          requestTsMs: 1_700_000_010_000,
          activeBuild: 142,
          activeSlot: "A",
          committedFloor: 100,
        });
        assert.equal(rt1.accepted, true);

        const rt2 = await recordCheckinRuntimeAtomically(db, {
          deviceId: dev.id,
          requestTsMs: 1_700_000_020_000,
          activeBuild: 142,
          activeSlot: "A",
          committedFloor: 110,
        });
        assert.equal(rt2.accepted, true);

        await db.insert(updateAttempts).values({
          id: "at_checkin_1",
          deviceId: dev.id,
          releaseId: rel.id,
          rolloutId: "ro_stable_1",
          state: "offered",
        });
        await db
          .update(updateAttempts)
          .set({ state: "downloading", downloadingAt: new Date() })
          .where(eq(updateAttempts.id, "at_checkin_1"));

        const [insertedCheckin] = await db
          .insert(checkins)
          .values({
            deviceId: dev.id,
            requestTsMs: 1_700_000_020_000,
            activeBuild: 142,
            activeSlot: "A",
            committedFloor: 110,
            attemptId: "at_checkin_1",
            directiveAction: "update",
            offeredReleaseId: rel.id,
          })
          .returning();
        assert.ok(insertedCheckin && insertedCheckin.id > 0);

        const [insertedEvent] = await db
          .insert(deviceEvents)
          .values({
            deviceId: dev.id,
            clientEventId: "agent-ev-1",
            attemptId: "at_checkin_1",
            eventType: "download_started",
            payload: { bytes: 1234 },
          })
          .returning();
        assert.ok(insertedEvent && insertedEvent.id > 0);

        // 4. Disallowed operations MUST be rejected with 42501 (insufficient_privilege)
        await assertPgError(
          () =>
            pglite.query(
              `UPDATE devices SET on_hold = true WHERE id = 'dev_box_1'`,
            ),
          "42501",
          "checkin UPDATE devices",
        );
        await assertPgError(
          () =>
            pglite.query(
              `INSERT INTO devices (id, public_key, board, label) VALUES ('dev_evil', 'pub_evil', 'pi4', 'BX-EVIL')`,
            ),
          "42501",
          "checkin INSERT devices",
        );
        await assertPgError(
          () => pglite.query(`DELETE FROM devices WHERE id = 'dev_box_1'`),
          "42501",
          "checkin DELETE devices",
        );

        await assertPgError(
          () =>
            pglite.query(
              `INSERT INTO releases (id, board, build, version, commit_sha, bundle_path, bundle_size_bytes, bundle_file_sha256, bundle_header_hash, signer, signer_expires_at, floor)
               VALUES ('rel_evil', 'pi4', 999, 'v9', '${COMMIT_SHA_1}', 'x', 1, '${FILE_SHA_1}', 'h', 's', now(), 1)`,
            ),
          "42501",
          "checkin INSERT releases",
        );
        await assertPgError(
          () =>
            pglite.query(
              `UPDATE releases SET status = 'bad' WHERE id = 'rel_pi4_142'`,
            ),
          "42501",
          "checkin UPDATE releases",
        );

        await assertPgError(
          () =>
            pglite.query(
              `UPDATE channels SET current_release_id = 'rel_pi4_142' WHERE name = 'stable'`,
            ),
          "42501",
          "checkin UPDATE channels",
        );
        await assertPgError(
          () =>
            pglite.query(
              `UPDATE rollouts SET status = 'aborted' WHERE id = 'ro_stable_1'`,
            ),
          "42501",
          "checkin UPDATE rollouts",
        );
        await assertPgError(
          () =>
            pglite.query(
              `INSERT INTO enrollment_windows (id, opened_by, expires_at) VALUES ('ew_evil', 'attacker', now() + interval '10 minutes')`,
            ),
          "42501",
          "checkin INSERT enrollment_windows",
        );
        await assertPgError(
          () =>
            pglite.query(
              `UPDATE enrollment_windows SET closed_at = now() WHERE id = 'ew_open_1'`,
            ),
          "42501",
          "checkin UPDATE enrollment_windows",
        );

        // No UPDATE or DELETE on pending_enrollments
        await assertPgError(
          () =>
            pglite.query(
              `UPDATE pending_enrollments SET board = 'pi5' WHERE id = 'pe_box_2'`,
            ),
          "42501",
          "checkin UPDATE pending_enrollments",
        );
        await assertPgError(
          () =>
            pglite.query(
              `DELETE FROM pending_enrollments WHERE id = 'pe_box_2'`,
            ),
          "42501",
          "checkin DELETE pending_enrollments",
        );

        // No DELETE on checkin-owned tables
        await assertPgError(
          () =>
            pglite.query(
              `DELETE FROM device_runtime WHERE device_id = 'dev_box_1'`,
            ),
          "42501",
          "checkin DELETE device_runtime",
        );
        await assertPgError(
          () => pglite.query(`DELETE FROM checkins WHERE device_id = 'dev_box_1'`),
          "42501",
          "checkin DELETE checkins",
        );
        await assertPgError(
          () =>
            pglite.query(
              `DELETE FROM update_attempts WHERE id = 'at_checkin_1'`,
            ),
          "42501",
          "checkin DELETE update_attempts",
        );
        await assertPgError(
          () =>
            pglite.query(
              `DELETE FROM device_events WHERE device_id = 'dev_box_1'`,
            ),
          "42501",
          "checkin DELETE device_events",
        );

        // No read OR write on alerts, audit_log, or migrations metadata
        await assertPgError(
          () => pglite.query(`SELECT * FROM alerts`),
          "42501",
          "checkin SELECT alerts",
        );
        await assertPgError(
          () =>
            pglite.query(
              `INSERT INTO alerts (id, alert_type, dedupe_key, summary) VALUES ('al_evil', 'low_disk', 'k', 'x')`,
            ),
          "42501",
          "checkin INSERT alerts",
        );
        await assertPgError(
          () => pglite.query(`SELECT * FROM audit_log`),
          "42501",
          "checkin SELECT audit_log",
        );
        await assertPgError(
          () =>
            pglite.query(
              `INSERT INTO audit_log (actor_id, action, target_type, target_id) VALUES ('evil', 'x', 'y', 'z')`,
            ),
          "42501",
          "checkin INSERT audit_log",
        );
        await assertPgError(
          () => pglite.query(`SELECT * FROM ${MIGRATIONS_TABLE}`),
          "42501",
          "checkin SELECT _fleet_db_migrations",
        );
      } finally {
        await pglite.query(`RESET ROLE`);
      }

      // Switch to apps/fleet admin role and verify CRUD + non-deletable pending_enrollments
      await pglite.query(`SET ROLE ${DEFAULT_ADMIN_ROLE}`);
      try {
        const auditRows = await db.select().from(auditLog);
        assert.equal(auditRows.length, 1);

        // Admin cannot DELETE pending_enrollments (prevents freeing UNIQUE(window_id))
        await assertPgError(
          () =>
            pglite.query(
              `DELETE FROM pending_enrollments WHERE id = 'pe_box_2'`,
            ),
          "42501",
          "admin DELETE pending_enrollments",
        );

        // Promote pending enrollment via atomic status transition + close window + write audit log
        const approved = await approvePendingEnrollmentAtomically(db, {
          pendingEnrollmentId: "pe_box_2",
          label: "BX-002",
          approvedBy: "usr_admin",
          now: new Date("2026-12-04T12:03:00.000Z"),
        });
        assert.equal(approved.status, "approved");
        assert.equal(approved.device.id, "dev_box_2");

        await db.insert(auditLog).values({
          actorId: "usr_admin",
          action: "device.approve",
          targetType: "device",
          targetId: "dev_box_2",
          beforeState: null,
          afterState: { label: "BX-002" },
        });
        await db
          .update(alerts)
          .set({ status: "resolved", resolvedAt: new Date() })
          .where(eq(alerts.id, "al_secret"));
        await db.delete(checkins).where(eq(checkins.deviceId, dev.id));
      } finally {
        await pglite.query(`RESET ROLE`);
      }
    } finally {
      await pglite.close();
    }
  });
});
