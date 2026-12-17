import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  handleDeleteBoxView,
  handleGetBoxView,
  handleIngest,
  handleProvisionBox,
} from "./handlers.ts";
import { MemoryMeasurementsStore } from "./memory-store.ts";
import { hashToken } from "./model.ts";
import { round, scan } from "./wire-fixture.ts";
import { MAX_BODY_BYTES } from "./validate.ts";

function jsonReq(
  url: string,
  method: string,
  body?: unknown,
  headers?: Record<string, string>,
): Request {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("Measurements HTTP handlers", () => {
  const PROVISION_KEY = "test-provision-secret";
  const INGEST_TOKEN = "ingest_secret_token_value_1234";
  const VIEW_TOKEN = "view_secret_token_value_1234";

  it("handles full provision -> ingest -> view -> delete lifecycle with strict headers", async () => {
    const store = new MemoryMeasurementsStore();
    const now = () => new Date("2026-12-10T15:00:00.000Z");
    const ctx = { store, provisionApiKey: PROVISION_KEY, now };

    // 1. Provision without auth -> 401 with WWW-Authenticate
    const unauth = await handleProvisionBox(
      jsonReq("http://localhost/api/v1/boxes", "POST", { box_id: "bac_1" }),
      ctx,
    );
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get("www-authenticate"), "Bearer");
    assert.equal(unauth.headers.get("cache-control"), "no-store");

    // Use a claimed identity for uploads. Legacy QR reports are separate.
    await store.provisionBox({
      box_id: "bac_7k4m9p2x", ingest_token_hash: hashToken(INGEST_TOKEN),
      view_token_hash: null, claim_key_hash: hashToken("test-key"), development: null, isp: null,
    }, now());
    store.claim("bac_7k4m9p2x", new Date(0));

    // 4. Ingest with wrong token + invalid body -> 401 (auth happens before body parse!)
    const badTokenBadBody = await handleIngest(
      new Request("http://localhost/api/v1/ingest", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: "{not valid json",
      }),
      ctx,
    );
    assert.equal(badTokenBadBody.status, 401);

    // 5. Ingest with wrong content-type (application/jsonx) -> 415
    const badType = await handleIngest(
      new Request("http://localhost/api/v1/ingest", {
        method: "POST",
        headers: {
          "Content-Type": "application/jsonx",
          Authorization: `Bearer ${INGEST_TOKEN}`,
        },
        body: "{}",
      }),
      ctx,
    );
    assert.equal(badType.status, 415);

    // 6. Ingest with forbidden local-only / free-text field -> 400
    const piiAttempt = await handleIngest(
      jsonReq(
        "http://localhost/api/v1/ingest",
        "POST",
        {
          schema: 1,
          app_version: "dev",
          rounds: [round],
          scans: [{ ...scan, error: "local-only detail" }],
        },
        { Authorization: `Bearer ${INGEST_TOKEN}` },
      ),
      ctx,
    );
    assert.equal(piiAttempt.status, 400);

    // 7. Valid heartbeat ingest -> 200
    const okIngest = await handleIngest(
      jsonReq(
        "http://localhost/api/v1/ingest",
        "POST",
        { schema: 1, app_version: "0.2.3" },
        { Authorization: `Bearer ${INGEST_TOKEN}` },
      ),
      ctx,
    );
    assert.equal(okIngest.status, 200);
    assert.deepEqual(await okIngest.json(), {
      box_id: "bac_7k4m9p2x",
      schema: 1,
      accepted: { scans: 0, rounds: 0 },
    });

    for (const count of [1, 0]) {
      const response = await handleIngest(
        jsonReq(
          "http://localhost/api/v1/ingest",
          "POST",
          {
            schema: 1,
            app_version: "dev",
            rounds: [round],
            scans: [scan],
          },
          { Authorization: `Bearer ${INGEST_TOKEN}` },
        ),
        ctx,
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        box_id: "bac_7k4m9p2x",
        schema: 1,
        accepted: { rounds: count, scans: count },
      });
    }

    const viewHash = hashToken(VIEW_TOKEN);
    await store.provisionBox({
      box_id: "bac_report", ingest_token_hash: hashToken("report-ingest"),
      view_token_hash: viewHash, development: "Queensbridge Houses", isp: "optimum",
    });
    await store.seedReport("bac_report", viewHash, { schema: 1, app_version: "dev", rounds: [round], scans: [scan] }, now());
    // 8. Resident view -> 200 with no-store
    const view = await handleGetBoxView(
      new Request(`http://localhost/api/v1/boxes/${VIEW_TOKEN}?days=14`),
      VIEW_TOKEN,
      ctx,
    );
    assert.equal(view.status, 200);
    assert.equal(view.headers.get("cache-control"), "no-store");
    const viewBody = await view.json();
    assert.equal(viewBody.status, "online");
    assert.equal(viewBody.window_days, 14);
    assert.equal(viewBody.reachability.total_rounds, 1);
    assert.equal(viewBody.scans.length, 1);
    assert.equal("network" in viewBody.scans[0], false);
    assert.equal(viewBody.development, "Queensbridge Houses");

    // 9. Invalid days query -> 400
    const badDays = await handleGetBoxView(
      new Request(`http://localhost/api/v1/boxes/${VIEW_TOKEN}?days=999`),
      VIEW_TOKEN,
      ctx,
    );
    assert.equal(badDays.status, 400);

    // 10. Unknown view token -> 404
    const missing = await handleGetBoxView(
      new Request("http://localhost/api/v1/boxes/unknown_view_token_123456"),
      "unknown_view_token_123456",
      ctx,
    );
    assert.equal(missing.status, 404);

    // 11. Delete box -> 204, then 404
    const del1 = await handleDeleteBoxView(VIEW_TOKEN, ctx);
    assert.equal(del1.status, 204);
    const del2 = await handleDeleteBoxView(VIEW_TOKEN, ctx);
    assert.equal(del2.status, 404);
  });

  it("rejects oversized request bodies with 413 and malformed JSON with 400 for authenticated boxes", async () => {
    const store = new MemoryMeasurementsStore();
    await store.provisionBox({
      box_id: "bac_size_test",
      ingest_token_hash: hashToken(INGEST_TOKEN),
      view_token_hash: null, claim_key_hash: hashToken("test-key"),
      development: null,
      isp: null,
    });
    store.claim("bac_size_test", new Date(0));
    const ctx = { store };

    const huge = new Request("http://localhost/api/v1/ingest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${INGEST_TOKEN}`,
      },
      body: "x".repeat(MAX_BODY_BYTES + 10),
    });
    const res413 = await handleIngest(huge, ctx);
    assert.equal(res413.status, 413);

    const badJson = new Request("http://localhost/api/v1/ingest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${INGEST_TOKEN}`,
      },
      body: "{not json",
    });
    const res400 = await handleIngest(badJson, ctx);
    assert.equal(res400.status, 400);
  });

  it("returns 503 when database or provision key is not configured", async () => {
    const resNoDb = await handleGetBoxView(
      new Request("http://localhost/api/v1/boxes/valid_token_length_12345"),
      "valid_token_length_12345",
      { store: null },
    );
    assert.equal(resNoDb.status, 503);

    const resNoKey = await handleProvisionBox(
      jsonReq("http://localhost/api/v1/boxes", "POST", {}),
      { store: new MemoryMeasurementsStore() },
    );
    assert.equal(resNoKey.status, 503);
  });
});
