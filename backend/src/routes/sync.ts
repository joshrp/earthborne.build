import {
  CampaignEnvelopeSchema,
  DeckEnvelopeSchema,
  FolderEnvelopeSchema,
  type SyncEntityType,
  SyncPushRequestSchema,
} from "@earthborne-build/shared";
import type { Context, Next } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import {
  countSyncAccounts,
  createSyncAccount,
  deleteSyncAccount,
  getChangesSince,
  getEntityCounts,
  getEntityIds,
  getSyncAccount,
  hashToken,
  pushEntities,
  tokenMatches,
  touchLastSeen,
} from "../db/queries/sync.ts";
import type { HonoEnv } from "../lib/hono-env.ts";
import {
  FailureLockout,
  getClientIp,
  TokenBucketLimiter,
} from "../lib/rate-limit.ts";

const DEFAULT_CHANGES_LIMIT = 200;

// Account creation is unauthenticated, so it's the easiest route to hammer
// for id enumeration or plain spam: 5 creates per IP, refilling 1/minute.
const ACCOUNT_CREATE_CAPACITY = 5;
const ACCOUNT_CREATE_REFILL_MS = 60_000;

// Client-derived tokens make online guessing a real attack (the client's
// 600k-round PBKDF2 only slows *offline* cracking of a leaked DB) — lock an
// IP out after 10 consecutive failed-auth responses across all sync routes.
const AUTH_FAILURE_THRESHOLD = 10;
const AUTH_FAILURE_COOLDOWN_MS = 15 * 60_000;

const envelopeSchemas: Record<SyncEntityType, z.ZodTypeAny> = {
  deck: DeckEnvelopeSchema,
  campaign: CampaignEnvelopeSchema,
  folder: FolderEnvelopeSchema,
};

