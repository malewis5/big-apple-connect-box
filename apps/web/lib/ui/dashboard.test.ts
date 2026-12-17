import assert from "node:assert/strict";
import { after, afterEach, beforeEach, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { summarizeReachability, type OwnedBox } from "../measurements/model.ts";
import { act, cleanup, closeWindow, fireEvent, makeAgent, messages, render, screen, waitFor } from "./test-env.ts";

// Next Link's idle callback uses the browser's self alias.
Object.assign(globalThis, { self: window });
const fixture = fileURLToPath(new URL("./dashboard-fixture.ts", import.meta.url));
const loader = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" }, fsCache: false,
  alias: {
    "@/lib/auth/server": fixture,
    "@/lib/measurements/postgres-store": fixture,
    "next-intl/server": fixture,
    "@": fileURLToPath(new URL("../../", import.meta.url)),
  },
});
const { currentUserId, getMeasurementsStore, listOwnedBoxes, getOwnedBoxReport } =
  await loader.import<typeof import("./dashboard-fixture.ts")>(fixture);
const { OwnedBoxes } = await loader.import<typeof import("../../app/(dashboard)/dashboard/owned-boxes.tsx")>(
  "../../app/(dashboard)/dashboard/owned-boxes.tsx",
);
const { GET } = await loader.import<typeof import("../../app/api/dashboard/boxes/[boxId]/route.ts")>(
  "../../app/api/dashboard/boxes/[boxId]/route.ts",
);

const d = messages.Dashboard;
const bp = messages.BoxPage;
const waiting: OwnedBox = {
  box_id: "box_waiting", status: "waiting", last_seen_at: null, has_measurements: false,
  development: null, isp: null, app_version: null,
};
const online = { ...waiting, box_id: "box_online", status: "online" as const, last_seen_at: "2026-12-17T12:00:00Z" };
const collecting = { ...online, box_id: "box_collecting", has_measurements: true };
const offline = { ...collecting, box_id: "box_offline", status: "offline" as const };
const dashboard = (query: Record<string, string | string[]> = {}) => OwnedBoxes({ searchParams: Promise.resolve(query) });
const report = (boxId: string, days: number) => GET(
  new Request(`https://example.org/api/dashboard/boxes/${boxId}?days=${days}&userId=someone_else`),
  { params: Promise.resolve({ boxId }) },
);

beforeEach(() => {
  currentUserId.mock.mockImplementation(async () => "owner");
  listOwnedBoxes.mock.mockImplementation(async () => [waiting, online, collecting, offline]);
  getOwnedBoxReport.mock.mockImplementation(async (userId, id, days) => {
    const box = [collecting, offline].find((b) => b.box_id === id);
    if (!box || userId !== "owner") return null;
    const reachability = summarizeReachability(days === 14 ? [{
      boot_id: "boot", uptime_us: 1, at: online.last_seen_at, clock_synchronized: true,
      network: null, probes: [{ target: "1.1.1.1", outcome: "reply", error: null }], lookups: [],
    }] : []);
    return { ...box, window_days: days, scans: [], reachability };
  });
});
afterEach(() => {
  cleanup();
  for (const fn of [currentUserId, getMeasurementsStore, listOwnedBoxes, getOwnedBoxReport]) fn.mock.resetCalls();
});
after(() => closeWindow());

it("redirects signed-out visitors and rejects window reads before accessing the store", async () => {
  currentUserId.mock.mockImplementation(async () => null);
  await assert.rejects(dashboard(), { digest: /^NEXT_REDIRECT;replace;\/sign-in;/ });
  const response = await report(collecting.box_id, 7);
  assert.equal(response.status, 401);
  assert.match(response.headers.get("cache-control")!, /no-store/);
  assert.equal(getMeasurementsStore.mock.callCount(), 0);
});

it("offers the claim link, not a report or confirmation, for an empty account", async () => {
  listOwnedBoxes.mock.mockImplementation(async () => []);
  const agent = makeAgent();
  render(await dashboard({ claimed: "foreign" }));
  assert.deepEqual(listOwnedBoxes.mock.calls[0].arguments, ["owner"]);
  assert.equal(screen.getByRole("link", { name: d.claim }).getAttribute("href"), "/claim");
  assert.ok(agent.snapshot().some((item) => item.label === d.claim));
  assert.equal(screen.queryByRole("status"), null);
  assert.equal(getOwnedBoxReport.mock.callCount(), 0);
});

