import assert from "node:assert/strict";
import { after, afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { cleanup, closeWindow, fireEvent, makeAgent, messages, render, screen } from "./test-env.ts";

const fixture = fileURLToPath(new URL("./claim-fixture.ts", import.meta.url));
const loader = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" }, fsCache: false, tsconfigPaths: true,
  alias: { "./actions": fixture },
});
const { claimAction } = await loader.import<typeof import("./claim-fixture.ts")>(fixture);
const { ClaimForm } = await loader.import<typeof import("../../app/(dashboard)/claim/claim-form.tsx")>(
  "../../app/(dashboard)/claim/claim-form.tsx",
);
const labels = { ...messages.Claim, emailLabel: messages.Home.signup.emailLabel };
const key = "abcd-2345-efgh";
const address = "resident@example.org";
const button = (name: string) => screen.getByRole("button", { name });

beforeEach(() => {
  claimAction.mock.mockImplementation(async (form) => {
    if (form.get("intent") === "check") return { status: "invalid" };
    return { status: form.get("intent") === "email" ? "sent" : "changed" };
  });
});
afterEach(() => { cleanup(); claimAction.mock.resetCalls(); window.history.replaceState(null, "", "/"); });
after(() => closeWindow());

async function enterKey(email: string | null) {
  const agent = makeAgent();
  claimAction.mock.mockImplementationOnce(async () => ({ status: "available", accountEmail: email }));
  render(h(ClaimForm, { labels }));
  const input = screen.getByRole("textbox", { name: labels.key });
  fireEvent.change(input, { target: { value: key } });
  assert.ok(!JSON.stringify(agent.snapshot()).includes(key));
  fireEvent.click(button(labels.next));
  await screen.findByText(labels.consentBody);
  assert.ok(screen.getByText(labels.disclosure));
  assert.deepEqual(Object.fromEntries(claimAction.mock.calls[0].arguments[0]), { intent: "check", key });
  assert.equal(location.search, "");
  return agent;
}

it("prerenders the complete key step without checking an account", () => {
  const html = renderToStaticMarkup(h(ClaimForm, { labels }));
  assert.ok(html.includes('name="key"'));
  assert.ok(html.includes(labels.next));
  assert.ok(!html.includes(labels.checking));
  assert.ok(!html.includes('name="email"'));
  assert.equal(claimAction.mock.callCount(), 0);
});

it("reports an unavailable service on submit without discarding the key", async () => {
  claimAction.mock.mockImplementationOnce(async () => ({ status: "unavailable" }));
  render(h(ClaimForm, { labels }));
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: labels.key });
  fireEvent.change(input, { target: { value: key } });
  fireEvent.click(button(labels.next));
  await screen.findByText(labels.unavailable);
  assert.equal(input.value, key);
});

it("shows the notice before sending email and requires a fresh confirmation on retry", async () => {
  const agent = await enterKey(null);
  fireEvent.change(screen.getByRole("textbox", { name: labels.emailLabel }), { target: { value: address } });
  assert.ok(!JSON.stringify(agent.snapshot()).includes(address));
  assert.equal(agent.snapshot().find(e => e.label === labels.send)?.confirm, labels.send);
  fireEvent.click(button(labels.send));
  assert.equal(claimAction.mock.callCount(), 1, "required consent prevented the email");
  fireEvent.click(screen.getByRole("checkbox", { name: labels.agree }));
  fireEvent.click(button(labels.send));
  await screen.findByText(labels.sentTitle);
  assert.deepEqual(Object.fromEntries(claimAction.mock.calls[1].arguments[0]), {
    intent: "email", key, email: address, consent: "yes",
  });
  fireEvent.click(button(labels.retry));
  assert.equal(screen.getByRole<HTMLInputElement>("checkbox").checked, false);
  assert.equal(screen.getByRole<HTMLInputElement>("textbox").value, address);
});

it("shows the signed-in account, confirms without mail and handles a session change", async () => {
  const agent = await enterKey(address);
  assert.ok(screen.getByText(address));
  assert.equal(screen.queryByRole("textbox"), null);
  assert.equal(agent.snapshot().find(e => e.label === labels.confirm)?.confirm, labels.confirm);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(button(labels.confirm));
  assert.equal((await screen.findByRole("alert")).textContent, labels.changed);
  assert.deepEqual(Object.fromEntries(claimAction.mock.calls[1].arguments[0]), {
    intent: "confirm", key, email: address, consent: "yes",
  });
  fireEvent.click(button(labels.back));
  assert.equal(screen.getByRole<HTMLInputElement>("textbox", { name: labels.key }).value, "");
});

it("keeps an expired link or unknown key on the key step", async () => {
  window.history.replaceState(null, "", "/claim#expired");
  render(h(ClaimForm, { labels }));
  const notice = document.querySelector(location.hash);
  assert.equal(notice?.textContent, labels.expired);
  assert.ok(notice?.classList.contains("hidden") && notice.classList.contains("target:block"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "bad" } });
  fireEvent.click(button(labels.next));
  await screen.findByText(labels.invalid);
  assert.equal(screen.queryByText(labels.expired), null);
  assert.equal(screen.queryByRole("checkbox"), null);
  assert.equal(screen.queryByRole("textbox", { name: labels.emailLabel }), null);
});
