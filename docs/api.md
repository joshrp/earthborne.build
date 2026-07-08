# API

The backend is a small Node.js service built with Hono. It uses SQLite for storage and exposes a small set of Earthborne-specific endpoints.

## Base routes

- `GET /up`
  Health check. Returns `ok`.

- `GET /version`
  Returns the current ingested data version payload:

  ```json
  {
    "card_count": 260,
    "cards_updated_at": "2026-04-29T12:00:00.000Z",
    "locale": "en",
    "translation_updated_at": "2026-04-29T12:00:00.000Z"
  }
  ```

## Public API

All public data endpoints live under `/v2/public`.

### Cards

- `GET /v2/public/cards`
  Returns all ingested cards as `{ data: Card[] }`.

- `GET /v2/public/cards/:code`
  Returns a single card by code.
  Returns `404` if the card does not exist.

### Packs

- `GET /v2/public/packs`
  Returns all ingested packs as `{ data: Pack[] }`.

### Card sets

- `GET /v2/public/sets`
  Returns all ingested card sets as `{ data: CardSet[] }`.

### Deck sharing

- `POST /v2/public/share`
  Creates a new shared deck. Returns the created `Decklist` record with its `id`.

- `GET /v2/public/share/history/:id`
  Returns the shared deck with the given `id`, or `404` if not found.

- `PUT /v2/public/share/:id`
  Updates an existing shared deck. Requires the same `client_id` that created it.

- `DELETE /v2/public/share/:id`
  Deletes a shared deck. Requires the same `client_id` that created it.

### Decklists

- `GET /v2/public/decklists`
  Searches for shared decklists. Supports the following query parameters:
  - `name`: Filter by deck name (LIKE match)
  - `role_code`: Filter by Ranger Role card code
  - `aspect_code`: Filter by Ranger Aspect card code
  - `background`: Filter by Background type
  - `specialty`: Filter by Specialty type
  - `tags`: Filter by deck tags (LIKE match)
  - `required[]`: Array of card codes that must be in the deck
  - `excluded[]`: Array of card codes that must not be in the deck
  - `limit`: Number of results to return (default 10)
  - `offset`: Number of results to skip (default 0)

  Returns `{ data: DecklistSearchResult[], meta: { total: number, limit: number, offset: number } }`.

### Fan-made project info

- `GET /v2/public/fan-made-project-info`
  Returns all fan-made project info records as `{ data: FanMadeProjectInfo[] }`.

- `GET /v2/public/fan-made-project-info/:id`
  Returns a single project info record.
  Returns `404` if the project does not exist.

## Sync API (`server` provider)

`/v2/sync/*` is an authenticated, account-scoped API for the frontend's
optional `server` sync provider. It is separate from `/v2/public` — it is
never CORS-open to arbitrary origins the way public data is, and every
route except account creation requires a bearer token.

### Auth scheme

The client derives an `account_id` and `token` from a single user-chosen
sync key (two labelled sha256 hashes, computed in pure JS so it also works
on plain-http origins) entirely client-side — the server never sees the
key. Requests to authenticated routes send:

```
Authorization: Bearer ebs_<account_id>.<token>
```

The server stores only `sha256(token)` and compares it in constant time.
Unknown account and wrong token both return the same `401`, so responses
never confirm whether an account id exists.

### Endpoints

- `POST /v2/sync/account`
  Claims a new account id (unauthenticated). Body: `{ account_id, token }`.
  Returns `201` on success. Returns `409` if the id is already claimed —
  this is true even if the supplied token happens to match, since create is
  never a silent login.

- `GET /v2/sync/account`
  Requires auth. Returns `{ account_id, created_at, entity_counts, cursor }`,
  where `entity_counts` is a count of non-deleted entities per type and
  `cursor` is the account's latest assigned `seq`.

- `DELETE /v2/sync/account`
  Requires auth. Deletes the account and all of its entities. The token is
  invalidated immediately.

- `GET /v2/sync/changes?since=<seq>&limit=<n>`
  Requires auth. Returns entities with `seq > since`, oldest first, up to
  `limit` (default 200). Response: `{ changes: [...], cursor }`, where
  `cursor` is the `seq` of the last returned change (or `since` if there
  were none). Each change has `type`, `id`, `revision`, `seq`, `deleted`,
  `schema_version`, and `data` (`null` when `deleted`).

