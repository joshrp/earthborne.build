import type { SyncEntityType } from "@earthborne-build/shared";
import { assert } from "@/utils/assert";
import { migrate } from "../persist/migrate";
import type { SyncAccountInfo } from "../services/sync-providers/types";
import type { StoreState } from "../slices";
import { envelopeDateUpdate } from "./sync-conflicts";
import { collectSyncEntities } from "./sync-entities";

// A side-by-side comparison needs the same shape for local, remote and backup
// data: how many of each entity, and when it last changed.
export type SyncEntitySummary = {
  counts: Record<SyncEntityType, number>;
  lastChange: string | null;
};

export function summarizeEntities(
  state: Pick<StoreState, "data">,
): SyncEntitySummary {
  const counts: Record<SyncEntityType, number> = {
    deck: 0,
    campaign: 0,
    folder: 0,
  };
  let lastChange: string | null = null;

  for (const [key, envelope] of collectSyncEntities(state)) {
    const type = key.slice(0, key.indexOf(":")) as SyncEntityType;
    counts[type] += 1;
    const date = envelopeDateUpdate(type, envelope);
    if (date && (lastChange === null || date > lastChange)) lastChange = date;
  }

  return { counts, lastChange };
}

export async function summarizeBackupFile(
  file: File,
): Promise<SyncEntitySummary> {
  const parsed = JSON.parse(await file.text());
  const { data } = migrate(parsed.data, parsed.version);
  assert(data, "Invalid backup file.");
  return summarizeEntities({ data });
}

// The server exposes no per-account "last change" time, so the remote column
// borrows `lastSyncedAt` — the last moment this device saw the replica.
export function remoteSummary(
  info: SyncAccountInfo,
  lastSyncedAt: string | undefined,
): SyncEntitySummary {
  return {
    counts: {
      deck: info.entityCounts.deck ?? 0,
      campaign: info.entityCounts.campaign ?? 0,
      folder: info.entityCounts.folder ?? 0,
    },
    lastChange: lastSyncedAt ?? null,
  };
}
