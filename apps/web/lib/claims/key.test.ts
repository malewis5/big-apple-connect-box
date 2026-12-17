import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatClaimKey, generateClaimKey, normalizeClaimKey } from "./key.ts";

describe("Claim Keys", () => {
  it("accepts ASCII case, spaces and hyphens and groups the canonical key", () => {
    const key = "2345ABCDEFUZ";
    assert.equal(normalizeClaimKey(" 23-45 abCd-efUz "), key);
    assert.equal(formatClaimKey(key), "2345-ABCD-EFUZ");
    assert.equal(normalizeClaimKey(formatClaimKey(key)), key);
  });

  it("rejects ambiguous characters, wrong length, other separators and Unicode lookalikes", () => {
    for (const char of "01OoIiLl_./ſK") {
      assert.equal(normalizeClaimKey(`2345ABCDEFU${char}`), null);
    }
    for (const input of ["", "2345ABCDEFU", "2345ABCDEFUZZ", "2345ABCDEFß", "2345\tABCDEFUZ", "2345ABCDEFUZ\n"]) {
      assert.equal(normalizeClaimKey(input), null);
    }
    assert.throws(() => formatClaimKey("not-a-key"));
  });

  it("generates canonical keys suitable for printing and entering again", () => {
    for (let i = 0; i < 50; i++) {
      const key = generateClaimKey();
      assert.match(key, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/);
      assert.equal(normalizeClaimKey(formatClaimKey(key)), key);
    }
  });
});
