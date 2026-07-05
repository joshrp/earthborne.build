import type { Campaign, Deck, SyncEntityType } from "@earthborne-build/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreApi } from "zustand";
import { getMockStore } from "@/test/get-mock-store";
import { fingerprintOf, type SyncEnvelope } from "../lib/sync-entities";
import type { StoreState } from "../slices";
import type { EditState } from "../slices/deck-edits.types";
import type { SyncState } from "../slices/sync.types";
import { SyncManager } from "./sync-manager";
import type {
  SyncAccountInfo,
  SyncChange,
  SyncProvider,
  SyncPushEntity,
  SyncPushResult,
} from "./sync-providers/types";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-02T00:00:00.000Z";
const T2 = "2026-01-03T00:00:00.000Z";
const T3 = "2026-01-04T00:00:00.000Z";

type FakeRemoteEntity = {
  type: SyncEntityType;
  id: string;
  revision: number;
  seq: number;
  deleted: boolean;
  schema_version: number;
  date_update: string | null;
  data?: unknown;
};

// In-memory provider with server-compatible semantics: one row per entity at
// its latest state, monotonically increasing seq as the cursor. The CAS flag
// toggles between server-style stale-base rejection and Drive-style
// accept-anything pushes.
class FakeProvider implements SyncProvider {
  id = "server" as const;
  capabilities: { compareAndSet: boolean };
  entities = new Map<string, FakeRemoteEntity>();
  seq = 0;
  pullCalls = 0;
  pushCalls = 0;

  constructor(compareAndSet: boolean) {
    this.capabilities = { compareAndSet };
  }

  seed(
    type: SyncEntityType,
    id: string,
    data: unknown,
    opts: { deleted?: boolean; date_update?: string | null } = {},
  ) {
    const current = this.entities.get(`${type}:${id}`);
    this.entities.set(`${type}:${id}`, {
      type,
      id,
      revision: (current?.revision ?? 0) + 1,
      seq: ++this.seq,
      deleted: opts.deleted ?? false,
      schema_version: 16,
      date_update: opts.date_update ?? null,
      data: opts.deleted ? undefined : structuredClone(data),
    });
  }

  get(type: SyncEntityType, id: string) {
    return this.entities.get(`${type}:${id}`);
  }

  pull(cursor: string | null) {
    this.pullCalls++;
    const since = cursor ? Number(cursor) : 0;
    const changes: SyncChange[] = [...this.entities.values()]
      .filter((entity) => entity.seq > since)
      .sort((a, b) => a.seq - b.seq)
      .map((entity) => ({
        type: entity.type,
        id: entity.id,
        revision: String(entity.revision),
        deleted: entity.deleted,
        schema_version: entity.schema_version,
        data: entity.deleted ? undefined : structuredClone(entity.data),
      }));
    return Promise.resolve({ changes, cursor: String(this.seq) });
  }

  push(entities: SyncPushEntity[]): Promise<SyncPushResult[]> {
    this.pushCalls++;
    const results = entities.map((entity) => {
      const key = `${entity.type}:${entity.id}`;
      const current = this.entities.get(key);

      if (this.capabilities.compareAndSet) {
        if (entity.deleted && !current) return okResult(entity, 0);
        if (entity.deleted && current?.deleted) {
          return okResult(entity, current.revision);
        }
        const base = current ? String(current.revision) : null;
        if (entity.base_revision !== base) {
          return {
            type: entity.type,
            id: entity.id,
            status: "conflict" as const,
            revision: String(current?.revision ?? 0),
            current:
              current && !current.deleted
                ? structuredClone(current.data)
                : undefined,
            current_deleted: current ? current.deleted : true,
            current_date_update: current?.date_update ?? null,
            current_schema_version: current?.schema_version ?? null,
          };
        }
      }

      const revision = (current?.revision ?? 0) + 1;
      this.entities.set(key, {
        type: entity.type,
        id: entity.id,
        revision,
        seq: ++this.seq,
        deleted: entity.deleted,
        schema_version: entity.schema_version,
        date_update: entity.date_update ?? null,
        data: entity.deleted ? undefined : structuredClone(entity.data),
      });
      return okResult(entity, revision);
    });
    return Promise.resolve(results);
  }

