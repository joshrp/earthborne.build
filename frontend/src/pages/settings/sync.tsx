import type { SyncEntityType } from "@earthborne-build/shared";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { useDialogContextChecked } from "@/components/ui/dialog.hooks";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  DefaultModalContent,
  Modal,
  ModalActions,
  ModalBackdrop,
  ModalInner,
} from "@/components/ui/modal";
import { Notice } from "@/components/ui/notice";
import { useToast } from "@/components/ui/toast.hooks";
import { useStore } from "@/store";
import { summarizeEntities } from "@/store/lib/sync-summary";
import { availableSyncProviders } from "@/store/services/sync-providers";
import type { SyncProviderId } from "@/store/services/sync-providers/types";
import type { StoreState } from "@/store/slices";
import { SyncError, type SyncState } from "@/store/slices/sync.types";
import { formatDateTime } from "@/utils/formatting";
import css from "./sync.module.css";
import { type SyncCompareColumn, SyncCompareTable } from "./sync-compare";
import { useRemoteSummary } from "./use-remote-summary";

export function SyncSettings() {
  const sync = useStore((state) => state.sync);

  if (!sync.enabled) return <SyncDisabled />;
  return <SyncEnabled sync={sync} />;
}

function SyncDisabled() {
  const { t } = useTranslation();
  const providers = useMemo(() => availableSyncProviders(), []);

  return (
    <div className={css["sync"]}>
      <div className={css["intro"]}>
        <p>{t("settings.sync.disabled.intro")}</p>
        <p className={css["note"]}>{t("settings.sync.disabled.no_recovery")}</p>
      </div>
      {providers.map((id) => (
        <ProviderConnect key={id} provider={id} />
      ))}
    </div>
  );
}

function ProviderConnect({ provider }: { provider: SyncProviderId }) {
  // Only `server` has connect forms today; doc 05 adds a `google-drive` branch.
  if (provider === "server") return <ServerConnect />;
  return null;
}

type ConnectMode = "create" | "signin";

