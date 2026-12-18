// Client-safe input formatting for the 12-character Claim Key. The server
// still rejects invalid alphabets and lengths; this only groups what was typed.
export function formatClaimKeyInput(input: string): string {
  const compact = input.replace(/[^0-9A-Za-z]/g, "").toUpperCase().slice(0, 12);
  return compact.match(/.{1,4}/g)?.join("-") ?? "";
}
