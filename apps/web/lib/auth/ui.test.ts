import assert from "node:assert/strict";
import { after, afterEach, it, mock } from "node:test";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";
import messages from "../../messages/en.json" with { type: "json" };

const { window } = new JSDOM("<!doctype html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});
Object.assign(globalThis, {
  __UI_SDK_STRICT__: true,
  window,
  location: window.location,
  document: window.document,
  getComputedStyle: window.getComputedStyle,
  requestAnimationFrame: window.requestAnimationFrame,
  cancelAnimationFrame: window.cancelAnimationFrame,
});
for (const key of Object.getOwnPropertyNames(window)) {
  if (/^HTML.*Element$|Event$/.test(key) || ["Node", "Element", "MutationObserver", "FormData"].includes(key)) {
    Object.assign(globalThis, { [key]: window[key] });
  }
}
window.Element.prototype.checkVisibility = function () { return !this.closest("[inert]"); };

const { act, cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
const { createAgent } = await import("@ui-sdk/react/agent");
let approved = false;
const agent = createAgent({ allow: (step) => !step.confirm || approved });
const request = mock.fn<typeof fetch>(async () => Response.json({ status: true }));
globalThis.fetch = request;
const loader = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true, fsCache: false });
const { default: SignInForm } = await loader.import<typeof import("../../app/(dashboard)/sign-in/sign-in-form")>(
  "../../app/(dashboard)/sign-in/sign-in-form.tsx",
);
const { SignOutButton } = await loader.import<typeof import("../../app/(dashboard)/dashboard/sign-out-button")>(
  "../../app/(dashboard)/dashboard/sign-out-button.tsx",
);

afterEach(() => {
  cleanup();
  request.mock.resetCalls();
});
after(() => window.close());

it("validates the email, requires approval to send and shows the magic-link confirmation", async () => {
  const labels = { ...messages.SignIn, emailLabel: messages.Home.signup.emailLabel };
  render(h(SignInForm, { labels, children: null }));
  const entries = agent.snapshot().filter((entry) => !entry.offPage);
  for (const entry of entries) assert.ok(entry.label, entry.component);
  for (const label of [labels.emailLabel, labels.submit]) assert.ok(entries.some((entry) => entry.label === label));
  const email = screen.getByRole<HTMLInputElement>("textbox", { name: labels.emailLabel });
  const submit = screen.getByRole("button", { name: labels.submit });
  assert.equal(submit.hasAttribute("aria-disabled"), false);
  fireEvent.click(submit);
  await waitFor(() => assert.equal(email.getAttribute("aria-invalid"), "true"));
  await act(async () => {
    const result = await agent.act({ steps: [{ ref: labels.emailLabel, action: "setValue", args: ["Test@example.org"] }] });
    assert.ok(result.ok, result.error?.message);
  });
  assert.equal(email.value, "Test@example.org");
  assert.ok(!JSON.stringify(agent.snapshot()).includes(email.value));
  const send = () => agent.act({ steps: [{ ref: labels.submit, action: "press" }] });
  assert.equal((await send()).ok, false);
  assert.equal(request.mock.callCount(), 0);
  approved = true;
  await act(async () => { assert.ok((await send()).ok); });
  const confirmation = await screen.findByRole("heading", { name: labels.sent });
  assert.ok(document.activeElement === confirmation);
  assert.ok(screen.getByText("test@example.org"));
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(String(request.mock.calls[0].arguments[1]?.body)), {
    email: "test@example.org", callbackURL: "/dashboard", errorCallbackURL: "/sign-in",
  });
  fireEvent.click(screen.getByRole("button", { name: labels.retry }));
  const retry = screen.getByRole<HTMLInputElement>("textbox", { name: labels.emailLabel });
  assert.ok(document.activeElement === retry);
  assert.equal(retry.value, "test@example.org");
  assert.equal(request.mock.callCount(), 1);
});

it("uses ordinary magic-link sign-in with a fixed return to the claim form", async () => {
  const labels = { ...messages.SignIn, emailLabel: messages.Home.signup.emailLabel };
  render(h(SignInForm, { labels, children: null, destination: "/claim" }));
  const email = "resident@example.org";
  fireEvent.change(screen.getByRole("textbox"), { target: { value: email } });
  fireEvent.click(screen.getByRole("button", { name: labels.submit }));
  await screen.findByRole("heading", { name: labels.sent });
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(String(request.mock.calls[0].arguments[1]?.body)), {
    email, callbackURL: "/claim", errorCallbackURL: "/sign-in?next=/claim",
  });
});

it("keeps Sign out available after a failed request", async () => {
  request.mock.mockImplementationOnce(async () => Response.json({}, { status: 503 }));
  const { signOut, signOutError } = messages.Dashboard;
  render(h(SignOutButton, { label: signOut, error: signOutError }));
  await act(async () => {
    const result = await agent.act({ steps: [{ ref: signOut, action: "press" }] });
    assert.ok(result.ok, result.error?.message);
  });
  assert.equal((await screen.findByRole("alert")).textContent, signOutError);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(screen.getByRole("button", { name: signOut }).hasAttribute("aria-disabled"), false);
});
