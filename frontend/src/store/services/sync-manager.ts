import type {
  CampaignEnvelope,
  Deck,
  DeckEnvelope,
  SyncEntityType,
} from "@earthborne-build/shared";
import type { StoreApi } from "zustand";
import { useStore } from "@/store";
import { isPristineStarterDeck, starterRoleKey } from "../lib/predefined-decks";
import {
  buildConflictedCopy,
  type ConflictedCopy,
  envelopeDateUpdate,
  resolveConflict,
  withConflictedCopies,
} from "../lib/sync-conflicts";
import {
  applyRemoteChanges,
  collectSyncEntities,
  computeDirty,
  fingerprintOf,
  type SyncEntityKey,
  type SyncEnvelope,
} from "../lib/sync-entities";
import { screenByVersion } from "../lib/sync-version";
import { dehydrate, onAppWrite } from "../persist";
import { VERSION } from "../persist/storage";
import type { StoreState } from "../slices";
import type { SyncedFingerprint, SyncState } from "../slices/sync.types";
import { createSyncProvider } from "./sync-providers";
import type {
  SyncChange,
  SyncProvider,
  SyncPushEntity,
  SyncPushResult,
} from "./sync-providers/types";

const LEADER_LOCK = "eb-sync-leader";

export type RestoreDirection = "push" | "pull" | "local-only";

export type SyncManagerDeps = {
  getStore(): StoreApi<StoreState>;
  persist(state: StoreState): Promise<void>;
  createProvider(sync: SyncState): SyncProvider;
  // Seam over the Web Locks API: calls `onAcquired` once this tab becomes the
  // sync leader; the returned function releases the claim. Environments
  // without `navigator.locks` (tests, old browsers) grant immediately.
  acquireLeadership(onAcquired: () => void): () => void;
  isOnline(): boolean;
  debounceMs: number;
  intervalMs: number;
  backoffBaseMs: number;
  backoffCapMs: number;
};

// `null` clears the entry (successful delete / adopted tombstone).
type SyncedUpdates = Record<string, SyncedFingerprint | null>;

/**
 * Drives the pull → apply → diff → push sync loop against the configured
 * provider. A module-level singleton (`syncManager`) with the same lifecycle
 * as `TabSync`: started from `init()` in `main.tsx`, one instance per tab.
 *
 * Multi-tab: a Web Lock elects a single leader; only the leader runs
 * automatic cycles (followers stay consistent through tab-sync broadcasts and
 * inherit the lock when the leader closes). An explicit `runCycle()` call
 * (UI "sync now") executes regardless of leadership — CAS makes a rare
 * cross-tab race safe.
 *
 * Public API (phase-3 UI):
 * - `runCycle()` — "sync now"; single-flight, re-runs once if triggers fire
 *   mid-cycle.
 * - `firstSyncMerge()` — union merge after connect (called by the sync slice).
 * - `forcePushLocal()` / `forcePullRemote()` — forced-direction recovery;
 *   these throw on failure (unlike automatic cycles, which record `status`).
 * - `pauseForRestore()` / `resumeAfterRestore(direction)` / `isLatched()` —
 *   the backup-restore latch. `restore()` latches automatically; the restore
 *   dialog must resolve it with a direction: `"push"` (restored data wins),
 *   `"pull"` (remote replica wins), or `"local-only"` (keep restored data
 *   local and disable sync entirely, credentials included). While latched, no
 *   automatic cycle runs.
 */
export class SyncManager {
  private deps: SyncManagerDeps;
  private started = false;
  private leader = false;
  private latched = false;
  private queue: Promise<unknown> = Promise.resolve();
  private cycleInFlight?: Promise<void>;
  private rerunNeeded = false;
  private scheduleTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private backoffMs = 0;
  private releaseLeadership?: () => void;

