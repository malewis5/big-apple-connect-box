import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { generateKeyPair, SignJWT } from "jose";
import { NextRequest } from "next/server";
import {
  channels,
  devices,
  releases,
  resolveDrizzleMigrationsDir,
  rollouts,
  schema,
  seedDefaultChannels,
  updateAttempts,
} from "@bac/fleet-db";
import { proxy } from "../proxy";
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
import {
  computeArtifactPathname,
  handleCiBlobUpload,
  handleCiRegisterRelease,
} from "../src/lib/ci-handlers";
import {
  GITHUB_OIDC_ISSUER,
  OidcAuthError,
  PRODUCTION_OIDC_POLICY,
  verifyGitHubOidcRequest,
} from "../src/lib/github-oidc";

const COMMIT_SHA = "1234567890abcdef1234567890abcdef12345678";
const BUNDLE_SHA = "a".repeat(64);
const HEADER_SHA = "b".repeat(64);
const IMAGE_SHA = "c".repeat(64);

async function makeOidcJwt(
  privateKey: CryptoKey,
  options: {
    claims?: Record<string, unknown>;
    audience?: string;
    omitExp?: boolean;
    expired?: boolean;
  } = {},
): Promise<string> {
  const claims = {
    repository_id: PRODUCTION_OIDC_POLICY.repositoryId,
    ref: PRODUCTION_OIDC_POLICY.ref,
    workflow_ref: PRODUCTION_OIDC_POLICY.workflowRef,
    environment: PRODUCTION_OIDC_POLICY.environment,
    event_name: "push",
    sha: COMMIT_SHA,
    run_id: "42",
    ...options.claims,
  };
  let builder = new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(GITHUB_OIDC_ISSUER)
    .setAudience(options.audience ?? PRODUCTION_OIDC_POLICY.audience)
    .setIssuedAt(options.expired ? Math.floor(Date.now() / 1000) - 600 : undefined);
  if (!options.omitExp) {
    builder = builder.setExpirationTime(
      options.expired ? Math.floor(Date.now() / 1000) - 60 : "5m",
    );
  }
  return builder.sign(privateKey);
}

async function setupDb() {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder: resolveDrizzleMigrationsDir() });
  await seedDefaultChannels(db);
  return { client, db };
}

describe("apps/fleet proxy & GitHub OIDC", () => {
  it("blocks x-vercel-trusted-oidc-idp-token outside /api/ci/", () => {
    const blocked = proxy(
      new NextRequest("https://fleet.bigappleconnect.com/releases", {
        headers: { "x-vercel-trusted-oidc-idp-token": "tok" },
      }),
    );
    assert.equal(blocked.status, 403);

    const allowedCi = proxy(
      new NextRequest("https://fleet.bigappleconnect.com/api/ci/releases", {
        method: "POST",
        headers: {
          "x-vercel-trusted-oidc-idp-token": "tok",
          authorization: "Bearer tok",
        },
      }),
    );
    assert.equal(allowedCi.status, 200);

    const allowedAdmin = proxy(new NextRequest("https://fleet.bigappleconnect.com/"));
    assert.equal(allowedAdmin.status, 200);
  });

  it("verifies GitHub OIDC claims and rejects foreign repo, branch, workflow, env, event_name, aud, missing exp, and expired tokens (S5)", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");

    const validJwt = await makeOidcJwt(privateKey);
    const verified = await verifyGitHubOidcRequest(
      new Request("https://fleet.bigappleconnect.com/api/ci/releases", {
        method: "POST",
        headers: { Authorization: `Bearer ${validJwt}` },
      }),
      { key: publicKey },
    );
    assert.equal(verified.sha, COMMIT_SHA);
    assert.equal(verified.runId, "42");

    const claimCases: Array<[string, Record<string, unknown>, string]> = [
      ["foreign repo", { repository_id: "999999" }, "REPO_MISMATCH"],
      ["feature branch", { ref: "refs/heads/feat/evil" }, "REF_MISMATCH"],
      ["wrong workflow", { workflow_ref: "malewis5/big-apple-connect-box/.github/workflows/ci.yml@refs/heads/main" }, "WORKFLOW_MISMATCH"],
      ["wrong env", { environment: "preview" }, "ENVIRONMENT_MISMATCH"],
      ["pull_request_target", { event_name: "pull_request_target" }, "EVENT_NOT_ALLOWED"],
      ["bad sha", { sha: "not-a-sha" }, "INVALID_SHA"],
    ];

    for (const [label, claims, code] of claimCases) {
      const jwt = await makeOidcJwt(privateKey, { claims });
      await assert.rejects(
        verifyGitHubOidcRequest(
          new Request("https://fleet.bigappleconnect.com/api/ci/releases", {
            method: "POST",
            headers: { Authorization: `Bearer ${jwt}` },
          }),
          { key: publicKey },
        ),
        (err: unknown) => err instanceof OidcAuthError && err.code === code,
        `expected ${label} to fail with ${code}`,
      );
    }

    // Wrong audience, missing exp, and expired tokens all fail with 401 INVALID_OIDC_TOKEN.
    for (const badJwt of [
      await makeOidcJwt(privateKey, { audience: "https://other.example" }),
      await makeOidcJwt(privateKey, { omitExp: true }),
      await makeOidcJwt(privateKey, { expired: true }),
    ]) {
      await assert.rejects(
        verifyGitHubOidcRequest(
          new Request("https://fleet.bigappleconnect.com/api/ci/releases", {
            method: "POST",
            headers: { Authorization: `Bearer ${badJwt}` },
          }),
          { key: publicKey },
        ),
        (err: unknown) => err instanceof OidcAuthError && err.status === 401,
      );
    }
  });
});

