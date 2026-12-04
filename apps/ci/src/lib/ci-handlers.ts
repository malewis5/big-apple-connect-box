import { randomUUID } from "node:crypto";
import type { IssuedSignedToken } from "@vercel/blob";
import {
  handleUploadPresigned,
  type HandleUploadPresignedBody,
} from "@vercel/blob/client";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { channels, releases, rollouts, type AnyFleetDb } from "@bac/fleet-db";
import { MAX_INT32 } from "@bac/fleet-protocol";
import {
  OidcAuthError,
  verifyGitHubOidcRequest,
  type VerifiedGitHubOidc,
} from "./github-oidc";

const UPLOAD_TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB safety cap

const boardRe = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const sha256Re = /^[0-9a-f]{64}$/;
const singleLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim().length > 0 && !/[\r\n\0]/.test(s), "single-line non-empty text");

class UploadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadValidationError";
  }
}

const uploadClientPayloadSchema = z
  .object({
    kind: z.enum(["bundle", "image"]),
    board: z.string().regex(boardRe),
    build: z.number().int().min(1).max(MAX_INT32),
    sha256: z.string().regex(sha256Re),
  })
  .strict();

export const registerReleaseSchema = z
  .object({
    build: z.number().int().min(1).max(MAX_INT32),
    board: z.string().regex(boardRe),
    version: singleLine(128),
    bundle_path: z.string().min(1).max(256),
    image_path: z.string().min(1).max(256),
    bundle_file_sha256: z.string().regex(sha256Re),
    bundle_header_hash: z.string().regex(sha256Re),
    signer_subject: singleLine(256),
    signer_expires_at: z.string().datetime(),
    attestation_url: z
      .url()
      .refine((u) => u.startsWith("https://"), "must be https://")
      .optional(),
    floor: z.number().int().min(0).max(MAX_INT32),
  })
  .strict();

export function computeArtifactPathname(params: {
  kind: "bundle" | "image";
  board: string;
  build: number;
  commitSha: string;
  sha256: string;
}): string {
  const shortSha = params.commitSha.slice(0, 7);
  const shortHash = params.sha256.slice(0, 8);
  if (params.kind === "bundle") {
    return `bundles/${params.board}/${params.build}-${shortSha}-${shortHash}.rugixb`;
  }
  return `images/${params.board}/${params.build}-${shortSha}-${shortHash}.img.xz`;
}

export interface CiUploadDeps {
  verifyOidc?: (req: Request) => Promise<VerifiedGitHubOidc>;
  issueUploadToken: (params: {
    pathname: string;
    validUntil: number;
    maximumSizeInBytes: number;
  }) => Promise<IssuedSignedToken>;
  webhookPublicKey?: string;
  nowMs?: () => number;
}

export interface CiRegisterDeps {
  db: AnyFleetDb;
  verifyOidc?: (req: Request) => Promise<VerifiedGitHubOidc>;
  headBlob: (pathname: string) => Promise<{ size: number } | null>;
  nowMs?: () => number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if ("code" in err && (err as { code?: unknown }).code === "23505") return true;
  if ("cause" in err) return isPgUniqueViolation((err as { cause?: unknown }).cause);
  return false;
}

export async function handleCiBlobUpload(req: Request, deps: CiUploadDeps): Promise<Response> {
  let oidc: VerifiedGitHubOidc;
  try {
    oidc = await (deps.verifyOidc ?? verifyGitHubOidcRequest)(req);
  } catch (err) {
    if (err instanceof OidcAuthError) {
      return json({ error: err.code }, err.status);
    }
    throw err;
  }

  let body: HandleUploadPresignedBody;
  try {
    body = (await req.json()) as HandleUploadPresignedBody;
  } catch {
    return json({ error: "INVALID_JSON" }, 400);
  }

  if (body?.type !== "blob.generate-presigned-url") {
    return json({ error: "UNSUPPORTED_UPLOAD_EVENT" }, 400);
  }

  const nowMs = deps.nowMs?.() ?? Date.now();

  try {
    const result = await handleUploadPresigned({
      body,
      request: req,
      ...(deps.webhookPublicKey ? { webhookPublicKey: deps.webhookPublicKey } : {}),
      // Omit onUploadCompleted per S8 (CI registers releases directly after upload).
      getSignedToken: async (pathname, clientPayload) => {
        if (!clientPayload) {
          throw new UploadValidationError("Missing clientPayload metadata");
        }
        let rawMeta: unknown;
        try {
          rawMeta = JSON.parse(clientPayload);
        } catch {
          throw new UploadValidationError("Invalid clientPayload JSON");
        }
        const parsed = uploadClientPayloadSchema.safeParse(rawMeta);
        if (!parsed.success) {
          throw new UploadValidationError("Invalid upload metadata");
        }
        const expectedPathname = computeArtifactPathname({
          kind: parsed.data.kind,
          board: parsed.data.board,
          build: parsed.data.build,
          commitSha: oidc.sha,
          sha256: parsed.data.sha256,
        });
        if (pathname !== expectedPathname) {
          throw new UploadValidationError(`Pathname mismatch: expected ${expectedPathname}`);
        }
        const validUntil = nowMs + UPLOAD_TOKEN_TTL_MS;
        const token = await deps.issueUploadToken({
          pathname: expectedPathname,
          validUntil,
          maximumSizeInBytes: MAX_ARTIFACT_BYTES,
        });
        return {
          token,
          urlOptions: {
            allowOverwrite: false,
            addRandomSuffix: false,
            validUntil,
            maximumSizeInBytes: MAX_ARTIFACT_BYTES,
          },
        };
      },
    });
    return json(result, 200);
  } catch (err) {
    if (err instanceof UploadValidationError) {
      return json({ error: "UPLOAD_REJECTED", message: err.message }, 400);
    }
    console.error("CI Blob presign error:", err);
    return json({ error: "BLOB_PRESIGN_FAILED" }, 500);
  }
}

