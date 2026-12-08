import assert from "node:assert/strict";
import { test } from "node:test";
import { readBody, verifyBox } from "./signed.ts";
import { newBox, signed } from "../../fixtures/signed-request.ts";

const NOW = 1_796_684_400_000;
const body = '{"version":"v0.1.6","uptime_s":7200,"last_result":"up to date"}';

// Made by a Go program with crypto/ed25519, from the seed 00 01 02 … 1f, over the
// message in the Shared Contract, so a box written in Go and this file agree.
const GO = {
  seed: Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex"),
  pubkey: "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8",
  key: "56475aa75463474c0285df5dbf2bcab73da651358839e9b77481b2eab107708c",
  sig: "946efc7ac65dbd71029ca5fbc55b83870e7e6cc60abbeeac64795e2f45019b5b75abdbe215414f2db0ba3b8b6250ff62e188ae31e001209234e3029cada0120e",
};

const bytes = (text: string) => new TextEncoder().encode(text);

test("accepts a signature made by a Go box, and names the box sha256(public key)", () => {
  const request = new Request("https://fleet.example.test/api/checkin", {
    method: "POST",
    headers: { "x-box-pubkey": GO.pubkey, "x-box-timestamp": String(NOW / 1000), "x-box-sig": GO.sig },
    body,
  });
  assert.deepEqual(verifyBox(request, bytes(body), NOW), { key: GO.key, pubkey: GO.pubkey });
});

test("signs the same way from the same seed", () => {
  const box = newBox(GO.seed);
  assert.equal(box.pubkey, GO.pubkey);
  assert.equal(box.key, GO.key);
  assert.equal(signed(box, { body, now: NOW }).headers.get("x-box-sig"), GO.sig);
});

test("accepts a fresh request", () => {
  const box = newBox();
  assert.deepEqual(verifyBox(signed(box, { body, now: NOW }), bytes(body), NOW), { key: box.key, pubkey: box.pubkey });
});

test("accepts a time up to 120 s away, either way, and no more", () => {
  const box = newBox();
  for (const [off, ok] of [[-120, true], [120, true], [-121, false], [121, false]] as const) {
    const request = signed(box, { body, time: NOW / 1000 + off, now: NOW });
    assert.equal(verifyBox(request, bytes(body), NOW) !== null, ok, `${off} s`);
  }
});

test("refuses a body, method or path that is not the one signed", () => {
  const box = newBox();
  assert.equal(verifyBox(signed(box, { body, now: NOW }), bytes(body + " "), NOW), null);
  const other = signed(box, { body, now: NOW, path: "/api/upload" });
  // The same signature on another path.
  const moved = new Request("https://fleet.example.test/api/checkin", { method: "POST", headers: other.headers, body });
  assert.equal(verifyBox(moved, bytes(body), NOW), null);
  const put = new Request("https://fleet.example.test/api/checkin", { method: "PUT", headers: signed(box, { body, now: NOW }).headers, body });
  assert.equal(verifyBox(put, bytes(body), NOW), null);
});

test("refuses a signature made with another key", () => {
  const [a, b] = [newBox(), newBox()];
  const request = signed(a, { body, now: NOW, headers: { "x-box-pubkey": b.pubkey } });
  assert.equal(verifyBox(request, bytes(body), NOW), null);
});

test("refuses headers that are missing or not the right shape", () => {
  const box = newBox();
  const good = signed(box, { body, now: NOW });
  const bad = (name: string, value: string | null) => {
    const headers = new Headers(good.headers);
    if (value === null) headers.delete(name);
    else headers.set(name, value);
    return verifyBox(new Request(good.url, { method: "POST", headers, body }), bytes(body), NOW);
  };
  for (const name of ["x-box-pubkey", "x-box-timestamp", "x-box-sig"]) assert.equal(bad(name, null), null, name);
  assert.equal(bad("x-box-pubkey", box.pubkey.toUpperCase()), null);
  assert.equal(bad("x-box-pubkey", box.pubkey.slice(2)), null);
  assert.equal(bad("x-box-sig", good.headers.get("x-box-sig")!.slice(2)), null);
  assert.equal(bad("x-box-sig", "0".repeat(128)), null);
  assert.equal(bad("x-box-timestamp", `${NOW / 1000}.5`), null);
  assert.equal(bad("x-box-pubkey", "0".repeat(64)), null);
});

test("reads a body up to the limit and gives null for a longer one", async () => {
  const post = (text: string, headers?: Record<string, string>) => new Request("https://x.test/", { method: "POST", body: text, headers });
  assert.equal(Buffer.from((await readBody(post("abcd"), 4))!).toString(), "abcd");
  assert.equal(await readBody(post("abcde"), 4), null);
  assert.equal(Buffer.from((await readBody(post(""), 4))!).length, 0);
  // A length that is told ahead of time is believed, and nothing is read.
  assert.equal(await readBody(post("a", { "content-length": "999" }), 4), null);
});
