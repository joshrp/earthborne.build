import type { StoreState } from "@/store/slices";

// Seeds the default disabled sync state so hydrated stores from before the
// sync feature have a valid `sync` slice.
function migrate(_state: unknown, version: number) {
  const state = _state as StoreState;

  if (version < 16) {
    state.sync ??= {
      enabled: false,
      cursor: null,
      synced: {},
      status: "disabled",
    };
  }
}

export default migrate;