export async function handleCiRegisterRelease(
  req: Request,
  deps: CiRegisterDeps,
): Promise<Response> {
  let oidc: VerifiedGitHubOidc;
  try {
    oidc = await (deps.verifyOidc ?? verifyGitHubOidcRequest)(req);
  } catch (err) {
    if (err instanceof OidcAuthError) {
      return json({ error: err.code }, err.status);
    }
    throw err;
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: "INVALID_JSON" }, 400);
  }

  const parsed = registerReleaseSchema.safeParse(raw);
  if (!parsed.success) {
    return json({ error: "INVALID_SCHEMA", details: parsed.error.issues }, 400);
  }
  const input = parsed.data;

  if (input.floor > input.build) {
    return json({ error: "INVALID_FLOOR", message: "floor cannot exceed build" }, 400);
  }

  // Enforce exact canonical bundle & image pathnames pinned to oidc.sha (no traversal).
  const expectedBundlePath = computeArtifactPathname({
    kind: "bundle",
    board: input.board,
    build: input.build,
    commitSha: oidc.sha,
    sha256: input.bundle_file_sha256,
  });
  if (input.bundle_path !== expectedBundlePath) {
    return json({ error: "INVALID_BUNDLE_PATH" }, 400);
  }
  const shortSha = oidc.sha.slice(0, 7);
  const imagePathRe = new RegExp(
    `^images/${escapeRegExp(input.board)}/${input.build}-${shortSha}-[0-9a-f]{8}\\.img\\.xz$`,
  );
  if (!imagePathRe.test(input.image_path)) {
    return json({ error: "INVALID_IMAGE_PATH" }, 400);
  }

  let bundleMeta: { size: number } | null;
  let imageMeta: { size: number } | null;
  try {
    [bundleMeta, imageMeta] = await Promise.all([
      deps.headBlob(input.bundle_path),
      deps.headBlob(input.image_path),
    ]);
  } catch (err) {
    console.error("Blob head verification failed:", err);
    return json({ error: "BLOB_HEAD_FAILED" }, 502);
  }

  if (!bundleMeta || bundleMeta.size <= 0) {
    return json({ error: "BUNDLE_NOT_FOUND" }, 400);
  }
  if (!imageMeta || imageMeta.size <= 0) {
    return json({ error: "IMAGE_NOT_FOUND" }, 400);
  }

  const now = new Date(deps.nowMs?.() ?? Date.now());
  const signerExpiresAt = new Date(input.signer_expires_at);

  const matchesExisting = (existing: typeof releases.$inferSelect) =>
    existing.board === input.board &&
    existing.version === input.version &&
    existing.commitSha === oidc.sha &&
    existing.bundlePath === input.bundle_path &&
    existing.imagePath === input.image_path &&
    existing.sizeBytes === bundleMeta.size &&
    existing.bundleFileSha256 === input.bundle_file_sha256 &&
    existing.bundleHeaderHash === input.bundle_header_hash &&
    existing.signerSubject === input.signer_subject &&
    existing.signerExpiresAt.getTime() === signerExpiresAt.getTime() &&
    (existing.attestationUrl ?? null) === (input.attestation_url ?? null) &&
    existing.floor === input.floor;

  type Outcome =
    | { kind: "idempotent"; release: typeof releases.$inferSelect }
    | { kind: "conflict" }
    | { kind: "non_monotonic"; latestBuild: number }
    | { kind: "floor_not_good" }
    | { kind: "created"; release: typeof releases.$inferSelect; canaryRolloutId: string | null; canarySkipReason: string | null };

  let outcome: Outcome;
  try {
    outcome = await deps.db.transaction(async (tx) => {
      // Serialize release registration and canary auto-rollout via the canary channel row.
      const lockedCanary = await tx
        .select({ name: channels.name })
        .from(channels)
        .where(eq(channels.name, "canary"))
        .for("update");
      if (lockedCanary.length === 0) {
        throw new Error("Default channels (canary/stable) are not seeded");
      }

      const [existing] = await tx
        .select()
        .from(releases)
        .where(eq(releases.build, input.build))
        .limit(1);

      if (existing) {
        return matchesExisting(existing)
          ? ({ kind: "idempotent", release: existing } as const)
          : ({ kind: "conflict" } as const);
      }

      const [latest] = await tx
        .select({ build: releases.build })
        .from(releases)
        .orderBy(desc(releases.build))
        .limit(1);

      if (latest && input.build <= latest.build) {
        return { kind: "non_monotonic", latestBuild: latest.build } as const;
      }

      if (input.floor > 0) {
        const [floorRel] = await tx
          .select({ build: releases.build, status: releases.status })
          .from(releases)
          .where(eq(releases.build, input.floor))
          .limit(1);
        if (!floorRel || floorRel.status !== "good") {
          return { kind: "floor_not_good" } as const;
        }
      }

      const [created] = await tx
        .insert(releases)
        .values({
          build: input.build,
          board: input.board,
          version: input.version,
          commitSha: oidc.sha,
          bundlePath: input.bundle_path,
          imagePath: input.image_path,
          sizeBytes: bundleMeta.size,
          bundleFileSha256: input.bundle_file_sha256,
          bundleHeaderHash: input.bundle_header_hash,
          signerSubject: input.signer_subject,
          signerExpiresAt,
          attestationUrl: input.attestation_url ?? null,
          floor: input.floor,
          status: "built",
          createdAt: now,
        })
        .returning();

      let canaryRolloutId: string | null = null;
      let canarySkipReason: string | null = null;
      const [liveCanary] = await tx
        .select({ id: rollouts.id, status: rollouts.status })
        .from(rollouts)
        .where(
          and(
            eq(rollouts.channel, "canary"),
            inArray(rollouts.status, ["active", "paused", "halted"]),
          ),
        )
        .limit(1);

      if (!liveCanary || liveCanary.status === "active") {
        let canStartCanary = true;
        if (liveCanary) {
          const aborted = await tx
            .update(rollouts)
            .set({
              status: "aborted",
              haltReason: "superseded_by_newer_build",
              updatedAt: now,
            })
            .where(and(eq(rollouts.id, liveCanary.id), eq(rollouts.status, "active")))
            .returning({ id: rollouts.id });
          if (aborted.length === 0) {
            canStartCanary = false;
            canarySkipReason = "existing_canary_changed_concurrently";
          }
        }
        if (canStartCanary) {
          canaryRolloutId = `ro_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
          await tx.insert(rollouts).values({
            id: canaryRolloutId,
            channel: "canary",
            releaseBuild: input.build,
            allowDowngrade: false,
            stages: [{ pct: 100 }],
            currentStage: 0,
            stageStartedAt: now,
            soakHours: 24,
            status: "active",
            createdAt: now,
            updatedAt: now,
          });
        }
      } else {
        canarySkipReason = `existing_canary_${liveCanary.status}`;
      }

      return { kind: "created", release: created!, canaryRolloutId, canarySkipReason } as const;
    });
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      const [raced] = await deps.db
        .select()
        .from(releases)
        .where(eq(releases.build, input.build))
        .limit(1);
      if (raced && matchesExisting(raced)) {
        return json({ release: raced, created: false }, 200);
      }
      return json({ error: "CONFLICT" }, 409);
    }
    throw err;
  }

  if (outcome.kind === "conflict") {
    return json({ error: "CONFLICT" }, 409);
  }
  if (outcome.kind === "non_monotonic") {
    return json({ error: "NON_MONOTONIC_BUILD", latest_build: outcome.latestBuild }, 400);
  }
  if (outcome.kind === "floor_not_good") {
    return json(
      { error: "INVALID_FLOOR", message: "floor must reference a release marked good" },
      400,
    );
  }
  if (outcome.kind === "idempotent") {
    return json({ release: outcome.release, created: false }, 200);
  }

  console.info(
    JSON.stringify({
      event: "ci_register_release",
      build: outcome.release.build,
      commit_sha: oidc.sha,
      run_id: oidc.runId,
      canary_rollout_id: outcome.canaryRolloutId,
      ...(outcome.canarySkipReason ? { canary_skip_reason: outcome.canarySkipReason } : {}),
    }),
  );

  return json(
    {
      release: outcome.release,
      created: true,
      canary_rollout_id: outcome.canaryRolloutId,
    },
    201,
  );
}
