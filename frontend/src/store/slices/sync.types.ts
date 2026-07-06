import type { SyncProviderId } from "../services/sync-providers/types";

export type SyncStatus =
  | "disabled"
  | "idle"
  | "syncing"
  | "offline"
  | "error"
  | "reauth_required";

export type SyncedFingerprint = {
  revision: string; // opaque, provider-issued
  // decks/campaigns: date_update at last successful sync.
  // folders (no timestamps): stable-JSON hash of the envelope.
  fingerprint: string;
};

export type SyncState = {
  enabled: boolean;
  provider?: SyncProviderId;
  // `server` provider credentials, derived from username + password. The
  // plaintext password is never stored (see `deriveSyncCredentials`).
  username?: string; // display only
  accountId?: string; // derived: sha256 of normalized username
  token?: string; // derived: PBKDF2(password)
  cursor: string | null; // opaque provider cursor
  synced: Record<string, SyncedFingerprint>; // key: `${type}:${id}`
  // runtime-only (stripped from persistence):
  status: SyncStatus;
  lastSyncedAt?: string;
  lastError?: string;
  // Set when the server holds an entity whose schema_version is newer than this
  // app understands: sync stalls until the app is updated (Task 4.1).
  blockedByVersion?: boolean;
};

export type SyncSlice = {
  sync: SyncState;
  // Both `server` connect flows derive credentials then diverge:
  // create = POST account (409 if taken); link = GET account (401 if wrong).
  createSyncAccount(username: string, password: string): Promise<void>;
  linkSyncAccount(username: string, password: string): Promise<void>;
  disableSync(opts: { deleteRemote: boolean }): Promise<void>;
  runSyncCycle(): Promise<void>; // exposed for UI "sync now"
  // Forced-direction recovery (Task 2.7), for the restore dialog and
  // settings: LWW disabled, one side wins wholesale. Unlike normal cycles
  // these reject on failure so the UI can surface it.
  forcePushLocal(): Promise<void>;
  forcePullRemote(): Promise<void>;
};

export type SyncErrorCode = "username_taken" | "invalid_credentials";

// Typed connect-flow failures. Callers (phase 3 UI) map `code` to an i18n
// string; the message is a developer identifier, not display text.
export class SyncError extends Error {
  code: SyncErrorCode;

  constructor(code: SyncErrorCode) {
    super(code);
    this.name = "SyncError";
    this.code = code;
  }
}
