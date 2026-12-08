import { randomInt } from "node:crypto";

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const pattern = new RegExp(`^([${ALPHABET}]{4})-?([${ALPHABET}]{4})$`);

export function normalizeSetupCode(input: string) {
  const trimmed = input.trim();
  if (!/^[a-z0-9-]+$/i.test(trimmed)) return null;
  const match = trimmed.toUpperCase().match(pattern);
  return match ? `${match[1]}-${match[2]}` : null;
}

export function generateSetupCode() {
  const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
