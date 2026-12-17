import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { prepare, register } from "../../db/provision-box.ts";
import { qrSvgPath } from "./qr.ts";

const web = join(import.meta.dirname, "../..");
const apiKey = "test-only-bearer";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function freshDir(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "bac-provision-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "box");
}

// Never inherit a developer's API key, database, or Node startup configuration.
async function run(args: string[], input = "", env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["db/provision-box.ts", ...args], {
    cwd: web,
    env: { ...env, NODE_ENV: "test" },
    timeout: 10_000,
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk) => { logs += chunk; });
  }
  child.stdin.end(input);
  const [code] = await once(child, "close");
  return { code, logs };
}

function files(dir: string) {
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  return {
    label: read("label.svg"),
    upload: JSON.parse(read("upload.json")),
    registration: JSON.parse(read("registration.json")),
  };
}

function checkLogs(logs: string, ...secrets: string[]) {
  for (const secret of [apiKey, ...secrets]) {
    assert.ok(!logs.includes(secret), "CLI logged a private value");
  }
}

describe("box provisioning CLI", () => {
  it("shares preparation and registration with a local caller without invoking or logging from the CLI", async (t) => {
    const dir = freshDir(t);
    const log = t.mock.method(console, "log", () => {});
    const error = t.mock.method(console, "error", () => {});
    await assert.rejects(prepare({ outDir: dir, claimKey: "" }), /Claim Key/);
    assert.equal(existsSync(dir), false);
    const prepared = await prepare({ outDir: dir, claimKey: "abcd efgh-jkmn" });
    const { label, registration } = files(dir);
    assert.deepEqual(prepared, { boxId: registration.box_id, dir, label });
    assert.match(prepared.label, />ABCD-EFGH-JKMN</);
    assert.equal(registration.claim_key_hash, digest("ABCDEFGHJKMN"));
    // An invalid origin exercises the exported path without touching a real service.
    await assert.rejects(register(dir, "not-a-url"), /HTTPS origin/);
    assert.equal(log.mock.callCount(), 0);
    assert.equal(error.mock.callCount(), 0);
  });

  it("prepares private files offline and will not overwrite a prepared identity", async (t) => {
    const dir = freshDir(t);
    const site = "https://boxes.example.org";
    const args = [
      "--prepare", "--out-dir", dir, "--site-url", `${site}/`,
      "--isp", " Spectrum ", "--development", " Queensbridge Houses ",
    ];
    const result = await run(args, "", { PROVISION_API_KEY: apiKey, DATABASE_URL: "unused" });
    assert.equal(result.code, 0, result.logs);
    assert.match(result.logs, /not registered/);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const names = readdirSync(dir).sort();
    assert.deepEqual(names, ["label.svg", "registration.json", "upload.json"]);
    for (const name of names) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);

    const { label, upload, registration } = files(dir);
    const printed = label.match(/>([2-9A-HJKMNP-Z]{4}(?:-[2-9A-HJKMNP-Z]{4}){2})<\//)?.[1];
    assert.ok(printed);
    const key = printed.replaceAll("-", "");
    assert.equal(label.match(/<path d="([^"]+)"/)?.[1], qrSvgPath(`${site}/claim`));
    assert.ok(label.includes(`Device ID: ${registration.box_id}`));
    assert.match(upload.ingest_token, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!label.includes(upload.ingest_token));
    assert.deepEqual(upload, { endpoint: `${site}/api/v1/ingest`, ingest_token: upload.ingest_token });
    assert.match(registration.box_id, /^bac_[0-9a-z]{8}$/);
    assert.deepEqual(registration, {
      box_id: registration.box_id,
      ingest_token_hash: digest(upload.ingest_token),
      claim_key_hash: digest(key),
      development: "Queensbridge Houses",
      isp: "spectrum",
    });
    checkLogs(result.logs, printed, key, upload.ingest_token, digest(key), digest(upload.ingest_token));
    assert.equal((await run(args)).code, 1);
    assert.deepEqual(files(dir), { label, upload, registration });
  });

  it("accepts a key only via stdin and retries the same hash-only registration after rejection or uncertainty", async (t) => {
    const dir = freshDir(t);
    const requests: { method?: string; url?: string; auth?: string; body: string }[] = [];
    let status = 409;
    let confirmedId = "wrong-id";
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ box_id: confirmedId, detail: `never echo ${apiKey}` }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = `http://127.0.0.1:${address.port}`;
    const args = ["--register", dir, "--api-url", origin];
    const env = { PROVISION_API_KEY: apiKey };
    const manual = "abcd efgh-Jkmn";
    const result = await run(
      ["--dry-run", "--out-dir", dir, "--claim-key-stdin"], `${manual}\r\n`, env,
    );
    assert.equal(result.code, 0, result.logs);
    const prepared = files(dir);
    const { registration, upload, label } = prepared;
    assert.match(label, />ABCD-EFGH-JKMN</);
    assert.equal(upload.endpoint, "https://www.bigappleconnect.com/api/v1/ingest");
    assert.equal(registration.claim_key_hash, digest("ABCDEFGHJKMN"));
    assert.equal(registration.development, null);
    assert.equal(registration.isp, null);
    assert.equal((await run(args)).code, 1);
    assert.equal((await run([...args, "--prepare"], "", env)).code, 1);
    assert.equal((await run([...args, "--isp", "other"], "", env)).code, 1);
    assert.equal(requests.length, 0);

    let logs = result.logs;
    for (const [responseStatus, id, expectedCode] of [
      [409, "wrong-id", 1], [503, "wrong-id", 1], [201, "wrong-id", 1],
      [201, registration.box_id, 0], [201, registration.box_id, 0],
    ] as const) {
      status = responseStatus;
      confirmedId = id;
      const attempt = await run(args, "", env);
      assert.equal(attempt.code, expectedCode, attempt.logs);
      logs += attempt.logs;
      assert.deepEqual(files(dir), prepared);
    }
    assert.equal(requests.length, 5);
    for (const request of requests) {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/api/v1/boxes");
      assert.equal(request.auth, `Bearer ${apiKey}`);
      assert.deepEqual(JSON.parse(request.body), registration);
    }
    checkLogs(logs, manual, "ABCD-EFGH-JKMN", "ABCDEFGHJKMN", upload.ingest_token, registration.claim_key_hash);
    assert.match(logs, /HTTP 409/);
    assert.match(logs, /HTTP 503/);
    assert.match(logs, /Registered bac_/);
  });

  it("fails closed on unselected modes, unsafe inputs and unreadable registration data", async (t) => {
    const dir = freshDir(t);
    const marker = "test-only-invalid-value";
    for (const args of [
      [], ["--prepare", "--claim-key-stdin"], ["--prepare", `--claim-key=${marker}`],
      ["--prepare", "--site-url", "http://example.org"],
      ["--prepare", "--site-url", `https://example.org/?key=${marker}`],
    ]) {
      const result = await run([...args, "--out-dir", dir], marker);
      assert.equal(result.code, 1);
      checkLogs(result.logs, marker);
      assert.equal(existsSync(dir), false);
    }
    const root = join(dir, "..");
    writeFileSync(join(root, "registration.json"), marker);
    const bad = await run(["--register", root]);
    assert.equal(bad.code, 1);
    assert.match(bad.logs, /registration.json/);
    checkLogs(bad.logs, marker);
  });
});