  constructor(deps: SyncManagerDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    onAppWrite(() => this.onAppWrite());
    this.releaseLeadership = this.deps.acquireLeadership(() =>
      this.onLeadership(),
    );
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.leader = false;
    onAppWrite(undefined);
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.scheduleTimer = undefined;
    this.intervalTimer = undefined;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.onOnline);
    }
    this.releaseLeadership?.();
    this.releaseLeadership = undefined;
  }

  runCycle(): Promise<void> {
    if (this.cycleInFlight) {
      this.rerunNeeded = true;
      return this.cycleInFlight;
    }
    const cycle = this.exclusive(() => this.doCycle()).finally(() => {
      this.cycleInFlight = undefined;
      if (this.rerunNeeded) {
        this.rerunNeeded = false;
        this.schedule(this.deps.debounceMs);
      }
    });
    this.cycleInFlight = cycle;
    return cycle;
  }

  // --- restore latch (Task 2.7) ---------------------------------------------
  // A restored backup carries *older* `date_update`s than the remote replica;
  // a normal LWW cycle would quietly revert it. `restore()` latches the loop
  // until the user confirms a direction.

  isLatched(): boolean {
    return this.latched;
  }

  pauseForRestore(): void {
    this.latched = true;
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
  }

  async resumeAfterRestore(direction: RestoreDirection): Promise<void> {
    this.latched = false;
    if (direction === "push") return this.forcePushLocal();
    if (direction === "pull") return this.forcePullRemote();
    // "local-only": keep the restored data local. Disabling sync (keeping the
    // remote replica) is the only way a later automatic cycle cannot revert
    // the restore.
    await this.deps.getStore().getState().disableSync({ deleteRemote: false });
  }

  // --- first-sync merge (Task 2.6) -------------------------------------------

  /**
   * Union merge for a fresh connect: pull everything, union by entity id with
   * LWW on collisions (conflicted copy only on real divergence), record every
   * server-side entity in `synced`, then run a normal cycle so local-only and
   * local-wins entities push. Handles both "fresh device joins account with
   * data" and "empty account, upload my collection".
   */
  async firstSyncMerge(): Promise<void> {
    await this.exclusive(async () => {
      const store = this.deps.getStore();
      const state = store.getState();
      const provider = this.deps.createProvider(state.sync);

      // Connecting is an explicit direction choice; clear any restore latch.
      this.latched = false;

      const { changes: pulled, cursor } = await provider.pull(null);
      const { applicable: changes, blockedKeys } = screenByVersion(pulled);
      this.patchSync(store, { blockedByVersion: blockedKeys.size > 0 });

      const local = collectSyncEntities(state);
      // Drop pristine seeded starter decks the account already covers (under a
      // different id), so two fresh devices converge on one set of starters
      // rather than the union of both seedings (Task 4.2).
      const redundantStarters = redundantStarterIds(local, changes);

      const toApply: SyncChange[] = [];
      const byKey = new Map<SyncEntityKey, SyncChange>();
      const syncedUpdates: SyncedUpdates = {};
      const copyCandidates = new Map<SyncEntityKey, SyncEnvelope>();

      for (const change of changes) {
        const key: SyncEntityKey = `${change.type}:${change.id}`;
        byKey.set(key, change);
        const localEnvelope = local.get(key);

        if (change.deleted) {
          // Union semantics: a remote tombstone never deletes pre-existing
          // local data on first sync. A non-content fingerprint leaves the
          // entity dirty so the follow-up cycle re-pushes it over the
          // tombstone (base = the tombstone's revision).
          if (localEnvelope) {
            syncedUpdates[key] = {
              revision: change.revision,
              fingerprint: `deleted:${change.revision}`,
            };
          }
          continue;
        }

        if (!localEnvelope) {
          toApply.push(change);
          continue;
        }

        if (change.type === "deck" && state.deckEdits[change.id] != null) {
          // Deferred by applyRemoteChanges; resolved by a later cycle's
          // conflict path once the edits close.
          toApply.push(change);
          continue;
        }

        const verdict = resolveConflict(change.type, localEnvelope, {
          deleted: false,
          data: change.data,
        });

        if (verdict.outcome === "adopt") {
          syncedUpdates[key] = {
            revision: change.revision,
            fingerprint: fingerprintOf(change.type, change.data),
          };
        } else if (verdict.outcome === "remote_wins") {
          toApply.push(change);
          // A pristine seeded starter losing to the account's copy is not
          // user content worth preserving as a conflicted copy.
          if (verdict.divergent && !isPristineStarterEnvelope(localEnvelope)) {
            copyCandidates.set(key, localEnvelope);
          }
        } else {
          // Local wins: keep local content; the remote fingerprint keeps the
          // entity dirty so the follow-up cycle pushes it with the remote
          // revision as base.
          syncedUpdates[key] = {
            revision: change.revision,
            fingerprint: fingerprintOf(change.type, change.data),
          };
        }
      }

      this.applyWithCopies(
        store,
        toApply,
        byKey,
        copyCandidates,
        syncedUpdates,
      );
      // Hold the cursor while entities are blocked so they are re-pulled once
      // the app updates rather than skipped past.
      this.mergeSynced(
        store,
        syncedUpdates,
        blockedKeys.size > 0 ? undefined : cursor,
      );
      if (redundantStarters.size > 0) {
        dropDecks(store, redundantStarters);
      }
      await this.deps.persist(store.getState());
    });

    // Push every local-only / local-wins entity.
    await this.runCycle();
  }

  // --- forced-direction sync (Task 2.7) --------------------------------------

  /** "Local wins": push all local entities, tombstone remote-only ones. */
  async forcePushLocal(): Promise<void> {
    await this.exclusive(async () => {
      const store = this.deps.getStore();
      const state = store.getState();
      if (!state.sync.enabled) return;

      this.latched = false;
      this.patchSync(store, { status: "syncing" });

      try {
        const provider = this.deps.createProvider(state.sync);
        // Full snapshot for current revisions only — nothing is applied, so
        // the pushes below stay race-safe on CAS providers.
        const { changes, cursor } = await provider.pull(null);
        const remote = new Map<SyncEntityKey, SyncChange>();
        for (const change of changes) {
          remote.set(`${change.type}:${change.id}`, change);
        }

        const entities = collectSyncEntities(store.getState());
        const syncedUpdates: SyncedUpdates = {};
        const pushEntities: SyncPushEntity[] = [];
        let blocked = false;

        for (const [key, envelope] of entities) {
          const [type, id] = splitKey(key);
          const current = remote.get(key);
          const fingerprint = fingerprintOf(type, envelope);

          // Never overwrite a newer-schema server copy with older-schema local
          // data — the local app cannot represent it. Leave it untouched.
          if (current && !current.deleted && current.schema_version > VERSION) {
            blocked = true;
            continue;
          }

          // Content-equal entities are no-ops: adopt the remote revision.
          if (
            current &&
            !current.deleted &&
            fingerprintOf(type, current.data) === fingerprint
          ) {
            syncedUpdates[key] = { revision: current.revision, fingerprint };
            continue;
          }

          pushEntities.push({
            type,
            id,
            base_revision: current?.revision ?? null,
            deleted: false,
            schema_version: VERSION,
            date_update: envelopeDateUpdate(type, envelope) ?? undefined,
            data: envelope,
          });
        }

        // Remote-only entities are tombstoned: after a forced push the remote
        // replica mirrors local exactly.
        for (const [key, current] of remote) {
          if (entities.has(key) || current.deleted) continue;
          // A newer-schema server-only entity must not be tombstoned blind.
          if (current.schema_version > VERSION) {
            blocked = true;
            continue;
          }
          const [type, id] = splitKey(key);
          pushEntities.push({
            type,
            id,
            base_revision: current.revision,
            deleted: true,
            schema_version: VERSION,
          });
        }

        const results =
          pushEntities.length > 0 ? await provider.push(pushEntities) : [];

        const retries: SyncPushEntity[] = [];
        for (const result of results) {
          const key: SyncEntityKey = `${result.type}:${result.id}`;
          const envelope = entities.get(key);
          if (result.status === "ok") {
            if (envelope) {
              syncedUpdates[key] = {
                revision: result.revision,
                fingerprint: fingerprintOf(result.type, envelope),
              };
            }
            continue;
          }
          // e.g. "too_large": rejected outright, no revision to retry against.
          if (result.status !== "conflict") continue;
          // A writer raced the snapshot; local still wins — retry once on the
          // conflict's current revision.
          retries.push({
            type: result.type,
            id: result.id,
            base_revision: result.revision,
            deleted: envelope == null,
            schema_version: VERSION,
            date_update: envelope
              ? (envelopeDateUpdate(result.type, envelope) ?? undefined)
              : undefined,
            data: envelope,
          });
        }

        if (retries.length > 0) {
          for (const result of await provider.push(retries)) {
            if (result.status !== "ok") continue;
            const key: SyncEntityKey = `${result.type}:${result.id}`;
            const envelope = entities.get(key);
            if (envelope) {
              syncedUpdates[key] = {
                revision: result.revision,
                fingerprint: fingerprintOf(result.type, envelope),
              };
            }
          }
        }

        // Forced push re-baselines every entity: replace `synced` wholesale.
        store.setState((prev) => ({
          sync: { ...prev.sync, synced: {}, cursor },
        }));
        this.mergeSynced(store, syncedUpdates);
        this.finishOk(store);
        this.patchSync(store, { blockedByVersion: blocked });
        await this.deps.persist(store.getState());
      } catch (err) {
        this.handleCycleError(store, err);
        throw err;
      }
    });
  }

  /**
   * "Remote wins": apply the full remote set (LWW disabled), delete local
   * entities absent remotely. Decks with open `deckEdits` still defer.
   */
  async forcePullRemote(): Promise<void> {
    await this.exclusive(async () => {
      const store = this.deps.getStore();
      const state = store.getState();
      if (!state.sync.enabled) return;

      this.latched = false;
      this.patchSync(store, { status: "syncing" });

      try {
        const provider = this.deps.createProvider(state.sync);
        const { changes: pulled, cursor } = await provider.pull(null);

        // Blocked newer-schema entities are excluded from `applicable`, so a
        // forced pull cannot regress local state to a shape it cannot render.
        const { applicable: changes, blockedKeys } = screenByVersion(pulled);

        const stateApply = store.getState();
        const local = collectSyncEntities(stateApply);
        const byKey = new Map<SyncEntityKey, SyncChange>();
        const toApply: SyncChange[] = [];

        for (const change of changes) {
          const key: SyncEntityKey = `${change.type}:${change.id}`;
          byKey.set(key, change);
          if (change.deleted && !local.has(key)) continue;
          toApply.push(change);
        }

        // Local-only entities are deleted via synthetic tombstones, so decks
        // with open edits still defer through applyRemoteChanges.
        for (const key of local.keys()) {
          if (byKey.has(key)) continue;
          const [type, id] = splitKey(key);
          toApply.push({
            type,
            id,
            revision: "",
            deleted: true,
            schema_version: VERSION,
          });
        }

        const result = applyRemoteChanges(stateApply, toApply);
        store.setState(result.patch);

        const synced: Record<string, SyncedFingerprint> = {};
        for (const key of result.applied) {
          const change = byKey.get(key);
          // Synthetic tombstones (not in byKey) and remote tombstones leave
          // no `synced` entry.
          if (!change || change.deleted) continue;
          synced[key] = {
            revision: change.revision,
            fingerprint: fingerprintOf(change.type, change.data),
          };
        }

        // Hold the cursor (re-pull from scratch next time) while blocked, so
        // the newer entities are reconsidered once the app updates.
        const nextCursor = blockedKeys.size > 0 ? null : cursor;
        store.setState((prev) => ({
          sync: { ...prev.sync, synced, cursor: nextCursor },
        }));
        this.finishOk(store);
        this.patchSync(store, { blockedByVersion: blockedKeys.size > 0 });
        await this.deps.persist(store.getState());
      } catch (err) {
        this.handleCycleError(store, err);
        throw err;
      }
    });
  }

  // --- cycle internals --------------------------------------------------------

  private async doCycle(): Promise<void> {
    const store = this.deps.getStore();
    if (!store.getState().sync.enabled || this.latched) return;

    this.patchSync(store, { status: "syncing" });

    try {
      const provider = this.deps.createProvider(store.getState().sync);
      const mutated = await this.pullApplyPush(store, provider);
      this.finishOk(store);
      // Loop guard: a cycle that pulled nothing and pushed nothing skips the
      // trailing dehydrate entirely, so the post-write notifier never fires
      // and no follow-up cycle is scheduled.
      if (mutated) await this.deps.persist(store.getState());
    } catch (err) {
      this.handleCycleError(store, err);
    }
  }

  private async pullApplyPush(
    store: StoreApi<StoreState>,
    provider: SyncProvider,
  ): Promise<boolean> {
    let mutated = false;

    // 1. pull
    const state0 = store.getState();
    const { changes: pulled, cursor } = await provider.pull(state0.sync.cursor);

    // Newer-schema entities are blocked (never applied, never pushed over);
    // older ones are migrated up before they touch local state.
    const { applicable: changes, blockedKeys } = screenByVersion(pulled);
    this.patchSync(store, { blockedByVersion: blockedKeys.size > 0 });

    // 2. apply, screening pulled changes against local dirtiness first
    const screen = screenPulledChanges(store.getState(), provider, changes);
    const { applied, deferred } = this.applyWithCopies(
      store,
      screen.toApply,
      screen.byKey,
      screen.copyCandidates,
      screen.syncedUpdates,
    );
    if (applied > 0) mutated = true;

    // Deferred changes (open edits, unparseable payloads) and blocked
    // newer-schema entities must be re-pulled, so the cursor cannot advance
    // past them.
    const holdCursor = deferred > 0 || blockedKeys.size > 0;
    const cursorChanged = !holdCursor && cursor !== state0.sync.cursor;

    // Ordering: `synced` advances *before* the dirty diff below, or applied
    // remote changes would immediately re-push as "dirty".
    if (Object.keys(screen.syncedUpdates).length > 0 || cursorChanged) {
      this.mergeSynced(
        store,
        screen.syncedUpdates,
        cursorChanged ? cursor : undefined,
      );
      mutated = true;
    }

    // 3. diff
    const stateDiff = store.getState();
    const entities = collectSyncEntities(stateDiff);
    const dirty = computeDirty(entities, stateDiff.sync.synced);
    // A blocked entity's local copy is on an older schema; pushing it would
    // LWW-overwrite the newer server copy. Hold it back until the app updates.
    const upserts = dirty.upserts.filter((key) => !blockedKeys.has(key));
    const deletes = dirty.deletes.filter((key) => !blockedKeys.has(key));

    // 4./5. push, record results, resolve conflicts
    if (upserts.length > 0 || deletes.length > 0) {
      const synced = stateDiff.sync.synced;
      const pushEntities: SyncPushEntity[] = [
        ...upserts.map((key) => {
          const envelope = entities.get(key) as SyncEnvelope;
          const [type, id] = splitKey(key);
          return {
            type,
            id,
            base_revision: synced[key]?.revision ?? null,
            deleted: false,
            schema_version: VERSION,
            date_update: envelopeDateUpdate(type, envelope) ?? undefined,
            data: envelope,
          };
        }),
        ...deletes.map((key) => {
          const [type, id] = splitKey(key);
          return {
            type,
            id,
            base_revision: synced[key]?.revision ?? null,
            deleted: true,
            schema_version: VERSION,
          };
        }),
      ];

      const results = await provider.push(pushEntities);
      await this.recordPushResults(store, provider, entities, results, true);
      mutated = true;
    }

    return mutated;
  }

  /**
   * Apply remote changes plus any conflicted copies of losing local versions,
   * recording `synced` entries only for keys actually applied (deferred keys
   * stay queued). Skips the store write entirely when everything deferred, so
   * a poison-pill payload cannot re-trigger the persistence loop.
   */
  private applyWithCopies(
    store: StoreApi<StoreState>,
    toApply: SyncChange[],
    byKey: Map<SyncEntityKey, SyncChange>,
    copyCandidates: Map<SyncEntityKey, SyncEnvelope>,
    syncedUpdates: SyncedUpdates,
  ): { applied: number; deferred: number } {
    if (toApply.length === 0) return { applied: 0, deferred: 0 };

    const state = store.getState();
    const result = applyRemoteChanges(state, toApply);

    const copies: ConflictedCopy[] = [];
    for (const key of result.applied) {
      const change = byKey.get(key);
      if (!change) continue;
      syncedUpdates[key] = change.deleted
        ? null
        : {
            revision: change.revision,
            fingerprint: fingerprintOf(change.type, change.data),
          };
      const divergentLocal = copyCandidates.get(key);
      if (divergentLocal) {
        const copy = buildConflictedCopy(change.type, divergentLocal);
        if (copy) copies.push(copy);
      }
    }

    if (result.applied.length > 0 || copies.length > 0) {
      store.setState(withConflictedCopies(result.patch, copies));
    }

    return { applied: result.applied.length, deferred: result.deferred.length };
  }

  private async recordPushResults(
    store: StoreApi<StoreState>,
    provider: SyncProvider,
    entities: Map<SyncEntityKey, SyncEnvelope>,
    results: SyncPushResult[],
    retryConflicts: boolean,
  ): Promise<void> {
    const syncedUpdates: SyncedUpdates = {};
    const conflicts: SyncPushResult[] = [];

    for (const result of results) {
      const key: SyncEntityKey = `${result.type}:${result.id}`;
      if (result.status === "conflict") {
        conflicts.push(result);
        continue;
      }
      // e.g. "too_large": rejected outright; stays dirty for a later cycle.
      if (result.status !== "ok") continue;
      const envelope = entities.get(key);
      syncedUpdates[key] = envelope
        ? {
            revision: result.revision,
            fingerprint: fingerprintOf(result.type, envelope),
          }
        : null; // successful delete
    }

    const retries: SyncPushEntity[] = [];

    if (conflicts.length > 0) {
      const applySecond: SyncChange[] = [];
      const byKey = new Map<SyncEntityKey, SyncChange>();
      const copyCandidates = new Map<SyncEntityKey, SyncEnvelope>();

      for (const result of conflicts) {
        const key: SyncEntityKey = `${result.type}:${result.id}`;
        const localEnvelope = entities.get(key);
        const verdict = resolveConflict(result.type, localEnvelope, {
          deleted: result.current_deleted ?? false,
          date_update: result.current_date_update,
          data: result.current,
        });

        if (verdict.outcome === "adopt") {
          syncedUpdates[key] = result.current_deleted
            ? null
            : {
                revision: result.revision,
                fingerprint: fingerprintOf(result.type, result.current),
              };
        } else if (verdict.outcome === "local_wins") {
          retries.push({
            type: result.type,
            id: result.id,
            base_revision: result.revision,
            deleted: localEnvelope == null,
            schema_version: VERSION,
            date_update: localEnvelope
              ? (envelopeDateUpdate(result.type, localEnvelope) ?? undefined)
              : undefined,
            data: localEnvelope,
          });
        } else {
          const change: SyncChange = {
            type: result.type,
            id: result.id,
            revision: result.revision,
            deleted: result.current_deleted ?? false,
            schema_version: result.current_schema_version ?? VERSION,
            data: result.current ?? undefined,
          };
          applySecond.push(change);
          byKey.set(key, change);
          if (verdict.divergent && localEnvelope) {
            copyCandidates.set(key, localEnvelope);
          }
        }
      }

      this.applyWithCopies(
        store,
        applySecond,
        byKey,
        copyCandidates,
        syncedUpdates,
      );
    }

    if (Object.keys(syncedUpdates).length > 0) {
      this.mergeSynced(store, syncedUpdates);
    }

    if (retries.length > 0 && retryConflicts) {
      // Re-push with the remote's current revision as base. A second
      // consecutive conflict stays dirty and retries next cycle.
      const retryResults = await provider.push(retries);
      await this.recordPushResults(
        store,
        provider,
        entities,
        retryResults,
        false,
      );
    }
  }

  // --- triggers & scheduling --------------------------------------------------

  private onLeadership(): void {
    if (!this.started) return;
    this.leader = true;
    this.intervalTimer = setInterval(
      () => this.schedule(0),
      this.deps.intervalMs,
    );
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibility);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.onOnline);
    }
    this.schedule(0);
  }

  private onVisibility = (): void => {
    if (document.visibilityState === "visible") this.schedule(0);
  };

  private onOnline = (): void => {
    // Short-circuit any backoff wait.
    this.backoffMs = 0;
    this.schedule(0);
  };

  private onAppWrite(): void {
    if (this.cycleInFlight) {
      // Either a user write racing the cycle or the cycle's own trailing
      // dehydrate; both coalesce into a single debounced re-run.
      this.rerunNeeded = true;
      return;
    }
    this.schedule(this.deps.debounceMs);
  }

  private schedule(delayMs: number): void {
    if (!this.started || !this.leader || this.latched) return;
    if (!this.deps.getStore().getState().sync.enabled) return;
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = undefined;
      void this.runCycle();
    }, delayMs);
  }

  // Serializes cycles and forced operations against each other.
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private finishOk(store: StoreApi<StoreState>): void {
    this.backoffMs = 0;
    this.patchSync(store, {
      status: "idle",
      lastSyncedAt: new Date().toISOString(),
      lastError: undefined,
    });
  }

  private handleCycleError(store: StoreApi<StoreState>, err: unknown): void {
    const offline = !this.deps.isOnline();
    this.backoffMs = Math.min(
      this.backoffMs > 0 ? this.backoffMs * 2 : this.deps.backoffBaseMs,
      this.deps.backoffCapMs,
    );
    this.patchSync(store, {
      status: offline ? "offline" : "error",
      lastError: err instanceof Error ? err.message : String(err),
    });
    this.schedule(this.backoffMs);
  }

  private patchSync(
    store: StoreApi<StoreState>,
    partial: Partial<SyncState>,
  ): void {
    store.setState((prev) => ({ sync: { ...prev.sync, ...partial } }));
  }

  private mergeSynced(
    store: StoreApi<StoreState>,
    updates: SyncedUpdates,
    cursor?: string,
  ): void {
    store.setState((prev) => {
      const synced = { ...prev.sync.synced };
      for (const [key, value] of Object.entries(updates)) {
        if (value) synced[key] = value;
        else delete synced[key];
      }
      return {
        sync: {
          ...prev.sync,
          synced,
          ...(cursor !== undefined ? { cursor } : {}),
        },
      };
    });
  }
}

