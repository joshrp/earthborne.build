import type {
  CampaignEnvelope,
  DeckEnvelope,
  FolderEnvelope,
  SyncEntityType,
} from "@earthborne-build/shared";
import {
  CampaignEnvelopeSchema,
  DeckEnvelopeSchema,
  FolderEnvelopeSchema,
} from "@earthborne-build/shared";
import type { StoreState } from "../slices";
import type { Folder } from "../slices/data.types";

export type SyncEntityKey = `${SyncEntityType}:${string}`;

export type SyncEnvelope = DeckEnvelope | CampaignEnvelope | FolderEnvelope;

export type SyncedFingerprint = {
  revision: string;
  fingerprint: string;
};

// A pulled change, provider-agnostic. Mirrors the `SyncChange` shape the
// providers (Task 2.3) emit; kept local so this pure layer has no provider
// dependency. `revision` is opaque; `data` is the raw (unparsed) envelope.
export type RemoteChange = {
  type: SyncEntityType;
  id: string;
  revision: string;
  deleted: boolean;
  schema_version: number;
  data?: unknown;
};

// Result of folding remote changes into local state. `patch` feeds straight
// into `useStore.setState`. `applied`/`deferred` tell the sync manager which
// `synced[key]` fingerprints it may advance — deferred keys (open local edits,
// unparseable payloads) stay queued for a later cycle.
export type ApplyRemoteResult = {
  patch: Pick<StoreState, "data">;
  applied: SyncEntityKey[];
  deferred: SyncEntityKey[];
};

/**
 * Snapshot every syncable entity as its transmit envelope, keyed `${type}:${id}`.
 *
 * Deck envelopes bundle the deck's per-deck sidecar facts (`data.history[id]`,
 * `data.deckFolders[id]`) so a conflict is localized to one deck instead of a
 * single giant map entity. Share markers (`sharing.decks`) are per-device and
 * deliberately excluded (see phase 1 envelope rationale).
 */
export function collectSyncEntities(
  state: Pick<StoreState, "data">,
): Map<SyncEntityKey, SyncEnvelope> {
  const entities = new Map<SyncEntityKey, SyncEnvelope>();
  const { decks, campaigns, folders, history, deckFolders } = state.data;

  for (const deck of Object.values(decks)) {
    entities.set(`deck:${deck.id}`, {
      deck,
      history: history[deck.id] ?? [],
      // Emit an explicit `null` (never `undefined`) so the canonical bytes are
      // stable against a pulled envelope that round-tripped through the server.
      folder_id: deckFolders[deck.id] ?? null,
    });
  }

  for (const campaign of Object.values(campaigns)) {
    entities.set(`campaign:${campaign.id}`, { campaign });
  }

  for (const folder of Object.values(folders)) {
    entities.set(`folder:${folder.id}`, { folder });
  }

  return entities;
}

/**
 * Content fingerprint of an envelope: a hash of its canonical serialization
 * (object keys sorted recursively). One rule for every type — no per-type
 * timestamp logic; `date_update` drives LWW *resolution* elsewhere, this only
 * answers "did content change".
 *
 * Envelopes must be fingerprinted **as received**, before any Zod `.default()`
 * fills in fields: otherwise a pulled entity never byte-matches its local
 * re-collection and the engine re-pushes forever. Hence the input is taken
 * verbatim and never parsed here.
 */
export function fingerprintOf(
  _type: SyncEntityType,
  envelope: unknown,
): string {
  return cyrb53(stableStringify(envelope));
}

/**
 * Diff a fresh snapshot against the last-synced fingerprints: a key is an
 * upsert when it is new or its content changed, a delete when it was synced
 * before but no longer exists locally.
 */
export function computeDirty(
  entities: Map<SyncEntityKey, SyncEnvelope>,
  synced: Record<string, SyncedFingerprint>,
): { upserts: SyncEntityKey[]; deletes: SyncEntityKey[] } {
  const upserts: SyncEntityKey[] = [];
  const deletes: SyncEntityKey[] = [];

  for (const [key, envelope] of entities) {
    const prev = synced[key];
    if (!prev || prev.fingerprint !== fingerprintOf(typeOf(key), envelope)) {
      upserts.push(key);
    }
  }

  for (const key of Object.keys(synced)) {
    if (!entities.has(key as SyncEntityKey)) {
      deletes.push(key as SyncEntityKey);
    }
  }

  return { upserts, deletes };
}

/**
 * Fold pulled changes into a `data`-slice patch for `setState`, applying
 * folders before the decks that may reference them. Tombstones reuse the
 * `deleteDeck` cleanup shape (history chain, deckFolders entry, campaign
 * unlinking). Never touches `metadata`, `lists`, or any other slice.
 *
 * Deferred (not applied, fingerprint not advanced):
 * - any change — update or tombstone — for a deck with open local edits;
 * - a payload that fails envelope validation (retried on a later cycle).
 *
 * References to entities that arrive in a later page (e.g. a campaign
 * `deck_ids` pointing at a not-yet-pulled deck) are tolerated, mirroring the
 * transient state `deleteDeck` can already leave.
 */
