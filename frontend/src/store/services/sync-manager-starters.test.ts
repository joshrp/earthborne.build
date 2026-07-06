import type { Deck } from "@earthborne-build/shared";
import { describe, expect, it } from "vitest";
import { createStore, type StoreApi } from "zustand/vanilla";
import { buildStarterDecks } from "@/store/lib/predefined-decks";
import { VERSION } from "@/store/persist/storage";
import type { StoreState } from "@/store/slices";
import { SyncManager } from "./sync-manager";
import type {
  SyncChange,
  SyncProvider,
  SyncPushEntity,
} from "./sync-providers/types";

type FakeProvider = SyncProvider & { pushed: SyncPushEntity[][] };

function makeProvider(changes: SyncChange[], cursor = "c1"): FakeProvider {
  const provider: FakeProvider = {
    id: "server",
    capabilities: { compareAndSet: true },
    pushed: [],
    pull() {
      return Promise.resolve({ changes, cursor });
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
      decks: Object.fromEntries(decks.map((deck) => [String(deck.id), deck])),
      campaigns: {},
      folders: {},
      deckFolders: {},
      history: Object.fromEntries(decks.map((deck) => [String(deck.id), []])),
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

function starterChanges(decks: Deck[]): SyncChange[] {
  return decks.map((deck) => ({
    type: "deck" as const,
    id: String(deck.id),
    revision: "1",
    deleted: false,
    schema_version: VERSION,
    data: { deck, history: [], folder_id: null },
  }));
}

function pushedDeckUpserts(provider: FakeProvider): string[] {
  return provider.pushed
    .flat()
    .filter((entity) => entity.type === "deck" && !entity.deleted)
    .map((entity) => entity.id);
}

describe("sync-manager starter-deck duplication", () => {
  it("merges two fresh devices into one set of starters, not two", async () => {
    // Deterministic ids: a second fresh device seeds byte-identical decks
    // under the same ids as the ones already on the account.
    const store = makeStore(buildStarterDecks());
    const provider = makeProvider(starterChanges(buildStarterDecks()));

    await makeManager(store, provider).firstSyncMerge();

    const state = store.getState();
    const decks = Object.values(state.data.decks);
    expect(decks).toHaveLength(buildStarterDecks().length);
    expect(decks.some((deck) => deck.name.includes("("))).toBe(false);
    // Everything adopted as content-equal: nothing pushed.
    expect(pushedDeckUpserts(provider)).toEqual([]);
    expect(Object.keys(state.sync.synced)).toHaveLength(decks.length);
  });

  it("drops pristine local starters when the account has them under other ids", async () => {
    // The account was seeded by a pre-deterministic-id device.
    const remoteStarters = buildStarterDecks().map((deck, i) => ({
      ...deck,
      id: `legacy-${i}`,
    }));
    const store = makeStore(buildStarterDecks());
    const provider = makeProvider(starterChanges(remoteStarters));

    await makeManager(store, provider).firstSyncMerge();

    const state = store.getState();
    const ids = Object.keys(state.data.decks);
    expect(ids).toHaveLength(remoteStarters.length);
    expect(ids.every((id) => id.startsWith("legacy-"))).toBe(true);
    // The redundant local trio is skipped, not pushed.
    expect(pushedDeckUpserts(provider)).toEqual([]);
  });

  it("still syncs a starter deck the user has touched", async () => {
    const starters = buildStarterDecks();
    const touched: Deck = {
      ...starters[0],
      name: "My Seeker",
      date_update: "2026-06-01T00:00:00.000Z",
    };
    const store = makeStore([touched, ...starters.slice(1)]);

    const remoteStarters = buildStarterDecks().map((deck, i) => ({
      ...deck,
      id: `legacy-${i}`,
    }));
    const provider = makeProvider(starterChanges(remoteStarters));

    await makeManager(store, provider).firstSyncMerge();

    const state = store.getState();
    // Touched deck survives alongside the account's starters …
    expect(state.data.decks[String(touched.id)]?.name).toBe("My Seeker");
    expect(Object.keys(state.data.decks)).toHaveLength(
      remoteStarters.length + 1,
    );
    // … and is pushed by the trailing cycle.
    expect(pushedDeckUpserts(provider)).toEqual([String(touched.id)]);
  });
});
