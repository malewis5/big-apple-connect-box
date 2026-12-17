import { createHmac, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { LINK_MINUTES } from "../auth/shared.ts";
import { hashToken } from "../measurements/model.ts";
import { normalizeClaimKey } from "./key.ts";

// Only the server constructs the account from a verified Better Auth session.
export type Account = { id: string; email: string };
export type ClaimResult =
  | { status: "available"; accountEmail: string | null }
  | { status: "invalid" | "taken" | "limited" | "expired" | "consent" | "email" | "failed" | "sent" | "changed" | "unavailable" }
  | { status: "owned" | "claimed"; boxId: string };

type SendLink = (options: { email: string; callbackURL: string; errorCallbackURL: string }) => Promise<void>;

export function claimService(pool: Pool, secret: string) {
  const digest = (scope: string, value: string) =>
    createHmac("sha256", secret).update(`${scope}:${value}`).digest("hex");
  const emailDigest = (email: string) => digest("email", email.trim().toLowerCase());

  // Shared by all server instances, including requests that never send email.
  // Store neither raw IP addresses nor email addresses in these buckets.
  async function allow(bucket: string, limit: number) {
    const { rowCount } = await pool.query(`
      INSERT INTO box_claim_limits (bucket, attempts, expires_at)
      VALUES ($1, 1, now() + interval '10 minutes')
      ON CONFLICT (bucket) DO UPDATE SET
        attempts = CASE WHEN box_claim_limits.expires_at <= now() THEN 1 ELSE box_claim_limits.attempts + 1 END,
        expires_at = CASE WHEN box_claim_limits.expires_at <= now() THEN excluded.expires_at ELSE box_claim_limits.expires_at END
      WHERE box_claim_limits.attempts < $2 OR box_claim_limits.expires_at <= now()
      RETURNING attempts`, [bucket, limit]);
    return rowCount === 1;
  }

  async function inspect(raw: string, ip: string, account: Account | null): Promise<ClaimResult> {
    if (!(await allow(digest("address", ip), 20))) return { status: "limited" };
    const key = raw.length <= 64 && normalizeClaimKey(raw);
    if (!key) return { status: "invalid" };
    const { rows: [box] } = await pool.query<{ box_id: string; owner_id: string | null }>(
      "SELECT box_id, owner_id FROM boxes WHERE claim_key_hash = $1", [hashToken(key)],
    );
    if (!box) return { status: "invalid" };
    if (!box.owner_id) return { status: "available", accountEmail: account?.email ?? null };
    return box.owner_id === account?.id ? { status: "owned", boxId: box.box_id } : { status: "taken" };
  }

  // Both paths use the same conditional update. The unique key fingerprint
  // remains burned so a printed key can never be reissued to a different box.
  // A concurrent claimant waits for the row lock and rechecks owner_id.
  async function assign(account: Account, credential: { keyHash: string } | { ticketHash: string }): Promise<ClaimResult> {
    const direct = "keyHash" in credential;
    const { rows: [box] } = await pool.query<{ box_id: string }>(`
      WITH won AS (
        UPDATE boxes SET owner_id = $1, claimed_at = now()
         WHERE owner_id IS NULL AND claim_key_hash IS NOT NULL
           AND EXISTS (SELECT 1 FROM auth_user WHERE id = $1 AND "emailVerified")
           AND ${direct ? "claim_key_hash = $2" : `box_id = (
             SELECT box_id FROM pending_box_claims WHERE ticket_hash = $2
               AND email_digest = $3 AND expires_at > now()
           )`}
         RETURNING box_id
      ), cleaned AS (
        DELETE FROM pending_box_claims WHERE box_id IN (SELECT box_id FROM won)
      ) SELECT box_id FROM won`, direct
      ? [account.id, credential.keyHash]
      : [account.id, credential.ticketHash, emailDigest(account.email)]);
    if (!box) return { status: direct ? "taken" : "expired" };
    return { status: "claimed", boxId: box.box_id };
  }

  async function submit(input: { key: string; email: string; consent: boolean; signedIn: boolean },
    ip: string, account: Account | null, send: SendLink): Promise<ClaimResult> {
    if (!input.consent) return { status: "consent" };
    const email = input.email.trim().toLowerCase();
    // Don't switch the receiving account if another tab signed in or out.
    if (input.signedIn !== !!account || (account && account.email.toLowerCase() !== email)) {
      return { status: "changed" };
    }
    const result = await inspect(input.key, ip, account);
    if (result.status !== "available") return result;
    const keyHash = hashToken(normalizeClaimKey(input.key)!);
    if (account) return assign(account, { keyHash });
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { status: "email" };
    if (!(await allow(emailDigest(email), 5))) return { status: "limited" };

    // Only an opaque, short-lived ticket crosses devices. No raw claim key,
    // email, box id or session-bound browser storage is needed in the link.
    const ticket = randomBytes(32).toString("base64url");
    const ticketHash = hashToken(ticket);
    const { rowCount } = await pool.query(`
      INSERT INTO pending_box_claims (ticket_hash, box_id, email_digest, expires_at)
      SELECT $1, box_id, $2, now() + $3 * interval '1 minute'
      FROM boxes WHERE claim_key_hash = $4 AND owner_id IS NULL`,
    [ticketHash, emailDigest(email), LINK_MINUTES, keyHash]);
    if (!rowCount) return { status: "taken" };
    try {
      await send({ email, callbackURL: `/claim/finish#${ticket}`, errorCallbackURL: "/claim#expired" });
    } catch {
      await pool.query("DELETE FROM pending_box_claims WHERE ticket_hash = $1", [ticketHash]);
      return { status: "failed" };
    }
    return { status: "sent" };
  }

  async function finish(ticket: string, account: Account | null): Promise<ClaimResult> {
    if (!account || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return { status: "expired" };
    return assign(account, { ticketHash: hashToken(ticket) });
  }

  async function prune() {
    await pool.query(`WITH expired AS (DELETE FROM pending_box_claims WHERE expires_at <= now())
                      DELETE FROM box_claim_limits WHERE expires_at <= now()`);
  }
  return { inspect, submit, finish, prune };
}
