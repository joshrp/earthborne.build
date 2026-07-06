import type { Deck } from "@earthborne-build/shared";
import { describe, expect, it } from "vitest";
import { createStore, type StoreApi } from "zustand/vanilla";
import { VERSION } from "@/store/persist/storage";
import type { StoreState } from "@/store/slices";
import { SyncManager } from "./sync-manager";
import type {
  SyncChange,
  SyncProvider,
  SyncPushEntity,
} from "./sync-providers/types";

type FakeProvider = SyncProvider & {
  pushed: SyncPushEntity[][];
  changes: SyncChange[];
};

function makeDeck(id: string, over: Partial<Deck> = {}): Deck {
  return {
    id,
    name: `Deck ${id}`,
    date_creation: "2026-01-01T00:00:00.000Z",
    date_update: "2026-01-01T00:00:00.000Z",
    description_md: "",
    meta: "",
    slots: { "01001": 2 },
    rewards: null,
    displaced: null,
    maladies: null,
    tags: "",
    aspect_code: "01251",
    role_code: "01037",
    background: "traveler",
    specialty: "explorer",
    ...over,
  };
}

function makeProvider(changes: SyncChange[], cursor = "c1"): FakeProvider {
  const provider: FakeProvider = {
    id: "server",
    capabilities: { compareAndSet: true },
    pushed: [],
    changes,
    pull() {
      return Promise.resolve({ changes: provider.changes, cursor });
    },
    push(entities) {
      provider.pushed.push(entities);
      return Promise.resolve(
        entities.map((entity) => ({
          type: entity.type,
          id: entity.id,
          status: "ok" as const,
          revision: `r-${entity.id}`,
        })),
      );
    },
    accountInfo() {
      return Promise.reject(new Error("unused in tests"));
    },
    deleteAllRemote() {
      return Promise.resolve();
    },
  };
  return provider;
}

function makeStore(decks: Deck[]): StoreApi<StoreState> {
  const state = {
    data: {
      decks: Object.fromEntries(decks.map((deck) => [deck.id, deck])),
      campaigns: {},
      folders: {},
      deckFolders: {},
      history: Object.fromEntries(decks.map((deck) => [deck.id, []])),
      undoHistory: {},
    },
    deckEdits: {},
    sync: { enabled: true, cursor: null, synced: {}, status: "idle" },
  } as unknown as StoreState;
  return createStore<StoreState>(() => state);
}

function makeManager(
  store: StoreApi<StoreState>,
  provider: FakeProvider,
): SyncManager {
  return new SyncManager({
    getStore: () => store,
    persist: async () => {},
    createProvider: () => provider,
    acquireLeadership: (onAcquired) => {
      onAcquired();
      return () => {};
    },
    isOnline: () => true,
    debounceMs: 0,
    intervalMs: 60_000,
    backoffBaseMs: 0,
    backoffCapMs: 0,
  });
}

function pushedIds(provider: FakeProvider): string[] {
  return provider.pushed.flat().map((entity) => entity.id);
}

describe("sync-manager persist-schema version skew", () => {
  it("defers newer-schema pulls: not applied, not pushed, flag set", async () => {
    const d1 = makeDeck("d1");
    const d2 = makeDeck("d2");
    const store = makeStore([d1, d2]);

    const provider = makeProvider([
      {
        type: "deck",
        id: "d1",
        revision: "5",
        deleted: false,
        schema_version: VERSION + 1,
        data: { deck: { id: "d1", name: "From the future" } },
      },
    ]);

    await makeManager(store, provider).runCycle();

    const state = store.getState();
    // Not applied: local copy untouched.
    expect(state.data.decks.d1.name).toBe("Deck d1");
    // Not marked synced, cursor held so the change is re-pulled.
    expect(state.sync.synced["deck:d1"]).toBeUndefined();
    expect(state.sync.cursor).toBeNull();
    // Flag surfaced for the UI.
    expect(state.sync.blockedByVersion).toBe(true);
    // The blocked entity is excluded from push; other dirty entities are not.
    expect(pushedIds(provider)).toEqual(["d2"]);
    expect(state.sync.status).toBe("idle");
  });

  it("clears the blocked flag once the newer-schema entity is gone", async () => {
    const store = makeStore([makeDeck("d1")]);
    const provider = makeProvider([
      {
        type: "deck",
        id: "d1",
        revision: "5",
        deleted: false,
        schema_version: VERSION + 1,
        data: { deck: { id: "d1" } },
      },
    ]);
    const manager = makeManager(store, provider);

    await manager.runCycle();
    expect(store.getState().sync.blockedByVersion).toBe(true);

    provider.changes = [];
    await manager.runCycle();
    expect(store.getState().sync.blockedByVersion).toBe(false);
  });

  it("migrates older-schema pulls through the persist chain and applies them", async () => {
    const store = makeStore([]);
    const remote = makeDeck("d3", { name: "Older schema deck" });

    const provider = makeProvider([
      {
        type: "deck",
        id: "d3",
        revision: "7",
        deleted: false,
        schema_version: VERSION - 1,
        data: { deck: remote, history: [], folder_id: null },
      },
    ]);

    await makeManager(store, provider).runCycle();

    const state = store.getState();
    expect(state.data.decks.d3?.name).toBe("Older schema deck");
    expect(state.sync.synced["deck:d3"]?.revision).toBe("7");
    expect(state.sync.blockedByVersion).toBe(false);
    expect(state.sync.cursor).toBe("c1");
    expect(state.sync.status).toBe("idle");
  });
});
