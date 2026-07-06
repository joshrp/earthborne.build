# Architecture

`earthborne.build` is a local-first single-page app. IndexedDB in the browser is the source of truth for decks, campaigns, and folders; the backend provides canonical card metadata, a few supporting APIs, and — opt-in — a remote replica of that local data via the sync API.

## Sync model

Sync is off by default (`sync.enabled`). When a user opts in and connects a
provider:

- **Local-first, always.** IndexedDB remains the source of truth on every
  device. Sync is a background replication step, not a required round trip
  — the app works fully offline whether or not sync is enabled.
- **One remote replica per provider.** `server` (this repo's backend, see
  [`docs/api.md`](./api.md#sync-api-server-provider)) is the self-hosted
  option: a SQLite-backed account holding a copy of the user's decks,
  campaigns, and folders. `google-drive` is a planned hosted option
  (append-only file in the user's own Drive) for instances that can't or
  don't want to run the `server` provider's account backend.
- **Conflict resolution is last-write-wins (LWW)** per entity, keyed by
  `date_update`. There is no field-level merge or CRDT — two devices
  editing the same deck concurrently resolve to whichever local edit has
  the newer timestamp, with the loser recoverable through undo history.
- **Not synced:** `deckEdits`, `undoHistory`, `settings`, `achievements`,
  and deck-sharing markers. These are considered local/device-specific or
  already have their own server-side representation (shared decks live in
  `/v2/public/share`, independent of sync).

## Frontend

- React SPA served from `frontend/dist`
- Local state persisted in IndexedDB
- Routing handled client-side with `wouter`
- Card data, pack and set metadata, fan-made project info, shared deck search, and version checks fetched from the backend

The app was adapted from `arkham.build`. Deck sharing is now handled by the local backend (`/v2/public/share`), and the `server` sync provider is backed by `/v2/sync/*`. Some other upstream auth/sync code paths inherited from `arkham.build` still exist in the frontend but are not backed by any service in this repo.

### Deck validation

Deckbuilding validation is intentionally limited to starter construction. A starter deck must satisfy the Earthborne Rangers construction shape enforced by the creation wizard: exactly 30 cards, valid card copy limits, legal background/specialty access, 4 personality picks, 5 chosen-background picks, 5 chosen-specialty picks, and 1 outside-interest pick.

Once a valid starter deck receives a quantity edit, it is treated as evolved and starter construction validation is no longer enforced. Evolved decks are identified either by campaign state (`rewards`, `displaced`, or `maladies`) or by `meta.deckbuilding_state === "evolved"`. This matches campaign play, where the initial construction rules no longer constrain later deck changes.

## Backend

The Node.js backend in `backend/` is responsible for:

- serving ingested Earthborne Rangers cards, packs, and card sets
- deck sharing (create, read, update, delete)
- public shared deck search and directory
- serving fan-made project info records
- serving locally hosted card images from disk
- reporting the ingested card count and data timestamps via `/version`
- the `server` sync provider's account API (`/v2/sync/*`, see [`docs/api.md`](./api.md#sync-api-server-provider)) — authenticated and account-scoped, unlike everything else in this list

It is a single Hono service backed by SQLite. There are no separate Cloudflare functions, Postgres services, or background cron services in this repository.

## Data pipeline

Card data is pulled from a local checkout of `harababurel/rangers-card-data` and ingested into SQLite with `backend/src/scripts/ingest-cards.ts`.

Optional local image hosting is handled separately:

1. ingest card data into SQLite
2. run `download-images.ts` to mirror card art into `IMAGE_DIR`
3. expose `/images/:code` through the backend and reverse proxy

## Shared package

`shared/` contains schemas and DTOs used across the app, including:

- Earthborne Rangers card schema
- decklist and recommendation DTOs inherited from the upstream codebase
- fan-made project schemas

Not every shared type is backed by the current local backend; some remain for compatibility with inherited frontend code.
