import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { GET } from "./[code]/route.ts";
import { DEFAULT_FLEET_API_URL, fetchBoxStatus, normalizeSetupCode } from "./status.ts";

const ONLINE = { status: "online", last_seen: "2026-12-08T22:00:00.000Z", shipped_at: null, has_issue: false };

function fakeFetch(respond: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return respond(url, init);
  }) as typeof fetch;
  return { impl, calls };
}

describe("normalizeSetupCode", () => {
  it("accepts the printed form and the compact form", () => {
    assert.equal(normalizeSetupCode("ABCD-2345"), "ABCD-2345");
    assert.equal(normalizeSetupCode("ABCD2345"), "ABCD-2345");
  });

  it("ignores case and surrounding spaces", () => {
    assert.equal(normalizeSetupCode("  abcd-2345 "), "ABCD-2345");
  });

  it("rejects look-alike characters, wrong lengths and junk", () => {
    for (const bad of ["ABCD-234O", "ABCD-2341", "IBCD-2345", "LBCD-2345", "ABC-2345", "ABCD-23456", "", "ABCD 2345", "../../x"]) {
      assert.equal(normalizeSetupCode(bad), null, bad);
    }
  });
});

describe("fetchBoxStatus", () => {
  it("asks Fleet with the normalized code and no caching", async () => {
    const { impl, calls } = fakeFetch(() => Response.json(ONLINE));
    const result = await fetchBoxStatus("abcd2345", { baseUrl: "https://fleet.test/", fetchImpl: impl });
    assert.deepEqual(result, { kind: "found", status: ONLINE });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://fleet.test/api/status/ABCD-2345");
    assert.equal(calls[0].init?.cache, "no-store");
  });

  it("passes on only the four known fields", async () => {
    const { impl } = fakeFetch(() => Response.json({ ...ONLINE, key: "secret", ip: "10.0.0.1" }));
    const result = await fetchBoxStatus("ABCD-2345", { baseUrl: "https://fleet.test", fetchImpl: impl });
    assert.deepEqual(result, { kind: "found", status: ONLINE });
  });

  it("never calls Fleet for an invalid code", async () => {
    const { impl, calls } = fakeFetch(() => Response.json(ONLINE));
    assert.deepEqual(await fetchBoxStatus("nope", { fetchImpl: impl }), { kind: "not_found" });
    assert.equal(calls.length, 0);
  });

  it("maps Fleet's 404 to not_found", async () => {
    const { impl } = fakeFetch(() => Response.json({ error: "not found" }, { status: 404 }));
    assert.deepEqual(await fetchBoxStatus("ABCD-2345", { fetchImpl: impl }), { kind: "not_found" });
  });

  it("maps errors, network failures and odd bodies to unavailable", async () => {
    const failing = [
      () => new Response("boom", { status: 500 }),
      () => {
        throw new TypeError("fetch failed");
      },
      () => Response.json({ status: "exploded" }),
      () => new Response("not json", { status: 200 }),
    ];
    for (const respond of failing) {
      const { impl } = fakeFetch(respond);
      assert.deepEqual(await fetchBoxStatus("ABCD-2345", { fetchImpl: impl }), { kind: "unavailable" });
    }
  });
});

describe("GET /api/box-status/[code]", () => {
  const realFetch = globalThis.fetch;
  const realEnv = process.env.FLEET_API_URL;
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realEnv === undefined) delete process.env.FLEET_API_URL;
    else process.env.FLEET_API_URL = realEnv;
  });

  const call = (code: string) =>
    GET(new Request(`http://localhost/api/box-status/${code}`) as never, { params: Promise.resolve({ code }) });

  it("returns the status JSON from the default Fleet URL, uncached", async () => {
    delete process.env.FLEET_API_URL;
    const { impl, calls } = fakeFetch(() => Response.json(ONLINE));
    globalThis.fetch = impl;
    const response = await call("abcd-2345");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), ONLINE);
    assert.equal(calls[0].url, `${DEFAULT_FLEET_API_URL}/api/status/ABCD-2345`);
  });

  it("uses FLEET_API_URL when it is set", async () => {
    process.env.FLEET_API_URL = "http://localhost:3001";
    const { impl, calls } = fakeFetch(() => Response.json(ONLINE));
    globalThis.fetch = impl;
    await call("ABCD2345");
    assert.equal(calls[0].url, "http://localhost:3001/api/status/ABCD-2345");
  });

  it("answers 404 for an invalid or unknown code", async () => {
    globalThis.fetch = fakeFetch(() => new Response(null, { status: 404 })).impl;
    for (const code of ["bad", "ABCD-2345"]) {
      const response = await call(code);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  });

  it("answers 503 when Fleet fails", async () => {
    globalThis.fetch = fakeFetch(() => new Response("down", { status: 502 })).impl;
    const response = await call("ABCD-2345");
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
  });
});
