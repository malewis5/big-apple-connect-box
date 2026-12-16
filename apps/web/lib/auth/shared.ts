export const LINK_MINUTES = 10;

// Better Auth generates UUIDs. Other top-level slugs are not account pages.
export function isUserId(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
