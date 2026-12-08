// A box's setup status, read from Fleet's public status API. The setup code
// is printed on the box's QR sticker: 8 characters from an alphabet with no
// look-alikes (no 0, 1, I, L or O), usually written XXXX-XXXX.
//
// This file has no Next.js imports, so `node --test` can load it directly.

export const SETUP_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

const SETUP_CODE = new RegExp(`^[${SETUP_CODE_ALPHABET}]{8}$`);

export const DEFAULT_FLEET_API_URL = "https://fleet.bigappleconnect.com";

export type BoxState = "online" | "waiting" | "offline";

// What Fleet returns for a known code. Nothing in it identifies the box or
// the home it's in.
export type BoxStatus = {
  status: BoxState;
  last_seen: string | null;
  shipped_at: string | null;
  has_issue: boolean;
};

export type BoxStatusResult =
  | { kind: "found"; status: BoxStatus }
  | { kind: "not_found" }
  | { kind: "unavailable" };

// The code in its printed form (XXXX-XXXX), or null when it can't be one.
// Accepts any case, spaces around it, and the code with or without its hyphen.
export function normalizeSetupCode(input: string): string | null {
  const compact = input.trim().toUpperCase().replace(/-/g, "");
  if (!SETUP_CODE.test(compact)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

function isBoxStatus(value: unknown): value is BoxStatus {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const nullableString = (x: unknown) => x === null || typeof x === "string";
  return (
    (v.status === "online" || v.status === "waiting" || v.status === "offline") &&
    nullableString(v.last_seen) &&
    nullableString(v.shipped_at) &&
    typeof v.has_issue === "boolean"
  );
}

// Asks Fleet about one box. Only the four known fields are passed on, so a
// change upstream can't leak anything new to the browser.
export async function fetchBoxStatus(
  code: string,
  {
    baseUrl = process.env.FLEET_API_URL || DEFAULT_FLEET_API_URL,
    fetchImpl = fetch,
  }: { baseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<BoxStatusResult> {
  const normalized = normalizeSetupCode(code);
  if (!normalized) return { kind: "not_found" };

  const url = `${baseUrl.replace(/\/+$/, "")}/api/status/${encodeURIComponent(normalized)}`;
  try {
    const response = await fetchImpl(url, {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 404) return { kind: "not_found" };
    if (!response.ok) return { kind: "unavailable" };
    const body: unknown = await response.json();
    if (!isBoxStatus(body)) return { kind: "unavailable" };
    const { status, last_seen, shipped_at, has_issue } = body;
    return { kind: "found", status: { status, last_seen, shipped_at, has_issue } };
  } catch {
    return { kind: "unavailable" };
  }
}
