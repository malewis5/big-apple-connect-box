import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QR_VIEWBOX_SIZE, qrSvgPath, renderBoxLabelSvg } from "./qr.ts";

describe("QR Version 4-L generator", () => {
  it("generates a deterministic SVG path for a 56-byte resident URL", () => {
    const url = "https://www.bigappleconnect.com/b/AbCdEf0123456789-_xyZW";
    const path = qrSvgPath(url);
    assert.ok(path.startsWith("M4 4h1v1h-1z"));
    assert.equal(QR_VIEWBOX_SIZE, 41);
    assert.equal(qrSvgPath(url), path);
  });

  it("rejects empty or over-capacity URLs", () => {
    assert.throws(() => qrSvgPath(""));
    assert.throws(() => qrSvgPath("https://example.com/" + "a".repeat(70)));
  });

  it("renders a self-contained printable SVG label with box_id", () => {
    const svg = renderBoxLabelSvg({
      boxId: "bac_7k4m9p2x",
      url: "https://www.bigappleconnect.com/b/AbCdEf0123456789-_xyZW",
    });
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.includes("Scan to check your internet"));
    assert.ok(svg.includes("Box bac_7k4m9p2x"));
    // Never leaks the secret view_token in visible label text
    assert.ok(!svg.includes("AbCdEf0123456789-_xyZW"));
  });
});