export const syncManager = new SyncManager({
  getStore: () => useStore,
  persist: (state) => dehydrate(state, "app"),
  createProvider: (sync) => {
    if (!sync.provider || !sync.accountId || !sync.token) {
      throw new Error("sync provider is not configured");
    }
    return createSyncProvider(sync.provider, {
      accountId: sync.accountId,
      token: sync.token,
    });
  },
  acquireLeadership: acquireWebLockLeadership,
  isOnline: () =>
    typeof navigator === "undefined" || navigator.onLine !== false,
  debounceMs: 3_000,
  intervalMs: 60_000,
  backoffBaseMs: 5_000,
  backoffCapMs: 300_000,
});

// --- private ---------------------------------------------------------------

type PulledScreen = {
  toApply: SyncChange[];
  byKey: Map<SyncEntityKey, SyncChange>;
  syncedUpdates: SyncedUpdates;
  copyCandidates: Map<SyncEntityKey, SyncEnvelope>;
};

/**
 * Classify pulled changes before applying: echoes are consumed, changes for
 * clean entities pass through, and changes for locally-dirty entities branch
 * on the provider's capability — CAS providers defer the conflict to the push
 * (whose stale base is rejected and returns the remote's current copy);
 * non-CAS providers resolve it here, since their pushes cannot be rejected.
 */