// A factory, rather than a module-level router: each app instance gets its
// own abuse-guard state, so tests that build a fresh app per case get
// isolated rate limiters for free instead of reaching in to reset a shared
// singleton between runs.
export function createSyncRouter() {
  const router = new Hono<HonoEnv>();
  const accountCreateLimiter = new TokenBucketLimiter(
    ACCOUNT_CREATE_CAPACITY,
    ACCOUNT_CREATE_REFILL_MS,
  );
  const authFailureLockout = new FailureLockout(
    AUTH_FAILURE_THRESHOLD,
    AUTH_FAILURE_COOLDOWN_MS,
  );

  // Claims an account id. 409 even when the token hash matches: create is
  // never a silent login, which keeps the "create" and "link" UI paths
  // honest.
  router.post("/account", async (c) => {
    const ip = getClientIp(c);
    if (!accountCreateLimiter.take(ip)) {
      throw new HTTPException(429, {
        message: "Too many account creation attempts. Try again later.",
      });
    }

    const config = c.get("config");
    if (config.SYNC_MAX_ACCOUNTS !== undefined) {
      const total = await countSyncAccounts(c.get("db"));
      if (total >= config.SYNC_MAX_ACCOUNTS) {
        throw new HTTPException(429, {
          message: "Server has reached its maximum number of sync accounts.",
        });
      }
    }

    const body = await c.req.json();
    const accountId =
      typeof body?.account_id === "string" ? body.account_id : "";
    const token = typeof body?.token === "string" ? body.token : "";
    if (!accountId || !token) {
      throw new HTTPException(400, { message: "Missing account_id or token" });
    }

    const existing = await getSyncAccount(c.get("db"), accountId);
    if (existing) {
      throw new HTTPException(409, { message: "Account already exists" });
    }

    await createSyncAccount(c.get("db"), accountId, hashToken(token));
    return c.json({ status: "ok" }, 201);
  });

  router.get("/account", requireAuth, async (c) => {
    const account = c.get("syncAccount");
    const entityCounts = await getEntityCounts(c.get("db"), account.id);
    return c.json({
      account_id: account.id,
      created_at: account.created_at,
      entity_counts: entityCounts,
      cursor: account.next_seq - 1,
    });
  });

  router.delete("/account", requireAuth, async (c) => {
    await deleteSyncAccount(c.get("db"), c.get("syncAccount").id);
    return c.json({ status: "ok" });
  });

  router.get("/changes", requireAuth, async (c) => {
    const account = c.get("syncAccount");
    const since = parseIntParam(c.req.query("since"), 0);
    const limit = parseIntParam(c.req.query("limit"), DEFAULT_CHANGES_LIMIT);

    const rows = await getChangesSince(c.get("db"), account.id, since, limit);
    const changes = rows.map((row) => ({
      type: row.entity_type as SyncEntityType,
      id: row.entity_id,
      revision: row.revision,
      seq: row.seq,
      deleted: row.deleted === 1,
      schema_version: row.schema_version,
      data: row.data ? JSON.parse(row.data) : null,
    }));

    const cursor = rows.length ? (rows[rows.length - 1]?.seq ?? since) : since;
    return c.json({ changes, cursor });
  });

  router.post("/push", requireAuth, async (c) => {
    const account = c.get("syncAccount");
    const config = c.get("config");
    const body = await c.req.json();

    const parsed = SyncPushRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new HTTPException(400, {
        message: "Invalid sync push",
        cause: parsed.error,
      });
    }

    // Validate each envelope up front so a bad payload writes nothing.
    for (const entity of parsed.data.entities) {
      if (entity.deleted) continue;
      const result = envelopeSchemas[entity.type].safeParse(entity.data);
      if (!result.success) {
        throw new HTTPException(400, {
          message: "Invalid entity data",
          cause: result.error,
        });
      }
    }

    if (config.SYNC_MAX_ENTITIES_PER_ACCOUNT !== undefined) {
      const existingIds = await getEntityIds(c.get("db"), account.id);
      const incomingNew = parsed.data.entities.filter(
        (entity) =>
          !entity.deleted && !existingIds.has(`${entity.type}:${entity.id}`),
      ).length;
      if (
        existingIds.size + incomingNew >
        config.SYNC_MAX_ENTITIES_PER_ACCOUNT
      ) {
        throw new HTTPException(413, {
          message: `Account has reached its maximum of ${config.SYNC_MAX_ENTITIES_PER_ACCOUNT} synced entities.`,
        });
      }
    }

    const { results, cursor } = await pushEntities(
      c.get("db"),
      account.id,
      parsed.data.entities,
    );
    return c.json({ results, cursor });
  });

  // --- auth ---

  async function requireAuth(c: Context<HonoEnv>, next: Next) {
    const ip = getClientIp(c);
    if (authFailureLockout.isLocked(ip)) {
      throw new HTTPException(429, {
        message: "Too many failed authentication attempts. Try again later.",
      });
    }

    const header = c.req.header("Authorization");
    const credentials = parseBearer(header);
    if (!credentials) {
      authFailureLockout.recordFailure(ip);
      throw unauthorized();
    }

    const account = await getSyncAccount(c.get("db"), credentials.accountId);
    if (!account || !tokenMatches(credentials.token, account.token_hash)) {
      authFailureLockout.recordFailure(ip);
      throw unauthorized();
    }

    authFailureLockout.recordSuccess(ip);
    c.set("syncAccount", account);
    await touchLastSeen(c.get("db"), account);
    return next();
  }

  return router;
}

// --- helpers ---

// Wire format: `Bearer ebs_<account_id>.<token>`.
function parseBearer(
  header: string | undefined,
): { accountId: string; token: string } | null {
  if (!header?.startsWith("Bearer ")) return null;
  const value = header.slice("Bearer ".length).trim();
  if (!value.startsWith("ebs_")) return null;

  const rest = value.slice("ebs_".length);
  const dot = rest.indexOf(".");
  if (dot <= 0) return null;

  const accountId = rest.slice(0, dot);
  const token = rest.slice(dot + 1);
  if (!accountId || !token) return null;
  return { accountId, token };
}

// Unknown account and wrong token are deliberately indistinguishable.
function unauthorized(): HTTPException {
  return new HTTPException(401, { message: "Unauthorized" });
}

function parseIntParam(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