it("shows each box’s actual state and highlights the claimed one without implying a connection", async () => {
  listOwnedBoxes.mock.mockImplementation(async () => [collecting, waiting, online, offline]);
  render(await dashboard({ claimed: waiting.box_id }));
  assert.equal(screen.getByRole("status").textContent, d.claimed.replace("{id}", waiting.box_id));
  assert.ok(screen.getByText(d.waiting).closest('[aria-current="true"]'));
  assert.ok(screen.getByText(bp.setup.steps.ethernet));
  assert.equal(screen.getByRole("link", { name: d.addAnother }).getAttribute("href"), "/claim");
  for (const [box, label] of [[online, d.awaitingData], [collecting, d.collecting], [offline, d.offline]] as const) {
    assert.equal(screen.getByText(label).closest("a")?.getAttribute("href"), `/dashboard?box=${box.box_id}`);
  }
  assert.equal(getOwnedBoxReport.mock.callCount(), 0);
});

it("clears the claim URL immediately and dismisses the confirmation without losing the selection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  window.history.replaceState(null, "", `/dashboard?claimed=${online.box_id}&period=7#report`);
  t.after(() => window.history.replaceState(null, "", "/"));
  const historyLength = window.history.length;
  const view = render(await dashboard({ claimed: online.box_id }));
  assert.equal(screen.getByRole("status").textContent, d.claimed.replace("{id}", online.box_id));
  assert.equal(window.history.length, historyLength);
  assert.equal(location.pathname, "/dashboard");
  assert.equal(location.hash, "#report");
  const query = Object.fromEntries(new URLSearchParams(location.search));
  assert.deepEqual(query, { box: online.box_id, period: "7" });

  act(() => t.mock.timers.tick(5_000));
  assert.equal(screen.queryByRole("status"), null);
  assert.ok(screen.getByText(d.awaitingData).closest('[aria-current="true"]'));
  view.unmount();
  render(await dashboard(query));
  assert.equal(screen.queryByRole("status"), null);
  assert.ok(screen.getByText(d.awaitingData).closest('[aria-current="true"]'));
});

it("does not treat a check-in as a measurement or a box selection as a new claim", async () => {
  render(await dashboard({ box: online.box_id }));
  assert.ok(screen.getByText(d.awaitingData).closest('[aria-current="true"]'));
  assert.equal(screen.queryByRole("status"), null);
  assert.equal(screen.queryByText(bp.metrics.download), null);
  assert.equal(getOwnedBoxReport.mock.callCount(), 0);
});

it("ignores a foreign claim ID, reads only the owner's selected report, and keeps old data available offline", async () => {
  listOwnedBoxes.mock.mockImplementation(async () => [offline, online]);
  render(await dashboard({ claimed: "foreign", userId: "someone_else" }));
  assert.deepEqual(getOwnedBoxReport.mock.calls[0].arguments, ["owner", offline.box_id, 7]);
  assert.ok(!document.body.textContent?.includes("foreign"));
  assert.ok(screen.getByText(bp.states.offline.note));
  assert.ok(screen.getByText(bp.metrics.download));
  assert.ok(screen.getByText(d.printWarning));
  assert.equal(screen.queryByText(bp.privateLink), null);
  assert.equal(screen.queryByText(bp.privacy.deleteButton), null);
  assert.equal(document.querySelector('a[href^="/b/"]'), null);
});

it("reuses the report range control with the owner endpoint only", async () => {
  const request = mock.fn<typeof fetch>(async () => report(collecting.box_id, 14));
  const original = globalThis.fetch;
  globalThis.fetch = request;
  try {
    render(await dashboard({ box: collecting.box_id }));
    fireEvent.click(screen.getByRole("radio", { name: bp.days14 }));
    await waitFor(() => assert.equal(getOwnedBoxReport.mock.callCount(), 2));
    assert.equal(request.mock.calls[0].arguments[0], `/api/dashboard/boxes/${collecting.box_id}?days=14`);
    assert.deepEqual(getOwnedBoxReport.mock.calls[1].arguments, ["owner", collecting.box_id, 14]);
    assert.ok(await screen.findByText("100%"));
    assert.equal(screen.getByRole("radio", { name: bp.days14 }).getAttribute("aria-checked"), "true");
  } finally {
    globalThis.fetch = original;
  }
});

it("checks ownership and the date range again for every read", async () => {
  assert.equal((await report(collecting.box_id, 31)).status, 400);
  assert.equal(getOwnedBoxReport.mock.callCount(), 0);
  const response = await report(collecting.box_id, 30);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control")!, /no-store/);
  assert.equal((await response.json()).window_days, 30);
  currentUserId.mock.mockImplementation(async () => "other");
  const unowned = await report(collecting.box_id, 30);
  assert.equal(unowned.status, 404);
  assert.equal(await unowned.text(), "");
  assert.equal((await report("missing", 30)).status, 404);
});

it("does not present a database error as an empty account", async () => {
  listOwnedBoxes.mock.mockImplementation(async () => { throw new Error("unavailable"); });
  render(await dashboard());
  assert.equal(screen.getByRole("status").textContent, d.unavailable);
  assert.equal(screen.queryByRole("link", { name: d.claim }), null);
});
