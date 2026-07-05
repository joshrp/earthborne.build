/**
 * Compares the card API output of the local database against a live
 * earthborne.build instance, field by field. Used to validate a card-data
 * rebuild (scripts/rebuild-card-data.mjs) after ingesting it.
 *
 * Usage:
 *   npm run verify:cards -w backend
 *   LIVE_URL=https://earthborne.build (default)
 *
 * Exits non-zero when any card or field differs.
 */

import { getDatabase } from "../db/db.ts";
import { getAllCards } from "../db/queries/card.ts";
import { configFromEnv } from "../lib/config.ts";

const LIVE_URL = process.env["LIVE_URL"] ?? "https://earthborne.build";
const MAX_EXAMPLES_PER_FIELD = 5;

const config = configFromEnv();
const db = getDatabase(config.SQLITE_PATH);

const localCards = await getAllCards(db);
await db.destroy();

const res = await fetch(`${LIVE_URL}/v2/public/cards`);
if (!res.ok) {
  console.error(`GET /v2/public/cards failed: ${res.status}`);
  process.exit(1);
}
const { data: liveCards } = (await res.json()) as {
  data: Record<string, unknown>[];
};

const localByCode = new Map(localCards.map((c) => [c.code, c]));
const liveByCode = new Map(liveCards.map((c) => [c["code"] as string, c]));

const missingLocally = liveCards
  .map((c) => c["code"] as string)
  .filter((code) => !localByCode.has(code));
const extraLocally = localCards
  .map((c) => c.code)
  .filter((code) => !liveByCode.has(code));

const diffsByField = new Map<
  string,
  { code: string; local: unknown; live: unknown }[]
>();
let cardsWithDiffs = 0;

for (const liveCard of liveCards) {
  const code = liveCard["code"] as string;
  const localCard = localByCode.get(code) as
    | Record<string, unknown>
    | undefined;
  if (!localCard) continue;

  let differs = false;
  for (const field of Object.keys(liveCard)) {
    const liveValue = liveCard[field];
    const localValue = localCard[field];
    if (
      JSON.stringify(liveValue ?? null) === JSON.stringify(localValue ?? null)
    ) {
      continue;
    }

    differs = true;
    const diffs = diffsByField.get(field) ?? [];
    diffs.push({ code, local: localValue, live: liveValue });
    diffsByField.set(field, diffs);
  }
  if (differs) cardsWithDiffs++;
}

console.info(
  `local cards: ${localCards.length}, live cards: ${liveCards.length}`,
);
if (missingLocally.length > 0) {
  console.info(
    `missing locally (${missingLocally.length}):`,
    missingLocally.slice(0, 20).join(", "),
  );
}
if (extraLocally.length > 0) {
  console.info(
    `extra locally (${extraLocally.length}):`,
    extraLocally.slice(0, 20).join(", "),
  );
}

for (const [field, diffs] of [...diffsByField.entries()].sort(
  (a, b) => b[1].length - a[1].length,
)) {
  console.info(`\nfield '${field}': ${diffs.length} cards differ`);
  for (const diff of diffs.slice(0, MAX_EXAMPLES_PER_FIELD)) {
    console.info(
      `  ${diff.code}: local=${JSON.stringify(diff.local)} live=${JSON.stringify(diff.live)}`,
    );
  }
}

if (missingLocally.length + extraLocally.length + cardsWithDiffs === 0) {
  console.info("OK: local card data matches live.");
} else {
  console.info(
    `\n${cardsWithDiffs} cards with field diffs, ${missingLocally.length} missing, ${extraLocally.length} extra.`,
  );
  process.exit(1);
}