function screenPulledChanges(
  state: StoreState,
  provider: SyncProvider,
  changes: SyncChange[],
): PulledScreen {
  const toApply: SyncChange[] = [];
  const byKey = new Map<SyncEntityKey, SyncChange>();
  const syncedUpdates: SyncedUpdates = {};
  const copyCandidates = new Map<SyncEntityKey, SyncEnvelope>();

  const local = collectSyncEntities(state);
  const synced = state.sync.synced;

  for (const change of changes) {
    const key: SyncEntityKey = `${change.type}:${change.id}`;
    byKey.set(key, change);
    const prev = synced[key];
    const localEnvelope = local.get(key);

    // Echo of a revision we already recorded (own push, or a re-pull while
    // the cursor is held): consume without touching state.
    if (prev?.revision === change.revision) continue;

    // Tombstone for something never present locally: nothing to do.
    if (change.deleted && !localEnvelope && !prev) continue;

    // Open local edits always defer, dirty or not — applyRemoteChanges
    // queues the change by not advancing `synced`.
    if (change.type === "deck" && state.deckEdits[change.id] != null) {
      toApply.push(change);
      continue;
    }

    const dirty = localEnvelope
      ? !prev || fingerprintOf(change.type, localEnvelope) !== prev.fingerprint
      : Boolean(prev); // present in `synced` but gone locally: pending delete

    if (!dirty) {
      toApply.push(change);
      continue;
    }

    // Content-equal pulled change for a dirty entity (crash window: pushed,
    // died before `synced` persisted): adopt the revision, never a copy.
    if (
      !change.deleted &&
      localEnvelope &&
      fingerprintOf(change.type, localEnvelope) ===
        fingerprintOf(change.type, change.data)
    ) {
      syncedUpdates[key] = {
        revision: change.revision,
        fingerprint: fingerprintOf(change.type, change.data),
      };
      continue;
    }

    if (provider.capabilities.compareAndSet) {
      // Applying now would clobber the local version before the push gets a
      // chance to report the conflict. Skip; the push resolves it.
      continue;
    }

    const verdict = resolveConflict(change.type, localEnvelope, {
      deleted: change.deleted,
      data: change.data,
    });

    if (verdict.outcome === "adopt") {
      syncedUpdates[key] = change.deleted
        ? null
        : {
            revision: change.revision,
            fingerprint: fingerprintOf(change.type, change.data),
          };
    } else if (verdict.outcome === "remote_wins") {
      toApply.push(change);
      if (verdict.divergent && localEnvelope) {
        copyCandidates.set(key, localEnvelope);
      }
    } else {
      // Local wins: keep local content, but record the remote revision (with
      // the remote fingerprint, keeping the entity dirty) for the push.
      syncedUpdates[key] = {
        revision: change.revision,
        fingerprint: fingerprintOf(change.type, change.data),
      };
    }
  }

  return { toApply, byKey, syncedUpdates, copyCandidates };
}

