import type {
  Campaign,
  CampaignEnvelope,
  Deck,
  DeckEnvelope,
  SyncEntityType,
} from "@earthborne-build/shared";
import { randomId } from "@/utils/crypto";
import i18n from "@/utils/i18n";
import type { StoreState } from "../slices";
import { fingerprintOf, type SyncEnvelope } from "./sync-entities";

// What the engine knows about the remote side of a conflict. Push conflicts
// carry `date_update` explicitly (server metadata); pull-time conflicts read
// it out of the raw envelope instead.
export type RemoteConflictSnapshot = {
  deleted: boolean;
  date_update?: string | null;
  data?: unknown;
};

export type ConflictVerdict =
  | { outcome: "adopt" } // canonical bytes equal — take the remote revision as a no-op
  | { outcome: "remote_wins"; divergent: boolean }
  | { outcome: "local_wins" };

export type ConflictedCopy =
  | { type: "deck"; deck: Deck }
  | { type: "campaign"; campaign: Campaign };

/**
 * Decide a sync conflict. One rule set for both provider branches (CAS push
 * rejections and non-CAS pull-time collisions):
 *
 * - Content equality always wins over timestamps (crash-window rule): equal
 *   canonical bytes adopt the remote revision, never a conflicted copy.
 * - Otherwise LWW by `date_update`; remote wins ties and unknowns so every
 *   device converges on the same replica.
 * - `divergent` marks losing local content worth preserving as a conflicted
 *   copy (decks/campaigns only — folders are cheap to recreate).
 */
export function resolveConflict(
  type: SyncEntityType,
  local: SyncEnvelope | undefined,
  remote: RemoteConflictSnapshot,
): ConflictVerdict {
  if (!local) {
    // Local side is a pending delete. Agreeing tombstones are a no-op; a
    // remote update beats a local delete (conservative: data survives).
    return remote.deleted
      ? { outcome: "adopt" }
      : { outcome: "remote_wins", divergent: false };
  }

  if (remote.deleted) {
    // No content to compare against a tombstone; LWW decides. Conflicting
    // local content changed since the last sync by definition, so a losing
    // deck/campaign is preserved as a copy.
    if (isLocalNewer(type, local, remote)) return { outcome: "local_wins" };
    return { outcome: "remote_wins", divergent: type !== "folder" };
  }

  if (fingerprintOf(type, local) === fingerprintOf(type, remote.data)) {
    return { outcome: "adopt" };
  }

  if (isLocalNewer(type, local, remote)) return { outcome: "local_wins" };
  return { outcome: "remote_wins", divergent: type !== "folder" };
}

/**
 * Clone the losing local version of a conflict so no divergent content is
 * silently destroyed. Decks restart with an empty history and, by virtue of
 * the fresh id, no share marker. Campaigns keep `deck_ids` as-is — both
 * campaigns pointing at the same decks is acceptable transiently until the
 * user cleans up. Folders never produce copies.
 */
export function buildConflictedCopy(
  type: SyncEntityType,
  local: SyncEnvelope,
): ConflictedCopy | null {
  if (type === "folder") return null;

  if (type === "deck") {
    const { deck } = local as DeckEnvelope;
    return {
      type: "deck",
      deck: { ...deck, id: randomId(), name: conflictedName(deck.name) },
    };
  }

  const { campaign } = local as CampaignEnvelope;
  return {
    type: "campaign",
    campaign: {
      ...campaign,
      id: randomId(),
      name: conflictedName(campaign.name),
    },
  };
}

/** Fold conflicted copies into a `data` patch about to be set on the store. */
export function withConflictedCopies(
  patch: Pick<StoreState, "data">,
  copies: ConflictedCopy[],
): Pick<StoreState, "data"> {
  if (copies.length === 0) return patch;

  const decks = { ...patch.data.decks };
  const history = { ...patch.data.history };
  const campaigns = { ...patch.data.campaigns };

  for (const copy of copies) {
    if (copy.type === "deck") {
      decks[String(copy.deck.id)] = copy.deck;
      history[copy.deck.id] = [];
    } else {
      campaigns[String(copy.campaign.id)] = copy.campaign;
    }
  }

  return { data: { ...patch.data, decks, history, campaigns } };
}

/**
 * `date_update` of an envelope, tolerant of raw (unparsed) remote payloads.
 * Folders carry no timestamps and return null.
 */
export function envelopeDateUpdate(
  type: SyncEntityType,
  envelope: unknown,
): string | null {
  if (envelope == null || typeof envelope !== "object") return null;
  const outer = envelope as Record<string, unknown>;
  const inner =
    type === "deck"
      ? outer.deck
      : type === "campaign"
        ? outer.campaign
        : undefined;
  if (inner == null || typeof inner !== "object") return null;
  const date = (inner as Record<string, unknown>).date_update;
  return typeof date === "string" ? date : null;
}

// --- private ---------------------------------------------------------------

function isLocalNewer(
  type: SyncEntityType,
  local: SyncEnvelope,
  remote: RemoteConflictSnapshot,
): boolean {
  const localDate = envelopeDateUpdate(type, local);
  const remoteDate =
    remote.date_update ?? envelopeDateUpdate(type, remote.data);
  if (!localDate || !remoteDate) return false;
  // ISO-8601 strings order lexicographically.
  return localDate > remoteDate;
}

// The suffix is stored into the copied entity's data, so it is resolved at
// creation time in the user's current language.
function conflictedName(name: string): string {
  return i18n.t("sync.conflicted_copy", { name });
}
