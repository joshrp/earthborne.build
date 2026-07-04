import {
  SyncChangesResponseSchema,
  SyncPushResponseSchema,
} from "@earthborne-build/shared";
import { z } from "zod";
import { apiV2Request } from "../requests/shared";
import type {
  SyncAccountInfo,
  SyncChange,
  SyncProvider,
  SyncPushEntity,
  SyncPushResult,
} from "./types";

const CHANGES_LIMIT = 200;
const PUSH_CHUNK_SIZE = 50;

export type ServerCredentials = { accountId: string; token: string };

// GET /v2/sync/account has no shared DTO (the server hand-rolls it); parse it
// with a local schema so the provider still validates before returning.
const SyncAccountResponseSchema = z.object({
  account_id: z.string(),
  created_at: z.string(),
  entity_counts: z.record(z.string(), z.number()).default({}),
  cursor: z.number(),
});

export function createServerProvider(
  credentials: ServerCredentials,
): SyncProvider {
  const authHeaders = {
    Authorization: `Bearer ebs_${credentials.accountId}.${credentials.token}`,
  };

  return {
    id: "server",
    capabilities: { compareAndSet: true },

    async pull(cursor) {
      const changes: SyncChange[] = [];
      let since = cursor ? Number(cursor) : 0;
      let hasMore = true;

      while (hasMore) {
        const res = await apiV2Request(
          `/v2/sync/changes?since=${since}&limit=${CHANGES_LIMIT}`,
          { headers: authHeaders },
        );
        const page = SyncChangesResponseSchema.parse(await res.json());

        for (const change of page.changes) {
          changes.push({
            type: change.type,
            id: change.id,
            revision: String(change.revision),
            deleted: change.deleted,
            schema_version: change.schema_version,
            data: change.data ?? undefined,
          });
        }

        since = page.cursor;
        hasMore = page.changes.length >= CHANGES_LIMIT;
      }

      return { changes, cursor: String(since) };
    },

    async push(entities) {
      const results: SyncPushResult[] = [];

      for (const batch of chunk(entities, PUSH_CHUNK_SIZE)) {
        const res = await apiV2Request("/v2/sync/push", {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ entities: batch.map(toWireEntity) }),
        });
        const parsed = SyncPushResponseSchema.parse(await res.json());

        for (const result of parsed.results) {
          results.push({
            type: result.type,
            id: result.id,
            status: result.status,
            revision: String(result.revision),
            current: result.current ?? undefined,
            current_deleted: result.current_deleted ?? undefined,
            current_date_update: result.current_date_update ?? undefined,
            current_schema_version: result.current_schema_version ?? undefined,
          });
        }
      }

      return results;
    },

    async accountInfo(): Promise<SyncAccountInfo> {
      const res = await apiV2Request("/v2/sync/account", {
        headers: authHeaders,
      });
      const info = SyncAccountResponseSchema.parse(await res.json());
      return {
        accountId: info.account_id,
        createdAt: info.created_at,
        entityCounts: info.entity_counts,
        cursor: String(info.cursor),
      };
    },

    async deleteAllRemote() {
      await apiV2Request("/v2/sync/account", {
        method: "DELETE",
        headers: authHeaders,
      });
    },
  };
}

// Claims a new account id. Unauthenticated: the body carries the derived
// credentials. Exported for `createSyncAccount`; throws `ApiError` with status
// 409 when the id is already taken (create is never a silent login).
export async function claimSyncAccount(
  accountId: string,
  token: string,
): Promise<void> {
  await apiV2Request("/v2/sync/account", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account_id: accountId, token }),
  });
}

function toWireEntity(entity: SyncPushEntity) {
  return {
    type: entity.type,
    id: entity.id,
    base_revision:
      entity.base_revision === null ? null : Number(entity.base_revision),
    deleted: entity.deleted,
    schema_version: entity.schema_version,
    date_update: entity.date_update ?? undefined,
    data: entity.data ?? undefined,
  };
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}
