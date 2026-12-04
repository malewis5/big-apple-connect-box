import {
  createRemoteJWKSet,
  jwtVerify,
  type CryptoKey,
  type JWTVerifyGetKey,
  type KeyObject,
} from "jose";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const GITHUB_JWKS_URL = new URL(`${GITHUB_OIDC_ISSUER}/.well-known/jwks`);
const SHA40_RE = /^[0-9a-f]{40}$/;
const ALLOWED_EVENTS = new Set(["push", "schedule", "workflow_dispatch"]);

const defaultJwks = createRemoteJWKSet(GITHUB_JWKS_URL);

export interface GitHubOidcPolicy {
  readonly audience: string;
  readonly repositoryId: string;
  readonly ref: string;
  readonly workflowRef: string;
  readonly environment: string;
}

// Hard-coded trust root (not overridable via env vars).
export const PRODUCTION_OIDC_POLICY: GitHubOidcPolicy = {
  audience: "https://fleet.bigappleconnect.com",
  repositoryId: "1455771623",
  ref: "refs/heads/main",
  workflowRef:
    "malewis5/big-apple-connect-box/.github/workflows/box-image.yml@refs/heads/main",
  environment: "fleet-signing",
};

export interface VerifiedGitHubOidc {
  sha: string;
  runId: string | null;
}

export class OidcAuthError extends Error {
  readonly status: 401 | 403;
  readonly code: string;

  constructor(status: 401 | 403, code: string, message: string) {
    super(message);
    this.name = "OidcAuthError";
    this.status = status;
    this.code = code;
  }
}

export async function verifyGitHubOidcRequest(
  req: Request,
  options: {
    policy?: GitHubOidcPolicy;
    key?: JWTVerifyGetKey | CryptoKey | KeyObject;
    now?: Date;
  } = {},
): Promise<VerifiedGitHubOidc> {
  const auth = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match?.[1]) {
    throw new OidcAuthError(401, "MISSING_BEARER_TOKEN", "Missing Authorization: Bearer token");
  }

  const policy = options.policy ?? PRODUCTION_OIDC_POLICY;
  const key = options.key ?? defaultJwks;

  let payload: Record<string, unknown>;
  try {
    const res = await jwtVerify(match[1], key as JWTVerifyGetKey, {
      issuer: GITHUB_OIDC_ISSUER,
      audience: policy.audience,
      currentDate: options.now,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat"],
      maxTokenAge: "10m",
    });
    payload = res.payload as Record<string, unknown>;
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "UNKNOWN";
    console.error(JSON.stringify({ event: "github_oidc_verify_failed", jose_code: code }));
    throw new OidcAuthError(401, "INVALID_OIDC_TOKEN", "GitHub OIDC JWT verification failed");
  }

  if (String(payload.repository_id ?? "") !== policy.repositoryId) {
    throw new OidcAuthError(403, "REPO_MISMATCH", "OIDC repository_id is not allowed");
  }
  if (payload.ref !== policy.ref) {
    throw new OidcAuthError(403, "REF_MISMATCH", "OIDC ref must be refs/heads/main");
  }
  if (payload.workflow_ref !== policy.workflowRef) {
    throw new OidcAuthError(403, "WORKFLOW_MISMATCH", "OIDC workflow_ref is not allowed");
  }
  if (payload.environment !== policy.environment) {
    throw new OidcAuthError(403, "ENVIRONMENT_MISMATCH", "OIDC environment must be fleet-signing");
  }
  if (typeof payload.event_name !== "string" || !ALLOWED_EVENTS.has(payload.event_name)) {
    throw new OidcAuthError(403, "EVENT_NOT_ALLOWED", "OIDC event_name is not allowed");
  }
  if (typeof payload.sha !== "string" || !SHA40_RE.test(payload.sha)) {
    throw new OidcAuthError(403, "INVALID_SHA", "OIDC token missing valid 40-char commit sha");
  }

  return {
    sha: payload.sha,
    runId: typeof payload.run_id === "string" ? payload.run_id : null,
  };
}
