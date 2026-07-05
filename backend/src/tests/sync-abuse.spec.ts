import type { Hono } from "hono";
import { describe, expect, test, vi } from "vitest";
import { appFactory } from "../app.ts";
import { applySqlFiles } from "../db/db.helpers.ts";
import { getDatabase } from "../db/db.ts";
import { configFromEnv } from "../lib/config.ts";
import type { HonoEnv } from "../lib/hono-env.ts";

type App = Hono<HonoEnv>;

// Each case builds its own app (own db, own config) rather than using the
// shared `test` fixture from test-utils.ts: `createSyncRouter` gives every
// app instance fresh, isolated abuse-guard state, so per-case config
// overrides (SYNC_MAX_ACCOUNTS, etc.) and rate-limiter isolation both fall
// out for free without needing a manual reset between tests.
async function createDeps(overrides: Record<string, string | number> = {}) {
  const db = getDatabase(":memory:");
  await applySqlFiles(db, "../db/migrations");
  const config = configFromEnv(overrides);
  const app = appFactory(config, db);
  return { app, config, db };
}

function bearer(accountId: string, token: string): string {
  return `Bearer ebs_${accountId}.${token}`;
}

function authHeaders(accountId: string, token: string) {
  return { Authorization: bearer(accountId, token) };
}

function claim(app: App, accountId: string, token: string) {
  return app.request("/v2/sync/account", {
    method: "POST",
    body: JSON.stringify({ account_id: accountId, token }),
  });
}

function deckEnvelope(id: string, overrides: Record<string, unknown> = {}) {
  return {
    deck: {
      date_creation: "2026-01-01T00:00:00.000Z",
      date_update: "2026-01-01T00:00:00.000Z",
      description_md: "",
      meta: "{}",
      id,
      name: `Deck ${id}`,
      slots: {},
      tags: "",
      aspect_code: "AWA",
      role_code: "01037",
      background: "traveler",
      specialty: "artisan",
      ...overrides,
    },
    history: [],
    folder_id: null,
  };
}

function newDeckEntity(id: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "deck",
    id,
    base_revision: null,
    schema_version: 1,
    date_update: "2026-01-01T00:00:00.000Z",
    data: deckEnvelope(id, overrides),
  };
}

function pushBody(entities: unknown[]) {
  return JSON.stringify({ entities });
}

describe("failed-auth lockout", () => {
  test("locks an IP out after 10 consecutive 401s", async () => {
    const deps = await createDeps();
    try {
      await claim(deps.app, "acct-lockout", "correct-token");

      for (let i = 0; i < 10; i++) {
        const res = await deps.app.request("/v2/sync/changes?since=0", {
          headers: authHeaders("acct-lockout", "wrong-token"),
        });
        expect(res.status).toBe(401);
      }

      // 11th attempt is locked out even with the correct token.
      const locked = await deps.app.request("/v2/sync/changes?since=0", {
        headers: authHeaders("acct-lockout", "correct-token"),
      });
      expect(locked.status).toBe(429);
    } finally {
      await deps.db.destroy();
    }
  });

  test("recovers once the cooldown elapses", async () => {
    vi.useFakeTimers();
    try {
      const deps = await createDeps();
      try {
        await claim(deps.app, "acct-recover", "correct-token");

        for (let i = 0; i < 10; i++) {
          await deps.app.request("/v2/sync/changes?since=0", {
            headers: authHeaders("acct-recover", "wrong-token"),
          });
        }
        const stillLocked = await deps.app.request("/v2/sync/changes?since=0", {
          headers: authHeaders("acct-recover", "correct-token"),
        });
        expect(stillLocked.status).toBe(429);

        vi.advanceTimersByTime(15 * 60_000 + 1);

        const recovered = await deps.app.request("/v2/sync/changes?since=0", {
          headers: authHeaders("acct-recover", "correct-token"),
        });
        expect(recovered.status).toBe(200);
      } finally {
        await deps.db.destroy();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SYNC_MAX_ACCOUNTS", () => {
  test("returns 429 once the account cap is reached", async () => {
    const deps = await createDeps({ SYNC_MAX_ACCOUNTS: 1 });
    try {
      const first = await claim(deps.app, "acct-one", "tok-one");
      expect(first.status).toBe(201);

      const second = await claim(deps.app, "acct-two", "tok-two");
      expect(second.status).toBe(429);
    } finally {
      await deps.db.destroy();
    }
  });
});

describe("SYNC_MAX_ENTITIES_PER_ACCOUNT", () => {
  test("returns 413 once a push would exceed the entity cap", async () => {
    const deps = await createDeps({ SYNC_MAX_ENTITIES_PER_ACCOUNT: 1 });
    try {
      await claim(deps.app, "acct-cap", "tok-cap");

      const first = await deps.app.request("/v2/sync/push", {
        method: "POST",
        headers: authHeaders("acct-cap", "tok-cap"),
        body: pushBody([newDeckEntity("d1")]),
      });
      expect(first.status).toBe(200);

      const second = await deps.app.request("/v2/sync/push", {
        method: "POST",
        headers: authHeaders("acct-cap", "tok-cap"),
        body: pushBody([newDeckEntity("d2")]),
      });
      expect(second.status).toBe(413);
    } finally {
      await deps.db.destroy();
    }
  });

  test("updates to already-synced entities don't count against the cap", async () => {
    const deps = await createDeps({ SYNC_MAX_ENTITIES_PER_ACCOUNT: 1 });
    try {
      await claim(deps.app, "acct-cap-update", "tok-cap-update");
      await deps.app.request("/v2/sync/push", {
        method: "POST",
        headers: authHeaders("acct-cap-update", "tok-cap-update"),
        body: pushBody([newDeckEntity("d1")]),
      });

      const update = await deps.app.request("/v2/sync/push", {
        method: "POST",
        headers: authHeaders("acct-cap-update", "tok-cap-update"),
        body: pushBody([
          {
            type: "deck",
            id: "d1",
            base_revision: 1,
            schema_version: 1,
            date_update: "2026-02-01T00:00:00.000Z",
            data: deckEnvelope("d1", { name: "Renamed" }),
          },
        ]),
      });
      expect(update.status).toBe(200);
    } finally {
      await deps.db.destroy();
    }
  });
});

describe("per-entity size cap", () => {
  test("an oversized entity is rejected individually; the rest of the batch still applies", async () => {
    const deps = await createDeps();
    try {
      await claim(deps.app, "acct-size", "tok-size");

      const hugeDescription = "x".repeat(300 * 1024);
      const res = await deps.app.request("/v2/sync/push", {
        method: "POST",
        headers: authHeaders("acct-size", "tok-size"),
        body: pushBody([
          newDeckEntity("huge", { description_md: hugeDescription }),
          newDeckEntity("normal"),
        ]),
      });
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        results: { id: string; status: string }[];
      };
      expect(body.results[0]?.id).toBe("huge");
      expect(body.results[0]?.status).toBe("too_large");
      expect(body.results[1]?.id).toBe("normal");
      expect(body.results[1]?.status).toBe("ok");

      // The rejected entity was never written.
      const changes = await deps.app.request("/v2/sync/changes?since=0", {
        headers: authHeaders("acct-size", "tok-size"),
      });
      const changesBody = (await changes.json()) as {
        changes: { id: string }[];
      };
      expect(changesBody.changes.map((c) => c.id)).toEqual(["normal"]);
    } finally {
      await deps.db.destroy();
    }
  });
});
