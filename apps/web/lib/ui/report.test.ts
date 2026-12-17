import assert from "node:assert/strict";
import { after, afterEach, describe, it, mock } from "node:test";
import { createElement as h } from "react";
import type { BoxViewData } from "../measurements/model.ts";
import {
  act, cleanup, fireEvent, loader, makeAgent, messages, render, screen, waitFor, closeWindow,
} from "./test-env.ts";

const { default: MeasurementsPanel } = await loader.import<typeof import("../../app/b/[token]/measurements-panel.tsx")>(
  "../../app/b/[token]/measurements-panel.tsx",
);
const { default: DeleteBoxControl } = await loader.import<typeof import("../../app/b/[token]/delete-box-control.tsx")>(
  "../../app/b/[token]/delete-box-control.tsx",
);
const { default: BoxDeletedGate } = await loader.import<typeof import("../../app/b/[token]/box-deleted-gate.tsx")>(
  "../../app/b/[token]/box-deleted-gate.tsx",
);

const bp = messages.BoxPage;
const token = "view_token_for_ui_tests_12345678";

const initial: BoxViewData = {
  box_id: "bac_test_0001",
  status: "online",
  development: "Queensbridge Houses",
  isp: "optimum",
  app_version: "0.2.3",
  last_seen_at: "2026-12-16T20:00:00.000Z",
  window_days: 7,
  scans: [
    {
      started_at: "2026-12-10T12:00:00.000Z",
      completed_at: "2026-12-10T12:00:20.000Z",
      version: "0.2.3",
      passed: true,
      download_throughput: 120.5,
      download_latency: 11.2,
      download_retransmission: 0.1,
      upload_throughput: 15.3,
      upload_latency: 12.4,
      link_type: "ethernet",
      link_speed_mbps: 1000,
    },
    {
      started_at: "2026-12-11T12:00:00.000Z",
      completed_at: "2026-12-11T12:00:20.000Z",
      version: "0.2.3",
      passed: false,
      download_throughput: null,
      download_latency: null,
      download_retransmission: null,
      upload_throughput: null,
      upload_latency: null,
      link_type: null,
      link_speed_mbps: null,
    },
  ],
  reachability: {
    total_rounds: 0,
    measured_rounds: 0,
    link_down_rounds: 0,
    no_route_rounds: 0,
    send_unreachable_rounds: 0,
    online_rounds: 0,
    isp_outage_rounds: 0,
    router_unreachable_rounds: 0,
    dns_outage_rounds: 0,
    ping_error_rounds: 0,
    uptime_pct: null,
    stretches: [],
  },
};

const labels = {
  boxIdLabel: bp.boxIdLabel,
  windowLabel: bp.windowLabel,
  windowError: bp.windowError,
  days7: bp.days7,
  days14: bp.days14,
  days30: bp.days30,
  metrics: bp.metrics,
  units: bp.units,
  actions: bp.actions,
  outages: bp.outages,
  scans: {
    toggleTemplate: bp.scans.toggle,
    when: bp.scans.when,
    download: bp.scans.download,
    upload: bp.scans.upload,
    failed: bp.scans.failed,
  },
};

const request = mock.fn<typeof fetch>();
globalThis.fetch = request;

afterEach(() => {
  cleanup();
  request.mock.resetCalls();
});
after(() => closeWindow());

