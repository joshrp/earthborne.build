import { createHash, timingSafeEqual } from "node:crypto";
import type { SyncPushRequest } from "@earthborne-build/shared";
import type { Database } from "../db.ts";
import type { SyncAccount, SyncEntity } from "../schema.types.ts";

type PushEntity = SyncPushRequest["entities"][number];

interface PushResult {
  type: PushEntity["type"];
  id: string;
  status: "ok" | "conflict";
  revision: number;
  seq: number;
  current?: unknown;
  current_deleted?: boolean;
  current_date_update?: string | null;
  current_schema_version?: number | null;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// Constant-time comparison of a bearer token against a stored sha256 hash.
export function tokenMatches(token: string, tokenHash: string): boolean {
  const provided = Buffer.from(hashToken(token), "hex");
  const stored = Buffer.from(tokenHash, "hex");
  if (provided.length !== stored.length) return false;
  return timingSafeEqual(provided, stored);
}

export async function countSyncAccounts(db: Database): Promise<number> {
  const row = await db
    .selectFrom("sync_account")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .executeTakeFirst();
  return Number(row?.count ?? 0);
}

export async function listSyncAccounts(
  db: Database,
): Promise<Pick<SyncAccount, "id" | "created_at" | "last_seen_at">[]> {
  return await db
    .selectFrom("sync_account")
    .select(["id", "created_at", "last_seen_at"])
    .execute();
}

export async function getSyncAccount(
  db: Database,
  id: string,
): Promise<SyncAccount | undefined> {
  return await db
    .selectFrom("sync_account")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
}

export async function createSyncAccount(
  db: Database,
  id: string,
  tokenHash: string,
): Promise<void> {
  await db
    .insertInto("sync_account")
    .values({
      id,
      token_hash: tokenHash,
      next_seq: 1,
      created_at: new Date().toISOString(),
      last_seen_at: null,
    })
    .execute();
}

// No FK cascade is configured on the connection, so remove entities explicitly.
export async function deleteSyncAccount(
  db: Database,
  id: string,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom("sync_entity").where("account_id", "=", id).execute();
    await trx.deleteFrom("sync_account").where("id", "=", id).execute();
  });
}

// Throttled: writes at most once per minute to avoid a write per request.
export async function touchLastSeen(
  db: Database,
  account: SyncAccount,
): Promise<void> {
  const now = Date.now();
  const last = account.last_seen_at
    ? Date.parse(account.last_seen_at)
    : Number.NEGATIVE_INFINITY;
  if (now - last < 60_000) return;
  await db
    .updateTable("sync_account")
    .set({ last_seen_at: new Date(now).toISOString() })
    .where("id", "=", account.id)
    .execute();
}

export async function getEntityCounts(
  db: Database,
  accountId: string,
): Promise<Record<string, number>> {
  const rows = await db
    .selectFrom("sync_entity")
    .select((eb) => ["entity_type", eb.fn.countAll<number>().as("count")])
    .where("account_id", "=", accountId)
    .where("deleted", "=", 0)
    .groupBy("entity_type")
    .execute();

  const counts: Record<string, number> = {};
  for (const row of rows) {
    counts[row.entity_type] = Number(row.count);
  }
  return counts;
}

// Active (non-deleted) entity ids for an account, keyed as "type:id". Used
// to tell a push's genuinely new entities apart from updates when enforcing
// SYNC_MAX_ENTITIES_PER_ACCOUNT — an update to an existing entity shouldn't
// count against the cap the same way a new one does.
export async function getEntityIds(
  db: Database,
  accountId: string,
): Promise<Set<string>> {
  const rows = await db
    .selectFrom("sync_entity")
    .select(["entity_type", "entity_id"])
    .where("account_id", "=", accountId)
    .where("deleted", "=", 0)
    .execute();
  return new Set(rows.map((row) => `${row.entity_type}:${row.entity_id}`));
}

export async function getChangesSince(
  db: Database,
  accountId: string,
  since: number,
  limit: number,
): Promise<SyncEntity[]> {
  return await db
    .selectFrom("sync_entity")
    .selectAll()
    .where("account_id", "=", accountId)
    .where("seq", ">", since)
    .orderBy("seq", "asc")
    .limit(limit)
    .execute();
}