function ServerConnect() {
  const { t } = useTranslation();
  const toast = useToast();

  const createSyncAccount = useStore((state) => state.createSyncAccount);
  const linkSyncAccount = useStore((state) => state.linkSyncAccount);

  const [mode, setMode] = useState<ConnectMode>("create");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = useCallback(async () => {
    if (busy) return;

    setError(null);

    if (mode === "create" && password !== confirmPassword) {
      setError(t("settings.sync.disabled.create.password_mismatch"));
      return;
    }

    setBusy(true);
    // Snapshot before the merge so the completion summary can attribute newly
    // created conflicted copies (the engine surfaces no explicit count).
    const before = firstSyncBaseline(useStore.getState());
    try {
      if (mode === "create") {
        await createSyncAccount(username, password);
      } else {
        await linkSyncAccount(username, password);
      }
      // Success re-renders the section into its enabled state.
      const summary = firstSyncSummary(useStore.getState(), before, t);
      toast.show({
        children: <FirstSyncSummary summary={summary} />,
        duration: 6000,
        variant: "success",
      });
    } catch (err) {
      if (err instanceof SyncError) {
        setError(
          err.code === "username_taken"
            ? t("settings.sync.disabled.create.error_username_taken")
            : t("settings.sync.disabled.signin.error_invalid_credentials"),
        );
      } else {
        setError(
          t("settings.sync.error.generic", {
            error: (err as Error).message,
          }),
        );
      }
    } finally {
      setBusy(false);
    }
  }, [
    busy,
    mode,
    username,
    password,
    confirmPassword,
    createSyncAccount,
    linkSyncAccount,
    toast,
    t,
  ]);

  const onKeyDown = useCallback(
    (evt: React.KeyboardEvent) => {
      // The section renders inside the settings <form>; intercept Enter so it
      // runs the connect flow instead of submitting (and saving) settings.
      if (evt.key === "Enter") {
        evt.preventDefault();
        void submit();
      }
    },
    [submit],
  );

  return (
    <div className={css["provider"]}>
      <div className={css["mode-toggle"]}>
        <Button
          onClick={() => {
            setMode("create");
            setError(null);
          }}
          variant={mode === "create" ? "primary" : "bare"}
        >
          {t("settings.sync.disabled.mode_create")}
        </Button>
        <Button
          onClick={() => {
            setMode("signin");
            setError(null);
          }}
          variant={mode === "signin" ? "primary" : "bare"}
        >
          {t("settings.sync.disabled.mode_signin")}
        </Button>
      </div>

      {/** biome-ignore lint/a11y/noStaticElementInteractions: Enter handling for inputs nested in the settings form. */}
      <div className={css["form"]} onKeyDown={onKeyDown}>
        <Field full padded>
          <FieldLabel htmlFor="sync-username">
            {t(`settings.sync.disabled.${mode}.username`)}
          </FieldLabel>
          <input
            autoComplete="username"
            id="sync-username"
            onChange={(evt) => setUsername(evt.target.value)}
            type="text"
            value={username}
          />
        </Field>
        <Field full padded>
          <FieldLabel htmlFor="sync-password">
            {t(`settings.sync.disabled.${mode}.password`)}
          </FieldLabel>
          <input
            autoComplete={
              mode === "create" ? "new-password" : "current-password"
            }
            id="sync-password"
            onChange={(evt) => setPassword(evt.target.value)}
            type="password"
            value={password}
          />
        </Field>
        {mode === "create" && (
          <Field full padded>
            <FieldLabel htmlFor="sync-confirm-password">
              {t("settings.sync.disabled.create.confirm_password")}
            </FieldLabel>
            <input
              autoComplete="new-password"
              id="sync-confirm-password"
              onChange={(evt) => setConfirmPassword(evt.target.value)}
              type="password"
              value={confirmPassword}
            />
          </Field>
        )}
      </div>

      {error && (
        <p className={css["error"]} role="alert">
          {error}
        </p>
      )}

      <p className={css["note"]}>
        {mode === "create"
          ? t("settings.sync.disabled.create.shared_note")
          : t("settings.sync.disabled.signin.note")}
      </p>

      <div className={css["actions"]}>
        <Button
          disabled={busy || !username || !password}
          onClick={() => void submit()}
          variant="primary"
        >
          {busy
            ? t("settings.sync.disabled.working")
            : t(`settings.sync.disabled.${mode}.submit`)}
        </Button>
      </div>
    </div>
  );
}

