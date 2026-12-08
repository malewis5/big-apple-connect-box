import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after } from "node:test";
import { DsqlStore, type Db } from "../app/dsql.ts";

// Run the store's SQL on a real relational engine. Only adapt dialect here; the
// DSQL-specific conflict model lives in dsql.test.ts, not in SQLite's writer lock.
export function sqlFleet(clock = () => new Date(0), before?: (sql: string) => void) {
  const sqlite = new DatabaseSync(":memory:");
  after(() => sqlite.close());
  const log: { sql: string; changed: number; params: unknown[] }[] = [];
  const stats = { released: 0 };
  const changes = sqlite.prepare("SELECT changes() AS n");
  const db: Db = {
    async query(sql, params = []) {
      const entry = { sql, changed: 0, params };
      log.push(entry);
      before?.(sql);
      const bindings = Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value as SQLInputValue]));
      const query = sql.replace("gen_random_uuid()", "(randomblob(16))").replaceAll("::int", "")
        .replace("FROM pending_boxes ON CONFLICT", "FROM pending_boxes WHERE true ON CONFLICT")
        .replace("DESC OFFSET", "DESC LIMIT -1 OFFSET");
      const rows = sqlite.prepare(query).all(bindings) as Awaited<ReturnType<Db["query"]>>["rows"];
      if (/^(DELETE|INSERT|UPDATE)/.test(sql)) entry.changed = Number(changes.get()!.n);
      return { rows };
    },
  };
  const pool = { ...db, connect: async () => ({ ...db, release() { stats.released++; } }) };
  return { sqlite, log, stats, store: new DsqlStore(pool, async () => {}, clock) };
}
