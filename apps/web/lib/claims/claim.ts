import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import { hashToken } from "../measurements/model.ts";
import { normalizeClaimKey } from "./key.ts";

export type ClaimResult =
  | { status: "invalid" | "taken" | "limited" | "consent" | "failed" | "changed" | "unavailable" }
  | { status: "owned" | "claimed"; boxId: string };

// Count one submission per account and address across all server instances.
async function allow(pool: Pool, bucket: string) {
  const { rowCount } = await pool.query(`
    INSERT INTO box_claim_limits (bucket, attempts, expires_at)
    VALUES ($1, 1, now() + interval '10 minutes')
    ON CONFLICT (bucket) DO UPDATE SET
      attempts = CASE WHEN box_claim_limits.expires_at <= now() THEN 1 ELSE box_claim_limits.attempts + 1 END,
      expires_at = CASE WHEN box_claim_limits.expires_at <= now() THEN excluded.expires_at ELSE box_claim_limits.expires_at END
    WHERE box_claim_limits.attempts < 20 OR box_claim_limits.expires_at <= now()`, [bucket]);
  return rowCount === 1;
}

export async function claimBox(
  pool: Pool,
  secret: string,
  accountId: string,
  ip: string | null,
  key: string,
): Promise<ClaimResult> {
  const bucket = (value: string) => createHmac("sha256", secret).update(value).digest("hex");
  if (!await allow(pool, bucket(`account:${accountId}`))) return { status: "limited" };
  if (ip && !await allow(pool, bucket(`address:${ip}`))) return { status: "limited" };
  await pool.query("DELETE FROM box_claim_limits WHERE expires_at <= now()");

  const canonical = key.length <= 64 && normalizeClaimKey(key);
  if (!canonical) return { status: "invalid" };
  const hash = hashToken(canonical);
  // PostgreSQL rechecks owner_id under the row lock. Keep the unique fingerprint
  // after assignment so the printed key can never be issued to another box.
  const { rows: [claimed] } = await pool.query<{ box_id: string }>(`
    UPDATE boxes SET owner_id = $1, claimed_at = now(), upload_since = now()
    WHERE claim_key_hash = $2 AND owner_id IS NULL
      AND EXISTS (SELECT 1 FROM auth_user WHERE id = $1 AND "emailVerified")
    RETURNING box_id`, [accountId, hash]);
  if (claimed) return { status: "claimed", boxId: claimed.box_id };

  // A retry after a lost response opens the existing report without claiming again.
  const { rows: [box] } = await pool.query<{ box_id: string; owner_id: string | null }>(
    "SELECT box_id, owner_id FROM boxes WHERE claim_key_hash = $1", [hash],
  );
  if (!box) return { status: "invalid" };
  if (!box.owner_id) return { status: "changed" };
  return box.owner_id === accountId ? { status: "owned", boxId: box.box_id } : { status: "taken" };
}
