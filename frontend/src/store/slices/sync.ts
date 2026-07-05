import type { StateCreator } from "zustand";
import { deriveSyncCredentials } from "@/utils/sync-credentials";
import { dehydrate } from "../persist";
import { ApiError } from "../services/requests/shared";
import { syncManager } from "../services/sync-manager";
import {
  claimSyncAccount,
  createServerProvider,
} from "../services/sync-providers/server";
import type { StoreState } from ".";
import { SyncError, type SyncSlice, type SyncState } from "./sync.types";

export function getInitialSyncState(): SyncState {
  return {
    enabled: false,
    cursor: null,
    synced: {},
    status: "disabled",
  };
}

export const createSyncSlice: StateCreator<StoreState, [], [], SyncSlice> = (
  set,
  get,
) => ({
  sync: getInitialSyncState(),

  async createSyncAccount(username, password) {
    const { accountId, token } = await deriveSyncCredentials(
      username,
      password,
    );

    try {
      await claimSyncAccount(accountId, token);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        throw new SyncError("username_taken");
      }
      throw err;
    }

    await connectAndMerge(set, get, username, accountId, token);
  },

  async linkSyncAccount(username, password) {
    const { accountId, token } = await deriveSyncCredentials(
      username,
      password,
    );

    // GET account doubles as the login check: 401 = unknown username or wrong
    // password. Never falls through to create.
    try {
      await createServerProvider({ accountId, token }).accountInfo();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        throw new SyncError("invalid_credentials");
      }
      throw err;
    }

    await connectAndMerge(set, get, username, accountId, token);
  },

  async disableSync({ deleteRemote }) {
    const { sync } = get();

    if (
      deleteRemote &&
      sync.provider === "server" &&
      sync.accountId &&
      sync.token
    ) {
      await createServerProvider({
        accountId: sync.accountId,
        token: sync.token,
      }).deleteAllRemote();
    }

    set({ sync: getInitialSyncState() });

    await dehydrate(get(), "app");
  },

  async runSyncCycle() {
    await syncManager.runCycle();
  },

  async forcePushLocal() {
    await syncManager.forcePushLocal();
  },

  async forcePullRemote() {
    await syncManager.forcePullRemote();
  },
});

// Enable sync, run the first-sync merge (Task 2.6) and persist. Atomic from
// the caller's perspective: a merge failure rolls the sync slice back, so no
// partial enabled state survives. The merge itself only mutates data after
// its pull succeeded; its trailing push runs through the normal cycle, whose
// failures are recorded as status/backoff rather than thrown.
async function connectAndMerge(
  set: (partial: Partial<StoreState>) => void,
  get: () => StoreState,
  username: string,
  accountId: string,
  token: string,
): Promise<void> {
  const previous = get().sync;

  set({ sync: connectedSyncState(username, accountId, token) });

  try {
    await syncManager.firstSyncMerge();
  } catch (err) {
    set({ sync: previous });
    throw err;
  }

  await dehydrate(get(), "app");
}

function connectedSyncState(
  username: string,
  accountId: string,
  token: string,
): SyncState {
  return {
    ...getInitialSyncState(),
    enabled: true,
    provider: "server",
    username,
    accountId,
    token,
    status: "idle",
  };
}