  accountInfo(): Promise<SyncAccountInfo> {
    return Promise.resolve({
      accountId: "acc",
      createdAt: T0,
      entityCounts: {},
      cursor: String(this.seq),
    });
  }

  deleteAllRemote() {
    this.entities.clear();
    return Promise.resolve();
  }
}

function okResult(entity: SyncPushEntity, revision: number): SyncPushResult {
  return {
    type: entity.type,
    id: entity.id,
    status: "ok",
    revision: String(revision),
  };
}

function makeManager(store: StoreApi<StoreState>, provider: SyncProvider) {
  const persisted = { count: 0 };
  const manager = new SyncManager({
    getStore: () => store,
    persist: () => {
      persisted.count += 1;
      return Promise.resolve();
    },
    createProvider: () => provider,
    acquireLeadership: (onAcquired) => {
      onAcquired();
      return () => {};
    },
    isOnline: () => true,
    debounceMs: 0,
    intervalMs: 60_000,
    backoffBaseMs: 1,
    backoffCapMs: 4,
  });
  return { manager, persisted };
}

function primeSync(
  store: StoreApi<StoreState>,
  overrides: Partial<SyncState> = {},
) {
  store.setState((prev) => ({
    data: {
      decks: {},
      campaigns: {},
      folders: {},
      deckFolders: {},
      history: {},
      undoHistory: {},
    },
    deckEdits: {},
    sync: {
      ...prev.sync,
      enabled: true,
      provider: "server",
      username: "user",
      accountId: "acc",
      token: "tok",
      cursor: null,
      synced: {},
      status: "idle",
      ...overrides,
    },
  }));
}

function makeDeck(id: string, overrides: Partial<Deck> = {}): Deck {
  return {
    id,
    name: `Deck ${id}`,
    date_creation: T0,
    date_update: T1,
    description_md: "",
    meta: "",
    slots: { "01001": 1 },
    rewards: null,
    displaced: null,
    maladies: null,
    tags: "",
    aspect_code: "awa",
    role_code: "01001",
    background: "traveler",
    specialty: "artificer",
    ...overrides,
  };
}

function makeCampaign(id: string, overrides: Partial<Campaign> = {}): Campaign {
  return {
    id,
    name: `Campaign ${id}`,
    date_creation: T0,
    date_update: T1,
    cycle_id: "core",
    expansions: [],
    extended_calendar: false,
    day: 1,
    history: [],
    missions: [],
    calendar: [],
    events: [],
    notes: [],
    rewards: [],
    removed: [],
    deck_ids: [],
    ...overrides,
  };
}

function deckEnvelope(
  deck: Deck,
  history: string[] = [],
  folderId: string | null = null,
): SyncEnvelope {
  return { deck, history, folder_id: folderId };
}

function putDeck(
  store: StoreApi<StoreState>,
  deck: Deck,
  history: string[] = [],
) {
  store.setState((prev) => ({
    data: {
      ...prev.data,
      decks: { ...prev.data.decks, [String(deck.id)]: deck },
      history: { ...prev.data.history, [String(deck.id)]: history },
    },
  }));
}

function conflictedCopies(state: StoreState): Deck[] {
  return Object.values(state.data.decks).filter((deck) =>
    deck.name.endsWith("(conflicted copy)"),
  );
}