describe("apps/fleet CI Blob & release registration API", () => {
  it("runs real handleUploadPresigned with canonical pathname validation and allowOverwrite=false (S8)", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwt = await makeOidcJwt(privateKey);
    const expectedPath = computeArtifactPathname({
      kind: "bundle",
      board: "pi4",
      build: 14,
      commitSha: COMMIT_SHA,
      sha256: BUNDLE_SHA,
    });

    const validUntil = Date.now() + 60_000;
    const fakeDelegation = `${Buffer.from(
      JSON.stringify({
        storeId: "store_test123456",
        operations: ["put"],
        pathname: expectedPath,
        validUntil,
      }),
    ).toString("base64url")}.sig`;
    const deps = {
      verifyOidc: (req: Request) => verifyGitHubOidcRequest(req, { key: publicKey }),
      webhookPublicKey: "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----",
      issueUploadToken: async () => ({
        delegationToken: fakeDelegation,
        clientSigningToken: "test-hmac-secret-key",
        validUntil,
      }),
    };

    const okRes = await handleCiBlobUpload(
      new Request("https://fleet.bigappleconnect.com/api/ci/blob/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "blob.generate-presigned-url",
          payload: {
            pathname: expectedPath,
            multipart: true,
            clientPayload: JSON.stringify({
              kind: "bundle",
              board: "pi4",
              build: 14,
              sha256: BUNDLE_SHA,
            }),
          },
        }),
      }),
      deps,
    );
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      type: string;
      presignedUrlPayload: {
        delegationToken: string;
        signature: string;
        params: Record<string, string>;
      };
    };
    assert.equal(body.type, "blob.generate-presigned-url");
    assert.equal(body.presignedUrlPayload.delegationToken, fakeDelegation);
    assert.ok(body.presignedUrlPayload.signature.length > 0);
    assert.equal(body.presignedUrlPayload.params["vercel-blob-allow-overwrite"], "false");
    assert.equal(body.presignedUrlPayload.params["vercel-blob-add-random-suffix"], "false");

    // Mismatched pathname rejected with 400.
    const badPathRes = await handleCiBlobUpload(
      new Request("https://fleet.bigappleconnect.com/api/ci/blob/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "blob.generate-presigned-url",
          payload: {
            pathname: "bundles/pi4/hijacked.rugixb",
            multipart: true,
            clientPayload: JSON.stringify({
              kind: "bundle",
              board: "pi4",
              build: 14,
              sha256: BUNDLE_SHA,
            }),
          },
        }),
      }),
      deps,
    );
    assert.equal(badPathRes.status, 400);

    // Non-validation Blob SDK failure returns 500 (not 400).
    const failRes = await handleCiBlobUpload(
      new Request("https://fleet.bigappleconnect.com/api/ci/blob/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "blob.generate-presigned-url",
          payload: {
            pathname: expectedPath,
            multipart: true,
            clientPayload: JSON.stringify({
              kind: "bundle",
              board: "pi4",
              build: 14,
              sha256: BUNDLE_SHA,
            }),
          },
        }),
      }),
      {
        ...deps,
        issueUploadToken: async () => {
          throw new Error("Blob API outage");
        },
      },
    );
    assert.equal(failRes.status, 500);
  });

  it("registers releases idempotently, rejects traversal/conflicts/missing blobs/bad floors, and auto-starts canary", async () => {
    const { client, db } = await setupDb();
    try {
      const { publicKey, privateKey } = await generateKeyPair("RS256");
      const jwt = await makeOidcJwt(privateKey);
      const existingBlobs = new Map<string, number>();

      const makeReq = (
        build: number,
        floor: number,
        overrides: Record<string, unknown> = {},
        registerBlobs = true,
      ) => {
        const bundlePath = computeArtifactPathname({
          kind: "bundle",
          board: "pi4",
          build,
          commitSha: COMMIT_SHA,
          sha256: BUNDLE_SHA,
        });
        const imagePath = computeArtifactPathname({
          kind: "image",
          board: "pi4",
          build,
          commitSha: COMMIT_SHA,
          sha256: IMAGE_SHA,
        });
        if (registerBlobs) {
          existingBlobs.set(bundlePath, 420_000_000);
          existingBlobs.set(imagePath, 500_000_000);
        }
        return new Request("https://fleet.bigappleconnect.com/api/ci/releases", {
          method: "POST",
          headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            build,
            board: "pi4",
            version: `v0.1.0+b${build}`,
            bundle_path: bundlePath,
            image_path: imagePath,
            bundle_file_sha256: BUNDLE_SHA,
            bundle_header_hash: HEADER_SHA,
            signer_subject: "CN=Big Apple Connect OTA Signer 2026",
            signer_expires_at: "2029-12-31T23:59:59Z",
            floor,
            ...overrides,
          }),
        });
      };

      const deps = {
        db,
        verifyOidc: (req: Request) => verifyGitHubOidcRequest(req, { key: publicKey }),
        headBlob: async (path: string) =>
          existingBlobs.has(path) ? { size: existingBlobs.get(path)! } : null,
      };

      // Traversal in image_path rejected.
      const traversalRes = await handleCiRegisterRelease(
        makeReq(10, 0, {
          image_path: `images/pi4/10-${COMMIT_SHA.slice(0, 7)}-../../bundles/pi4/x-cccccccc.img.xz`,
        }),
        deps,
      );
      assert.equal(traversalRes.status, 400);

      // Missing blob rejected with 400.
      const missingRes = await handleCiRegisterRelease(makeReq(99, 0, {}, false), deps);
      assert.equal(missingRes.status, 400);

      // Blob outage returns 502.
      const outageRes = await handleCiRegisterRelease(makeReq(10, 0), {
        ...deps,
        headBlob: async () => {
          throw new Error("503 upstream");
        },
      });
      assert.equal(outageRes.status, 502);

      // Build 10 registers cleanly.
      const res10 = await handleCiRegisterRelease(makeReq(10, 0), deps);
      assert.equal(res10.status, 201);
      const body10 = (await res10.json()) as { created: boolean; canary_rollout_id: string };
      assert.equal(body10.created, true);
      assert.ok(body10.canary_rollout_id.startsWith("ro_"));

      // Exact retry is idempotent (200 created: false).
      const retry10 = await handleCiRegisterRelease(makeReq(10, 0), deps);
      assert.equal(retry10.status, 200);
      assert.equal(((await retry10.json()) as { created: boolean }).created, false);

      // Retry with differing version returns 409 CONFLICT.
      const conflict10 = await handleCiRegisterRelease(
        makeReq(10, 0, { version: "v0.1.0+b10-tampered" }),
        deps,
      );
      assert.equal(conflict10.status, 409);

      // Non-monotonic build and non-good floor rejected.
      assert.equal((await handleCiRegisterRelease(makeReq(9, 0), deps)).status, 400);
      assert.equal((await handleCiRegisterRelease(makeReq(11, 10), deps)).status, 400);

      // Mark 10 good -> build 11 with floor=10 succeeds and supersedes active canary rollout.
      await setReleaseStatus(db, { build: 10, status: "good" });
      const res11 = await handleCiRegisterRelease(makeReq(11, 10), deps);
      assert.equal(res11.status, 201);
      const body11 = (await res11.json()) as { canary_rollout_id: string };
      assert.notEqual(body11.canary_rollout_id, body10.canary_rollout_id);

      // Halted canary rollout is never silently overwritten.
      await db
        .update(rollouts)
        .set({ status: "halted", haltReason: "investigating" })
        .where(eq(rollouts.id, body11.canary_rollout_id));
      const res12 = await handleCiRegisterRelease(makeReq(12, 10), deps);
      assert.equal(res12.status, 201);
      assert.equal(
        ((await res12.json()) as { canary_rollout_id: string | null }).canary_rollout_id,
        null,
      );
    } finally {
      await client.close();
    }
  });
});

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

      // Open attempt on devA is closed when devA is retired; reactivation works cleanly.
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
