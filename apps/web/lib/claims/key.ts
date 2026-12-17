import { randomInt } from "node:crypto";

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const LENGTH = 12;
const VALID_KEY = new RegExp(`^[${ALPHABET}]{${LENGTH}}$`, "i");

export function normalizeClaimKey(input: string): string | null {
  const compact = input.replace(/[ -]/g, "");
  // Validate before uppercasing: some non-ASCII characters expand into letters.
  return VALID_KEY.test(compact) ? compact.toUpperCase() : null;
}

export function generateClaimKey(): string {
  // randomInt avoids modulo bias for the 31-symbol alphabet.
  let key = "";
  for (let i = 0; i < LENGTH; i++) key += ALPHABET[randomInt(ALPHABET.length)];
  return key;
}

export function formatClaimKey(canonical: string): string {
  if (normalizeClaimKey(canonical) !== canonical) {
    throw new Error("Expected a canonical Claim Key");
  }
  return `${canonical.slice(0, 4)}-${canonical.slice(4, 8)}-${canonical.slice(8)}`;
}
