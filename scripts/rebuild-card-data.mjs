// Rebuilds missing rangers-card-data content from a live earthborne.build
// instance. The public rangers-card-data repo only carries the ranger/player
// cards; the fork that held the full campaign content (path, location,
// weather, mission, challenge, rules, aspiration cards, the mop/miv packs,
// categories.json) is gone. This script recovers that content from the live
// API by reversing the backend's `transformCard` field mapping.
//
// The merge is idempotent, and live data wins: for every field the API
// exposes, existing entries are overwritten with the live value (the public
// repo's lineage has drifted from what production ingested — text markup,
// approach icons, set numbering). Raw-only fields the API cannot express
// (`position`, image sources/rects, unknown keys) are preserved from the
// existing entry. Use git on the card-data checkout to review the drift.
//
// Not recoverable from the API: card `position` (approximated from the
// numeric card code), image crop rects and real image source paths (alt/back
// image presence is preserved via placeholder `imagesrc` values), and subset
// membership.
//
// Usage:
//   CARD_DATA_DIR=/path/to/rangers-card-data node scripts/rebuild-card-data.mjs
//   LIVE_URL=https://earthborne.build (default)
//
// Then re-ingest and verify:
//   CARD_DATA_DIR=... npm run ingest:cards -w backend
//   npm run verify:cards -w backend

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const CARD_DATA_DIR = process.env.CARD_DATA_DIR;
if (!CARD_DATA_DIR) {
  console.error("CARD_DATA_DIR env var is required");
  process.exit(1);
}
const LIVE_URL = process.env.LIVE_URL ?? "https://earthborne.build";

// Canonical category order; anything else observed in live data is appended.
const CATEGORY_ORDER = [
  "ranger",
  "path",
  "location",
  "weather",
  "mission",
  "challenge",
  "rules",
  "aspiration",
];

// Raw keys whose value is fully determined by the live API response. Absence
// from the reconstructed card means the live value is null, so old values for
// these keys must not be carried over.
const API_EXPRESSED_KEYS = new Set([
  "quantity",
  "deck_limit",
  "category_id",
  "set_id",
  "set_position",
  "aspect_id",
  "level",
  "cost",
  "equip",
  "presence",
  "harm",
  "progress",
  "approach_conflict",
  "approach_reason",
  "approach_exploration",
  "approach_connection",
  "approach_icons",
  "awareness",
  "fitness",
  "focus",
  "spirit",
  "token_id",
  "token_count",
  "area_id",
  "guide_entry",
  "back_card_id",
  "traits",
  "text",
  "flavor",
  "illustrator",
  "alt_illustrator",
  "alt_imagesrc",
  "back_imagesrc",
  "sun_challenge",
  "mountain_challenge",
  "crest_challenge",
  "path_deck_assembly",
  "arrival_setup",
]);

const live = {
  cards: (await fetchJson("/v2/public/cards")).data,
  packs: (await fetchJson("/v2/public/packs")).data,
  sets: (await fetchJson("/v2/public/sets")).data,
};
console.info(
  `live data: ${live.cards.length} cards, ${live.packs.length} packs, ${live.sets.length} sets`,
);

rebuildCategories();
rebuildTypes();
rebuildSetTypes();
rebuildAreas();
const tokenIdByName = rebuildTokens();
rebuildPacks();
rebuildSets();
rebuildSubsets();
rebuildPackCards();

function rebuildCategories() {
  const existing = readJsonIfExists("categories.json") ?? [];
  const byId = new Map(existing.map((c) => [c.id, c]));

  const observed = new Set(
    live.cards.map((c) => c.category_id).filter(Boolean),
  );
  const ordered = [
    ...CATEGORY_ORDER.filter((id) => observed.has(id)),
    ...[...observed].filter((id) => !CATEGORY_ORDER.includes(id)).sort(),
  ];

  let added = 0;
  for (const id of ordered) {
    if (!byId.has(id)) {
      byId.set(id, { id, name: titleCase(id) });
      added++;
    }
  }

  writeJson(
    "categories.json",
    ordered.map((id) => byId.get(id)),
  );
  console.info(`categories.json: ${byId.size} entries (${added} added)`);
}

function rebuildTypes() {
  addMissingLookupRows(
    "types.json",
    new Set(live.cards.map((c) => c.type_code)),
  );
}

function rebuildSetTypes() {
  addMissingLookupRows(
    "set_types.json",
    new Set(live.sets.map((s) => s.type_id).filter(Boolean)),
  );
}

function rebuildAreas() {
  addMissingLookupRows(
    "areas.json",
    new Set(live.cards.map((c) => c.area).filter(Boolean)),
  );
}

