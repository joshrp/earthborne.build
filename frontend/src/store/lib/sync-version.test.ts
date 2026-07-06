import type { Deck } from "@earthborne-build/shared";
import { describe, expect, it } from "vitest";
import { VERSION } from "../persist/storage";
import type { SyncChange } from "../services/sync-providers/types";
import type { StoreState } from "../slices";
import { migrateSyncEnvelope, screenByVersion } from "./sync-version";

function makeDeck(id: string): Deck {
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
  };
}

// A per-entity fixture migration, shaped like a future migration that renames
// a field on every deck/campaign/folder — exercises the wrap/migrate/unwrap
// adapter without depending on real future migrations existing yet.
function syntheticMigrate(
  persisted: Partial<StoreState>,
  version: number,
): Partial<StoreState> {
  const state = structuredClone(persisted);
  if (version < VERSION && state.data) {
    for (const deck of Object.values(state.data.decks)) {
      (deck as Record<string, unknown>).meta = JSON.stringify({
        migrated: true,
      });
    }
    for (const campaign of Object.values(state.data.campaigns)) {
      (campaign as Record<string, unknown>).notes ??= "";
    }
    for (const folder of Object.values(state.data.folders)) {
      (folder as Record<string, unknown>).color ??= "default";
    }
  }
  return state;
}

describe("migrateSyncEnvelope", () => {
  it("migrates a deck envelope through the synthetic-state adapter", () => {
    const envelope = {
      deck: makeDeck("d1"),
      history: ["d0"],
      folder_id: "f1",
    };

    const migrated = migrateSyncEnvelope(
      "deck",
      envelope,
      VERSION - 1,
      syntheticMigrate,
    ) as typeof envelope;

    expect(migrated.deck.meta).toBe(JSON.stringify({ migrated: true }));
    expect(migrated.deck.name).toBe("Deck d1");
    expect(migrated.history).toEqual(["d0"]);
    expect(migrated.folder_id).toBe("f1");
  });

  it("preserves an explicit null folder_id", () => {
    const envelope = { deck: makeDeck("d1"), history: [], folder_id: null };

    const migrated = migrateSyncEnvelope(
      "deck",
      envelope,
      VERSION - 1,
      syntheticMigrate,
    ) as typeof envelope;

    expect(migrated.folder_id).toBeNull();
  });

  it("migrates campaign and folder envelopes", () => {
    const campaignEnvelope = {
      campaign: { id: "c1", name: "Campaign", deck_ids: [] },
    };
    const folderEnvelope = { folder: { id: "f1", name: "Folder" } };

    const campaign = migrateSyncEnvelope(
      "campaign",
      campaignEnvelope,
      VERSION - 1,
      syntheticMigrate,
    ) as { campaign: Record<string, unknown> };
    const folder = migrateSyncEnvelope(
      "folder",
      folderEnvelope,
      VERSION - 1,
      syntheticMigrate,
    ) as { folder: Record<string, unknown> };

    expect(campaign.campaign.notes).toBe("");
    expect(campaign.campaign.name).toBe("Campaign");
    expect(folder.folder.color).toBe("default");
    expect(folder.folder.name).toBe("Folder");
  });

  it("passes current-version envelopes through untouched", () => {
    const envelope = { deck: makeDeck("d1"), history: [], folder_id: null };
    const result = migrateSyncEnvelope(
      "deck",
      envelope,
      VERSION,
      syntheticMigrate,
    );
    expect(result).toBe(envelope);
  });
});

describe("screenByVersion", () => {
  const baseChange = (over: Partial<SyncChange>): SyncChange => ({
    type: "deck",
    id: "d1",
    revision: "1",
    deleted: false,
    schema_version: VERSION,
    data: { deck: makeDeck("d1"), history: [], folder_id: null },
    ...over,
  });

  it("blocks newer-schema changes instead of applying them", () => {
    const { applicable, blockedKeys } = screenByVersion(
      [baseChange({ schema_version: VERSION + 1 })],
      syntheticMigrate,
    );

    expect(applicable).toHaveLength(0);
    expect(blockedKeys.has("deck:d1")).toBe(true);
  });

  it("migrates older-schema changes up to the local version", () => {
    const { applicable, blockedKeys } = screenByVersion(
      [baseChange({ schema_version: VERSION - 1 })],
      syntheticMigrate,
    );

    expect(blockedKeys.size).toBe(0);
    expect(applicable).toHaveLength(1);
    expect(applicable[0].schema_version).toBe(VERSION);
    const data = applicable[0].data as { deck: Deck };
    expect(data.deck.meta).toBe(JSON.stringify({ migrated: true }));
  });

  it("passes same-version changes and older tombstones through unchanged", () => {
    const same = baseChange({});
    const tombstone = baseChange({
      id: "d2",
      deleted: true,
      schema_version: VERSION - 1,
      data: undefined,
    });

    const { applicable, blockedKeys } = screenByVersion(
      [same, tombstone],
      syntheticMigrate,
    );

    expect(blockedKeys.size).toBe(0);
    expect(applicable[0]).toBe(same);
    expect(applicable[1]).toBe(tombstone);
  });
});