describe("MeasurementsPanel", () => {
  it("shows measured connectivity and distinguishes local failures from missed checks", () => {
    const states = ["link_down", "no_route", "send_unreachable", "ping_error"] as const;
    const reachability = {
      ...initial.reachability, total_rounds: 7, measured_rounds: 6, online_rounds: 3,
      link_down_rounds: 1, no_route_rounds: 1, send_unreachable_rounds: 1,
      ping_error_rounds: 1, uptime_pct: 50,
      stretches: states.map(state => ({ state, boot_id: "boot", started_at: null,
        ended_at: null, duration_seconds: 60, rounds: 1 })),
    };
    render(h(MeasurementsPanel, { token, locale: "en", initial: { ...initial, reachability }, labels }));
    assert.ok(screen.getByText("50%"));
    assert.ok(screen.getByText("Online in 3 of 6 checks"));
    for (const label of [bp.outages.linkDown, bp.outages.noRoute, bp.outages.sendUnreachable, bp.outages.pingError]) {
      assert.ok(screen.getByText(label));
    }
  });

  it("shows zero observed connectivity with no route, not zero provider downtime", () => {
    const reachability: BoxViewData["reachability"] = {
      ...initial.reachability, total_rounds: 5, measured_rounds: 5, no_route_rounds: 5, uptime_pct: 0,
      stretches: [{ state: "no_route", boot_id: "boot", started_at: null,
        ended_at: null, duration_seconds: 240, rounds: 5 }],
    };
    render(h(MeasurementsPanel, { token, locale: "en", initial: { ...initial, reachability }, labels }));
    assert.ok(screen.getByText("0%"));
    assert.ok(screen.getByText("Online in 0 of 5 checks"));
    assert.ok(screen.getByText(bp.outages.noRoute));
    assert.equal(screen.queryByText(bp.metrics.noOutages), null);
  });

  it("does not show a percentage for unverified checks", () => {
    const reachability = { ...initial.reachability, total_rounds: 1, ping_error_rounds: 1 };
    render(h(MeasurementsPanel, { token, locale: "en", initial: { ...initial, reachability }, labels }));
    assert.ok(screen.getByText(bp.metrics.unverified));
    assert.equal(screen.queryByText(/%$/), null);
  });

  it("names every control for an agent with the actions it needs", () => {
    const agent = makeAgent();
    render(h(MeasurementsPanel, { token, locale: "en", initial, labels }));

    const entries = agent.snapshot().filter(
      (e) => !e.offPage && e.component !== "more" && e.component !== "closed",
    );
    for (const entry of entries) assert.ok(entry.label, `${entry.component} ${entry.ref} has no name`);

    const windowControl = entries.find((e) => e.label === labels.windowLabel);
    assert.ok(windowControl, "window control is missing from the snapshot");
    assert.ok(windowControl.actions.includes("setValue"));
    assert.ok(windowControl.items);
    assert.deepEqual(windowControl.items.map((i) => i.value), ["7", "14", "30"]);

    assert.ok(entries.some((e) => e.label === labels.actions.downloadCsv));
    assert.ok(entries.some((e) => e.label === labels.actions.print));

    const disclosure = entries.find((e) => e.label === "Speed tests (2)");
    assert.ok(disclosure, "speed-tests disclosure is missing from the snapshot");
    assert.ok(disclosure.actions.includes("press") || disclosure.actions.includes("setOpen"));

    const toggle = screen.getByRole("button", { name: "Speed tests (2)" });
    assert.ok(toggle.querySelector("[aria-hidden='true']"), "a distinct disclosure cue is missing");
  });

  it("fetches the chosen window and moves the checked range", async () => {
    request.mock.mockImplementation(async (input) => {
      const days = Number(/days=(\d+)/.exec(String(input))?.[1] ?? "7");
      return Response.json({ ...initial, window_days: days });
    });
    render(h(MeasurementsPanel, { token, locale: "en", initial, labels }));

    fireEvent.click(screen.getByRole("radio", { name: labels.days14 }));

    await waitFor(() => assert.equal(request.mock.callCount(), 1));
    const url = String(request.mock.calls[0].arguments[0]);
    assert.match(url, /days=14/);
    assert.match(url, /\/api\/v1\/boxes\//);
    await waitFor(() =>
      assert.equal(screen.getByRole("radio", { name: labels.days14 }).getAttribute("aria-checked"), "true"));
  });

  it("shows the window error and reverts the range when the fetch fails", async () => {
    request.mock.mockImplementation(async () => Response.json({}, { status: 500 }));
    render(h(MeasurementsPanel, { token, locale: "en", initial, labels }));

    fireEvent.click(screen.getByRole("radio", { name: labels.days30 }));

    await waitFor(() => assert.equal(request.mock.callCount(), 1));
    await waitFor(() => assert.equal(screen.getByRole("alert").textContent, labels.windowError));
    await waitFor(() =>
      assert.equal(screen.getByRole("radio", { name: labels.days7 }).getAttribute("aria-checked"), "true"));
  });

  it("opens the speed-test disclosure to reveal the rows", async () => {
    render(h(MeasurementsPanel, { token, locale: "en", initial, labels }));

    const toggle = screen.getByRole("button", { name: "Speed tests (2)" });
    fireEvent.click(toggle);

    await waitFor(() => {
      const region = screen.getByRole("region", { name: "Speed tests (2)" });
      assert.ok(region);
      assert.equal(region.querySelectorAll("tbody tr").length, 2);
    });
  });
});

describe("DeleteBoxControl", () => {
  const privacy = bp.privacy;
  const deleted = bp.states.deleted;

  function renderDelete() {
    return render(
      h(BoxDeletedGate, {
        deletedHeading: deleted.heading,
        deletedBody: deleted.body,
        children: h(DeleteBoxControl, { token, labels: privacy }),
      }),
    );
  }

  it("exposes the dialog to the agent and refuses the confirm without a person", async () => {
    const agent = makeAgent();
    renderDelete();

    const dialog = agent.snapshot().find((e) => e.component === "alert-dialog");
    assert.ok(dialog, "delete dialog is missing from the snapshot");
    assert.ok(dialog.actions.includes("press"));
    assert.equal(dialog.label, privacy.deleteButton, "the closed dialog is named by its trigger");

    const refused = await agent.act({
      steps: [{ ref: privacy.deleteButton, action: "press", args: [privacy.confirmButton] }],
    });
    assert.equal(refused.ok, false, "a marked confirm must be refused without approval");
    assert.equal(request.mock.callCount(), 0);

    fireEvent.click(screen.getByRole("button", { name: privacy.deleteButton }));
    await waitFor(() => screen.getByRole("alertdialog"));
    assert.equal(
      screen.getByRole("button", { name: privacy.confirmButton }).getAttribute("data-agent-confirm"),
      privacy.confirmPrompt,
    );
  });

  it("cancel closes the dialog, does nothing, and returns focus to the trigger", async () => {
    renderDelete();

    const trigger = screen.getByRole("button", { name: privacy.deleteButton });
    fireEvent.click(trigger);
    await waitFor(() => screen.getByRole("alertdialog"));

    fireEvent.click(screen.getByRole("button", { name: privacy.cancelButton }));
    await waitFor(() => assert.equal(screen.queryByRole("alertdialog"), null));
    assert.equal(document.activeElement, trigger);
    assert.equal(request.mock.callCount(), 0);
  });

  it("keeps the dialog open on a failed delete, then deletes on retry and moves focus", async () => {
    request.mock.mockImplementationOnce(async () => Response.json({}, { status: 500 }));
    request.mock.mockImplementation(async () => new Response(null, { status: 204 }));
    renderDelete();

    fireEvent.click(screen.getByRole("button", { name: privacy.deleteButton }));
    await waitFor(() => screen.getByRole("alertdialog"));

    const confirmButton = screen.getByRole("button", { name: privacy.confirmButton });
    await act(async () => { fireEvent.click(confirmButton); });
    await waitFor(() => assert.equal(screen.getByRole("alert").textContent, privacy.deleteError));
    assert.ok(screen.getByRole("alertdialog"), "the dialog must stay open after a failure");
    assert.equal(request.mock.callCount(), 1);

    await act(async () => { fireEvent.click(confirmButton); });
    await waitFor(() => assert.ok(screen.getByText(deleted.heading)));

    const status = screen.getByRole("status");
    await waitFor(() => assert.equal(document.activeElement, status));
    assert.equal(request.mock.callCount(), 2);
    assert.equal(String(request.mock.calls[1].arguments[0]), `/api/v1/boxes/${token}`);
    assert.equal(request.mock.calls[1].arguments[1]?.method, "DELETE");
  });
});
