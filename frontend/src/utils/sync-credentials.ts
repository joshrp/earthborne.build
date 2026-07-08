import { sha256 } from "@noble/hashes/sha2.js";

export type SyncCredentials = {
  accountId: string;
  token: string;
  bearer: string;
};

/**
 * Derives sync credentials from a single user-chosen sync key:
 *   key_norm   = trim(key)
 *   account_id = base64url(sha256("ebs-account:" + key_norm))
 *   token      = base64url(sha256("ebs-token:" + key_norm))
 *   bearer     = "ebs_" + account_id + "." + token
 *
 * The key is the whole credential: anyone who knows it has full access to
 * the account, and entering it on another device links that device. Keys
 * are case-sensitive; only surrounding whitespace is forgiven.
 *
 * Hashing runs in pure JS (@noble/hashes) rather than WebCrypto so it also
 * works on insecure (plain-http) origins, where `crypto.subtle` is
 * unavailable — this app is commonly self-hosted on a LAN without TLS. The
 * token derivation uses a different label than the account id so the server's
 * account ids (visible in its DB and admin listing) don't reveal tokens.
 */
export function deriveSyncCredentials(key: string): SyncCredentials {
  const keyNorm = key.trim();
  const encoder = new TextEncoder();

  const accountId = toBase64Url(
    sha256(encoder.encode(`ebs-account:${keyNorm}`)),
  );
  const token = toBase64Url(sha256(encoder.encode(`ebs-token:${keyNorm}`)));

  return { accountId, token, bearer: `ebs_${accountId}.${token}` };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
