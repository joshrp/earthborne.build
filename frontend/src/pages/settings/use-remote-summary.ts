import { useEffect, useState } from "react";
import { useStore } from "@/store";
import {
  remoteSummary,
  type SyncEntitySummary,
} from "@/store/lib/sync-summary";
import { createSyncProvider } from "@/store/services/sync-providers";

type RemoteSummaryState = {
  summary: SyncEntitySummary | null;
  loading: boolean;
  error: string | null;
};

// Fetches the account's remote entity counts on mount. Callers mount it only
// while a comparison dialog is open, so the request fires once per open.
export function useRemoteSummary(): RemoteSummaryState {
  const provider = useStore((state) => state.sync.provider);
  const accountId = useStore((state) => state.sync.accountId);
  const token = useStore((state) => state.sync.token);
  const lastSyncedAt = useStore((state) => state.sync.lastSyncedAt);

  const [state, setState] = useState<RemoteSummaryState>({
    summary: null,
    loading: true,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;

    async function run() {
      try {
        if (!provider || !accountId || !token) {
          throw new Error("sync provider is not configured");
        }
        const info = await createSyncProvider(provider, {
          accountId,
          token,
        }).accountInfo();
        if (!cancelled) {
          setState({
            summary: remoteSummary(info, lastSyncedAt),
            loading: false,
            error: null,
          });
        }
      } catch (err) {
        if (!cancelled) {
          setState({
            summary: null,
            loading: false,
            error: (err as Error).message,
          });
        }
      }
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, [provider, accountId, token, lastSyncedAt]);

  return state;
}
