import { createServerProvider, type ServerCredentials } from "./server";
import type { SyncProvider, SyncProviderId } from "./types";

// Registry of provider factories a build can construct. `google-drive`
// registers here in doc 05; until then only `server` is implemented.
const factories: Record<
  SyncProviderId,
  ((credentials: ServerCredentials) => SyncProvider) | undefined
> = {
  server: createServerProvider,
  "google-drive": undefined,
};

// Which providers this build offers, from `VITE_SYNC_PROVIDERS` (comma
// separated, default "server"). Unknown or unimplemented ids are dropped.
export function availableSyncProviders(): SyncProviderId[] {
  const raw = import.meta.env.VITE_SYNC_PROVIDERS ?? "server";
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter((id): id is SyncProviderId =>
      Boolean(factories[id as SyncProviderId]),
    );
}

export function createSyncProvider(
  id: SyncProviderId,
  credentials: ServerCredentials,
): SyncProvider {
  const factory = factories[id];
  if (!factory) throw new Error(`Unknown sync provider: ${id}`);
  return factory(credentials);
}