// Tokens are exposed on cards by display name only; ids are reconstructed as
// the lowercased name, which matches the existing tokens.json convention.
function rebuildTokens() {
  const tokens = readJsonIfExists("tokens.json") ?? [];
  const idByName = new Map(tokens.map((t) => [t.name.toLowerCase(), t.id]));

  let added = 0;
  for (const card of live.cards) {
    if (!card.token_name) continue;
    const key = card.token_name.toLowerCase();
    if (idByName.has(key)) continue;

    const token = { id: key, name: card.token_name };
    // The API exposes only the second segment of the raw `plurals` string.
    if (card.token_plural) {
      token.plurals = `${card.token_name},${card.token_plural}`;
    }
    tokens.push(token);
    idByName.set(key, token.id);
    added++;
  }

  if (added > 0) writeJson("tokens.json", tokens);
  console.info(`tokens.json: ${tokens.length} entries (${added} added)`);
  return idByName;
}

function rebuildPacks() {
  const packs = readJsonIfExists("packs.json") ?? [];
  const covered = new Set(packs.map((p) => remapPackId(p.id)));

  let added = 0;
  for (const p of live.packs) {
    if (covered.has(p.id)) continue;
    const pack = { id: p.id, name: p.name, position: p.position };
    if (p.short_name) pack.short_name = p.short_name;
    packs.push(pack);
    added++;
  }

  packs.sort((a, b) => a.position - b.position);
  if (added > 0) writeJson("packs.json", packs);
  console.info(`packs.json: ${packs.length} entries (${added} added)`);
}

function rebuildSets() {
  const sets = readJsonIfExists("sets.json") ?? [];
  const byId = new Map(sets.map((s) => [s.id, s]));

  let added = 0;
  for (const s of live.sets) {
    const existing = byId.get(s.id);
    if (existing) {
      existing.name = s.name;
      if (s.type_id != null) existing.type_id = s.type_id;
      else delete existing.type_id;
      if (s.size != null) existing.size = s.size;
      else delete existing.size;
      continue;
    }
    const set = { id: s.id, name: s.name };
    if (s.type_id != null) set.type_id = s.type_id;
    if (s.size != null) set.size = s.size;
    sets.push(set);
    added++;
  }

  writeJson("sets.json", sets);
  console.info(`sets.json: ${sets.length} entries (${added} added)`);
}

// The per-card set_size the API exposes is `subset size ?? set size`. Where a
// (set, pack) group of live cards uniformly reports a size that differs from
// the set's own size, a card_subset row must have produced it.
function rebuildSubsets() {
  const subsets = readJsonIfExists("subsets.json") ?? [];
  const byKey = new Map(subsets.map((s) => [`${s.pack_id}/${s.set_id}`, s]));
  const setById = new Map(live.sets.map((s) => [s.id, s]));

  const groups = new Map();
  for (const card of live.cards) {
    if (!card.set_code) continue;
    const key = `${rawPackDir(card.pack_code)}/${card.set_code}`;
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(card.set_size ?? null);
  }

  let added = 0;
  let updated = 0;
  for (const [key, sizes] of groups) {
    const [packId, setId] = key.split("/");
    if (sizes.size > 1) {
      console.warn(`subsets: mixed set_size values for ${key}, skipping`);
      continue;
    }
    const [size] = sizes;
    const setSize = setById.get(setId)?.size ?? null;
    const existing = byKey.get(key);

    if (size === setSize) {
      // No subset needed; a stale one would override the set size.
      if (existing && existing.size !== size) {
        subsets.splice(subsets.indexOf(existing), 1);
        byKey.delete(key);
        updated++;
      }
      continue;
    }
    if (size == null) continue;

    if (existing) {
      if (existing.size !== size) {
        existing.size = size;
        updated++;
      }
    } else {
      const subset = {
        id: `${packId}_${setId}`,
        name: setById.get(setId)?.name ?? titleCase(setId),
        size,
        set_id: setId,
        pack_id: packId,
      };
      subsets.push(subset);
      byKey.set(key, subset);
      added++;
    }
  }

  writeJson("subsets.json", subsets);
  console.info(
    `subsets.json: ${subsets.length} entries (${added} added, ${updated} updated)`,
  );
}

function rebuildPackCards() {
  const byDir = new Map();
  for (const card of live.cards) {
    const dir = rawPackDir(card.pack_code);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(card);
  }

  for (const [dir, cards] of byDir) {
    const file = path.join("packs", dir, `${dir}.json`);
    mkdirSync(cardDataPath("packs", dir), { recursive: true });

    const existing = readJsonIfExists(file) ?? [];
    const byId = new Map(existing.map((c) => [c.id, c]));

    let added = 0;
    let merged = 0;
    for (const card of cards) {
      const old = byId.get(card.code);
      const raw = reconstructRawCard(card, old);
      if (!old) added++;
      else if (JSON.stringify(old) !== JSON.stringify(raw)) merged++;
      byId.set(card.code, raw);
    }

    const result = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
    writeJson(file, result);
    console.info(
      `${file}: ${result.length} cards (${added} reconstructed, ${merged} updated from live)`,
    );
  }
}