describe("SyncManager", () => {
  let store: StoreApi<StoreState>;

  beforeEach(async () => {
    store = await getMockStore();
    primeSync(store);
  });

  describe("cycle round-trip", () => {
    it("pushes local entities and pulls them into a fresh device", async () => {
      const provider = new FakeProvider(true);

      // Device A: a deck in a folder, linked to a campaign.
      const deck = makeDeck("d1");
      store.setState((prev) => ({
        data: {
          ...prev.data,
          decks: { d1: deck },
          history: { d1: [] },
          folders: { f1: { id: "f1", name: "Folder" } },
          deckFolders: { d1: "f1" },
          campaigns: { c1: makeCampaign("c1", { deck_ids: ["d1"] }) },
        },
      }));

      const a = makeManager(store, provider);
      await a.manager.runCycle();

      expect(provider.pushCalls).toBe(1);
      expect(provider.get("deck", "d1")?.deleted).toBe(false);
      expect(provider.get("folder", "f1")).toBeDefined();
      expect(provider.get("campaign", "c1")).toBeDefined();
      expect(Object.keys(store.getState().sync.synced).sort()).toEqual([
        "campaign:c1",
        "deck:d1",
        "folder:f1",
      ]);
      expect(store.getState().sync.status).toBe("idle");
      expect(store.getState().sync.lastSyncedAt).toBeDefined();

      // Device B: fresh state, same account.
      primeSync(store);
      const b = makeManager(store, provider);
      await b.manager.runCycle();

      const state = store.getState();
      expect(state.data.decks.d1).toEqual(deck);
      expect(state.data.history.d1).toEqual([]);
      expect(state.data.deckFolders.d1).toBe("f1");
      expect(state.data.folders.f1).toBeDefined();
      expect(state.data.campaigns.c1.deck_ids).toEqual(["d1"]);

      // Parse-free fingerprints: the pulled copy is not dirty, so a second
      // cycle must not push it back.
      const pushes = provider.pushCalls;
      await b.manager.runCycle();
      expect(provider.pushCalls).toBe(pushes);
    });
  });

  describe("loop guard", () => {
    it("makes the second of two back-to-back cycles on identical state a no-op", async () => {
      const provider = new FakeProvider(true);
      putDeck(store, makeDeck("d1"));
      const { manager, persisted } = makeManager(store, provider);

      await manager.runCycle(); // pushes d1
      await manager.runCycle(); // consumes the push echo, settles the cursor

      const pulls = provider.pullCalls;
      const pushes = provider.pushCalls;
      const persists = persisted.count;

      await manager.runCycle();

      // Zero provider calls beyond the pull, and no dehydrate that could
      // re-trigger scheduling.
      expect(provider.pullCalls).toBe(pulls + 1);
      expect(provider.pushCalls).toBe(pushes);
      expect(persisted.count).toBe(persists);
    });
  });

  describe("CAS conflicts (push results)", () => {
    function seedConflict(
      provider: FakeProvider,
      localDate: string,
      remoteDate: string,
    ) {
      const ancestor = makeDeck("d1", { date_update: T0 });
      const remote = makeDeck("d1", {
        name: "Remote name",
        date_update: remoteDate,
      });
      provider.seed("deck", "d1", deckEnvelope(ancestor), { date_update: T0 });
      provider.seed("deck", "d1", deckEnvelope(remote), {
        date_update: remoteDate,
      });

      const local = makeDeck("d1", {
        name: "Local name",
        date_update: localDate,
      });
      putDeck(store, local);
      primeSync(store, {
        cursor: String(provider.seq),
        synced: {
          "deck:d1": {
            revision: "1",
            fingerprint: fingerprintOf("deck", deckEnvelope(ancestor)),
          },
        },
      });
      putDeck(store, local);
      return { local, remote };
    }

    it("remote newer wins and preserves divergent local as a conflicted copy", async () => {
      const provider = new FakeProvider(true);
      const { local, remote } = seedConflict(provider, T1, T2);
      const { manager } = makeManager(store, provider);

      await manager.runCycle();

      const state = store.getState();
      expect(state.data.decks.d1.name).toBe("Remote name");
      expect(state.sync.synced["deck:d1"]).toEqual({
        revision: "2",
        fingerprint: fingerprintOf("deck", deckEnvelope(remote)),
      });

      const copies = conflictedCopies(state);
      expect(copies).toHaveLength(1);
      expect(copies[0].name).toBe("Local name (conflicted copy)");
      expect(copies[0].id).not.toBe(local.id);
      expect(state.data.history[String(copies[0].id)]).toEqual([]);

      // The rejected local version never landed on the remote.
      expect(provider.get("deck", "d1")?.revision).toBe(2);
    });

    it("local newer re-pushes with the remote's current revision as base", async () => {
      const provider = new FakeProvider(true);
      seedConflict(provider, T3, T2);
      const { manager } = makeManager(store, provider);

      await manager.runCycle();

      const state = store.getState();
      expect(state.data.decks.d1.name).toBe("Local name");
      expect(conflictedCopies(state)).toHaveLength(0);
      expect(provider.pushCalls).toBe(2); // initial push + conflict retry
      expect(provider.get("deck", "d1")?.revision).toBe(3);

      const remoteData = provider.get("deck", "d1")?.data as {
        deck: Deck;
      };
      expect(remoteData.deck.name).toBe("Local name");
      expect(state.sync.synced["deck:d1"]?.revision).toBe("3");
    });

    it("adopts content-equal conflicts as a no-op (crash window)", async () => {
      const provider = new FakeProvider(true);
      const deck = makeDeck("d1");
      provider.seed("deck", "d1", deckEnvelope(deck), {
        date_update: deck.date_update,
      });

      // Crash window: the push succeeded but `synced` never persisted.
      putDeck(store, deck);
      primeSync(store, { cursor: String(provider.seq), synced: {} });
      putDeck(store, deck);

      const { manager } = makeManager(store, provider);
      await manager.runCycle();

      const state = store.getState();
      expect(conflictedCopies(state)).toHaveLength(0);
      expect(Object.keys(state.data.decks)).toEqual(["d1"]);
      expect(state.sync.synced["deck:d1"]).toEqual({
        revision: "1",
        fingerprint: fingerprintOf("deck", deckEnvelope(deck)),
      });
      // Nothing was written remotely.
      expect(provider.get("deck", "d1")?.revision).toBe(1);
    });
  });

  describe("non-CAS conflicts (pull time)", () => {
    function seedPullConflict(
      provider: FakeProvider,
      localDate: string,
      remoteDate: string,
    ) {
      const ancestor = makeDeck("d1", { date_update: T0 });
      provider.seed("deck", "d1", deckEnvelope(ancestor), { date_update: T0 });
      const seenSeq = provider.seq;

      const remote = makeDeck("d1", {
        name: "Remote name",
        date_update: remoteDate,
      });
      provider.seed("deck", "d1", deckEnvelope(remote), {
        date_update: remoteDate,
      });

      const local = makeDeck("d1", {
        name: "Local name",
        date_update: localDate,
      });
      putDeck(store, local);
      primeSync(store, {
        cursor: String(seenSeq),
        synced: {
          "deck:d1": {
            revision: "1",
            fingerprint: fingerprintOf("deck", deckEnvelope(ancestor)),
          },
        },
      });
      putDeck(store, local);
      return { local, remote };
    }

    it("resolves remote-newer at pull time with a conflicted copy", async () => {
      const provider = new FakeProvider(false);
      const { remote } = seedPullConflict(provider, T1, T2);
      const { manager } = makeManager(store, provider);

      await manager.runCycle();

      const state = store.getState();
      expect(state.data.decks.d1.name).toBe("Remote name");
      expect(state.sync.synced["deck:d1"]).toEqual({
        revision: "2",
        fingerprint: fingerprintOf("deck", deckEnvelope(remote)),
      });

      const copies = conflictedCopies(state);
      expect(copies).toHaveLength(1);
      expect(copies[0].name).toBe("Local name (conflicted copy)");
      // The copy counts as dirty and is pushed in the same cycle.
      expect(provider.get("deck", String(copies[0].id))).toBeDefined();
    });

    it("keeps local content when local is newer and re-pushes it", async () => {
      const provider = new FakeProvider(false);
      seedPullConflict(provider, T3, T2);
      const { manager } = makeManager(store, provider);

      await manager.runCycle();

      const state = store.getState();
      expect(state.data.decks.d1.name).toBe("Local name");
      expect(conflictedCopies(state)).toHaveLength(0);

      const remoteData = provider.get("deck", "d1")?.data as { deck: Deck };
      expect(remoteData.deck.name).toBe("Local name");
      expect(state.sync.synced["deck:d1"]?.revision).toBe("3");
    });
  });

  describe("open deck edits", () => {
    it("defers remote changes and does not advance fingerprint or cursor", async () => {
      const provider = new FakeProvider(true);
      const local = makeDeck("d1");
      provider.seed("deck", "d1", deckEnvelope(local), {
        date_update: local.date_update,
      });
      const seenSeq = provider.seq;

      const remote = makeDeck("d1", {
        name: "Remote name",
        date_update: T2,
      });
      provider.seed("deck", "d1", deckEnvelope(remote), { date_update: T2 });

      putDeck(store, local);
      primeSync(store, {
        cursor: String(seenSeq),
        synced: {
          "deck:d1": {
            revision: "1",
            fingerprint: fingerprintOf("deck", deckEnvelope(local)),
          },
        },
      });
      putDeck(store, local);
      store.setState({ deckEdits: { d1: {} as EditState } });

      const { manager, persisted } = makeManager(store, provider);
      await manager.runCycle();

      const state = store.getState();
      expect(state.data.decks.d1.name).toBe(local.name);
      expect(state.sync.synced["deck:d1"]?.revision).toBe("1");
      expect(state.sync.cursor).toBe(String(seenSeq));
      expect(provider.pushCalls).toBe(0);

      // The deferred change keeps re-pulling without looping the persistence.
      const persists = persisted.count;
      await manager.runCycle();
      expect(persisted.count).toBe(persists);
      expect(store.getState().sync.cursor).toBe(String(seenSeq));
    });
  });

  describe("failures", () => {
    it("records error status and keeps the dirty set for retry", async () => {
      const provider = new FakeProvider(true);
      provider.pull = () => Promise.reject(new Error("boom"));
      putDeck(store, makeDeck("d1"));
      const { manager } = makeManager(store, provider);

      await manager.runCycle();

      const state = store.getState();
      expect(state.sync.status).toBe("error");
      expect(state.sync.lastError).toBe("boom");
      expect(state.sync.synced["deck:d1"]).toBeUndefined();
    });
  });

  describe("first-sync merge", () => {
    it("unions local and remote data in both directions", async () => {
      const provider = new FakeProvider(true);

      const remoteB = makeDeck("b", { name: "Remote B" });
      const remoteC = makeDeck("c", { name: "Remote C", date_update: T2 });
      provider.seed("deck", "b", deckEnvelope(remoteB), {
        date_update: remoteB.date_update,
      });
      provider.seed("deck", "c", deckEnvelope(remoteC), { date_update: T2 });

      const localA = makeDeck("a", { name: "Local A" });
      const localC = makeDeck("c", { name: "Local C", date_update: T1 });
      putDeck(store, localA);
      putDeck(store, localC);

      const { manager } = makeManager(store, provider);
      await manager.firstSyncMerge();

      const state = store.getState();
      // Remote-only entity applied; local-only entity pushed.
      expect(state.data.decks.b).toEqual(remoteB);
      expect(provider.get("deck", "a")).toBeDefined();
      // Collision: remote is newer -> remote wins, divergent local preserved.
      expect(state.data.decks.c.name).toBe("Remote C");
      const copies = conflictedCopies(state);
      expect(copies).toHaveLength(1);
      expect(copies[0].name).toBe("Local C (conflicted copy)");
      // The copy is pushed by the follow-up cycle.
      expect(provider.get("deck", String(copies[0].id))).toBeDefined();
      // The remote replica's deck c was not overwritten.
      expect(provider.get("deck", "c")?.revision).toBe(1);

      const syncedKeys = Object.keys(state.sync.synced).sort();
      expect(syncedKeys).toEqual(
        ["deck:a", "deck:b", "deck:c", `deck:${copies[0].id}`].sort(),
      );
      expect(state.sync.cursor).not.toBeNull();
    });

    it("keeps newer local content on collision and pushes it over the remote", async () => {
      const provider = new FakeProvider(true);
      const remoteC = makeDeck("c", { name: "Remote C", date_update: T1 });
      provider.seed("deck", "c", deckEnvelope(remoteC), { date_update: T1 });

      const localC = makeDeck("c", { name: "Local C", date_update: T2 });
      putDeck(store, localC);

      const { manager } = makeManager(store, provider);
      await manager.firstSyncMerge();

      const state = store.getState();
      expect(state.data.decks.c.name).toBe("Local C");
      expect(conflictedCopies(state)).toHaveLength(0);

      // Pushed with the remote revision as base (race-safe on CAS).
      const remoteData = provider.get("deck", "c");
      expect(remoteData?.revision).toBe(2);
      expect((remoteData?.data as { deck: Deck }).deck.name).toBe("Local C");
      expect(state.sync.synced["deck:c"]?.revision).toBe("2");
    });

    it("re-pushes local data over a remote tombstone (union keeps data)", async () => {
      const provider = new FakeProvider(true);
      const deck = makeDeck("c");
      provider.seed("deck", "c", deckEnvelope(deck));
      provider.seed("deck", "c", undefined, { deleted: true });

      putDeck(store, deck);

      const { manager } = makeManager(store, provider);
      await manager.firstSyncMerge();

      const state = store.getState();
      expect(state.data.decks.c).toEqual(deck);
      const remote = provider.get("deck", "c");
      expect(remote?.deleted).toBe(false);
      expect(remote?.revision).toBe(3);
      expect(state.sync.synced["deck:c"]?.revision).toBe("3");
    });
  });

  describe("forcePushLocal", () => {
    it("pushes all local content, tombstones remote-only entities, skips content-equal", async () => {
      const provider = new FakeProvider(true);

      // Remote X is *newer* — a normal LWW cycle would keep it. Forced push
      // must overwrite it anyway.
      const remoteX = makeDeck("x", { name: "Remote X", date_update: T3 });
      provider.seed("deck", "x", deckEnvelope(remoteX), { date_update: T3 });
      // Remote-only entity to be tombstoned.
      provider.seed("deck", "y", deckEnvelope(makeDeck("y")));
      // Content-equal on both sides: must be skipped as a no-op.
      const shared = makeDeck("w");
      provider.seed("deck", "w", deckEnvelope(shared), {
        date_update: shared.date_update,
      });

      const localX = makeDeck("x", { name: "Local X", date_update: T1 });
      const localZ = makeDeck("z", { name: "Local Z" });
      putDeck(store, localX);
      putDeck(store, shared);
      putDeck(store, localZ);
      // Stale bookkeeping that the forced push must re-baseline.
      store.setState((prev) => ({
        sync: {
          ...prev.sync,
          cursor: "1",
          synced: { "deck:gone": { revision: "9", fingerprint: "stale" } },
        },
      }));

      const { manager } = makeManager(store, provider);
      await manager.forcePushLocal();

      // Local content won despite the older date_update.
      const remoteData = provider.get("deck", "x");
      expect(remoteData?.revision).toBe(2);
      expect((remoteData?.data as { deck: Deck }).deck.name).toBe("Local X");
      // Remote-only entity tombstoned; local-only entity created.
      expect(provider.get("deck", "y")?.deleted).toBe(true);
      expect(provider.get("deck", "z")?.deleted).toBe(false);
      // Content-equal entity untouched (no-op adoption).
      expect(provider.get("deck", "w")?.revision).toBe(1);

      const state = store.getState();
      expect(Object.keys(state.sync.synced).sort()).toEqual([
        "deck:w",
        "deck:x",
        "deck:z",
      ]);
      // Nothing was applied locally.
      expect(state.data.decks.x.name).toBe("Local X");
      expect(state.data.decks.y).toBeUndefined();
      expect(state.sync.status).toBe("idle");
    });
  });

  describe("forcePullRemote", () => {
    it("applies the remote set with LWW disabled and deletes local-only entities", async () => {
      const provider = new FakeProvider(true);

      // Remote X is *older* — forced pull must still win.
      const remoteX = makeDeck("x", { name: "Remote X", date_update: T1 });
      provider.seed("deck", "x", deckEnvelope(remoteX), { date_update: T1 });
      const remoteB = makeDeck("b", { name: "Remote B" });
      provider.seed("deck", "b", deckEnvelope(remoteB));
      // Remote deck with open local edits: must defer.
      const remoteE = makeDeck("e", { name: "Remote E" });
      provider.seed("deck", "e", deckEnvelope(remoteE));

      const localX = makeDeck("x", { name: "Local X", date_update: T3 });
      const localZ = makeDeck("z", { name: "Local Z" });
      const localE = makeDeck("e", { name: "Local E" });
      putDeck(store, localX);
      putDeck(store, localZ);
      putDeck(store, localE);
      store.setState({ deckEdits: { e: {} as EditState } });

      const { manager } = makeManager(store, provider);
      await manager.forcePullRemote();

      const state = store.getState();
      expect(state.data.decks.x).toEqual(remoteX);
      expect(state.data.decks.b).toEqual(remoteB);
      // Local-only entity deleted.
      expect(state.data.decks.z).toBeUndefined();
      // Open-edits deck deferred: local content kept, fingerprint not set.
      expect(state.data.decks.e.name).toBe("Local E");
      expect(state.sync.synced["deck:e"]).toBeUndefined();

      expect(Object.keys(state.sync.synced).sort()).toEqual([
        "deck:b",
        "deck:x",
      ]);
      expect(state.sync.cursor).toBe(String(provider.seq));
      expect(state.sync.status).toBe("idle");
    });
  });

  describe("restore latch", () => {
    it("blocks cycles while latched and resumes with a forced direction", async () => {
      const provider = new FakeProvider(true);
      putDeck(store, makeDeck("d1"));
      const { manager } = makeManager(store, provider);

      manager.pauseForRestore();
      expect(manager.isLatched()).toBe(true);

      await manager.runCycle();
      expect(provider.pullCalls).toBe(0);
      expect(provider.pushCalls).toBe(0);

      await manager.resumeAfterRestore("push");
      expect(manager.isLatched()).toBe(false);
      expect(provider.get("deck", "d1")).toBeDefined();
    });

    it("disables sync entirely for the local-only direction", async () => {
      const provider = new FakeProvider(true);
      const { manager } = makeManager(store, provider);

      manager.pauseForRestore();
      await manager.resumeAfterRestore("local-only");

      const sync = store.getState().sync;
      expect(sync.enabled).toBe(false);
      expect(sync.token).toBeUndefined();
      expect(provider.pullCalls).toBe(0);
      expect(provider.pushCalls).toBe(0);
    });
  });
});

describe("connect flow atomicity", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rolls back the sync slice when the first-sync merge fails", async () => {
    const store = await getMockStore();

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v2/sync/account")) {
        return Promise.resolve(
          new Response(JSON.stringify({ account_id: "x" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ message: "merge pull failed" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      store.getState().createSyncAccount("user", "hunter2hunter2"),
    ).rejects.toThrow();

    const sync = store.getState().sync;
    expect(sync.enabled).toBe(false);
    expect(sync.token).toBeUndefined();
    expect(sync.accountId).toBeUndefined();
    expect(sync.synced).toEqual({});
  });
});
