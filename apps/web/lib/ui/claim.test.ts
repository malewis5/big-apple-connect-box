import assert from "node:assert/strict";
import { after, afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { createElement as h } from "react";
import { cleanup, closeWindow, fireEvent, makeAgent, messages, render, screen } from "./test-env.ts";

Object.assign(globalThis, { self: window });
const fixture = fileURLToPath(new URL("./claim-fixture.ts", import.meta.url));
const loader = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" }, fsCache: false,
  alias: { "./actions": fixture, "@/lib/auth/client": fixture },
});
const { claimAction, authClient } = await loader.import<typeof import("./claim-fixture.ts")>(fixture);
const { ClaimEntry } = await loader.import<typeof import("../../app/(dashboard)/claim/claim-form.tsx")>(
  "../../app/(dashboard)/claim/claim-form.tsx",
);
const labels = messages.Claim;
const key = "abcd-2345-efgh";
const user = { id: "resident", email: "resident@example.org", emailVerified: true };
const entry = () => h(ClaimEntry, { labels, signIn: labels.signInTitle, header: messages.Dashboard.signOut, artwork: null });
const input = () => screen.getByRole<HTMLInputElement>("textbox", { name: labels.key });
const submit = () => screen.getByRole("button", { name: labels.confirm });

beforeEach(() => {
  authClient.useSession.mock.mockImplementation(() => ({ data: { user } }));
  claimAction.mock.mockImplementation(async () => ({ status: "invalid" }));
});
afterEach(() => { cleanup(); claimAction.mock.resetCalls(); });
after(() => closeWindow());

it("never shows the key or submits a claim before verified sign-in", () => {
  authClient.useSession.mock.mockImplementation(() => ({ isPending: true }));
  const view = render(entry());
  assert.equal(screen.queryByRole("textbox"), null);
  assert.equal(screen.queryByText(labels.signInTitle), null);
  for (const session of [{}, { data: { user: { ...user, emailVerified: false } } }]) {
    authClient.useSession.mock.mockImplementation(() => session);
    view.rerender(entry());
    assert.ok(screen.getByText(labels.signInTitle));
    assert.equal(screen.queryByRole("textbox"), null);
    assert.equal(screen.queryByRole("checkbox"), null);
  }
  assert.equal(claimAction.mock.callCount(), 0);
});

it("shows the account and notice together, then submits the private key once with consent", async () => {
  const agent = makeAgent();
  render(entry());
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

it("requires a fresh key and consent if the account changes", () => {
  const view = render(entry());
  fireEvent.change(input(), { target: { value: key } });
  fireEvent.click(screen.getByRole("checkbox"));
  authClient.useSession.mock.mockImplementation(() => ({ data: { user: { ...user, id: "other", email: "other@example.org" } } }));
  view.rerender(entry());
  assert.equal(input().value, "");
  assert.equal(screen.getByRole<HTMLInputElement>("checkbox").checked, false);
  assert.equal(claimAction.mock.callCount(), 0);
});

it("reports a changed session without claiming under another account", async () => {
  claimAction.mock.mockImplementationOnce(async () => ({ status: "changed" }));
  render(entry());
  fireEvent.change(input(), { target: { value: key } });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(submit());
  assert.equal((await screen.findByRole("alert")).textContent, labels.changed);
});
