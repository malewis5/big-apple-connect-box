import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { QR_VIEWBOX_SIZE, qrSvgPath, renderBoxLabelSvg } from "./qr.ts";

describe("QR Version 4-L generator", () => {
  it("matches the golden Version 4-L reference vector for a 56-byte resident URL", () => {
    const url = "https://www.bigappleconnect.com/b/AbCdEf0123456789-_xyZW";
    const path = qrSvgPath(url);
    assert.equal(QR_VIEWBOX_SIZE, 41);
    assert.equal(path.split("M").length - 1, 558);
    assert.equal(
      createHash("sha256").update(path).digest("hex"),
      "082a0ffd587d764d96e78dc0edffc9a970fc8ef5cab42661e445632702b1f8ab",
    );
  });

  it("enforces the exact 1..78 UTF-8 byte boundary", () => {
    assert.throws(() => qrSvgPath(""));
    assert.ok(qrSvgPath("a".repeat(78)).length > 0);
    assert.throws(() => qrSvgPath("a".repeat(79)));
    // Multi-byte UTF-8 counts bytes, not UTF-16 code units.
    assert.throws(() => qrSvgPath("é".repeat(40))); // 80 UTF-8 bytes
  });

  it("encodes only the public /claim URL, independent of the key or device", () => {
    const publicPath = qrSvgPath("https://www.example.org:8443/claim");
    for (const claimKey of ["ABCDEFGHJKMN", "23456789PQRS"]) {
      const svg = renderBoxLabelSvg({
        boxId: "bac_7k4m9p2x",
        siteUrl: "https://www.example.org:8443/private?secret=value#extra",
        claimKey,
      });
      assert.equal(svg.match(/<path d="([^"]+)"/)?.[1], publicPath);
      assert.ok(svg.includes(">www.example.org:8443/claim<"));
      assert.doesNotMatch(svg, /private|secret|extra/);
    }
  });

  it("prints a human-readable key, fallback URL and device ID", () => {
    const svg = renderBoxLabelSvg({
      boxId: "bac_7k4m9p2x",
      siteUrl: "https://www.bigappleconnect.com",
      claimKey: "ABCDEFGHJKMN",
    });
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.includes('shape-rendering="crispEdges"'));
    assert.ok(svg.includes(">www.bigappleconnect.com/claim<"));
    assert.ok(svg.includes(">Claim Key<"));
    assert.ok(svg.includes(">ABCD-EFGH-JKMN<"));
    assert.ok(svg.includes("Device ID: bac_7k4m9p2x"));
  });
});
