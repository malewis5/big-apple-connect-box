import assert from "node:assert/strict";
import { after, afterEach, it } from "node:test";
import { createElement as h } from "react";
import { act, cleanup, loader, makeAgent, messages, render, screen, closeWindow } from "./test-env.ts";

const { default: SignupForm } = await loader.import<typeof import("../../app/signup/signup-form.tsx")>(
  "../../app/signup/signup-form.tsx",
);

const signup = messages.Home.signup;
const roles = Object.keys(signup.roles).map((value) => ({
  value,
  label: signup.roles[value as keyof typeof signup.roles],
}));

const labels = {
  emailLabel: signup.emailLabel,
  emailPlaceholder: signup.emailPlaceholder,
  roleLabel: signup.roleLabel,
  optional: signup.optional,
  roleChoose: signup.roleChoose,
  roles,
  honeypot: signup.honeypot,
  submit: signup.submit,
  submitting: signup.submitting,
  successTitle: signup.successTitle,
  privacy: h("span", null,
    "After you confirm, we send your email address and optional role to the project maintainer. ",
    h("a", { href: "/privacy" }, "Privacy and how to unsubscribe"),
  ),
};

afterEach(() => cleanup());
after(() => closeWindow());

it("names every signup control for an agent with the actions it needs", () => {
  const agent = makeAgent();
  render(h(SignupForm, { labels }));

  const entries = agent.snapshot().filter((entry) => !entry.offPage && entry.component !== "more");
  for (const entry of entries) assert.ok(entry.label, `${entry.component} ${entry.ref} has no name`);

  const email = entries.find((entry) => entry.label === labels.emailLabel);
  assert.ok(email, "email input is missing from the snapshot");
  assert.ok(email.actions.includes("setValue"));

  const role = entries.find((entry) => entry.component === "select");
  assert.ok(role, "role select is missing from the snapshot");
  assert.ok(role.label, "role select has no name");
  assert.ok(role.label.includes(labels.roleLabel));
  assert.ok(role.actions.includes("setValue"));
  assert.ok(role.actions.includes("clear"));

  const submit = entries.find((entry) => entry.label === labels.submit);
  assert.ok(submit, "submit button is missing from the snapshot");
  assert.ok(submit.actions.includes("press"));
  assert.equal(submit.confirm, labels.submit);
});

it("keeps the email address secret from the agent but lets it fill the field", async () => {
  const agent = makeAgent();
  render(h(SignupForm, { labels }));

  await act(async () => {
    const result = await agent.act({
      steps: [{ ref: labels.emailLabel, action: "setValue", args: ["Resident+test@example.org"] }],
    });
    assert.ok(result.ok, result.error?.message);
  });

  const input = screen.getByRole<HTMLInputElement>("textbox", { name: labels.emailLabel });
  assert.equal(input.value, "Resident+test@example.org");
  assert.ok(!JSON.stringify(agent.snapshot()).includes("Resident+test@example.org"));

  const entry = agent.snapshot().find((e) => e.label === labels.emailLabel);
  assert.equal(entry?.value, "[redacted]");
});

it("submits the chosen role, clears it, and refuses roles it doesn't offer", async () => {
  const agent = makeAgent();
  render(h(SignupForm, { labels }));
  const form = screen.getByRole<HTMLInputElement>("textbox", { name: labels.emailLabel }).closest("form");
  assert.ok(form);

  const role = agent.snapshot().find((entry) => entry.component === "select");
  assert.ok(role);
  const roleLabel = role.label;
  assert.ok(roleLabel);

  await act(async () => {
    const result = await agent.act({
      steps: [{ ref: roleLabel, action: "setValue", args: ["Advocate or community group"] }],
    });
    assert.ok(result.ok, result.error?.message);
  });
  assert.equal(new FormData(form).get("role"), "advocate");

  await act(async () => {
    const result = await agent.act({ steps: [{ ref: roleLabel, action: "clear" }] });
    assert.ok(result.ok, result.error?.message);
  });
  assert.equal(new FormData(form).get("role"), "", "clearing the role must empty the form value");

  await act(async () => {
    const refused = await agent.act({
      steps: [{ ref: roleLabel, action: "setValue", args: ["Landlord"] }],
    });
    assert.equal(refused.ok, false, "an unknown role must be refused");
  });
  assert.equal(new FormData(form).get("role"), "");
});

it("needs a person for submit, hides the honeypot, and links the privacy notice", async () => {
  const agent = makeAgent();
  render(h(SignupForm, { labels }));
  const form = screen.getByRole<HTMLInputElement>("textbox", { name: labels.emailLabel }).closest("form");
  assert.ok(form);

  const refused = await agent.act({ steps: [{ ref: labels.submit, action: "press" }] });
  assert.equal(refused.ok, false, "submit must be refused without approval");

  const honeypot = form.elements.namedItem("company") as HTMLInputElement;
  assert.ok(honeypot);
  assert.equal(honeypot.tabIndex, -1);
  assert.ok(honeypot.closest("[aria-hidden='true']"));

  const link = screen.getByRole("link", { name: "Privacy and how to unsubscribe" });
  assert.equal(link.getAttribute("href"), "/privacy");
});