function splitKey(key: SyncEntityKey): [SyncEntityType, string] {
  const idx = key.indexOf(":");
  return [key.slice(0, idx) as SyncEntityType, key.slice(idx + 1)];
}

// Local pristine seeded starter decks whose role the account already covers
// with an untouched starter under a *different* id. Same-id starters merge via
// LWW already; this only catches the cross-id duplication two independent
// seedings produce. Conservative by construction: only ever returns decks that
// are pristine (`date_update === date_creation`) and tagged `premade`.
function redundantStarterIds(
  local: Map<SyncEntityKey, SyncEnvelope>,
  remoteChanges: SyncChange[],
): Set<string> {
  const remoteStarterRoles = new Set<string>();
  const remoteIds = new Set<string>();

  for (const change of remoteChanges) {
    if (change.type !== "deck") continue;
    remoteIds.add(change.id);
    if (change.deleted) continue;
    const deck = remoteDeck(change.data);
    if (deck && isPristineStarterDeck(deck)) {
      remoteStarterRoles.add(starterRoleKey(deck));
    }
  }

  const redundant = new Set<string>();
  if (remoteStarterRoles.size === 0) return redundant;

  // A deck a local campaign points at is in use however pristine it looks.
  const campaignDeckIds = new Set<string>();
  for (const [key, envelope] of local) {
    if (!key.startsWith("campaign:")) continue;
    const { campaign } = envelope as CampaignEnvelope;
    for (const id of campaign.deck_ids) campaignDeckIds.add(String(id));
  }

  for (const [key, envelope] of local) {
    if (!key.startsWith("deck:")) continue;
    const { deck } = envelope as DeckEnvelope;
    if (remoteIds.has(String(deck.id))) continue;
    if (campaignDeckIds.has(String(deck.id))) continue;
    if (!isPristineStarterDeck(deck)) continue;
    if (remoteStarterRoles.has(starterRoleKey(deck))) {
      redundant.add(String(deck.id));
    }
  }

  return redundant;
}