export function applyRemoteChanges(
  state: Pick<StoreState, "data" | "deckEdits">,
  changes: RemoteChange[],
): ApplyRemoteResult {
  const decks = { ...state.data.decks };
  const campaigns = { ...state.data.campaigns };
  const folders = { ...state.data.folders };
  const deckFolders = { ...state.data.deckFolders };
  const history = { ...state.data.history };
  const undoHistory = { ...state.data.undoHistory };

  const applied: SyncEntityKey[] = [];
  const deferred: SyncEntityKey[] = [];

  for (const change of ordered(changes)) {
    const key: SyncEntityKey = `${change.type}:${change.id}`;

    // Defer any change touching a deck the user is actively editing; it will
    // re-apply on a later cycle once the edits are saved or discarded.
    if (change.type === "deck" && state.deckEdits[change.id] != null) {
      deferred.push(key);
      continue;
    }

    if (change.deleted) {
      applyTombstone(change, {
        decks,
        campaigns,
        deckFolders,
        history,
        undoHistory,
      });
      applied.push(key);
      continue;
    }

    const parsed = parseEnvelope(change.type, change.data);
    if (!parsed) {
      deferred.push(key);
      continue;
    }

    if (parsed.type === "deck") {
      decks[change.id] = parsed.envelope.deck;
      history[change.id] = parsed.envelope.history;
      if (parsed.envelope.folder_id != null) {
        deckFolders[change.id] = parsed.envelope.folder_id;
      } else {
        delete deckFolders[change.id];
      }
    } else if (parsed.type === "campaign") {
      campaigns[change.id] = parsed.envelope.campaign;
    } else {
      folders[change.id] = toFolder(parsed.envelope.folder);
    }

    applied.push(key);
  }

  return {
    patch: {
      data: {
        ...state.data,
        decks,
        campaigns,
        folders,
        deckFolders,
        history,
        undoHistory,
      },
    },
    applied,
    deferred,
  };
}

// --- private ---------------------------------------------------------------

type DataMaps = {
  decks: StoreState["data"]["decks"];
  campaigns: StoreState["data"]["campaigns"];
  deckFolders: StoreState["data"]["deckFolders"];
  history: StoreState["data"]["history"];
  undoHistory: StoreState["data"]["undoHistory"];
};

type ParsedEnvelope =
  | { type: "deck"; envelope: DeckEnvelope }
  | { type: "campaign"; envelope: CampaignEnvelope }
  | { type: "folder"; envelope: FolderEnvelope };

// Folders first so decks that reference them via `deckFolders` land second.
function ordered(changes: RemoteChange[]): RemoteChange[] {
  const rank = { folder: 0, deck: 1, campaign: 2 };
  return [...changes].sort((a, b) => rank[a.type] - rank[b.type]);
}

function applyTombstone(change: RemoteChange, maps: DataMaps): void {
  const id = change.id;

  if (change.type === "campaign") {
    delete maps.campaigns[id];
    return;
  }

  if (change.type === "folder") {
    // The folder document lives in `data.folders` (untouched here — folders is
    // cloned by the caller). Deck→folder links are cleared lazily by selectors;
    // a dangling `deckFolders` entry is tolerated like a dangling deck ref.
    return;
  }

  const historyEntries = maps.history[id] ?? [];

  delete maps.decks[id];
  for (const prevId of historyEntries) {
    delete maps.decks[prevId];
    if (maps.undoHistory) delete maps.undoHistory[prevId];
  }

  delete maps.history[id];
  if (maps.undoHistory) delete maps.undoHistory[id];
  delete maps.deckFolders[id];

  const deletedIds = new Set([id, ...historyEntries].map(String));
  for (const campaign of Object.values(maps.campaigns)) {
    if (!campaign.deck_ids.some((did) => deletedIds.has(String(did)))) {
      continue;
    }
    maps.campaigns[campaign.id] = {
      ...campaign,
      deck_ids: campaign.deck_ids.filter((did) => !deletedIds.has(String(did))),
    };
  }
}

function parseEnvelope(
  type: SyncEntityType,
  data: unknown,
): ParsedEnvelope | null {
  if (type === "deck") {
    const res = DeckEnvelopeSchema.safeParse(data);
    return res.success ? { type, envelope: res.data } : null;
  }
  if (type === "campaign") {
    const res = CampaignEnvelopeSchema.safeParse(data);
    return res.success ? { type, envelope: res.data } : null;
  }
  const res = FolderEnvelopeSchema.safeParse(data);
  return res.success ? { type, envelope: res.data } : null;
}

// The envelope allows nullish icon/color/parent_id (wire nullability); the
// store's Folder type uses optional-only fields. Drop nulls to bridge them.
function toFolder(folder: FolderEnvelope["folder"]): Folder {
  return {
    id: folder.id,
    name: folder.name,
    ...(folder.icon != null ? { icon: folder.icon } : {}),
    ...(folder.color != null ? { color: folder.color } : {}),
    ...(folder.parent_id != null ? { parent_id: folder.parent_id } : {}),
  };
}

function typeOf(key: SyncEntityKey): SyncEntityType {
  return key.slice(0, key.indexOf(":")) as SyncEntityType;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortKeys(source[key]);
    }
    return sorted;
  }
  return value;
}

// cyrb53: a small, fast, dependency-free 53-bit string hash. Sufficient for a
// content fingerprint (collision-resistance beyond accidental change is not a
// requirement here).
function cyrb53(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return hash.toString(16);
}
