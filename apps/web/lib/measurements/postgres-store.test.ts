import assert from "node:assert/strict";
import { it } from "node:test";
import type { Pool } from "pg";
import { PostgresMeasurementsStore } from "./postgres-store.ts";
import { round, scan } from "./wire-fixture.ts";

// Exercise the actual transaction and child bindings offline. The optional
// store contract in store.test.ts covers SQL execution with a test database.
function transaction(failChild = false) {
  const statements: string[] = [];
  const packets: Record<string, unknown>[] = [];
  const client = {
    async query(sql: string, params: string[]) {
      statements.push(sql);
      if (sql.startsWith("SELECT box_id"))
        return { rows: [{ box_id: "test", since: 0 }] };
      if (sql.startsWith("INSERT INTO rounds")) {
        // Simulate a conflict on the first parent, returning only the second.
        return {
          rows: [
            {
              id: "42",
              boot_id: round.boot_id,
              uptime_us: String(round.uptime_us),
            },
          ],
        };
      }
      if (sql.startsWith("INSERT INTO scans")) {
        return {
          rows: [
            {
              id: "43",
              boot_id: scan.boot_id,
              uptime_us: String(scan.uptime_us),
            },
          ],
        };
      }
      if (sql.startsWith("INSERT INTO probes"))
        packets.push(...JSON.parse(params[0]));
      if (failChild && sql.startsWith("INSERT INTO scan_phases"))
        throw new Error("child rejected");
      return { rows: [] };
    },
    release() {
      statements.push("release");
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresMeasurementsStore(pool);
  const run = () =>
    store.ingestByTokenHash("test", {
      schema: 1,
      app_version: "dev",
      rounds: [{ ...round, uptime_us: 0 }, round],
      scans: [scan],
    });
  return { statements, packets, run };
}

it("binds child packets only to newly inserted parents", async () => {
  const { statements, packets, run } = transaction();
  assert.deepEqual(await run(), {
    box_id: "test",
    schema: 1,
    accepted: { rounds: 1, scans: 1 },
  });
  assert.deepEqual(packets, [
    ...round.probes.map((p) => ({ ...p, round_id: "42" })),
    ...scan.latency.map((p) => ({ ...p, scan_id: "43" })),
  ]);
  assert.equal(statements[0], "BEGIN");
  assert.deepEqual(statements.slice(-2), ["COMMIT", "release"]);
});

it("rolls back the entire batch on a child write failure", async () => {
  const { statements, run } = transaction(true);
  await assert.rejects(run, /child rejected/);
  assert.deepEqual(statements.slice(-2), ["ROLLBACK", "release"]);
  assert.ok(!statements.includes("COMMIT"));
});
