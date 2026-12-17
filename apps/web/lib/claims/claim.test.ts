import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { before, after, describe, it } from "node:test";
import { toNextJsHandler } from "better-auth/next-js";
import { Pool } from "pg";
import { migrateDatabase } from "../../db/migrate.ts";
import { createAuth } from "../auth/create.ts";
import { temporaryPostgres } from "../db/test-postgres.ts";
import { handleActivation, handleDeleteBoxView, handleIngest, handleProvisionBox } from "../measurements/handlers.ts";
import { hashToken } from "../measurements/model.ts";
import { PostgresMeasurementsStore } from "../measurements/postgres-store.ts";
import { round } from "../measurements/wire-fixture.ts";
import { claimService, type Account } from "./claim.ts";
import { generateClaimKey, formatClaimKey } from "./key.ts";

const bin = process.env.BAC_TEST_POSTGRES_BIN;
const url = bin ? temporaryPostgres(bin) : null;

describe("Box claims on disposable PostgreSQL", { skip: !url }, () => {
  const pool = new Pool({ connectionString: url ?? undefined });
  const store = new PostgresMeasurementsStore(pool);
  const secret = randomBytes(32).toString("hex");
  const claims = claimService(pool, secret);
  const ctx = { store, provisionApiKey: "local-bench" };
  const baseURL = "http://localhost:3000";
  const makeAccount = async (): Promise<Account> => {
    const email = `${randomUUID()}@example.com`;
    const { rows } = await pool.query(`INSERT INTO auth_user (name, email, "emailVerified")
      VALUES ('Test', $1, true) RETURNING id, email`, [email]);
    return rows[0];
  };
  const noEmail = async () => { assert.fail("Should not send email"); };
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
  const signedIn = (key: string, account: Account) => claims.submit(
    { key, email: account.email, consent: true, signedIn: true }, randomUUID(), account, noEmail,
  );
  before(async () => { await migrateDatabase(pool); });
  after(async () => { await pool.end(); });

  it("requires verified claiming before heartbeat or measurements, including after registration retry", async () => {
    const { key, ingest, id, payload, register } = await provision();
    assert.equal((await register()).status, 201);
    assert.equal((await handleProvisionBox(req(ctx.provisionApiKey, { ...payload, box_id: randomUUID() }), ctx)).status, 409);
    assert.equal((await handleProvisionBox(req(ctx.provisionApiKey, { ...payload, view_token_hash: hashToken("legacy") }), ctx)).status, 400);
    assert.equal((await handleActivation(req("unknown"), ctx)).status, 401);
    const activation = await handleActivation(req(ingest), ctx);
    assert.equal(activation.headers.get("cache-control"), "no-store");
    assert.deepEqual(await activation.json(), { active: false });
    const heartbeat = { schema: 1, app_version: "dev" };
    const batch = { ...heartbeat, rounds: [{ ...round, at: new Date(Date.now() - 60000).toISOString() }] };
    for (const body of [heartbeat, batch]) assert.equal((await handleIngest(req(ingest, body), ctx)).status, 403);
    assert.equal(await store.ingestByTokenHash(hashToken(ingest), { schema: 1, app_version: "dev", rounds: [round], scans: [] }), null);
    assert.deepEqual((await pool.query(`SELECT last_seen_at, app_version, owner_id FROM boxes WHERE box_id=$1`, [id])).rows,
      [{ last_seen_at: null, app_version: null, owner_id: null }]);
    const owner = await makeAccount(), other = await makeAccount();
    assert.deepEqual(await claims.inspect(key, "guest", null), { status: "available", accountEmail: null });
    assert.deepEqual(await claims.inspect(key, "signed-in", owner), { status: "available", accountEmail: owner.email });
    assert.equal((await claims.submit({key, email: owner.email, consent: false, signedIn: true}, "one", owner, noEmail)).status, "consent");
    assert.equal((await claims.submit({key, email: other.email, consent: true, signedIn: true}, "two", owner, noEmail)).status, "changed");
    assert.deepEqual(await signedIn(formatClaimKey(key).toLowerCase(), owner), { status: "claimed", boxId: id });
    assert.equal((await register()).status, 201);
    assert.deepEqual(await (await handleActivation(req(ingest), ctx)).json(), { active: true });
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

  it("keeps old reports readable and deletable without authorizing new data or claims", async () => {
    const id = randomUUID(), ingest = randomUUID(), view = randomUUID();
    const tokenHash = hashToken(ingest);
    await store.provisionBox({
      box_id: id, ingest_token_hash: tokenHash, view_token_hash: hashToken(view), development: null, isp: null,
    });
    assert.deepEqual(await (await handleActivation(req(ingest), ctx)).json(), { active: false });
    assert.equal((await handleIngest(req(ingest, { schema: 1, app_version: "old" }), ctx)).status, 403);
    assert.equal(await store.ingestByTokenHash(tokenHash, { schema: 1, app_version: "old", rounds: [], scans: [] }), null);
    assert.equal((await claims.inspect(view, "old-link", null)).status, "invalid");
    assert.equal((await store.getBoxViewByTokenHash(hashToken(view), 7))?.box_id, id);
    assert.equal(await store.deleteBoxByViewTokenHash(hashToken(view)), true);
    assert.equal(await store.getBoxViewByTokenHash(hashToken(view), 7), null);
  });

  it("binds a pending claim to the verified mailbox across browsers, without exposing the key", async () => {
    const { key, id } = await provision();
    const email = `${randomUUID()}@example.com`;
    const links: string[] = [];
    const auth = createAuth({ database: pool, baseURL, secret, sendMagicLink: ({ url }) => { links.push(url); } });
    const result = await claims.submit({ key, email, consent: true, signedIn: false }, "device-one", null, async body => {
      await auth.api.signInMagicLink({ body, headers: new Headers({ origin: baseURL }) });
    });
    assert.equal(result.status, "sent");
    const link = links[0];
    assert.ok(link && !link.includes(key) && !link.includes(hashToken(key)) && !link.includes(email));
    const response = await toNextJsHandler(auth).GET(new Request(link));
    const target = new URL(response.headers.get("location")!);
    assert.equal(target.pathname, "/claim/finish");
    const ticket = target.hash.slice(1);
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    assert.ok(session?.user.emailVerified);
    assert.equal((await claims.finish(ticket, null)).status, "expired");
    assert.equal((await claims.finish(ticket, await makeAccount())).status, "expired");
    assert.equal((await claims.inspect(key, "another", null)).status, "available");
    assert.deepEqual(await claims.finish(ticket, session.user), { status: "claimed", boxId: id });
    assert.equal((await claims.finish(ticket, session.user)).status, "expired");
    const reused = await toNextJsHandler(auth).GET(new Request(link));
    const expired = new URL(reused.headers.get("location")!);
    assert.equal(expired.pathname, "/claim");
    assert.equal(expired.hash, "#expired");
  });

  it("never reserves a key for an abandoned, expired or undelivered link", async () => {
    const { key, id } = await provision();
    const a = await makeAccount();
    const input = { key, email: a.email, consent: true, signedIn: false };
    assert.equal((await claims.submit(input, "request", null, async () => { throw Error(); })).status, "failed");
    assert.equal((await pool.query("SELECT 1 FROM pending_box_claims WHERE box_id=$1", [id])).rowCount, 0);
    let ticket = "";
    const send = async (body: {callbackURL: string}) => { ticket = body.callbackURL.split("#")[1]; };
    await claims.submit(input, "request", null, send);
    await pool.query("UPDATE pending_box_claims SET expires_at = now() - interval '1 second' WHERE box_id=$1", [id]);
    assert.equal((await claims.finish(ticket, a)).status, "expired");
    await claims.prune();
    await claims.submit(input, "retry", null, send);
    const b = await makeAccount();
    const results = await Promise.all([claims.finish(ticket, a), signedIn(key, b)]);
    assert.equal(results.filter(r => r.status === "claimed").length, 1);
    assert.equal((await store.listOwnedBoxes(a.id)).length + (await store.listOwnedBoxes(b.id)).length, 1);
    assert.equal((await pool.query("SELECT 1 FROM pending_box_claims WHERE box_id=$1", [id])).rowCount, 0);
  });

  it("limits attempts across server instances without storing a raw address", async () => {
    const ip = "192.0.2.32";
    for (let i = 0; i < 20; i++) assert.equal((await claims.inspect("bad", ip, null)).status, "invalid");
    assert.equal((await claimService(pool, secret).inspect("bad", ip, null)).status, "limited");
    assert.equal((await pool.query("SELECT 1 FROM box_claim_limits WHERE bucket LIKE $1", [`%${ip}%`])).rowCount, 0);
  });
});
