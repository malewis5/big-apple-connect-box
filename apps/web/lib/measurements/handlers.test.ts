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

    // 1. Provision without auth -> 401
    const unauth = await handleProvisionBox(
      jsonReq("http://localhost/api/v1/boxes", "POST", { box_id: "bac_1" }),
      ctx,
    );
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get("cache-control"), "no-store");

    // 2. Provision with auth -> 201
    const created = await handleProvisionBox(
      jsonReq(
        "http://localhost/api/v1/boxes",
        "POST",
        {
          box_id: "bac_7k4m9p2x",
          ingest_token_hash: hashToken(INGEST_TOKEN),
          view_token_hash: hashToken(VIEW_TOKEN),
          development: "Queensbridge Houses",
          isp: "optimum",
        },
        { Authorization: `Bearer ${PROVISION_KEY}` },
      ),
      ctx,
    );
    assert.equal(created.status, 201);
    assert.equal((await created.json()).box_id, "bac_7k4m9p2x");

    // 3. Duplicate provision -> 409
    const dup = await handleProvisionBox(
      jsonReq(
        "http://localhost/api/v1/boxes",
        "POST",
        {
          box_id: "bac_7k4m9p2x",
          ingest_token_hash: hashToken(INGEST_TOKEN),
          view_token_hash: hashToken(VIEW_TOKEN),
        },
        { Authorization: `Bearer ${PROVISION_KEY}` },
      ),
      ctx,
    );
    assert.equal(dup.status, 409);

    // 4. Ingest with forbidden client_ip -> 400
    const piiAttempt = await handleIngest(
      jsonReq(
        "http://localhost/api/v1/ingest",
        "POST",
        {
          scans: [
            {
              started_at: "2026-12-10T14:55:00.000Z",
              completed_at: "2026-12-10T14:55:20.000Z",
              version: "0.2.2",
              passed: true,
              client_ip: "198.51.100.1",
            },
          ],
        },
        { Authorization: `Bearer ${INGEST_TOKEN}` },
      ),
      ctx,
    );
    assert.equal(piiAttempt.status, 400);

    // 5. Ingest with wrong token -> 401
    const badToken = await handleIngest(
      jsonReq(
        "http://localhost/api/v1/ingest",
        "POST",
        { app_version: "0.2.2" },
        { Authorization: "Bearer wrong-token" },
      ),
      ctx,
    );
    assert.equal(badToken.status, 401);

    // 6. Valid heartbeat ingest -> 200
    const okIngest = await handleIngest(
      jsonReq(
        "http://localhost/api/v1/ingest",
        "POST",
        { app_version: "0.2.2" },
        { Authorization: `Bearer ${INGEST_TOKEN}` },
      ),
      ctx,
    );
    assert.equal(okIngest.status, 200);
    assert.deepEqual(await okIngest.json(), {
      box_id: "bac_7k4m9p2x",
      accepted: { scans: 0, pings: 0, dns_lookups: 0 },
    });

    // 7. Resident view -> 200 with no-store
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
    assert.equal(viewBody.development, "Queensbridge Houses");

    // 8. Invalid days query -> 400
    const badDays = await handleGetBoxView(
      new Request(`http://localhost/api/v1/boxes/${VIEW_TOKEN}?days=999`),
      VIEW_TOKEN,
      ctx,
    );
    assert.equal(badDays.status, 400);

    // 9. Unknown view token -> 404
    const missing = await handleGetBoxView(
      new Request("http://localhost/api/v1/boxes/unknown_view_token_123456"),
      "unknown_view_token_123456",
      ctx,
    );
    assert.equal(missing.status, 404);

    // 10. Delete box -> 204, then 404
    const del1 = await handleDeleteBoxView(VIEW_TOKEN, ctx);
    assert.equal(del1.status, 204);
    const del2 = await handleDeleteBoxView(VIEW_TOKEN, ctx);
    assert.equal(del2.status, 404);
  });

  it("rejects oversized request bodies with 413 and malformed JSON with 400", async () => {
    const store = new MemoryMeasurementsStore();
    const ctx = { store };

    const huge = new Request("http://localhost/api/v1/ingest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer some-token",
      },
      body: "x".repeat(MAX_BODY_BYTES + 10),
    });
    const res413 = await handleIngest(huge, ctx);
    assert.equal(res413.status, 413);

    const badJson = new Request("http://localhost/api/v1/ingest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer some-token",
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
