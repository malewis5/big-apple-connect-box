import assert from "node:assert/strict";
import { test } from "node:test";
import { hourOf, STALE_HOURS, type BoxRow, type Health } from "../../../model.ts";
import { boxStatus } from "./status.ts";

const SEEN = "2026-12-07T18:00:00Z";
const SHIPPED = "2026-12-07T18:23:44.000Z";
const NOW = new Date("2026-12-07T19:00:00Z");
const CODE = "2345-ABCD";
const healthy: Health = { pings_24h: 24, last_ping_age_s: 5, last_scan_age_s: 100, last_scan_passed: true, db_mb: 21, last_error: "none" };
const box: BoxRow = {
  key: "private-key", pubkey: "private-pubkey", setup_code: CODE, first_seen: SEEN, last_seen: SEEN,
  shipped_at: null, post_ship_seen: false, health: healthy, version: "v1", uptime_s: 5, last_result: "up to date",
};

const lookup = (row: BoxRow) => async (code: string) => code === row.setup_code ? row : null;
const result = (patch: Partial<BoxRow> = {}, now = NOW) => boxStatus(CODE, lookup({ ...box, ...patch }), now);

test("normalizes the setup code and returns only the four public fields with no-store", async () => {
  for (const input of [CODE, " 2345-abcd ", "2345abcd", "2345ABCD"]) {
    const response = await boxStatus(input, lookup(box), NOW);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: "online", last_seen: SEEN, shipped_at: null, has_issue: false });
  }
});

test("unknown and malformed codes both return non-cacheable 404, and malformed codes are not looked up", async () => {
  for (const input of ["", "2345-ABCI", "2345-ABCL", "2345-ABCO", "2345-ABC1", "234-5ABCD", "2345--ABCD", "2345-ABC/", "2345-ABCſ"]) {
    const response = await boxStatus(input, async () => assert.fail("invalid code looked up"), NOW);
    assert.equal(response.status, 404, input);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const response = await boxStatus("9999-9999", lookup(box), NOW);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { error: "Not found" });
});

test("waiting takes precedence over staleness until after the first post-ship check-in", async () => {
  const late = new Date(Date.parse(SEEN) + 30 * 3_600_000);
  const shipped = { shipped_at: SHIPPED, health: { ...healthy, last_error: "dns" } } as const;
  assert.deepEqual(await (await result(shipped, late)).json(), { status: "waiting", shipped_at: SHIPPED, last_seen: SEEN, has_issue: true });
  assert.deepEqual(await (await result({ ...shipped, post_ship_seen: true }, late)).json(), { status: "offline", shipped_at: SHIPPED, last_seen: SEEN, has_issue: true });
  assert.deepEqual(await (await result({ ...shipped, post_ship_seen: true, last_seen: hourOf(late) }, late)).json(), {
    status: "online", shipped_at: SHIPPED, last_seen: hourOf(late), has_issue: true,
  });
});

test("a box is offline at the exact stale threshold; fresh check-ins stay online even with a health issue", async () => {
  const threshold = Date.parse(SEEN) + STALE_HOURS * 3_600_000;
  assert.equal((await (await result({ health: null }, new Date(threshold - 1))).json()).status, "online");
  assert.deepEqual(await (await result({}, new Date(threshold))).json(), { status: "offline", last_seen: SEEN, shipped_at: null, has_issue: false });
  assert.deepEqual(await (await result({ health: { ...healthy, last_scan_passed: false } })).json(), { status: "online", last_seen: SEEN, shipped_at: null, has_issue: true });
});
