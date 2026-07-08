import { describe, expect, it } from "vitest";
import type { StoreState } from "@/store/slices";
import migrate from "./0015-add-sync";

describe("0015-add-sync", () => {
  it("seeds the default disabled sync state", () => {
    const state = {} as StoreState;

    migrate(state, 15);

    expect(state.sync).toEqual({
      enabled: false,
      cursor: null,
      synced: {},
      status: "disabled",
    });
  });

  it("leaves an existing sync state untouched", () => {
    const existing = {
      enabled: true,
      provider: "server" as const,
      key: "our-house-rangers",
      accountId: "acc",
      token: "tok",
      cursor: "42",
      synced: { "deck:d1": { revision: "3", fingerprint: "abc" } },
      status: "idle" as const,
    };
    const state = { sync: existing } as unknown as StoreState;

    migrate(state, 15);

    expect(state.sync).toBe(existing);
  });

  it("does nothing for already-migrated stores", () => {
    const state = {} as StoreState;

    migrate(state, 16);

    expect(state.sync).toBeUndefined();
  });
});
