import { mock } from "node:test";
import type { ClaimResult } from "../claims/claim.ts";

export function AccountHeader() { return null; }
export const currentUser = mock.fn<() => Promise<{ id: string; email: string } | null>>();
export const claimAction = mock.fn<(form: FormData) => Promise<ClaimResult>>();
export const currentUserId = mock.fn<() => Promise<string | null>>();
export const getDatabasePool = mock.fn(() => null);