// Reverse of the backend's transformCard mapping (backend/src/db/queries/card.ts).
// Live values win for every field the API exposes; fields it cannot express
// are carried over from the existing raw entry when one is given.
function reconstructRawCard(card, old) {
  const raw = {
    id: card.code,
    // Real positions are not exposed by the API; the numeric card code is the
    // best available approximation (holds for most upstream packs).
    position: old?.position ?? Number.parseInt(card.code.slice(2), 10),
  };

  setIfPresent(raw, "quantity", card.quantity);
  setIfPresent(raw, "deck_limit", card.deck_limit);
  setIfPresent(raw, "category_id", card.category_id);
  setIfPresent(raw, "set_id", card.set_code);
  setIfPresent(raw, "set_position", card.set_position);
  setIfPresent(raw, "aspect_id", card.aspect_requirement_type);
  setIfPresent(raw, "level", card.aspect_requirement_value);
  setIfPresent(raw, "cost", card.energy_cost);
  raw.name = card.name;
  raw.type_id = card.type_code;
  setIfPresent(raw, "equip", card.equip_value);
  setIfPresent(raw, "presence", card.presence);
  setIfPresent(raw, "harm", card.harm_threshold);
  setIfPresent(raw, "progress", card.progress_threshold);
  setIfPresent(raw, "approach_conflict", card.approach_conflict);
  setIfPresent(raw, "approach_reason", card.approach_reason);
  setIfPresent(raw, "approach_exploration", card.approach_exploration);
  setIfPresent(raw, "approach_connection", card.approach_connection);
  setIfPresent(raw, "approach_icons", card.approach_icons);
  setIfPresent(raw, "awareness", card.aspect_awareness);
  setIfPresent(raw, "fitness", card.aspect_fitness);
  setIfPresent(raw, "focus", card.aspect_focus);
  setIfPresent(raw, "spirit", card.aspect_spirit);
  if (card.token_name) {
    raw.token_id = tokenIdByName.get(card.token_name.toLowerCase());
  }
  setIfPresent(raw, "token_count", card.token_count);
  setIfPresent(raw, "area_id", card.area);
  setIfPresent(raw, "guide_entry", card.campaign_guide_entry);
  setIfPresent(raw, "back_card_id", card.back_card_code);
  setIfPresent(raw, "traits", card.traits);
  setIfPresent(raw, "text", card.text);
  setIfPresent(raw, "flavor", card.flavor);
  setIfPresent(raw, "illustrator", card.illustrator);
  setIfPresent(raw, "alt_illustrator", card.alt_illustrator);
  // The real image source paths/rects are unrecoverable; a placeholder keeps
  // the has-alt/has-back flags intact through ingest.
  if (card.alt_image_url) {
    raw.alt_imagesrc = old?.alt_imagesrc ?? `${card.code}a.jpg`;
  }
  if (card.back_image_url) {
    raw.back_imagesrc = old?.back_imagesrc ?? `${card.code}b.jpg`;
  }
  setIfPresent(raw, "sun_challenge", card.challenge_sun);
  setIfPresent(raw, "mountain_challenge", card.challenge_mountain);
  setIfPresent(raw, "crest_challenge", card.challenge_crest);
  setIfPresent(raw, "path_deck_assembly", card.path_deck_assembly);
  setIfPresent(raw, "arrival_setup", card.arrival_setup);

  // Raw-only keys the API does not expose (image rects, source paths, any
  // upstream additions) ride along from the existing entry.
  if (old) {
    for (const key of Object.keys(old)) {
      if (!(key in raw) && !API_EXPRESSED_KEYS.has(key)) raw[key] = old[key];
    }
  }

  return raw;
}

function addMissingLookupRows(filename, observedIds) {
  const rows = readJsonIfExists(filename) ?? [];
  const known = new Set(rows.map((r) => r.id));

  let added = 0;
  for (const id of [...observedIds].sort()) {
    if (known.has(id)) continue;
    rows.push({ id, name: titleCase(id) });
    added++;
  }

  if (added > 0) writeJson(filename, rows);
  console.info(`${filename}: ${rows.length} entries (${added} added)`);
}

function setIfPresent(target, key, value) {
  if (value != null) target[key] = value;
}

function titleCase(id) {
  return id
    .split("_")
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

// Mirrors the ingest script's PACK_ID_REMAP.
function remapPackId(id) {
  return id === "core" ? "ebr" : id;
}

// The live "ebr" pack maps back to the upstream "core" directory when that is
// what the checkout has.
function rawPackDir(livePackId) {
  if (livePackId === "ebr" && existsSync(cardDataPath("packs", "core"))) {
    return "core";
  }
  return livePackId;
}

async function fetchJson(apiPath) {
  const res = await fetch(`${LIVE_URL}${apiPath}`);
  if (!res.ok) {
    throw new Error(`GET ${apiPath} failed: ${res.status}`);
  }
  return res.json();
}

function cardDataPath(...segments) {
  return path.join(CARD_DATA_DIR, ...segments);
}

function readJsonIfExists(file) {
  const abs = cardDataPath(file);
  if (!existsSync(abs)) return undefined;
  return JSON.parse(readFileSync(abs, "utf8"));
}

function writeJson(file, data) {
  writeFileSync(cardDataPath(file), `${JSON.stringify(data, null, 2)}\n`);
}
