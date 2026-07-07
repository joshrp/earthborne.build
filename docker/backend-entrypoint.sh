#!/bin/sh
# Applies migrations + ingests card data (both idempotent), then starts the API.
set -e

: "${CARD_DATA_DIR:=/card-data}"

if [ -d "$CARD_DATA_DIR" ] && [ -n "$(ls -A "$CARD_DATA_DIR" 2>/dev/null)" ]; then
  echo "[entrypoint] Ingesting card data from $CARD_DATA_DIR"
  npm run ingest:cards -w backend
else
  echo "[entrypoint] WARNING: no card data found at $CARD_DATA_DIR; skipping ingest."
  echo "[entrypoint] The API will start but card endpoints will be empty."
fi

if [ "$DOWNLOAD_IMAGES" = "1" ]; then
  echo "[entrypoint] Downloading card images to ${IMAGE_DIR:-/images} (this can take a while)"
  npm run download:images -w backend
fi

echo "[entrypoint] Starting backend on ${HOSTNAME:-localhost}:${PORT:-8686}"
exec npm run start -w backend
