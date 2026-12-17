import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { before, after, describe, it } from "node:test";
import { toNextJsHandler } from "better-auth/next-js";
import { Pool } from "pg";
import { migrateDatabase } from "../../db/migrate.ts";
import { createAuth } from "../auth/create.ts";
import { temporaryPostgres } from "../db/test-postgres.ts";
import { handleUploadPolicy, handleDeleteBoxView, handleIngest, handleProvisionBox } from "../measurements/handlers.ts";
import { hashToken } from "../measurements/model.ts";
import { PostgresMeasurementsStore } from "../measurements/postgres-store.ts";
import { round, scan } from "../measurements/wire-fixture.ts";
import { claimBox } from "./claim.ts";
import { generateClaimKey, formatClaimKey } from "./key.ts";

const bin = process.env.BAC_TEST_POSTGRES_BIN;
const url = bin ? temporaryPostgres(bin) : null;

describe("Box claims on disposable PostgreSQL", { skip: !url }, () => {
  const pool = new Pool({ connectionString: url ?? undefined });
  const store = new PostgresMeasurementsStore(pool);
  const secret = randomBytes(32).toString("hex");
  const ctx = { store, provisionApiKey: "local-bench" };
  const baseURL = "http://localhost:3000";
  const makeAccount = async (): Promise<{ id: string; email: string }> => {
    const email = `${randomUUID()}@example.com`;
    const { rows } = await pool.query(`INSERT INTO auth_user (name, email, "emailVerified")
      VALUES ('Test', $1, true) RETURNING id, email`, [email]);
    return rows[0];
  };
  const req = (token: string, body?: unknown) => new Request(baseURL, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const provision = async () => {
    const key = generateClaimKey(), ingest = randomUUID(), id = randomUUID();
    const payload = { box_id: id, claim_key_hash: hashToken(key), ingest_token_hash: hashToken(ingest) };
    const register = () => handleProvisionBox(req(ctx.provisionApiKey, payload), ctx);
    const result = await register();
    assert.equal(result.status, 201);
    const json = await result.json();
    assert.equal(json.box_id, id);
    assert.equal("claim_key_hash" in json, false);
    return { key, ingest, id, payload, register };
  };
  const signedIn = (key: string, account: { id: string }, ip: string = randomUUID()) =>
    claimBox(pool, secret, account.id, ip, key);
  before(async () => { await migrateDatabase(pool); });
  after(async () => { await pool.end(); });

  it("requires verified claiming before heartbeat or measurements, including after registration retry", async () => {
    const { key, ingest, id, payload, register } = await provision();
    assert.equal((await register()).status, 201);
    assert.equal((await handleProvisionBox(req(ctx.provisionApiKey, { ...payload, box_id: randomUUID() }), ctx)).status, 409);
    assert.equal((await handleProvisionBox(req(ctx.provisionApiKey, { ...payload, view_token_hash: hashToken("legacy") }), ctx)).status, 400);
    assert.equal((await handleUploadPolicy(req("unknown"), ctx)).status, 401);
    const policy = await handleUploadPolicy(req(ingest), ctx);
    assert.equal(policy.headers.get("cache-control"), "no-store");
    assert.deepEqual(await policy.json(), { upload_since: null });
    const heartbeat = { schema: 1, app_version: "dev" };
    const batch = { ...heartbeat, rounds: [{ ...round, at: new Date(Date.now() - 60000).toISOString() }] };
    for (const body of [heartbeat, batch]) assert.equal((await handleIngest(req(ingest, body), ctx)).status, 403);
    assert.equal(await store.ingestByTokenHash(hashToken(ingest), { schema: 1, app_version: "dev", rounds: [round], scans: [] }), null);
    assert.deepEqual((await pool.query(`SELECT last_seen_at, app_version, owner_id FROM boxes WHERE box_id=$1`, [id])).rows,
      [{ last_seen_at: null, app_version: null, owner_id: null }]);
    const owner = await makeAccount(), other = await makeAccount();
    assert.deepEqual(await signedIn(formatClaimKey(key).toLowerCase(), owner), { status: "claimed", boxId: id });
    assert.equal((await register()).status, 201);
    const permission = await (await handleUploadPolicy(req(ingest), ctx)).json();
    assert.ok(permission.upload_since);
    assert.equal((await handleIngest(req(ingest, batch), ctx)).status, 403);
    batch.rounds[0].at = permission.upload_since;
    assert.equal((await store.listOwnedBoxes(owner.id))[0].status, "waiting");
    assert.equal((await handleIngest(req(ingest, heartbeat), ctx)).status, 200);
    assert.equal((await store.listOwnedBoxes(owner.id))[0].has_measurements, false);
    assert.deepEqual((await (await handleIngest(req(ingest, batch), ctx)).json()).accepted, { rounds: 1, scans: 0 });
    const report = await store.getOwnedBoxReport(owner.id, id, 7);
    assert.equal(report?.reachability.total_rounds, 1);
    assert.equal((await store.listOwnedBoxes(owner.id))[0].has_measurements, true);
    assert.equal(await store.getOwnedBoxReport(other.id, id, 7), null);
    assert.equal(await store.getBoxViewByTokenHash(hashToken(key), 7), null);
    assert.equal((await handleDeleteBoxView(formatClaimKey(key) + "xxx", ctx)).status, 404);
    assert.equal(await store.deleteBoxByViewTokenHash(hashToken(key)), false);
    assert.equal((await signedIn(key, owner)).status, "owned");
    assert.equal((await signedIn(key, other)).status, "taken");
    const second = await provision();
    assert.equal((await signedIn(second.key, owner)).status, "claimed");
    assert.deepEqual((await store.listOwnedBoxes(owner.id)).map(b => b.box_id).sort(), [id, second.id].sort());
  });

  it("only shares synchronized measurements that started in the current consent window", async () => {
    const { id, key, ingest, register } = await provision();
    const owner = await makeAccount(), other = await makeAccount();
    const poll = async () => (await handleUploadPolicy(req(ingest), ctx)).json();
    const heartbeat = { schema: 1 as const, app_version: "dev", rounds: [], scans: [] };
    const send = async (rows: object) => (await handleIngest(req(ingest, { ...heartbeat, ...rows }), ctx)).status;
    assert.equal(await store.setUploadsEnabled(owner.id, id, true), false);
    assert.equal((await signedIn(key, owner)).status, "claimed");
    assert.equal((await pool.query("SELECT upload_since = claimed_at AS ok FROM boxes WHERE box_id=$1", [id])).rows[0].ok, true);

    // Include a fractional millisecond: the wire cutoff must round up, not down.
    await pool.query(`UPDATE boxes SET claimed_at = '2026-01-01 00:00:00.123456Z', upload_since = '2026-01-01 00:00:00.123456Z'
                      WHERE box_id=$1`, [id]);
    const at = "2026-01-01T00:00:00.124Z", before = "2026-01-01T00:00:00.123Z";
    assert.deepEqual(await poll(), { upload_since: at });
    const current = { ...round, at };
    const spanning = { ...scan, started_at: before, completed_at: at };
    assert.equal(await send({ rounds: [current], scans: [spanning] }), 403);
    assert.equal(await send({ rounds: [{ ...current, clock_synchronized: false }] }), 403);
    assert.equal(await send({ scans: [{ ...spanning, started_at: at, clock_synchronized: false }] }), 403);
    assert.equal((await store.listOwnedBoxes(owner.id))[0].status, "waiting");
    assert.equal(await send({ rounds: [current] }), 200);
    assert.equal(await store.setUploadsEnabled(other.id, id, false), false);
    assert.equal(await store.setUploadsEnabled(owner.id, id, false), true);
    assert.equal(await store.setUploadsEnabled(owner.id, id, false), true);
    assert.equal((await signedIn(key, owner)).status, "owned");
    assert.equal((await register()).status, 201);
    assert.deepEqual(await poll(), { upload_since: null });
    assert.equal(await send({}), 403);
    assert.equal(await store.ingestByTokenHash(hashToken(ingest), heartbeat), null);
    assert.equal((await store.listOwnedBoxes(owner.id))[0].has_measurements, true);
    assert.equal(await store.setUploadsEnabled(other.id, id, true), false);

    // The Pi can miss this entire pause offline. A stale batch reaching the
    // write lock after resume must still be rejected, without losing history.
    const paused = { ...round, at: (await pool.query("SELECT clock_timestamp() AS t")).rows[0].t.toISOString() };
    assert.equal(await send({ rounds: [paused] }), 403);
    assert.equal(await store.setUploadsEnabled(owner.id, id, true), true);
    const resumed = await poll();
    assert.ok(resumed.upload_since > paused.at);
    assert.equal(await store.setUploadsEnabled(owner.id, id, true), true);
    assert.deepEqual(await poll(), resumed);
    assert.equal(await store.ingestByTokenHash(hashToken(ingest), { ...heartbeat, rounds: [paused] }), null);
    assert.equal(await send({ rounds: [current] }), 403);
    assert.equal(await send({ scans: [{ ...scan, started_at: resumed.upload_since, completed_at: resumed.upload_since }] }), 200);
    const counts = await pool.query(`SELECT (SELECT count(*)::int FROM rounds WHERE box_id=$1) AS rounds,
      (SELECT count(*)::int FROM scans WHERE box_id=$1) AS scans`, [id]);
    assert.deepEqual(counts.rows, [{ rounds: 1, scans: 1 }]);
  });

  it("keeps old reports readable and deletable without authorizing new data or claims", async () => {
    const id = randomUUID(), ingest = randomUUID(), view = randomUUID();
    const tokenHash = hashToken(ingest);
    await store.provisionBox({
      box_id: id, ingest_token_hash: tokenHash, view_token_hash: hashToken(view), development: null, isp: null,
    });
    assert.deepEqual(await (await handleUploadPolicy(req(ingest), ctx)).json(), { upload_since: null });
    assert.equal((await handleIngest(req(ingest, { schema: 1, app_version: "old" }), ctx)).status, 403);
    assert.equal(await store.ingestByTokenHash(tokenHash, { schema: 1, app_version: "old", rounds: [], scans: [] }), null);
    assert.equal((await signedIn(view, await makeAccount())).status, "invalid");
    assert.equal((await store.getBoxViewByTokenHash(hashToken(view), 7))?.box_id, id);
    assert.equal(await store.deleteBoxByViewTokenHash(hashToken(view)), true);
    assert.equal(await store.getBoxViewByTokenHash(hashToken(view), 7), null);
  });

  it("signs in on another device without assigning a box or enabling uploads", async () => {
    const { key, ingest } = await provision();
    const email = `${randomUUID()}@example.com`;
    const links: string[] = [];
    const auth = createAuth({ database: pool, baseURL, secret, sendMagicLink: ({ url }) => { links.push(url); } });
    await auth.api.signInMagicLink({
      body: { email, callbackURL: "/claim", errorCallbackURL: "/sign-in?next=/claim" },
      headers: new Headers({ origin: baseURL }),
    });
    const [link] = links;
    assert.ok(link && !link.includes(key) && !link.includes(hashToken(key)) && !link.includes(email));
    const { GET } = toNextJsHandler(auth);
    const response = await GET(new Request(link));
    assert.equal(response.headers.get("location"), `${baseURL}/claim`);
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    assert.ok(session?.user.emailVerified);
    const reused = await GET(new Request(link));
    const expired = new URL(reused.headers.get("location")!);
    assert.equal(expired.pathname, "/sign-in");
    assert.equal(expired.searchParams.get("next"), "/claim");
    assert.equal(expired.searchParams.get("error"), "INVALID_TOKEN");
    assert.deepEqual(await store.listOwnedBoxes(session.user.id), []);
    assert.deepEqual(await store.uploadPolicy(hashToken(ingest)), { upload_since: null });
    assert.equal((await signedIn(key, session.user)).status, "claimed");
  });

  it("rejects unverified users and lets only one concurrent claimant win", async () => {
    const { key, id, ingest } = await provision();
    const unverified = await makeAccount();
    await pool.query(`UPDATE auth_user SET "emailVerified" = false WHERE id=$1`, [unverified.id]);
    assert.equal((await signedIn(key, unverified)).status, "changed");
    assert.deepEqual(await store.uploadPolicy(hashToken(ingest)), { upload_since: null });
    const a = await makeAccount(), b = await makeAccount();
    const results = await Promise.all([signedIn(key, a), signedIn(key, b)]);
    assert.deepEqual(results.map(r => r.status).sort(), ["claimed", "taken"]);
    const winner = results[0].status === "claimed" ? a : b;
    const before = await pool.query("SELECT owner_id, claimed_at FROM boxes WHERE box_id=$1", [id]);
    assert.equal(before.rows[0].owner_id, winner.id);
    assert.ok(before.rows[0].claimed_at);
    assert.deepEqual(await signedIn(key, winner), { status: "owned", boxId: id });
    assert.deepEqual((await pool.query("SELECT owner_id, claimed_at FROM boxes WHERE box_id=$1", [id])).rows, before.rows);
  });

  it("limits by account and address separately, with no raw identifiers or pending tickets", async () => {
    const ip = "192.0.2.32";
    const owner = await makeAccount(), other = await makeAccount();
    for (let i = 0; i < 20; i++) assert.equal((await signedIn("bad", owner, ip)).status, "invalid");
    assert.equal((await signedIn("bad", owner, "192.0.2.33")).status, "limited");
    assert.equal((await signedIn("bad", other, ip)).status, "limited");
    const { key } = await provision();
    assert.equal((await signedIn(key, owner, ip)).status, "limited");
    assert.equal((await pool.query("SELECT 1 FROM box_claim_limits WHERE bucket LIKE $1 OR bucket LIKE $2", [`%${ip}%`, `%${owner.id}%`])).rowCount, 0);
    assert.equal((await pool.query("SELECT to_regclass('public.pending_box_claims') AS tickets")).rows[0].tickets, null);
    await pool.query("UPDATE box_claim_limits SET expires_at = now() - interval '1 second'");
    assert.equal((await signedIn(key, owner, ip)).status, "claimed");
  });
});
