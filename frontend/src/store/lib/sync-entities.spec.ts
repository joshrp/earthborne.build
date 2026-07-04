import type { Campaign, Deck } from "@earthborne-build/shared";
import { describe, expect, it } from "vitest";
import type { StoreState } from "../slices";
import type { Folder } from "../slices/data.types";
import type { EditState } from "../slices/deck-edits.types";
import {
  applyRemoteChanges,
  collectSyncEntities,
  computeDirty,
  fingerprintOf,
  type RemoteChange,
  type SyncEnvelope,
} from "./sync-entities";

type DataState = StoreState["data"];
type SyncState = Pick<StoreState, "data" | "deckEdits">;

function makeDeck(id: string, overrides: Partial<Deck> = {}): Deck {
  return {
    id,
    name: `Deck ${id}`,
    date_creation: "2026-01-01T00:00:00.000Z",
    date_update: "2026-01-02T00:00:00.000Z",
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

function makeCampaign(id: string, deckIds: string[] = []): Campaign {
  return {
    id,
    name: `Campaign ${id}`,
    date_creation: "2026-01-01T00:00:00.000Z",
    date_update: "2026-01-02T00:00:00.000Z",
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
    deck_ids: deckIds,
  };
}

function makeFolder(id: string, name = `Folder ${id}`): Folder {
  return { id, name };
}

function makeData(partial: Partial<DataState> = {}): DataState {
  return {
    decks: {},
    campaigns: {},
    folders: {},
    deckFolders: {},
    history: {},
    undoHistory: {},
    ...partial,
  };
}

function makeState(partial: Partial<DataState> = {}): SyncState {
  return { data: makeData(partial), deckEdits: {} };
}

function upsertChange(
  type: RemoteChange["type"],
  id: string,
  data: SyncEnvelope,
): RemoteChange {
  return { type, id, revision: "1", deleted: false, schema_version: 1, data };
}

function tombstone(type: RemoteChange["type"], id: string): RemoteChange {
  return { type, id, revision: "2", deleted: true, schema_version: 1 };
}

describe("collectSyncEntities", () => {
  it("bundles deck sidecar facts and wraps campaigns/folders", () => {
    const state = makeState({
      decks: { d1: makeDeck("d1"), d2: makeDeck("d2") },
      campaigns: { c1: makeCampaign("c1", ["d1"]) },
      folders: { f1: makeFolder("f1") },
      history: { d1: ["d0"] },
      deckFolders: { d1: "f1" },
    });

    const entities = collectSyncEntities(state);

    expect([...entities.keys()].sort()).toEqual([
      "campaign:c1",
      "deck:d1",
      "deck:d2",
      "folder:f1",
    ]);

    expect(entities.get("deck:d1")).toEqual({
      deck: state.data.decks.d1,
      history: ["d0"],
      folder_id: "f1",
    });
    // Unassigned deck emits an explicit null and an empty history default.
    expect(entities.get("deck:d2")).toEqual({
      deck: state.data.decks.d2,
      history: [],
      folder_id: null,
    });
    expect(entities.get("campaign:c1")).toEqual({
      campaign: state.data.campaigns.c1,
    });
    expect(entities.get("folder:f1")).toEqual({
      folder: state.data.folders.f1,
    });
  });

  it("excludes share markers by design (only data-slice entities appear)", () => {
    const state = makeState({ decks: { d1: makeDeck("d1") } });
    const entities = collectSyncEntities(state);
    expect(entities.size).toBe(1);
  });
});

describe("applyRemoteChanges round-trip", () => {
  it("folds collected envelopes back into an empty state", () => {
    const source = makeState({
      decks: { d1: makeDeck("d1"), d0: makeDeck("d0") },
      campaigns: { c1: makeCampaign("c1", ["d1"]) },
      folders: { f1: makeFolder("f1") },
      history: { d1: ["d0"] },
      deckFolders: { d1: "f1" },
    });

    const entities = collectSyncEntities(source);
    const changes: RemoteChange[] = [...entities].map(([key, envelope]) =>
      upsertChange(
        key.slice(0, key.indexOf(":")) as RemoteChange["type"],
        key.slice(key.indexOf(":") + 1),
        envelope,
      ),
    );

    const { patch, applied, deferred } = applyRemoteChanges(
      makeState(),
      changes,
    );

    expect(deferred).toEqual([]);
    expect(applied.sort()).toEqual([
      "campaign:c1",
      "deck:d0",
      "deck:d1",
      "folder:f1",
    ]);

    expect(patch.data.decks.d1).toEqual(source.data.decks.d1);
    expect(patch.data.history.d1).toEqual(["d0"]);
    expect(patch.data.deckFolders.d1).toBe("f1");
    expect(patch.data.campaigns.c1).toEqual(source.data.campaigns.c1);
    expect(patch.data.folders.f1).toEqual(source.data.folders.f1);
  });

  it("applies folders before the decks that reference them", () => {
    const changes: RemoteChange[] = [
      upsertChange("deck", "d1", {
        deck: makeDeck("d1"),
        history: [],
        folder_id: "f1",
      }),
      upsertChange("folder", "f1", { folder: makeFolder("f1") }),
    ];

    const { patch } = applyRemoteChanges(makeState(), changes);
    expect(patch.data.folders.f1).toBeDefined();
    expect(patch.data.deckFolders.d1).toBe("f1");
  });
});

describe("fingerprintOf", () => {
  it("is stable across object key permutations of an equal envelope", () => {
    const a: SyncEnvelope = { folder: { id: "f1", name: "A", color: "red" } };
    const b: SyncEnvelope = { folder: { name: "A", color: "red", id: "f1" } };
    expect(fingerprintOf("folder", a)).toBe(fingerprintOf("folder", b));
  });

  it("changes when a field changes", () => {
    const a = { folder: { id: "f1", name: "A" } };
    const b = { folder: { id: "f1", name: "B" } };
    expect(fingerprintOf("folder", a)).not.toBe(fingerprintOf("folder", b));
  });

  it("matches between a locally collected and a pulled-as-received envelope", () => {
    const state = makeState({
      decks: { d1: makeDeck("d1") },
      deckFolders: { d1: "f1" },
      history: { d1: [] },
    });
    const local = collectSyncEntities(state).get("deck:d1");
    // A pulled envelope arrives with the same content but different key order.
    const received = { folder_id: "f1", history: [], deck: makeDeck("d1") };
    expect(fingerprintOf("deck", local)).toBe(fingerprintOf("deck", received));
  });
});

describe("computeDirty", () => {
  it("marks new and content-changed entities as upserts", () => {
    const state = makeState({ decks: { d1: makeDeck("d1") } });
    const entities = collectSyncEntities(state);
    const key = "deck:d1";
    const synced = {
      [key]: {
        revision: "1",
        fingerprint: fingerprintOf("deck", entities.get(key)),
      },
    };

    expect(computeDirty(entities, synced)).toEqual({
      upserts: [],
      deletes: [],
    });

    const changed = collectSyncEntities(
      makeState({ decks: { d1: makeDeck("d1", { name: "Renamed" }) } }),
    );
    expect(computeDirty(changed, synced)).toEqual({
      upserts: [key],
      deletes: [],
    });
  });

  it("flags a folder-assignment-only move as dirty", () => {
    const before = collectSyncEntities(
      makeState({ decks: { d1: makeDeck("d1") }, deckFolders: { d1: "fA" } }),
    );
    const synced = {
      "deck:d1": {
        revision: "1",
        fingerprint: fingerprintOf("deck", before.get("deck:d1")),
      },
    };

    const after = collectSyncEntities(
      makeState({ decks: { d1: makeDeck("d1") }, deckFolders: { d1: "fB" } }),
    );

    expect(computeDirty(after, synced).upserts).toEqual(["deck:d1"]);
  });

  it("marks entities missing locally as deletes", () => {
    const synced = {
      "deck:d1": { revision: "1", fingerprint: "x" },
      "folder:f1": { revision: "1", fingerprint: "y" },
    };
    const { upserts, deletes } = computeDirty(new Map(), synced);
    expect(upserts).toEqual([]);
    expect(deletes.sort()).toEqual(["deck:d1", "folder:f1"]);
  });
});

describe("applyRemoteChanges tombstones", () => {
  it("cleans history chain, deckFolders and campaign links", () => {
    const state = makeState({
      decks: { d1: makeDeck("d1"), d0: makeDeck("d0"), keep: makeDeck("keep") },
      campaigns: { c1: makeCampaign("c1", ["d1", "keep"]) },
      history: { d1: ["d0"] },
      deckFolders: { d1: "f1", keep: "f1" },
      undoHistory: { d1: [], d0: [] },
    });

    const { patch, applied } = applyRemoteChanges(state, [
      tombstone("deck", "d1"),
    ]);

    expect(applied).toEqual(["deck:d1"]);
    expect(patch.data.decks.d1).toBeUndefined();
    expect(patch.data.decks.d0).toBeUndefined();
    expect(patch.data.decks.keep).toBeDefined();
    expect(patch.data.history.d1).toBeUndefined();
    expect(patch.data.undoHistory?.d1).toBeUndefined();
    expect(patch.data.undoHistory?.d0).toBeUndefined();
    expect(patch.data.deckFolders.d1).toBeUndefined();
    expect(patch.data.deckFolders.keep).toBe("f1");
    expect(patch.data.campaigns.c1.deck_ids).toEqual(["keep"]);
  });
});

describe("applyRemoteChanges open-edit deferral", () => {
  it("defers both updates and tombstones for a deck with open edits", () => {
    const deck = makeDeck("d1");
    const edits: EditState = { name: "wip" };
    const state: SyncState = {
      data: makeData({ decks: { d1: deck }, history: { d1: [] } }),
      deckEdits: { d1: edits },
    };

    const update = applyRemoteChanges(state, [
      upsertChange("deck", "d1", {
        deck: makeDeck("d1", { name: "Remote" }),
        history: [],
        folder_id: null,
      }),
    ]);
    expect(update.applied).toEqual([]);
    expect(update.deferred).toEqual(["deck:d1"]);
    expect(update.patch.data.decks.d1).toEqual(deck);

    const remove = applyRemoteChanges(state, [tombstone("deck", "d1")]);
    expect(remove.applied).toEqual([]);
    expect(remove.deferred).toEqual(["deck:d1"]);
    expect(remove.patch.data.decks.d1).toEqual(deck);
  });
});

describe("applyRemoteChanges dangling references", () => {
  it("tolerates a campaign referencing a not-yet-pulled deck", () => {
    const changes = [
      upsertChange("campaign", "c1", {
        campaign: makeCampaign("c1", ["later"]),
      }),
    ];
    expect(() => applyRemoteChanges(makeState(), changes)).not.toThrow();
    const { patch } = applyRemoteChanges(makeState(), changes);
    expect(patch.data.campaigns.c1.deck_ids).toEqual(["later"]);
  });

  it("defers a payload that fails envelope validation", () => {
    const bad: RemoteChange = {
      type: "deck",
      id: "d1",
      revision: "1",
      deleted: false,
      schema_version: 1,
      data: { deck: { id: "d1" } },
    };
    const { applied, deferred } = applyRemoteChanges(makeState(), [bad]);
    expect(applied).toEqual([]);
    expect(deferred).toEqual(["deck:d1"]);
  });
});
