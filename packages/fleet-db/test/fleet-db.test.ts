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
  type HealthSnapshot,
  type SqlExecutor,
} from "../src/index.js";
import * as mainBarrel from "../src/index.js";
import { createPgliteDb, createPgliteExecutor } from "../src/testing.js";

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

  it("rejects stateless query-only executors and supports withTransaction-only executors with advisory lock", async () => {
    const pglite = new PGlite();
    const queryOnlyExecutor: SqlExecutor = {
      query: (sqlText, params) =>
        pglite.query(sqlText, params ? [...params] : undefined),
    };

    const executedStatements: string[] = [];
    const poolLikeExecutor: SqlExecutor = {
      query: (sqlText, params) =>
        pglite.query(sqlText, params ? [...params] : undefined),
      withTransaction: async (fn) => {
        const txExecutor: SqlExecutor = {
          query: (sqlText, params) => {
            executedStatements.push(sqlText.trim());
            return pglite.query(sqlText, params ? [...params] : undefined);
          },
        };
        await pglite.query("BEGIN");
        try {
          const result = await fn(txExecutor);
          await pglite.query("COMMIT");
          return result;
        } catch (error) {
          await pglite.query("ROLLBACK");
          throw error;
        }
      },
    };

    try {
      // Main barrel must NOT export PGlite helpers
      assert.equal("createPgliteDb" in mainBarrel, false);
      assert.equal("createPgliteExecutor" in mainBarrel, false);

      // Stateless query-only executor (e.g., Neon HTTP) must be rejected
      await assert.rejects(
        () => runMigrations(queryOnlyExecutor),
        /transactional or single-session SqlExecutor/i,
      );
      await assert.rejects(
        () => applyRoleSetup(queryOnlyExecutor),
        /transactional or single-session SqlExecutor/i,
      );

      // Pool-like withTransaction executor runs statement-by-statement with advisory lock
      const migResult = await runMigrations(poolLikeExecutor);
      assert.deepEqual(migResult.applied, ["0001_initial_schema.sql"]);
      assert.ok(
        executedStatements[0]?.includes("pg_advisory_xact_lock"),
        `Expected pg_advisory_xact_lock as first statement in tx, got: ${executedStatements[0]}`,
      );
      const lockIdx = executedStatements.findIndex((s) =>
        s.includes("pg_advisory_xact_lock"),
      );
      const selectAppliedIdx = executedStatements.findIndex((s) =>
        s.includes(`SELECT id, checksum FROM ${MIGRATIONS_TABLE}`),
      );
      assert.ok(
        lockIdx >= 0 && selectAppliedIdx > lockIdx,
        "Expected applied migrations to be read inside transaction after taking advisory lock",
      );

      await applyRoleSetup(poolLikeExecutor);
      // Re-running role setup statement-by-statement is also idempotent.
      await applyRoleSetup(poolLikeExecutor);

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
      assert.equal(first.status, "created");

      // Idempotent re-registration with identical artifact hashes returns existing release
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
      assert.equal(duplicate.status, "existing");
      assert.equal(duplicate.release.id, "rel_pi4_142");

      // Conflicting commit_sha / bundle_file_sha256 / bundle_header_hash returns conflict
      const conflictCommit = await registerReleaseIdempotent(db, {
        id: "rel_pi4_142_conflict_commit",
        board: "pi4",
        build: 142,
        version: "v0.1.0+b142",
        commitSha: COMMIT_SHA_2,
        bundlePath: "bundles/pi4/142-aaaa.rugixb",
        bundleSizeBytes: 400_000_000,
        bundleFileSha256: FILE_SHA_1,
        bundleHeaderHash: HEADER_HASH_1,
        signer: "signer-2026",
        signerExpiresAt: new Date("2029-12-01T00:00:00.000Z"),
        floor: 120,
      });
      assert.equal(conflictCommit.status, "conflict");
      assert.equal(conflictCommit.existing.id, "rel_pi4_142");

      const conflictFileSha = await registerReleaseIdempotent(db, {
        id: "rel_pi4_142_conflict_sha",
        board: "pi4",
        build: 142,
        version: "v0.1.0+b142",
        commitSha: COMMIT_SHA_1,
        bundlePath: "bundles/pi4/142-aaaa.rugixb",
        bundleSizeBytes: 400_000_000,
        bundleFileSha256: FILE_SHA_2,
        bundleHeaderHash: HEADER_HASH_1,
        signer: "signer-2026",
        signerExpiresAt: new Date("2029-12-01T00:00:00.000Z"),
        floor: 120,
      });
      assert.equal(conflictFileSha.status, "conflict");
      assert.equal(conflictFileSha.existing.id, "rel_pi4_142");

      const conflictHeaderHash = await registerReleaseIdempotent(db, {
        id: "rel_pi4_142_conflict_header",
        board: "pi4",
        build: 142,
        version: "v0.1.0+b142",
        commitSha: COMMIT_SHA_1,
        bundlePath: "bundles/pi4/142-aaaa.rugixb",
        bundleSizeBytes: 400_000_000,
        bundleFileSha256: FILE_SHA_1,
        bundleHeaderHash: HEADER_HASH_2,
        signer: "signer-2026",
        signerExpiresAt: new Date("2029-12-01T00:00:00.000Z"),
        floor: 120,
      });
      assert.equal(conflictHeaderHash.status, "conflict");
      assert.equal(conflictHeaderHash.existing.id, "rel_pi4_142");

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

      const resignNow = new Date("2028-01-01T00:00:00.000Z");

      // Re-sign returns not_found for unknown release
      const missingResign = await resignRelease(db, {
        board: "pi4",
        build: 9999,
        expectedBundleHeaderHash: HEADER_HASH_1,
        bundlePath: "bundles/pi4/9999-resigned.rugixb",
        bundleSizeBytes: 400_001_024,
        bundleFileSha256: FILE_SHA_2,
        signer: "signer-2028",
        signerExpiresAt: new Date("2031-12-01T00:00:00.000Z"),
        now: resignNow,
      });
      assert.equal(missingResign.status, "not_found");

      // Re-sign fails with header_hash_mismatch if bundle_header_hash mismatches
      const badResign = await resignRelease(db, {
        board: "pi4",
        build: 142,
        expectedBundleHeaderHash: "sha256:wrong-header",
        bundlePath: "bundles/pi4/142-resigned.rugixb",
        bundleSizeBytes: 400_001_024,
        bundleFileSha256: FILE_SHA_2,
        signer: "signer-2028",
        signerExpiresAt: new Date("2031-12-01T00:00:00.000Z"),
        now: resignNow,
      });
      assert.equal(badResign.status, "header_hash_mismatch");

      // Re-sign rejects expired signerExpiresAt <= now
      const expiredSignerResign = await resignRelease(db, {
        board: "pi4",
        build: 142,
        expectedBundleHeaderHash: HEADER_HASH_1,
        bundlePath: "bundles/pi4/142-resigned.rugixb",
        bundleSizeBytes: 400_001_024,
        bundleFileSha256: FILE_SHA_2,
        signer: "signer-2028",
        signerExpiresAt: resignNow,
        now: resignNow,
      });
      assert.equal(expiredSignerResign.status, "not_resignable");
      assert.equal(expiredSignerResign.reason, "signer_expired");

      // Re-sign rejects mismatched previousBundleFileSha256 (compare-and-set)
      const prevShaMismatch = await resignRelease(db, {
        board: "pi4",
        build: 142,
        expectedBundleHeaderHash: HEADER_HASH_1,
        previousBundleFileSha256: FILE_SHA_2,
        bundlePath: "bundles/pi4/142-resigned.rugixb",
        bundleSizeBytes: 400_001_024,
        bundleFileSha256: FILE_SHA_2,
        signer: "signer-2028",
        signerExpiresAt: new Date("2031-12-01T00:00:00.000Z"),
        now: resignNow,
      });
      assert.equal(prevShaMismatch.status, "not_resignable");
      assert.equal(prevShaMismatch.reason, "previous_sha_mismatch");

      // Re-sign succeeds when bundle_header_hash & previousBundleFileSha256 match
      const goodResign = await resignRelease(db, {
        board: "pi4",
        build: 142,
        expectedBundleHeaderHash: HEADER_HASH_1,
        previousBundleFileSha256: FILE_SHA_1,
        bundlePath: "bundles/pi4/142-resigned.rugixb",
        bundleSizeBytes: 400_001_024,
        bundleFileSha256: FILE_SHA_2,
        signer: "signer-2028",
        signerExpiresAt: new Date("2031-12-01T00:00:00.000Z"),
        now: resignNow,
      });
      assert.equal(goodResign.status, "updated");
      assert.equal(goodResign.release.bundleFileSha256, FILE_SHA_2);
      assert.equal(goodResign.release.bundleHeaderHash, HEADER_HASH_1);
      assert.equal(goodResign.release.commitSha, COMMIT_SHA_1);
      assert.equal(goodResign.release.signer, "signer-2028");

      // Re-sign rejects releases marked bad or with deleted bundles
      await seedRelease(db, {
        id: "rel_pi4_160",
        build: 160,
        status: "bad",
      });
      const badStatusResign = await resignRelease(db, {
        board: "pi4",
        build: 160,
        expectedBundleHeaderHash: HEADER_HASH_1,
        bundlePath: "bundles/pi4/160-resigned.rugixb",
        bundleSizeBytes: 400_001_024,
        bundleFileSha256: FILE_SHA_2,
        signer: "signer-2028",
        signerExpiresAt: new Date("2031-12-01T00:00:00.000Z"),
        now: resignNow,
      });
      assert.equal(badStatusResign.status, "not_resignable");
      assert.equal(badStatusResign.reason, "marked_bad");

      await seedRelease(db, {
        id: "rel_pi4_161",
        build: 161,
        bundleDeletedAt: new Date("2027-06-01T00:00:00.000Z"),
      });
      const deletedBundleResign = await resignRelease(db, {
        board: "pi4",
        build: 161,
        expectedBundleHeaderHash: HEADER_HASH_1,
        bundlePath: "bundles/pi4/161-resigned.rugixb",
        bundleSizeBytes: 400_001_024,
        bundleFileSha256: FILE_SHA_2,
        signer: "signer-2028",
        signerExpiresAt: new Date("2031-12-01T00:00:00.000Z"),
        now: resignNow,
      });
      assert.equal(deletedBundleResign.status, "not_resignable");
      assert.equal(deletedBundleResign.reason, "bundle_deleted");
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

      // channels.current_release_id uses ON DELETE RESTRICT
      const relChannelRef = await seedRelease(db, {
        id: "rel_pi4_144",
        build: 144,
        commitSha: COMMIT_SHA_2,
        bundleFileSha256: FILE_SHA_2,
        bundleHeaderHash: HEADER_HASH_2,
      });
      await db
        .update(channels)
        .set({ currentReleaseId: relChannelRef.id })
        .where(eq(channels.name, "canary"));
      await assertPgError(
        () => db.delete(releases).where(eq(releases.id, relChannelRef.id)),
        "23001",
        "channels.current_release_id ON DELETE RESTRICT",
      );
      await db
        .update(channels)
        .set({ currentReleaseId: null })
        .where(eq(channels.name, "canary"));
      await db.delete(releases).where(eq(releases.id, relChannelRef.id));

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

      // Atomic monotonic last_checkin_ts_ms, active-device gating, composite attempt FK, and non-decreasing committed_floor
      const dev2 = await seedDevice(db, { id: "dev_2" });
      await db.insert(updateAttempts).values({
        id: "at_dev2_only",
        deviceId: dev2.id,
        releaseId: rel142.id,
        state: "offered",
      });

      const snapshot: HealthSnapshot = {
        uptime_s: 600,
        data_free_bytes: 8_000_000_000,
        data_total_bytes: 16_000_000_000,
        mem_available_bytes: 2_000_000_000,
        mem_total_bytes: 4_000_000_000,
        cpu_temp_millic: 48_500,
        throttled_flags: 0,
        units: [
          {
            name: "bac-display.service",
            active_state: "active",
            sub_state: "running",
            last_ran_at_ms: 1_700_000_000_000,
            program_failed: false,
          },
        ],
      };

      // Unknown device is rejected with device_not_active
      const rUnknown = await recordCheckinRuntimeAtomically(db, {
        deviceId: "dev_missing",
        requestTsMs: 1_700_000_001_000,
        activeBuild: 142,
      });
      assert.deepEqual(rUnknown, {
        accepted: false,
        reason: "device_not_active",
      });

      // Unknown currentAttemptId resolves cleanly to null (no raw 23503)
      const r1 = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev1.id,
        requestTsMs: 1_700_000_001_000,
        activeBuild: 142,
        activeSlot: "A",
        committedFloor: 120,
        currentAttemptId: "at_does_not_exist",
        healthSnapshot: snapshot,
      });
      assert.equal(r1.accepted, true);
      assert.equal(r1.runtime.lastCheckinTsMs, 1_700_000_001_000);
      assert.equal(r1.runtime.currentAttemptId, null);
      assert.equal(r1.runtime.healthSnapshot.uptime_s, 600);

      // Cross-device currentAttemptId also resolves cleanly to null (no raw 23503)
      const rCrossAttempt = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev1.id,
        requestTsMs: 1_700_000_001_500,
        activeBuild: 142,
        activeSlot: "A",
        committedFloor: 120,
        currentAttemptId: "at_dev2_only",
      });
      assert.equal(rCrossAttempt.accepted, true);
      assert.equal(rCrossAttempt.runtime.currentAttemptId, null);

      // Direct SQL attempting cross-device current_attempt_id is blocked by composite FK (23503)
      await assertPgError(
        () =>
          pglite.query(
            `UPDATE device_runtime SET current_attempt_id = 'at_dev2_only' WHERE device_id = 'dev_1'`,
          ),
        "23503",
        "device_runtime composite FK (current_attempt_id, device_id)",
      );

      // Equal timestamp (replay) rejected with stale_timestamp
      const rReplay = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev1.id,
        requestTsMs: 1_700_000_001_500,
        activeBuild: 142,
        committedFloor: 120,
      });
      assert.deepEqual(rReplay, { accepted: false, reason: "stale_timestamp" });

      // Older timestamp rejected with stale_timestamp
      const rOlder = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev1.id,
        requestTsMs: 1_700_000_000_500,
        activeBuild: 142,
        committedFloor: 120,
      });
      assert.deepEqual(rOlder, { accepted: false, reason: "stale_timestamp" });

      // Newer timestamp with valid same-device attempt accepted, and committedFloor never regresses
      const rNewer = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev1.id,
        requestTsMs: 1_700_000_002_000,
        activeBuild: 143,
        activeSlot: "B",
        committedFloor: 100,
        currentAttemptId: "at_offered",
      });
      assert.equal(rNewer.accepted, true);
      assert.equal(rNewer.runtime.committedFloor, 120);
      assert.equal(rNewer.runtime.activeSlot, "B");
      assert.equal(rNewer.runtime.currentAttemptId, "at_offered");

      // Deleting the referenced update_attempt nulls ONLY current_attempt_id (ON DELETE SET NULL (current_attempt_id))
      await db
        .delete(updateAttempts)
        .where(eq(updateAttempts.id, "at_offered"));
      const [afterAttemptDelete] = await db
        .select()
        .from(deviceRuntime)
        .where(eq(deviceRuntime.deviceId, dev1.id));
      assert.ok(afterAttemptDelete);
      assert.equal(afterAttemptDelete.currentAttemptId, null);

      // Retired device is rejected with device_not_active and runtime is not mutated
      await db
        .update(devices)
        .set({ status: "retired", retiredAt: new Date() })
        .where(eq(devices.id, dev2.id));
      const rRetired = await recordCheckinRuntimeAtomically(db, {
        deviceId: dev2.id,
        requestTsMs: 1_700_000_003_000,
        activeBuild: 143,
      });
      assert.deepEqual(rRetired, {
        accepted: false,
        reason: "device_not_active",
      });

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

  it("supports provisionAdminRole: false with password-quoted checkin role under a non-superuser CREATEROLE Neon owner", async () => {
    const { pglite, executor } = await setupMigratedDb();
    try {
      const sqlText = renderRoleSetupSql({
        provisionAdminRole: false,
        checkinRole: "bac_checkin_neon",
        checkinPassword: "p'ass\"word",
      });
      assert.doesNotMatch(sqlText, /bac_fleet_admin/);
      assert.match(
        sqlText,
        /ALTER ROLE "bac_checkin_neon" WITH LOGIN PASSWORD 'p''ass"word';/,
      );
      assert.doesNotMatch(
        sqlText,
        /ALTER ROLE[^\n]*(NOSUPERUSER|NOREPLICATION)/,
      );

      // Simulate Neon's non-superuser database owner role (CREATEROLE, NOT SUPERUSER)
      await pglite.exec(`
        CREATE ROLE neondb_owner LOGIN NOSUPERUSER NOCREATEDB CREATEROLE;
        GRANT USAGE, CREATE ON SCHEMA public TO neondb_owner;
        ALTER TABLE enrollment_windows OWNER TO neondb_owner;
        ALTER TABLE pending_enrollments OWNER TO neondb_owner;
        ALTER TABLE releases OWNER TO neondb_owner;
        ALTER TABLE channels OWNER TO neondb_owner;
        ALTER TABLE devices OWNER TO neondb_owner;
        ALTER TABLE rollouts OWNER TO neondb_owner;
        ALTER TABLE update_attempts OWNER TO neondb_owner;
        ALTER TABLE device_runtime OWNER TO neondb_owner;
        ALTER TABLE device_events OWNER TO neondb_owner;
        ALTER TABLE checkins OWNER TO neondb_owner;
        ALTER TABLE alerts OWNER TO neondb_owner;
        ALTER TABLE audit_log OWNER TO neondb_owner;
        ALTER TABLE ${MIGRATIONS_TABLE} OWNER TO neondb_owner;
      `);

      await pglite.query(`SET ROLE neondb_owner`);
      try {
        // First run creates role + sets password + applies grants
        await applyRoleSetup(executor, {
          provisionAdminRole: false,
          checkinRole: "bac_checkin_neon",
          checkinPassword: "p'ass\"word",
        });

        // Second run updates password via ALTER ROLE + re-applies grants cleanly
        await applyRoleSetup(executor, {
          provisionAdminRole: false,
          checkinRole: "bac_checkin_neon",
          checkinPassword: "rotated'password-2",
        });
      } finally {
        await pglite.query(`RESET ROLE`);
      }

      const roles = await pglite.query<{
        rolname: string;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolinherit: boolean;
        rolreplication: boolean;
        rolcanlogin: boolean;
      }>(
        `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolcanlogin
         FROM pg_roles
         WHERE rolname IN ('bac_checkin_neon', 'bac_fleet_admin')`,
      );
      assert.equal(roles.rows.length, 1);
      const created = roles.rows[0]!;
      assert.equal(created.rolname, "bac_checkin_neon");
      assert.equal(created.rolsuper, false);
      assert.equal(created.rolcreatedb, false);
      assert.equal(created.rolcreaterole, false);
      assert.equal(created.rolinherit, false);
      assert.equal(created.rolreplication, false);
      assert.equal(created.rolcanlogin, true);

      // Existing overly-privileged role is rejected and rolls back transaction atomically
      await pglite.query(`CREATE ROLE bac_privileged LOGIN CREATEDB`);
      await assert.rejects(
        () =>
          applyRoleSetup(executor, {
            adminRole: "bac_admin_should_rollback",
            checkinRole: "bac_privileged",
          }),
        /unexpected privileged attributes/,
      );
      const rolledBackAdmin = await pglite.query<{ rolname: string }>(
        `SELECT rolname FROM pg_roles WHERE rolname = 'bac_admin_should_rollback'`,
      );
      assert.equal(
        rolledBackAdmin.rows.length,
        0,
        "Expected failed applyRoleSetup transaction to roll back admin role creation",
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

      // Claim ew_1 (expires at 12:10) at t5, then open ew_2 (expires EARLIER at 12:08)
      // so we verify the single-statement INSERT...SELECT skips the newer claimed window
      // and selects the unclaimed window cleanly.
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

      // Approving with an already-taken label returns typed label_taken (not 23505) and keeps row pending
      const labelTaken = await approvePendingEnrollmentAtomically(db, {
        pendingEnrollmentId: "pe_b_retry",
        label: "BX-A",
        approvedBy: "usr_admin",
        now: t5,
      });
      assert.deepEqual(labelTaken, { status: "label_taken" });

      // Caller can pass an active Drizzle transaction tx to write audit_log atomically,
      // and a label_taken result does NOT abort the outer transaction
      const txResult = await db.transaction(async (tx) => {
        const collision = await approvePendingEnrollmentAtomically(tx, {
          pendingEnrollmentId: "pe_b_retry",
          label: "BX-A",
          approvedBy: "usr_admin",
          now: t5,
        });
        assert.deepEqual(collision, { status: "label_taken" });

        const ok = await approvePendingEnrollmentAtomically(tx, {
          pendingEnrollmentId: "pe_b_retry",
          label: "BX-B",
          approvedBy: "usr_admin",
          now: t5,
        });
        assert.equal(ok.status, "approved");

        await tx.insert(auditLog).values({
          actorId: "usr_admin",
          action: "device.approve",
          targetType: "device",
          targetId: ok.device.id,
          beforeState: { pendingEnrollmentId: "pe_b_retry" },
          afterState: { label: ok.device.label },
        });
        return ok;
      });
      assert.equal(txResult.status, "approved");
      assert.equal(txResult.device.label, "BX-B");

      // If an outer transaction rolls back after rejection/approval, the enrollment stays pending
      await db.insert(enrollmentWindows).values({
        id: "ew_4",
        openedBy: "usr_admin",
        createdAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 600_000),
      });
      // Default DB now() (omitting input.now) works cleanly
      const rDefaultNow = await enrollDeviceAtomically(db, {
        id: "pe_c",
        deviceId: "dev_c",
        publicKey: "pub_c",
        board: "pi4",
        initialBuild: 142,
      });
      assert.equal(rDefaultNow.status, "created");
      assert.equal(rDefaultNow.enrollment.windowId, "ew_4");

      await assert.rejects(
        () =>
          db.transaction(async (tx) => {
            const rej = await rejectPendingEnrollmentAtomically(tx, {
              pendingEnrollmentId: "pe_c",
              rejectedBy: "usr_admin",
            });
            assert.equal(rej.status, "rejected");
            throw new Error("simulated audit failure");
          }),
        /simulated audit failure/,
      );
      const [stillPending] = await db
        .select()
        .from(pendingEnrollments)
        .where(eq(pendingEnrollments.id, "pe_c"));
      assert.equal(stillPending?.status, "pending");

      // Approving a pending enrollment whose device already exists returns typed already_enrolled
      await seedDevice(db, {
        id: "dev_c",
        publicKey: "pub_c",
        label: "BX-C-PREEXISTING",
      });
      const alreadyEnrolled = await approvePendingEnrollmentAtomically(db, {
        pendingEnrollmentId: "pe_c",
        label: "BX-C-NEW",
        approvedBy: "usr_admin",
      });
      assert.equal(alreadyEnrolled.status, "already_enrolled");
      assert.equal(alreadyEnrolled.device.id, "dev_c");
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

      // Verify neither role is superuser / createdb / createrole / inherit / replication
      const roleMeta = await pglite.query<{
        rolname: string;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolinherit: boolean;
        rolreplication: boolean;
        rolcanlogin: boolean;
      }>(
        `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolcanlogin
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
        assert.equal(r.rolinherit, false, `${r.rolname} must not have inherit`);
        assert.equal(
          r.rolreplication,
          false,
          `${r.rolname} must not have replication`,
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

        // audit_log is append-only for bac_fleet_admin (UPDATE and DELETE must fail with 42501)
        await assertPgError(
          () =>
            pglite.query(
              `UPDATE audit_log SET action = 'tampered' WHERE target_id = 'dev_box_2'`,
            ),
          "42501",
          "admin UPDATE audit_log",
        );
        await assertPgError(
          () =>
            pglite.query(`DELETE FROM audit_log WHERE target_id = 'dev_box_2'`),
          "42501",
          "admin DELETE audit_log",
        );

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