function SyncEnabled({ sync }: { sync: SyncState }) {
  const { t } = useTranslation();
  const toast = useToast();

  const runSyncCycle = useStore((state) => state.runSyncCycle);
  const disableSync = useStore((state) => state.disableSync);

  const [busy, setBusy] = useState(false);

  const counts = useMemo(() => countSynced(sync), [sync]);

  const onSyncNow = useCallback(async () => {
    setBusy(true);
    try {
      await runSyncCycle();
    } finally {
      setBusy(false);
    }
  }, [runSyncCycle]);

  const onDisable = useCallback(
    async (deleteRemote: boolean) => {
      const message = deleteRemote
        ? t("settings.sync.enabled.disable_delete_confirm")
        : t("settings.sync.enabled.disable_confirm");
      if (!confirm(message)) return;

      setBusy(true);
      try {
        await disableSync({ deleteRemote });
        toast.show({
          children: t("settings.sync.enabled.disabled_toast"),
          duration: 3000,
          variant: "success",
        });
      } catch (err) {
        toast.show({
          children: t("settings.sync.error.generic", {
            error: (err as Error).message,
          }),
          variant: "error",
        });
      } finally {
        setBusy(false);
      }
    },
    [disableSync, toast, t],
  );

  return (
    <div className={css["sync"]}>
      {sync.blockedByVersion && (
        <Notice variant="info">
          {t("settings.sync.error.version_blocked")}
        </Notice>
      )}
      {sync.status === "offline" && (
        <Notice variant="info">{t("settings.sync.error.offline")}</Notice>
      )}
      {sync.status === "error" && sync.lastError && (
        <p className={css["error"]} role="alert">
          {t("settings.sync.error.generic", { error: sync.lastError })}
        </p>
      )}

      <div className={css["meta"]}>
        <div className={css["meta-row"]}>
          <span className={css["meta-label"]}>
            {t("settings.sync.enabled.username")}
          </span>
          <span>{sync.username}</span>
        </div>
        <div className={css["meta-row"]}>
          <span className={css["meta-label"]}>
            {t("settings.sync.enabled.last_synced")}
          </span>
          <span>
            {sync.lastSyncedAt
              ? formatDateTime(sync.lastSyncedAt)
              : t("settings.sync.enabled.last_synced_never")}
          </span>
        </div>
      </div>

      <div>
        <p className={css["meta-label"]}>{t("settings.sync.enabled.counts")}</p>
        <div className={css["counts"]}>
          <EntityCount
            count={counts.deck}
            label={t("settings.sync.enabled.count_decks")}
          />
          <EntityCount
            count={counts.campaign}
            label={t("settings.sync.enabled.count_campaigns")}
          />
          <EntityCount
            count={counts.folder}
            label={t("settings.sync.enabled.count_folders")}
          />
        </div>
      </div>

      <p className={css["note"]}>{t("settings.sync.enabled.link_hint")}</p>

      <div className={css["actions"]}>
        <Button
          disabled={busy || sync.status === "syncing"}
          onClick={() => void onSyncNow()}
          variant="primary"
        >
          {busy || sync.status === "syncing"
            ? t("settings.sync.enabled.syncing")
            : t("settings.sync.enabled.sync_now")}
        </Button>
        <Button disabled={busy} onClick={() => void onDisable(false)}>
          {t("settings.sync.enabled.disable")}
        </Button>
        <Button
          disabled={busy}
          onClick={() => void onDisable(true)}
          variant="bare"
        >
          {t("settings.sync.enabled.disable_delete")}
        </Button>
      </div>

      <div className={css["recovery"]}>
        <h3 className={css["recovery-title"]}>
          {t("settings.sync.recovery.title")}
        </h3>
        <p className={css["note"]}>{t("settings.sync.recovery.help")}</p>
        <div className={css["actions"]}>
          <RecoveryAction direction="push" />
          <RecoveryAction direction="pull" />
        </div>
      </div>
    </div>
  );
}

type RecoveryDirection = "push" | "pull";

function RecoveryAction({ direction }: { direction: RecoveryDirection }) {
  const { t } = useTranslation();

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="bare">
          {t(`settings.sync.recovery.${direction}`)}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <RecoveryModal direction={direction} />
      </DialogContent>
    </Dialog>
  );
}

function RecoveryModal({ direction }: { direction: RecoveryDirection }) {
  const { t } = useTranslation();
  const toast = useToast();
  const { setOpen } = useDialogContextChecked();

  const forcePushLocal = useStore((state) => state.forcePushLocal);
  const forcePullRemote = useStore((state) => state.forcePullRemote);

  const [busy, setBusy] = useState(false);

  const localSummary = useMemo(
    () => summarizeEntities(useStore.getState()),
    [],
  );
  const remote = useRemoteSummary();

  const columns: SyncCompareColumn[] = [
    {
      key: "local",
      label: t("settings.sync.compare.local"),
      summary: localSummary,
    },
    {
      key: "remote",
      label: t("settings.sync.compare.remote"),
      summary: remote.summary,
      loading: remote.loading,
    },
  ];

  const onConfirm = useCallback(async () => {
    setBusy(true);
    try {
      if (direction === "push") await forcePushLocal();
      else await forcePullRemote();
      toast.show({
        children: t(`settings.sync.recovery.${direction}_success`),
        duration: 3000,
        variant: "success",
      });
      setOpen(false);
    } catch (err) {
      toast.show({
        children: t("settings.sync.error.generic", {
          error: (err as Error).message,
        }),
        variant: "error",
      });
    } finally {
      setBusy(false);
    }
  }, [direction, forcePushLocal, forcePullRemote, toast, t, setOpen]);

  return (
    <Modal>
      <ModalBackdrop />
      <ModalInner size="32rem">
        <ModalActions />
        <DefaultModalContent
          title={t(`settings.sync.recovery.${direction}_title`)}
        >
          <div className={css["dialog"]}>
            <p>{t(`settings.sync.recovery.${direction}_description`)}</p>
            <SyncCompareTable columns={columns} />
            <div className={css["actions"]}>
              <Button
                disabled={busy}
                onClick={() => void onConfirm()}
                variant="primary"
              >
                {busy
                  ? t("settings.sync.recovery.working")
                  : t("settings.sync.recovery.confirm")}
              </Button>
              <Button
                disabled={busy}
                onClick={() => setOpen(false)}
                variant="bare"
              >
                {t("settings.sync.recovery.cancel")}
              </Button>
            </div>
          </div>
        </DefaultModalContent>
      </ModalInner>
    </Modal>
  );
}