// Applies a validated push batch in a single transaction. `next_seq` on the
// account row is the source of every assigned seq; better-sqlite3 is a
// synchronous single writer, so the read-modify-write is race-free.
export async function pushEntities(
  db: Database,
  accountId: string,
  entities: PushEntity[],
): Promise<{ results: PushResult[]; cursor: number }> {
  return await db.transaction().execute(async (trx) => {
    const account = await trx
      .selectFrom("sync_account")
      .selectAll()
      .where("id", "=", accountId)
      .executeTakeFirstOrThrow();

    let nextSeq = account.next_seq;
    const now = new Date().toISOString();
    const results: PushResult[] = [];

    for (const entity of entities) {
      const current = await trx
        .selectFrom("sync_entity")
        .selectAll()
        .where("account_id", "=", accountId)
        .where("entity_type", "=", entity.type)
        .where("entity_id", "=", entity.id)
        .executeTakeFirst();

      if (entity.deleted) {
        // Idempotent: a delete for a missing or already-tombstoned row is ok.
        if (!current) {
          results.push({
            type: entity.type,
            id: entity.id,
            status: "ok",
            revision: 0,
            seq: 0,
          });
          continue;
        }
        if (current.deleted) {
          results.push({
            type: entity.type,
            id: entity.id,
            status: "ok",
            revision: current.revision,
            seq: current.seq,
          });
          continue;
        }
        if (entity.base_revision !== current.revision) {
          results.push(conflictResult(entity, current));
          continue;
        }
        const revision = current.revision + 1;
        const seq = nextSeq++;
        await trx
          .updateTable("sync_entity")
          .set({
            revision,
            seq,
            deleted: 1,
            data: null,
            schema_version: entity.schema_version,
            client_date_update: entity.date_update ?? null,
            updated_at: now,
          })
          .where("account_id", "=", accountId)
          .where("entity_type", "=", entity.type)
          .where("entity_id", "=", entity.id)
          .execute();
        results.push({
          type: entity.type,
          id: entity.id,
          status: "ok",
          revision,
          seq,
        });
        continue;
      }

      const data = JSON.stringify(entity.data);

      if (!current) {
        if (entity.base_revision !== null) {
          results.push(conflictResult(entity, undefined));
          continue;
        }
        const seq = nextSeq++;
        await trx
          .insertInto("sync_entity")
          .values({
            account_id: accountId,
            entity_type: entity.type,
            entity_id: entity.id,
            revision: 1,
            seq,
            deleted: 0,
            data,
            schema_version: entity.schema_version,
            client_date_update: entity.date_update ?? null,
            updated_at: now,
          })
          .execute();
        results.push({
          type: entity.type,
          id: entity.id,
          status: "ok",
          revision: 1,
          seq,
        });
        continue;
      }

      if (entity.base_revision !== current.revision) {
        results.push(conflictResult(entity, current));
        continue;
      }

      const revision = current.revision + 1;
      const seq = nextSeq++;
      await trx
        .updateTable("sync_entity")
        .set({
          revision,
          seq,
          deleted: 0,
          data,
          schema_version: entity.schema_version,
          client_date_update: entity.date_update ?? null,
          updated_at: now,
        })
        .where("account_id", "=", accountId)
        .where("entity_type", "=", entity.type)
        .where("entity_id", "=", entity.id)
        .execute();
      results.push({
        type: entity.type,
        id: entity.id,
        status: "ok",
        revision,
        seq,
      });
    }

    if (nextSeq !== account.next_seq) {
      await trx
        .updateTable("sync_account")
        .set({ next_seq: nextSeq })
        .where("id", "=", accountId)
        .execute();
    }

    return { results, cursor: nextSeq - 1 };
  });
}

function conflictResult(
  entity: PushEntity,
  current: SyncEntity | undefined,
): PushResult {
  return {
    type: entity.type,
    id: entity.id,
    status: "conflict",
    revision: current?.revision ?? 0,
    seq: current?.seq ?? 0,
    current: current?.data ? JSON.parse(current.data) : null,
    current_deleted: current ? current.deleted === 1 : true,
    current_date_update: current?.client_date_update ?? null,
    current_schema_version: current?.schema_version ?? null,
  };
}
