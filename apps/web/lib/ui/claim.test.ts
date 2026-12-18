import assert from "node:assert/strict";
import { after, afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { cleanup, closeWindow, fireEvent, makeAgent, messages, render, screen } from "./test-env.ts";

Object.assign(globalThis, { self: window });
const fixture = fileURLToPath(new URL("./claim-fixture.ts", import.meta.url));
const loader = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" }, fsCache: false,
  alias: {
    "./actions": fixture,
    "../account-header": fixture,
    "@/lib/auth/server": fixture,
    "next-intl/server": fileURLToPath(new URL("./dashboard-fixture.ts", import.meta.url)),
    "@": fileURLToPath(new URL("../../", import.meta.url)),
  },
});
const { claimAction, currentUser, currentUserId } = await loader.import<typeof import("./claim-fixture.ts")>(fixture);
const { default: ClaimPage } = await loader.import<typeof import("../../app/(dashboard)/claim/page.tsx")>(
  "../../app/(dashboard)/claim/page.tsx",
);
const { default: SignInPage } = await loader.import<typeof import("../../app/(dashboard)/sign-in/page.tsx")>(
  "../../app/(dashboard)/sign-in/page.tsx",
);
const labels = messages.Claim;
const key = "ABCD-2345-EFGH";
const user = { id: "resident", email: "resident@example.org" };
const input = () => screen.getByRole<HTMLInputElement>("textbox", { name: labels.key });
const submit = () => screen.getByRole("button", { name: labels.confirm });

beforeEach(() => {
  currentUser.mock.mockImplementation(async () => user);
  claimAction.mock.mockImplementation(async () => ({ status: "invalid" }));
});
afterEach(() => { cleanup(); claimAction.mock.resetCalls(); });
after(() => closeWindow());

it("redirects guests to ordinary sign-in before rendering a claim form", async () => {
  currentUser.mock.mockImplementationOnce(async () => null);
  await assert.rejects(ClaimPage(), { digest: "NEXT_REDIRECT;replace;/sign-in?next=/claim;307;" });
  assert.equal(claimAction.mock.callCount(), 0);
});

it("returns signed-in users to claim only for an explicit local destination", async () => {
  currentUserId.mock.mockImplementation(async () => user.id);
  for (const next of ["/claim", undefined, "/other", "https://example.org", ["/claim", "/other"]]) {
    const destination = next === "/claim" ? "/claim" : "/dashboard";
    const page = SignInPage({ params: Promise.resolve({}), searchParams: Promise.resolve({ next }) });
    await assert.rejects(page, { digest: `NEXT_REDIRECT;replace;${destination};307;` });
  }
});

it("shows the account and notice together, then submits the private key once with consent", async () => {
  const agent = makeAgent();
  render(await ClaimPage());
  assert.ok(screen.getByText(user.email));
  assert.ok(screen.getByText(labels.consentBody));
  assert.ok(screen.getByText(labels.disclosure));
  fireEvent.change(input(), { target: { value: key } });
  assert.ok(!JSON.stringify(agent.snapshot()).includes(key));
  assert.equal(agent.snapshot().find(e => e.label === labels.confirm)?.confirm, labels.confirm);
  fireEvent.click(submit());
  assert.equal(claimAction.mock.callCount(), 0);
  fireEvent.click(screen.getByRole("checkbox", { name: labels.agree }));
  fireEvent.click(submit());
  assert.equal((await screen.findByRole("alert")).textContent, labels.invalid);
  assert.equal(claimAction.mock.callCount(), 1);
  assert.deepEqual(Object.fromEntries(claimAction.mock.calls[0].arguments[0]), { account: user.id, key, consent: "yes" });
  assert.equal(input().value, key);
  assert.equal(location.search, "");
});

it("formats pasted and partial keys with dashes while typing", async () => {
  render(await ClaimPage());
  fireEvent.change(input(), { target: { value: "abcd2345efgh" } });
  assert.equal(input().value, "ABCD-2345-EFGH");
  fireEvent.change(input(), { target: { value: "  abcd 2345-efgh  " } });
  assert.equal(input().value, "ABCD-2345-EFGH");
  fireEvent.change(input(), { target: { value: "ab" } });
  assert.equal(input().value, "AB");
  fireEvent.change(input(), { target: { value: "abcd2" } });
  assert.equal(input().value, "ABCD-2");
  fireEvent.change(input(), { target: { value: "abcd2345efghJUNK" } });
  assert.equal(input().value, "ABCD-2345-EFGH");
});

it("requires a fresh key and consent if the account changes", async () => {
  const view = render(await ClaimPage());
  fireEvent.change(input(), { target: { value: key } });
  fireEvent.click(screen.getByRole("checkbox"));
  currentUser.mock.mockImplementation(async () => ({ id: "other", email: "other@example.org" }));
  view.rerender(await ClaimPage());
  assert.equal(input().value, "");
  assert.equal(screen.getByRole<HTMLInputElement>("checkbox").checked, false);
  assert.equal(claimAction.mock.callCount(), 0);
});

it("reports a changed session without claiming under another account", async () => {
  claimAction.mock.mockImplementationOnce(async () => ({ status: "changed" }));
  render(await ClaimPage());
  fireEvent.change(input(), { target: { value: key } });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(submit());
  assert.equal((await screen.findByRole("alert")).textContent, labels.changed);
});
