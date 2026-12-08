import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";

// A box for the tests: a key, and requests signed the way a box signs them.

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

export type TestBox = { privateKey: ReturnType<typeof createPrivateKey>; pubkey: string; key: string };

// A box with a key made from `seed` (32 bytes), or a new one.
export function newBox(seed?: Uint8Array): TestBox {
  const privateKey = seed
    ? createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: "der", type: "pkcs8" })
    : generateKeyPairSync("ed25519").privateKey;
  const raw = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { privateKey, pubkey: raw.toString("hex"), key: sha256(raw) };
}

type Options = {
  method?: string;
  path?: string;
  body?: Uint8Array | string;
  type?: string;
  // Seconds since 1970 to sign with. The default is the second of `now`.
  time?: number;
  now?: number;
  headers?: Record<string, string>;
};

// The request a box would send, at `now` (milliseconds).
export function signed(box: TestBox, { method = "POST", path = "/api/checkin", body = "", type, time, now = Date.now(), headers = {} }: Options = {}) {
  const bytes = Buffer.from(body);
  const at = time ?? Math.floor(now / 1000);
  const message = `${method}\n${path}\n${at}\n${sha256(bytes)}`;
  return new Request(`https://fleet.example.test${path}`, {
    method,
    body: bytes,
    headers: {
      ...(type && { "content-type": type }),
      "x-box-pubkey": box.pubkey,
      "x-box-timestamp": String(at),
      "x-box-sig": sign(null, Buffer.from(message), box.privateKey).toString("hex"),
      ...headers,
    },
  });
}
