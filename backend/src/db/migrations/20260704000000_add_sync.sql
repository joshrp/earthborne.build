-- migrate:up

CREATE TABLE sync_account (
  id TEXT PRIMARY KEY,                -- derived client-side from the username
  token_hash TEXT NOT NULL,           -- sha256 of the client-derived token
  next_seq INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);

CREATE TABLE sync_entity (
  account_id TEXT NOT NULL REFERENCES sync_account(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,          -- 'deck' | 'campaign' | 'folder'
  entity_id TEXT NOT NULL,
  revision INTEGER NOT NULL,          -- per-entity, starts at 1
  seq INTEGER NOT NULL,               -- account-scoped change sequence
  deleted INTEGER NOT NULL DEFAULT 0, -- tombstone
  data TEXT,                          -- JSON envelope, NULL when deleted
  schema_version INTEGER NOT NULL,    -- frontend persist VERSION at write time
  client_date_update TEXT,            -- entity's own date_update (LWW input)
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, entity_type, entity_id)
);

CREATE INDEX idx_sync_entity_account_seq ON sync_entity(account_id, seq);

-- migrate:down

DROP INDEX IF EXISTS idx_sync_entity_account_seq;
DROP TABLE IF EXISTS sync_entity;
DROP TABLE IF EXISTS sync_account;
