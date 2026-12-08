import assert from "node:assert/strict";
import { test } from "node:test";
import { DSQL_HOST_MISSING, dsqlConnection, dsqlHost } from "./dsql-pool.ts";

// Vercel's Aurora DSQL integration names the host PGHOST; the app's own name for
// it, DSQL_CLUSTER_ENDPOINT, still works and wins.
test("the host is DSQL_CLUSTER_ENDPOINT, else PGHOST, else nothing", () => {
  assert.equal(dsqlHost({ DSQL_CLUSTER_ENDPOINT: "a.dsql.us-east-1.on.aws", PGHOST: "b.dsql.us-east-1.on.aws" }), "a.dsql.us-east-1.on.aws");
  assert.equal(dsqlHost({ PGHOST: "b.dsql.us-east-1.on.aws" }), "b.dsql.us-east-1.on.aws");
  assert.equal(dsqlHost({ PGHOST: "" }), undefined);
  assert.equal(dsqlHost({}), undefined);
});

test("the user, database and port default to admin, postgres and 5432", () => {
  assert.deepEqual(dsqlConnection({ PGHOST: "h" }), { host: "h", port: 5432, user: "admin", database: "postgres" });
  assert.deepEqual(dsqlConnection({ PGHOST: "h", PGUSER: "u", PGDATABASE: "d", PGPORT: "5433" }), { host: "h", port: 5433, user: "u", database: "d" });
});

test("with no host it says which settings it looks for", () => {
  assert.throws(() => dsqlConnection({}), { message: DSQL_HOST_MISSING });
});
