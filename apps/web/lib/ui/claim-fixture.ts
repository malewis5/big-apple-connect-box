import { mock } from "node:test";
import type { ClaimResult } from "../claims/claim.ts";

// Stand in for the server boundary; exercise the form without sending email.
export const claimAction = mock.fn<(form: FormData) => Promise<ClaimResult>>();
