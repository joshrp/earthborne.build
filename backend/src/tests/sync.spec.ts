import type { Hono } from "hono";
import { describe, expect } from "vitest";
import type { HonoEnv } from "../lib/hono-env.ts";
import { test } from "./test-utils.ts";

type App = Hono<HonoEnv>;

const ACCOUNT_ID = "acct-alpha";
const TOKEN = "token-alpha";

function bearer(accountId: string, token: string): string {
  return `Bearer ebs_${accountId}.${token}`;
}

function authHeaders(accountId = ACCOUNT_ID, token = TOKEN) {
  return { Authorization: bearer(accountId, token) };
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

function claim(app: App, accountId = ACCOUNT_ID, token = TOKEN) {
  return app.request("/v2/sync/account", {
    method: "POST",
    body: JSON.stringify({ account_id: accountId, token }),
  });
}

function pushBody(entities: unknown[]) {
  return JSON.stringify({ entities });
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

describe("POST /v2/sync/account", () => {
  test("claims an account and returns 201", async ({ dependencies }) => {
    const res = await claim(dependencies.app);
    expect(res.status).toBe(201);
  });

  test("rejects a re-claim with 409, even with an identical token", async ({
    dependencies,
  }) => {
    expect((await claim(dependencies.app)).status).toBe(201);
    const again = await claim(dependencies.app);
    expect(again.status).toBe(409);
  });
});

describe("GET /v2/sync/account", () => {
  test("returns counts and cursor for a valid token", async ({
    dependencies,
  }) => {
    await claim(dependencies.app);
    await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([newDeckEntity("d1")]),
    });

    const res = await dependencies.app.request("/v2/sync/account", {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      account_id: string;
      entity_counts: { deck?: number };
      cursor: number;
    };
    expect(body.account_id).toBe(ACCOUNT_ID);
    expect(body.entity_counts.deck).toBe(1);
    expect(body.cursor).toBe(1);
  });

  test("returns 401 for a wrong token and an unknown account alike", async ({
    dependencies,
  }) => {
    await claim(dependencies.app);

    const wrongToken = await dependencies.app.request("/v2/sync/account", {
      headers: authHeaders(ACCOUNT_ID, "nope"),
    });
    expect(wrongToken.status).toBe(401);

    const unknown = await dependencies.app.request("/v2/sync/account", {
      headers: authHeaders("ghost", "whatever"),
    });
    expect(unknown.status).toBe(401);
  });
});

describe("POST /v2/sync/push and GET /v2/sync/changes", () => {
  test("push new deck, pull from cursor 0 returns it and advances", async ({
    dependencies,
  }) => {
    await claim(dependencies.app);

    const push = await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([newDeckEntity("d1")]),
    });
    expect(push.status).toBe(200);
    const pushed = (await push.json()) as {
      results: { status: string; revision: number; seq: number }[];
      cursor: number;
    };
    expect(pushed.results[0]?.status).toBe("ok");
    expect(pushed.results[0]?.revision).toBe(1);
    expect(pushed.cursor).toBe(1);

    const changes = await dependencies.app.request("/v2/sync/changes?since=0", {
      headers: authHeaders(),
    });
    const body = (await changes.json()) as {
      changes: { id: string; deleted: boolean; data: unknown }[];
      cursor: number;
    };
    expect(body.changes).toHaveLength(1);
    expect(body.changes[0]?.id).toBe("d1");
    expect(body.changes[0]?.deleted).toBe(false);
    expect(body.cursor).toBe(1);
  });

  test("stale base_revision yields a conflict with the server copy; state unchanged", async ({
    dependencies,
  }) => {
    await claim(dependencies.app);
    await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([newDeckEntity("d1")]),
    });

    // base_revision null but row exists → stale write.
    const stale = await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([
        {
          type: "deck",
          id: "d1",
          base_revision: null,
          schema_version: 1,
          date_update: "2026-02-01T00:00:00.000Z",
          data: deckEnvelope("d1", { name: "Renamed" }),
        },
      ]),
    });
    const body = (await stale.json()) as {
      results: {
        status: string;
        revision: number;
        current: { deck: { name: string } } | null;
      }[];
      cursor: number;
    };
    expect(body.results[0]?.status).toBe("conflict");
    expect(body.results[0]?.revision).toBe(1);
    expect(body.results[0]?.current?.deck.name).toBe("Deck d1");
    // No new seq assigned.
    expect(body.cursor).toBe(1);
  });

  test("tombstone push pulls as deleted; re-pushing the delete is ok", async ({
    dependencies,
  }) => {
    await claim(dependencies.app);
    await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([newDeckEntity("d1")]),
    });

    const del = await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([
        {
          type: "deck",
          id: "d1",
          base_revision: 1,
          deleted: true,
          schema_version: 1,
        },
      ]),
    });
    const delBody = (await del.json()) as {
      results: { status: string; revision: number }[];
    };
    expect(delBody.results[0]?.status).toBe("ok");
    expect(delBody.results[0]?.revision).toBe(2);

    const changes = await dependencies.app.request("/v2/sync/changes?since=0", {
      headers: authHeaders(),
    });
    const changesBody = (await changes.json()) as {
      changes: { deleted: boolean; data: unknown }[];
    };
    expect(changesBody.changes[0]?.deleted).toBe(true);
    expect(changesBody.changes[0]?.data).toBeNull();

    const again = await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([
        {
          type: "deck",
          id: "d1",
          base_revision: 1,
          deleted: true,
          schema_version: 1,
        },
      ]),
    });
    const againBody = (await again.json()) as {
      results: { status: string }[];
    };
    expect(againBody.results[0]?.status).toBe("ok");

    const deleteMissing = await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([
        {
          type: "deck",
          id: "never-existed",
          base_revision: null,
          deleted: true,
          schema_version: 1,
        },
      ]),
    });
    const deleteMissingBody = (await deleteMissing.json()) as {
      results: { status: string }[];
    };
    expect(deleteMissingBody.results[0]?.status).toBe("ok");
  });

  test("pagination returns changes across pages in seq order", async ({
    dependencies,
  }) => {
    await claim(dependencies.app);
    await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([
        newDeckEntity("d1"),
        newDeckEntity("d2"),
        newDeckEntity("d3"),
      ]),
    });

    const page1 = await dependencies.app.request(
      "/v2/sync/changes?since=0&limit=2",
      { headers: authHeaders() },
    );
    const page1Body = (await page1.json()) as {
      changes: { id: string; seq: number }[];
      cursor: number;
    };
    expect(page1Body.changes.map((c) => c.id)).toEqual(["d1", "d2"]);
    expect(page1Body.cursor).toBe(2);

    const page2 = await dependencies.app.request(
      `/v2/sync/changes?since=${page1Body.cursor}&limit=2`,
      { headers: authHeaders() },
    );
    const page2Body = (await page2.json()) as {
      changes: { id: string }[];
      cursor: number;
    };
    expect(page2Body.changes.map((c) => c.id)).toEqual(["d3"]);
    expect(page2Body.cursor).toBe(3);
  });

  test("malformed deck payload is rejected with 400 and writes nothing", async ({
    dependencies,
  }) => {
    await claim(dependencies.app);
    const res = await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([
        {
          type: "deck",
          id: "bad",
          base_revision: null,
          schema_version: 1,
          data: { deck: { id: "bad" } }, // missing required deck fields
        },
      ]),
    });
    expect(res.status).toBe(400);

    const changes = await dependencies.app.request("/v2/sync/changes?since=0", {
      headers: authHeaders(),
    });
    const body = (await changes.json()) as { changes: unknown[] };
    expect(body.changes).toHaveLength(0);
  });
});

