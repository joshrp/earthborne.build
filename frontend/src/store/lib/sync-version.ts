import type { SyncEntityType } from "@earthborne-build/shared";
import { migrate as migratePersisted } from "../persist/migrate";
import { VERSION } from "../persist/storage";
import type { SyncChange } from "../services/sync-providers/types";
import type { StoreState } from "../slices";
import type { SyncEntityKey } from "./sync-entities";

type MigrateFn = (
  persisted: Partial<StoreState>,
  version: number,
) => Partial<StoreState>;

/**
 * Split pulled changes by their `schema_version` against the local `VERSION`:
 *
 * - **newer** (`schema_version > VERSION`): blocked. The local app is too old
 *   to understand the shape, so the entity must not be applied and — because a
 *   later push would LWW-overwrite the newer server copy with older-schema
 *   local data — it must also be excluded from push while blocked. Callers
 *   surface `blockedKeys` as `sync.blockedByVersion`.
 * - **older** (`schema_version < VERSION`): migrated up to `VERSION` through the
 *   persist chain so it applies as a current-shape envelope.
 * - **equal**: passed through untouched.
 */
export function screenByVersion(
  changes: SyncChange[],
  migrateFn: MigrateFn = migratePersisted,
): { applicable: SyncChange[]; blockedKeys: Set<SyncEntityKey> } {
  const applicable: SyncChange[] = [];
  const blockedKeys = new Set<SyncEntityKey>();

  for (const change of changes) {
    if (change.schema_version > VERSION) {
      blockedKeys.add(`${change.type}:${change.id}`);
      continue;
    }

    if (
      !change.deleted &&
      change.schema_version < VERSION &&
      change.data != null
    ) {
      applicable.push({
        ...change,
        schema_version: VERSION,
        data: migrateSyncEnvelope(
          change.type,
          change.data,
          change.schema_version,
          migrateFn,
        ),
      });
    } else {
      applicable.push(change);
    }
  }

  return { applicable, blockedKeys };
}

/**
 * Migrate a single pulled envelope from an older `schema_version` to the local
 * `VERSION`. The persist migrations mutate whole-state partials, so this wraps
 * the one entity in a synthetic partial state (an otherwise-empty `data`
 * slice), runs the chain, then unwraps it.
 *
 * This is sound only because — from the first sync release (`VERSION` 16) —
 * every migration touching a synced entity type is expressible **per entity**
 * (see the agent guides): migrating an entity in isolation must be equivalent
 * to migrating it inside a full state. The server never holds a
 * `schema_version` below the first sync release, so the pre-16 whole-state
 * migrations never run through this adapter.
 */
export function migrateSyncEnvelope(
  type: SyncEntityType,
  data: unknown,
  fromVersion: number,
  migrateFn: MigrateFn = migratePersisted,
): unknown {
  if (fromVersion >= VERSION) return data;

  const id = envelopeId(type, data);
  if (id == null) return data;

  const migrated = migrateFn(wrap(type, id, data), fromVersion);
  return unwrap(type, id, data, migrated);
}

// --- private ---------------------------------------------------------------

type DeckEnvelopeLike = {
  deck: { id: string } & Record<string, unknown>;
  history?: unknown;
  folder_id?: string | null;
};
type CampaignEnvelopeLike = {
  campaign: { id: string } & Record<string, unknown>;
};
type FolderEnvelopeLike = { folder: { id: string } & Record<string, unknown> };

function envelopeId(type: SyncEntityType, data: unknown): string | null {
  if (data == null || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;
  const entity = (
    type === "deck" ? obj.deck : type === "campaign" ? obj.campaign : obj.folder
  ) as { id?: unknown } | undefined;
  return typeof entity?.id === "string" ? entity.id : null;
}

function emptyData(): StoreState["data"] {
  return {
    decks: {},
    campaigns: {},
    folders: {},
    deckFolders: {},
    history: {},
    undoHistory: {},
  } as StoreState["data"];
}

function wrap(
  type: SyncEntityType,
  id: string,
  data: unknown,
): Partial<StoreState> {
  const dataSlice = emptyData();

  if (type === "deck") {
    const env = data as DeckEnvelopeLike;
    dataSlice.decks[id] = env.deck as StoreState["data"]["decks"][string];
    dataSlice.history[id] = (env.history ?? []) as string[];
    if (env.folder_id != null) dataSlice.deckFolders[id] = env.folder_id;
  } else if (type === "campaign") {
    const env = data as CampaignEnvelopeLike;
    dataSlice.campaigns[id] =
      env.campaign as StoreState["data"]["campaigns"][string];
  } else {
    const env = data as FolderEnvelopeLike;
    dataSlice.folders[id] = env.folder as StoreState["data"]["folders"][string];
  }

  return { data: dataSlice };
}

function unwrap(
  type: SyncEntityType,
  id: string,
  original: unknown,
  migrated: Partial<StoreState>,
): unknown {
  const data = migrated.data ?? emptyData();

  if (type === "deck") {
    const env = original as DeckEnvelopeLike;
    return {
      deck: data.decks[id],
      history: data.history[id] ?? env.history ?? [],
      folder_id: data.deckFolders[id] ?? null,
    };
  }
  if (type === "campaign") {
    return { campaign: data.campaigns[id] };
  }
  return { folder: data.folders[id] };
}