function isPristineStarterEnvelope(envelope: SyncEnvelope): boolean {
  const deck = (envelope as Partial<DeckEnvelope>).deck;
  return deck != null && isPristineStarterDeck(deck);
}

function remoteDeck(data: unknown): Deck | null {
  if (data == null || typeof data !== "object") return null;
  const deck = (data as { deck?: unknown }).deck;
  return deck != null && typeof deck === "object" ? (deck as Deck) : null;
}

function dropDecks(store: StoreApi<StoreState>, ids: Set<string>): void {
  store.setState((prev) => {
    const decks = { ...prev.data.decks };
    const history = { ...prev.data.history };
    const deckFolders = { ...prev.data.deckFolders };
    for (const id of ids) {
      delete decks[id];
      delete history[id];
      delete deckFolders[id];
    }
    return { data: { ...prev.data, decks, history, deckFolders } };
  });
}

function acquireWebLockLeadership(onAcquired: () => void): () => void {
  if (typeof navigator === "undefined" || !navigator.locks) {
    // No Web Locks (tests, old browsers): single-tab semantics.
    onAcquired();
    return () => {};
  }

  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  navigator.locks
    .request(LEADER_LOCK, () => {
      onAcquired();
      // Hold the lock for the tab's lifetime; it transfers automatically
      // when this tab closes (or when stop() releases it).
      return held;
    })
    .catch(() => {
      // Lock request aborted (e.g. shutdown); a follower stays a follower.
    });

  return () => release?.();
}