describe("sync auth and isolation", () => {
  test("missing, garbage, and wrong-account tokens all 401", async ({
    dependencies,
  }) => {
    await claim(dependencies.app);

    const missing = await dependencies.app.request("/v2/sync/changes?since=0");
    expect(missing.status).toBe(401);

    const garbage = await dependencies.app.request("/v2/sync/changes?since=0", {
      headers: { Authorization: "Bearer not-a-real-token" },
    });
    expect(garbage.status).toBe(401);

    const wrongAccount = await dependencies.app.request(
      "/v2/sync/changes?since=0",
      { headers: authHeaders("acct-beta", TOKEN) },
    );
    expect(wrongAccount.status).toBe(401);
  });

  test("account A cannot read or write account B's entities", async ({
    dependencies,
  }) => {
    await claim(dependencies.app, "acct-a", "tok-a");
    await claim(dependencies.app, "acct-b", "tok-b");

    await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders("acct-a", "tok-a"),
      body: pushBody([newDeckEntity("shared-id")]),
    });

    // B does not see A's deck.
    const bChanges = await dependencies.app.request(
      "/v2/sync/changes?since=0",
      { headers: authHeaders("acct-b", "tok-b") },
    );
    const bBody = (await bChanges.json()) as { changes: unknown[] };
    expect(bBody.changes).toHaveLength(0);

    // B writing the same id creates its own row; A's copy is untouched.
    await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders("acct-b", "tok-b"),
      body: pushBody([newDeckEntity("shared-id", { name: "B Deck" })]),
    });
    const aChanges = await dependencies.app.request(
      "/v2/sync/changes?since=0",
      { headers: authHeaders("acct-a", "tok-a") },
    );
    const aBody = (await aChanges.json()) as {
      changes: { data: { deck: { name: string } } }[];
    };
    expect(aBody.changes).toHaveLength(1);
    expect(aBody.changes[0]?.data.deck.name).toBe("Deck shared-id");
  });
});

describe("DELETE /v2/sync/account", () => {
  test("deletes entities and invalidates the token", async ({
    dependencies,
  }) => {
    await claim(dependencies.app);
    await dependencies.app.request("/v2/sync/push", {
      method: "POST",
      headers: authHeaders(),
      body: pushBody([newDeckEntity("d1")]),
    });

    const del = await dependencies.app.request("/v2/sync/account", {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(del.status).toBe(200);

    const stale = await dependencies.app.request("/v2/sync/changes?since=0", {
      headers: authHeaders(),
    });
    expect(stale.status).toBe(401);
  });
});
