import { hasHealthIssue, STALE_HOURS, type FleetStore } from "../../../model.ts";
import { normalizeSetupCode } from "../../../setup-code.ts";

export type ResidentStatus = {
  status: "online" | "waiting" | "offline";
  last_seen: string | null;
  shipped_at: string | null;
  has_issue: boolean;
};

export async function boxStatus(
  input: string,
  lookup: FleetStore["boxBySetupCode"],
  now = new Date(),
) {
  const headers = { "Cache-Control": "no-store" };
  const code = normalizeSetupCode(input);
  const box = code ? await lookup(code) : null;
  if (!box) return Response.json({ error: "Not found" }, { status: 404, headers });

  const has_issue = hasHealthIssue(box);
  const stale = now.getTime() - Date.parse(box.last_seen) >= STALE_HOURS * 3_600_000;
  const status = box.shipped_at !== null && !box.post_ship_seen ? "waiting" : stale ? "offline" : "online";
  return Response.json({ status, last_seen: box.last_seen, shipped_at: box.shipped_at, has_issue } satisfies ResidentStatus, { headers });
}
