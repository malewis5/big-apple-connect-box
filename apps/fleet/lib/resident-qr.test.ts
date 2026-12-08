import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { RESIDENT_QR_SIZE, residentQrPath, residentUrl } from "./resident-qr.ts";

test("the resident URL encodes as a version 3 QR with a four-module quiet zone", () => {
  const url = residentUrl("2345-ABCD");
  assert.equal(url, "https://www.bigappleconnect.com/b/2345-ABCD");
  assert.equal(RESIDENT_QR_SIZE, 37);
  const path = residentQrPath(url);
  // This exact symbol was independently decoded with Apple Vision.
  assert.equal(createHash("sha256").update(path).digest("hex"), "2add466015b4c01ffddff9b0f89f6f09d19927f9ae38118d0485418df75b2a58");
  assert.notEqual(residentQrPath(residentUrl("9876-ZYXW")), path);
});
