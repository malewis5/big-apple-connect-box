import { createHash, createPublicKey, verify } from "node:crypto";

// A box signs each request with its own Ed25519 key. It sends the public key,
// the time and the signature in three headers. The box's name here is
// sha256 of the public key, so a box cannot sign as another box.
//
// The signature covers the method, the path, the time and the hash of the
// body, one to a line:  METHOD \n PATH \n TIME \n sha256-hex(body)

// A request this many seconds from our clock, either way, is refused.
const SKEW = 120;

// The prefix of an Ed25519 public key in DER, ahead of its 32 bytes.
const SPKI = Buffer.from("302a300506032b6570032100", "hex");

export type Signed = { key: string; pubkey: string };

export const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

// Who signed this request, or null if the signature is missing, malformed,
// out of date or wrong. `body` is the raw bytes the signature covers. `now` is
// in milliseconds.
export function verifyBox(request: Request, body: Uint8Array, now: number): Signed | null {
  const pubkey = request.headers.get("x-box-pubkey") ?? "";
  const time = request.headers.get("x-box-timestamp") ?? "";
  const sig = request.headers.get("x-box-sig") ?? "";
  if (!/^[0-9a-f]{64}$/.test(pubkey) || !/^[0-9a-f]{128}$/.test(sig) || !/^\d{1,12}$/.test(time)) return null;
  if (Math.abs(Math.floor(now / 1000) - Number(time)) > SKEW) return null;

  const message = `${request.method}\n${new URL(request.url).pathname}\n${time}\n${sha256(body)}`;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(pubkey, "hex")]), format: "der", type: "spki" });
    if (!verify(null, Buffer.from(message), key, Buffer.from(sig, "hex"))) return null;
  } catch {
    return null;
  }
  return { key: sha256(Buffer.from(pubkey, "hex")), pubkey };
}

// The request's body, or null if it is longer than `most` bytes. It stops
// reading at the limit, so a long body is never held in memory.
export async function readBody(request: Request, most: number): Promise<Uint8Array | null> {
  const said = Number(request.headers.get("content-length") ?? 0);
  if (said > most) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > most) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// Check the byte limit before verifying the signature or parsing a payload.
export async function signedBody(request: Request, limit: number, now: number) {
  const bytes = await readBody(request, limit);
  if (!bytes) return new Response(null, { status: 413 });
  const who = verifyBox(request, bytes, now);
  return who ? { who, bytes } : new Response(null, { status: 401 });
}
