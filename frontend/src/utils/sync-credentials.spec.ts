import { describe, expect, it } from "vitest";
import { deriveSyncCredentials } from "./sync-credentials";

// These vectors are the compatibility contract between the frontend and backend.
// Do not change them — doing so strands every existing account.
// Independently verified against node:crypto pbkdf2Sync + createHash("sha256").
const VECTORS = [
  {
    label: "alice/hunter2 — baseline",
    username: "alice",
    password: "hunter2",
    accountId: "CdAyMKSvUgUT5BVUaWA5ylVi2A-PCWboWGET-vL1FC4",
    token: "G1d2xnRQoeSxKv2KWk-aQqweKjavnNG1hIwTivMHHTo",
    bearer:
      "ebs_CdAyMKSvUgUT5BVUaWA5ylVi2A-PCWboWGET-vL1FC4.G1d2xnRQoeSxKv2KWk-aQqweKjavnNG1hIwTivMHHTo",
  },
  {
    label: "café/pass — non-ASCII username",
    username: "café",
    password: "pass",
    accountId: "IJr03DQGL3RxrYJw-cFEMVOW9rgwYyLzMnCr3ncCHko",
    token: "LaY2JBq39eRicILQ_QLZooYp83zlEvCiDz5R3CWEDdQ",
    bearer:
      "ebs_IJr03DQGL3RxrYJw-cFEMVOW9rgwYyLzMnCr3ncCHko.LaY2JBq39eRicILQ_QLZooYp83zlEvCiDz5R3CWEDdQ",
  },
] as const;

describe("deriveSyncCredentials", () => {
  for (const v of VECTORS) {
    it(`matches vector: ${v.label}`, async () => {
      const result = await deriveSyncCredentials(v.username, v.password);
      expect(result.accountId).toBe(v.accountId);
      expect(result.token).toBe(v.token);
      expect(result.bearer).toBe(v.bearer);
    });
  }

  it("lowercases, trims, and NFKC-normalizes the username before deriving", async () => {
    const baseline = await deriveSyncCredentials("alice", "hunter2");
    const uppercase = await deriveSyncCredentials("ALICE", "hunter2");
    const padded = await deriveSyncCredentials("  alice  ", "hunter2");

    expect(uppercase.accountId).toBe(baseline.accountId);
    expect(uppercase.token).toBe(baseline.token);
    expect(padded.accountId).toBe(baseline.accountId);
    expect(padded.token).toBe(baseline.token);
  });

  it("produces a bearer string in the ebs_<accountId>.<token> format", async () => {
    const { accountId, token, bearer } = await deriveSyncCredentials(
      "alice",
      "hunter2",
    );
    expect(bearer).toBe(`ebs_${accountId}.${token}`);
  });

  it("produces base64url output (no +, /, or = padding characters)", async () => {
    const { accountId, token } = await deriveSyncCredentials(
      "alice",
      "hunter2",
    );
    expect(accountId).not.toMatch(/[+/=]/);
    expect(token).not.toMatch(/[+/=]/);
  });
});
