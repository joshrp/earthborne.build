export type SyncCredentials = {
  accountId: string;
  token: string;
  bearer: string;
};

/**
 * Derives sync credentials from a username and password using WebCrypto.
 * Implements the scheme from phase 1 Task 1.3:
 *   username_norm = NFKC(trim(lowercase(username)))
 *   account_id    = base64url(sha256("ebs-account:" + username_norm))
 *   token         = base64url(PBKDF2-SHA256(password,
 *                     salt = "ebs-token:" + username_norm,
 *                     iterations = 600_000, 32 bytes))
 *   bearer        = "ebs_" + account_id + "." + token
 *
 * The derivation is intentionally slow (~several hundred ms) because of the
 * PBKDF2 iteration count. Callers should show a busy state.
 *
 * The returned values are deterministic: the same credentials on any device
 * produce the same account_id + token, making accounts recoverable without
 * any device-specific transfer. The server stores only sha256(token), so a
 * DB leak still requires brute-forcing through the KDF.
 */
export async function deriveSyncCredentials(
  username: string,
  password: string,
): Promise<SyncCredentials> {
  const usernameNorm = username.toLowerCase().trim().normalize("NFKC");
  const encoder = new TextEncoder();

  const accountIdBytes = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`ebs-account:${usernameNorm}`),
  );
  const accountId = toBase64Url(accountIdBytes);

  const passwordKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );

  const tokenBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: encoder.encode(`ebs-token:${usernameNorm}`),
      iterations: 600_000,
    },
    passwordKey,
    256,
  );
  const token = toBase64Url(tokenBits);

  return { accountId, token, bearer: `ebs_${accountId}.${token}` };
}

function toBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
