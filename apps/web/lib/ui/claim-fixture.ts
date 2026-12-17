import { mock } from "node:test";
import type { ClaimResult } from "../claims/claim.ts";

type Session = {
  data?: { user: { id: string; email: string; emailVerified: boolean } };
  isPending?: boolean;
  error?: Error;
};

export const authClient = { useSession: mock.fn<() => Session>() };
export const claimAction = mock.fn<(form: FormData) => Promise<ClaimResult>>();
export const currentUserId = mock.fn<() => Promise<string | null>>();
export const getDatabasePool = mock.fn(() => null);