- `POST /v2/sync/push`
  Requires auth. Body: `{ entities: [...] }`, max 50 entities per request.
  Each entity carries `type`, `id`, `base_revision` (the revision the
  client last saw, or `null` if it believes the entity is new),
  `schema_version`, `date_update`, `deleted`, and `data` (the type's
  envelope, omitted when `deleted`). Response: `{ results: [...], cursor }`.
  Each result has a `status`:

  - `"ok"` — applied; `revision` and `seq` reflect the new state.
  - `"conflict"` — `base_revision` didn't match the server's current
    revision (last-write-wins is resolved client-side); the result
    includes `current`, `current_deleted`, `current_date_update`, and
    `current_schema_version` so the client can resolve without a second
    request.
  - `"too_large"` — the entity exceeded the per-entity size cap (see
    below) and was not written; `revision`/`seq` are `0`. The rest of the
    batch still applies.

  A malformed request or an entity that fails its type's schema rejects
  the whole batch with `400` before anything is written.

### Error codes

- `400` — malformed request body or an entity failing its envelope schema.
- `401` — missing/invalid bearer token, or an unknown account.
- `409` — `POST /account` for an id that's already claimed.
- `413` — request body over the global 500KB limit
  (`backend/src/lib/body-limit.ts`), or a push that would exceed
  `SYNC_MAX_ENTITIES_PER_ACCOUNT`. A single oversized entity within an
  otherwise-valid push instead gets a per-entity `"too_large"` result (see
  above), not a `413`.
- `429` — per-IP rate limits: too many `POST /account` attempts, too many
  consecutive failed-auth attempts (locked out for a cooldown), or
  `SYNC_MAX_ACCOUNTS` reached.

### Abuse guards

Since key-derived credentials make online guessing a real attack (the
derivation is a plain sha256, so a leaked DB is also only as strong as the
keys users chose), the server rate-limits by client IP (`X-Real-IP`, falling back to the
last hop of `X-Forwarded-For`, then a shared "unknown" bucket if neither
header is present):

- `POST /v2/sync/account` is limited to a small burst per IP with a slow
  refill (in-memory token bucket).
- 10 consecutive failed-auth (`401`) responses from the same IP, across
  any sync route, lock that IP out for a cooldown period.

These limits are in-memory per process; they reset on a backend restart
and this repo has no shared cache, so they don't hold across multiple
backend processes.

## Admin API

- `POST /admin/fan_made_project_info`
  Requires `Authorization: Bearer <ADMIN_API_KEY>`.
  Accepts a `FanMadeProjectInfo` payload without the `id` field and upserts it into SQLite.

## Images

- `GET /images/:code`
  Reads `IMAGE_DIR/{pack_id}/{code}.jpg` from disk and serves it as `image/jpeg`.
  Returns:

  - `503` if `IMAGE_DIR` is not configured
  - `404` if the card or image is missing

## Environment variables

The backend reads the following env vars:

- `ADMIN_API_KEY`: bearer token for admin routes
- `CORS_ORIGINS`: allowed CORS origins
- `HOSTNAME`: hostname to bind to, defaults to `localhost`
- `IMAGE_DIR`: optional image root used by `/images/:code`
- `NODE_ENV`: `development`, `production`, or `test`
- `PORT`: HTTP port
- `SQLITE_PATH`: SQLite file path
- `SYNC_MAX_ACCOUNTS`: optional cap on total sync accounts; `POST /v2/sync/account` returns `429` once reached. Unset = unlimited.
- `SYNC_MAX_ENTITIES_PER_ACCOUNT`: optional cap on non-deleted entities per sync account; `POST /v2/sync/push` returns `413` if a push would exceed it. Unset = unlimited.

Operational scripts also use:

- `CARD_DATA_DIR`: local `rangers-card-data` checkout for `ingest:cards`
- `DATABASE_URL`: dbmate SQLite URL for migrations
- `DBMATE_MIGRATIONS_DIR`: migration directory for dbmate
- `DBMATE_SCHEMA_FILE`: schema dump path for dbmate

See [backend/.env.example](../backend/.env.example) for a complete example.