function EntityCount({ count, label }: { count: number; label: string }) {
  return (
    <div className={css["count"]}>
      <span className={css["count-value"]}>{count}</span>
      <span className={css["count-label"]}>{label}</span>
    </div>
  );
}

type Translate = ReturnType<typeof useTranslation>["t"];

type FirstSyncBaseline = { deckIds: Set<string>; campaignIds: Set<string> };

type FirstSyncResult = {
  deckCount: number;
  campaignCount: number;
  conflicted: number;
};

function FirstSyncSummary({ summary }: { summary: FirstSyncResult }) {
  const { t } = useTranslation();

  const decks = t("settings.sync.first_sync.decks", {
    count: summary.deckCount,
  });
  const campaigns = t("settings.sync.first_sync.campaigns", {
    count: summary.campaignCount,
  });

  return (
    <>
      <strong>{t("settings.sync.first_sync.title")}</strong>
      <p>{t("settings.sync.first_sync.summary", { decks, campaigns })}</p>
      {summary.conflicted > 0 && (
        <>
          <p>
            {t("settings.sync.first_sync.conflicts", {
              count: summary.conflicted,
            })}
          </p>
          <p>{t("settings.sync.first_sync.conflicts_note")}</p>
        </>
      )}
    </>
  );
}

function firstSyncBaseline(state: StoreState): FirstSyncBaseline {
  return {
    deckIds: new Set(Object.keys(state.data.decks)),
    campaignIds: new Set(Object.keys(state.data.campaigns)),
  };
}

// The engine surfaces no conflicted-copy count, so infer it: a conflicted copy
// is a newly-present entity whose name carries the localized suffix.
function firstSyncSummary(
  state: StoreState,
  before: FirstSyncBaseline,
  t: Translate,
): FirstSyncResult {
  const suffix = t("sync.conflicted_copy", { name: "" }).trim();
  const { decks, campaigns } = state.data;

  let conflicted = 0;
  for (const [id, deck] of Object.entries(decks)) {
    if (!before.deckIds.has(id) && deck.name.includes(suffix)) conflicted += 1;
  }
  for (const [id, campaign] of Object.entries(campaigns)) {
    if (!before.campaignIds.has(id) && campaign.name.includes(suffix)) {
      conflicted += 1;
    }
  }

  return {
    deckCount: Object.keys(decks).length,
    campaignCount: Object.keys(campaigns).length,
    conflicted,
  };
}

// Entity counts come from the local `synced` map rather than a live account
// fetch: it is immediate and offline-safe. The comparison dialogs (Task 3.4)
// query the server directly when a fresh remote number actually matters.
function countSynced(sync: SyncState): Record<SyncEntityType, number> {
  const counts: Record<SyncEntityType, number> = {
    deck: 0,
    campaign: 0,
    folder: 0,
  };
  for (const key of Object.keys(sync.synced)) {
    const type = key.slice(0, key.indexOf(":")) as SyncEntityType;
    if (type in counts) counts[type] += 1;
  }
  return counts;
}
