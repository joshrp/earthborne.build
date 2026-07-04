import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerProvider } from "./server";
import type { SyncPushEntity } from "./types";

const CREDENTIALS = { accountId: "acc", token: "tok" };

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("server sync provider", () => {
  describe("pull", () => {
    it("pages until a short page and concatenates changes", async () => {
      const fullPage = Array.from({ length: 200 }, (_, i) => ({
        type: "deck" as const,
        id: `d${i}`,
        revision: i + 1,
        seq: i + 1,
        deleted: false,
        schema_version: 16,
        data: { deck: {} },
      }));
      const shortPage = Array.from({ length: 50 }, (_, i) => ({
        type: "deck" as const,
        id: `d${200 + i}`,
        revision: 201 + i,
        seq: 201 + i,
        deleted: false,
        schema_version: 16,
        data: { deck: {} },
      }));

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ changes: fullPage, cursor: 200 }))
        .mockResolvedValueOnce(
          jsonResponse({ changes: shortPage, cursor: 250 }),
        );
      vi.stubGlobal("fetch", fetchMock);

      const provider = createServerProvider(CREDENTIALS);
      const result = await provider.pull(null);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][0]).toContain("since=0");
      expect(fetchMock.mock.calls[1][0]).toContain("since=200");
      expect(result.changes).toHaveLength(250);
      expect(result.cursor).toBe("250");
      // Opaque string revisions at the boundary.
      expect(result.changes[0].revision).toBe("1");
      expect(typeof result.changes[0].revision).toBe("string");
    });

    it("stops after one request when the first page is short", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(jsonResponse({ changes: [], cursor: 7 }));
      vi.stubGlobal("fetch", fetchMock);

      const provider = createServerProvider(CREDENTIALS);
      const result = await provider.pull("7");

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toContain("since=7");
      expect(result.changes).toHaveLength(0);
      expect(result.cursor).toBe("7");
    });

    it("sends the bearer credentials", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(jsonResponse({ changes: [], cursor: 0 }));
      vi.stubGlobal("fetch", fetchMock);

      await createServerProvider(CREDENTIALS).pull(null);

      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(
        "Bearer ebs_acc.tok",
      );
    });
  });

  describe("push", () => {
    it("chunks entities to <=50 per request and concatenates results", async () => {
      const entities: SyncPushEntity[] = Array.from(
        { length: 120 },
        (_, i) => ({
          type: "deck",
          id: `d${i}`,
          base_revision: null,
          deleted: false,
          schema_version: 16,
          data: { deck: {} },
        }),
      );

      const fetchMock = vi.fn((_url, init) => {
        const body = JSON.parse((init as RequestInit).body as string);
        return jsonResponse({
          results: body.entities.map((e: { type: string; id: string }) => ({
            type: e.type,
            id: e.id,
            status: "ok",
            revision: 1,
            seq: 1,
          })),
          cursor: 120,
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const results = await createServerProvider(CREDENTIALS).push(entities);

      expect(fetchMock).toHaveBeenCalledTimes(3);
      for (const call of fetchMock.mock.calls) {
        const body = JSON.parse((call[1] as RequestInit).body as string);
        expect(body.entities.length).toBeLessThanOrEqual(50);
      }
      expect(results).toHaveLength(120);
      expect(results[0].revision).toBe("1");
      expect(typeof results[0].revision).toBe("string");
    });

    it("converts opaque base_revision back to a number on the wire", async () => {
      const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
        jsonResponse({
          results: [
            { type: "deck", id: "d1", status: "ok", revision: 4, seq: 4 },
          ],
          cursor: 4,
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await createServerProvider(CREDENTIALS).push([
        {
          type: "deck",
          id: "d1",
          base_revision: "3",
          deleted: false,
          schema_version: 16,
          data: { deck: {} },
        },
      ]);

      const body = JSON.parse(
        (fetchMock.mock.calls[0][1] as RequestInit).body as string,
      );
      expect(body.entities[0].base_revision).toBe(3);
    });

    it("makes no request for an empty entity set", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const results = await createServerProvider(CREDENTIALS).push([]);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(results).toEqual([]);
    });
  });
});
