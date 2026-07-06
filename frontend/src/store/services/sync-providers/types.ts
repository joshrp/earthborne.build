import type { SyncEntityType } from "@earthborne-build/shared";

export type SyncProviderId = "server" | "google-drive";

// Cursors and revisions are opaque strings end-to-end: the server provider
// stringifies its integer seq/revision, and Drive page/revision ids fit the
// same shape (doc 05). Nothing above this layer parses them.

export type SyncChange = {
  type: SyncEntityType;
  id: string;
  revision: string;
  deleted: boolean;
  schema_version: number;
  data?: unknown;
};

export type SyncPushEntity = {
  type: SyncEntityType;
  id: string;
  base_revision: string | null; // null = client believes the entity is new
  deleted: boolean;
  schema_version: number;
  date_update?: string | null;
  data?: unknown;
};

export type SyncPushResult = {
  type: SyncEntityType;
  id: string;
  // "too_large": rejected by the server's per-entity size cap (Task 4.4). The
  // engine leaves the entity dirty — never recorded as synced, never retried
  // blindly within the same cycle.
  status: "ok" | "conflict" | "too_large";
  revision: string;
  // Populated on conflict so the engine resolves without a second request.
  current?: unknown;
  current_deleted?: boolean;
  current_date_update?: string | null;
  current_schema_version?: number | null;
};

export type SyncAccountInfo = {
  accountId: string;
  createdAt: string;
  entityCounts: Record<string, number>;
  cursor: string;
};

export type SyncProvider = {
  id: SyncProviderId;
  capabilities: {
    compareAndSet: boolean;
  };
  pull(
    cursor: string | null,
  ): Promise<{ changes: SyncChange[]; cursor: string }>;
  push(entities: SyncPushEntity[]): Promise<SyncPushResult[]>;
  accountInfo(): Promise<SyncAccountInfo>;
  deleteAllRemote(): Promise<void>;
};
