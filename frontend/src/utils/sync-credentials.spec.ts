import { describe, expect, it } from "vitest";
import { deriveSyncCredentials } from "./sync-credentials";

// These vectors are the compatibility contract between the frontend and backend.
// Do not change them — doing so strands every existing account.
// Independently verified against node:crypto createHash("sha256").
const VECTORS = [
  {
    label: "plain key — baseline",
    key: "our-house-rangers",
    accountId: "SEHxQxqXGY4NJ5aE46sXqUxPoiKoURGPEYBNPP8H2dA",
    token: "mHh2G6PbncgNvCY1XTk366sdaFYXofbr_BFgvf_jsAk",
    bearer:
      "ebs_SEHxQxqXGY4NJ5aE46sXqUxPoiKoURGPEYBNPP8H2dA.mHh2G6PbncgNvCY1XTk366sdaFYXofbr_BFgvf_jsAk",
  },
  {
    label: "padded key with non-ASCII and spaces",
    key: "  Café Key 42  ",
    accountId: "bx70l4RYXmcWkN9lm3wJhalKAfsWIxFxttgdYNOEA3Y",
    token: "Prqe1U8Rfv0etVgw0Ckd2kg1zligb1Oic7G3qJFiZRc",
    bearer:
      "ebs_bx70l4RYXmcWkN9lm3wJhalKAfsWIxFxttgdYNOEA3Y.Prqe1U8Rfv0etVgw0Ckd2kg1zligb1Oic7G3qJFiZRc",
  },
] as const;

describe("deriveSyncCredentials", () => {
  for (const v of VECTORS) {
    it(`matches vector: ${v.label}`, () => {
      const result = deriveSyncCredentials(v.key);
      expect(result.accountId).toBe(v.accountId);
      expect(result.token).toBe(v.token);
      expect(result.bearer).toBe(v.bearer);
    });
  }

  it("trims surrounding whitespace but keeps the key case-sensitive", () => {
    const baseline = deriveSyncCredentials("our-house-rangers");
    const padded = deriveSyncCredentials("  our-house-rangers  ");
    const uppercase = deriveSyncCredentials("OUR-HOUSE-RANGERS");

    expect(padded.accountId).toBe(baseline.accountId);
    expect(padded.token).toBe(baseline.token);
    expect(uppercase.accountId).not.toBe(baseline.accountId);
    expect(uppercase.token).not.toBe(baseline.token);
  });

  it("derives the token with a different label than the account id", () => {
    const { accountId, token } = deriveSyncCredentials("our-house-rangers");
    expect(token).not.toBe(accountId);
  });

  it("produces a bearer string in the ebs_<accountId>.<token> format", () => {
    const { accountId, token, bearer } =
      deriveSyncCredentials("our-house-rangers");
    expect(bearer).toBe(`ebs_${accountId}.${token}`);
  });

  it("produces base64url output (no +, /, or = padding characters)", () => {
    const { accountId, token } = deriveSyncCredentials("our-house-rangers");
    expect(accountId).not.toMatch(/[+/=]/);
    expect(token).not.toMatch(/[+/=]/);
  });
});
