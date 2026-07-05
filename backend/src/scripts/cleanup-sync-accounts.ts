/**
 * Deletes sync accounts that have zero active entities and whose
 * `last_seen_at` (or `created_at`, if never seen again after claiming) is
 * older than N days — abandoned "created, never linked a second device"
 * accounts. Manual or cron use; this repo deliberately has no background
 * workers.
 *
 * Usage:
 *   npm run cleanup:sync-accounts -- [days]
 *   npm run cleanup:sync-accounts -- 30
 *
 * Defaults to 90 days if no argument is given.
 */

import { getDatabase } from "../db/db.ts";
import {
  deleteSyncAccount,
  getEntityCounts,
  listSyncAccounts,
} from "../db/queries/sync.ts";
import { configFromEnv } from "../lib/config.ts";
import { log } from "../lib/logger.ts";

const DEFAULT_STALE_DAYS = 90;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const staleDays = parseDaysArg(process.argv[2]);
const config = configFromEnv();
const db = getDatabase(config.SQLITE_PATH);

try {
  const deleted = await cleanup(staleDays);
  log("info", `Deleted ${deleted} stale sync account(s)`, { staleDays });
} catch (err) {
  log("error", "Cleanup failed", { error: (err as Error).message });
  process.exit(1);
} finally {
  await db.destroy();
}

async function cleanup(days: number): Promise<number> {
  const cutoff = Date.now() - days * MS_PER_DAY;
  const accounts = await listSyncAccounts(db);

  let deleted = 0;
  for (const account of accounts) {
    const staleSince = account.last_seen_at ?? account.created_at;
    if (Date.parse(staleSince) >= cutoff) continue;

    const counts = await getEntityCounts(db, account.id);
    const totalEntities = Object.values(counts).reduce((sum, n) => sum + n, 0);
    if (totalEntities > 0) continue;

    await deleteSyncAccount(db, account.id);
    deleted += 1;
  }

  return deleted;
}

function parseDaysArg(arg: string | undefined): number {
  if (arg === undefined) return DEFAULT_STALE_DAYS;
  const parsed = Number.parseInt(arg, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    log("error", "Argument must be a positive number of days", { arg });
    process.exit(1);
  }
  return parsed;
}
