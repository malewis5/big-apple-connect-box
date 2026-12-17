import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const fixture = fileURLToPath(new URL("../ui/claim-fixture.ts", import.meta.url));
const loader = createJiti(import.meta.url, {
  fsCache: false,
  alias: {
    "@/lib/auth/server": fixture,
    "@/lib/measurements/postgres-store": fixture,
    "@": fileURLToPath(new URL("../../", import.meta.url)),
  },
});
const { currentUserId, getDatabasePool } = await loader.import<typeof import("../ui/claim-fixture.ts")>(fixture);
const { claimAction } = await loader.import<typeof import("../../app/(dashboard)/claim/actions.ts")>(
  "../../app/(dashboard)/claim/actions.ts",
);

it("rejects missing sessions, account changes and missing consent before looking up a key", async () => {
  const form = new FormData();
  form.set("account", "resident");
  form.set("consent", "yes");
  form.set("key", "ABCD-2345-EFGH");
  currentUserId.mock.mockImplementationOnce(async () => null);
  assert.equal((await claimAction(form)).status, "changed");
  currentUserId.mock.mockImplementationOnce(async () => "other");
  assert.equal((await claimAction(form)).status, "changed");
  currentUserId.mock.mockImplementation(async () => "resident");
  form.delete("consent");
  assert.equal((await claimAction(form)).status, "consent");
  assert.equal(getDatabasePool.mock.callCount(), 0);
  form.set("consent", "yes");
  assert.equal((await claimAction(form)).status, "unavailable");
  assert.equal(getDatabasePool.mock.callCount(), 1);
});
