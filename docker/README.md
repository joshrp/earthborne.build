# Running earthborne.build with Docker Compose

A single-command, self-hosted stack: an nginx-served frontend that proxies to a
SQLite-backed Node backend, with card data fetched automatically.

## Quick start

```bash
# from the repo root
docker compose up --build
```

Then open <http://localhost:8080>.

First boot clones `rangers-card-data`, ingests the cards into SQLite, then starts
the API and web server. Subsequent boots reuse the existing database and only
refresh the card-data checkout.

## What runs

| Service     | Role                                                                 |
| ----------- | ------------------------------------------------------------------- |
| `card-data` | One-shot: clones/updates the `rangers-card-data` checkout.           |
| `backend`   | Hono API + SQLite. Ingests cards on startup, serves `/v2`, `/images`.|
| `frontend`  | Builds the Vite SPA and serves it with nginx (published on `:8080`). |

The browser only ever talks to nginx (port 8080); nginx proxies `/v2`,
`/version`, `/admin`, `/up`, and `/images` to the backend, so everything is
same-origin.

## The SQLite database is a plain host file

The database lives at **`./data/earthborne.db`** on the host (a bind mount), not
inside a Docker volume. You can back it up, inspect it with `sqlite3`, or delete
it to start fresh. Card data and images are re-fetchable, so they remain in
managed volumes (`card_data`, `card_images`).

## Configuration

Defaults work out of the box. To override, copy the example env file to `.env`
in the repo root (compose reads it automatically):

```bash
cp docker/env.example .env
```

Notable settings:

- `WEB_PORT` — host port for the app (default `8080`).
- `ADMIN_API_KEY` — required for `/admin`; generate with `openssl rand -hex 32`.
- `CARD_DATA_REPO` — the `rangers-card-data` source to clone.
- `DOWNLOAD_IMAGES=1` — mirror all card art locally on the next boot (large and
  slow; leave at `0` to render cards without art).

## Common operations

```bash
# Rebuild after pulling new code
docker compose up --build

# Re-ingest fresh card data (removes the card-data checkout so it re-clones)
docker compose down
docker volume rm earthborne-build_card_data
docker compose up --build

# Reset the database entirely
docker compose down
rm -f ./data/earthborne.db
docker compose up

# Enable local image mirroring
DOWNLOAD_IMAGES=1 docker compose up
```
