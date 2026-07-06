import { AlertTriangleIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { FileInput } from "@/components/ui/file-input";
import {
  DefaultModalContent,
  Modal,
  ModalActions,
  ModalBackdrop,
  ModalInner,
} from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast.hooks";
import { useStore } from "@/store";
import {
  type SyncEntitySummary,
  summarizeBackupFile,
  summarizeEntities,
} from "@/store/lib/sync-summary";
import type { RestoreDirection } from "@/store/services/sync-manager";
import { syncManager } from "@/store/services/sync-manager";
import css from "./backup-restore.module.css";
import { type SyncCompareColumn, SyncCompareTable } from "./sync-compare";
import { useRemoteSummary } from "./use-remote-summary";

export function BackupRestore() {
  const toast = useToast();
  const { t } = useTranslation();

  const backup = useStore((state) => state.backup);
  const restore = useStore((state) => state.restore);
  const syncEnabled = useStore((state) => state.sync.enabled);

  const [restoreFile, setRestoreFile] = useState<File | null>(null);

  const onRestore = useCallback(
    async (evt: React.ChangeEvent<HTMLInputElement>) => {
      const file = evt.target.files?.[0];
      // Reset the input so selecting the same file again re-fires onChange.
      evt.target.value = "";
      if (!file) return;

      // Sync on: the direction of a restore must be an explicit, informed
      // choice (a plain LWW cycle would silently revert the older backup).
      if (syncEnabled) {
        setRestoreFile(file);
        return;
      }

      const confirmed = confirm(t("settings.backup.confirm"));
      if (!confirmed) return;

      try {
        await restore(file);
        toast.show({
          duration: 3000,
          children: t("settings.backup.restore_success"),
          variant: "success",
        });
      } catch (err) {
        toast.show({
          children: t("settings.backup.restore_error", {
            error: (err as Error).message,
          }),
          variant: "error",
        });
      }
    },
    [restore, syncEnabled, toast, t],
  );

  return (
    <>
      <Field
        bordered
        helpText={
          <>
            <p>{t("settings.backup.help")}</p>
            <p>
              <AlertTriangleIcon className="icon-inline" />{" "}
              <Trans
                i18nKey="settings.backup.help_warning"
                components={{ strong: <strong /> }}
                t={t}
              />
            </p>
          </>
        }
      >
        <div className={css["actions"]}>
          <Button onClick={backup} type="button">
            {t("settings.backup.create")}
          </Button>
          <FileInput
            accept="application/json"
            id="settings-restore"
            onChange={onRestore}
          >
            {t("settings.backup.restore")}
          </FileInput>
        </div>
      </Field>

      {restoreFile && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setRestoreFile(null);
          }}
        >
          <DialogContent>
            <RestoreSyncModal
              file={restoreFile}
              onClose={() => setRestoreFile(null)}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function RestoreSyncModal({
  file,
  onClose,
}: {
  file: File;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const restore = useStore((state) => state.restore);

  const [busy, setBusy] = useState(false);
  const [backupSummary, setBackupSummary] = useState<SyncEntitySummary | null>(
    null,
  );
  const [backupFailed, setBackupFailed] = useState(false);

  const localSummary = useMemo(
    () => summarizeEntities(useStore.getState()),
    [],
  );
  const remote = useRemoteSummary();

  useEffect(() => {
    let cancelled = false;
    summarizeBackupFile(file)
      .then((summary) => {
        if (!cancelled) setBackupSummary(summary);
      })
      .catch(() => {
        if (!cancelled) setBackupFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [file]);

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
    {
      key: "backup",
      label: t("settings.sync.compare.backup"),
      summary: backupSummary,
      loading: !backupSummary && !backupFailed,
    },
  ];

  // Cancel never applies the backup, so `restore()` (which latches the sync
  // loop) is never called — nothing to resume. Push and local-only apply the
  // backup, then resolve the latch in the chosen direction.
  const run = useCallback(
    async (direction: Extract<RestoreDirection, "push" | "local-only">) => {
      if (busy) return;
      setBusy(true);
      // Once the backup is applied locally, a failing force-push leaves the
      // restore in place but un-propagated: a later LWW cycle could revert it.
      // Flag that loudly and persistently rather than as a passing toast.
      let restoreApplied = false;
      try {
        await restore(file);
        restoreApplied = true;
        await syncManager.resumeAfterRestore(direction);
        toast.show({
          duration: 3000,
          children: t(
            direction === "push"
              ? "settings.backup.restore_overwrite_toast"
              : "settings.backup.restore_local_only_toast",
          ),
          variant: "success",
        });
        onClose();
      } catch (err) {
        if (restoreApplied && direction === "push") {
          toast.show({
            children: t("settings.backup.restore_push_failed", {
              error: (err as Error).message,
            }),
            variant: "error",
            persistent: true,
          });
          onClose();
        } else {
          toast.show({
            children: t("settings.backup.restore_error", {
              error: (err as Error).message,
            }),
            variant: "error",
          });
        }
      } finally {
        setBusy(false);
      }
    },
    [busy, file, restore, toast, t, onClose],
  );

  return (
    <Modal>
      <ModalBackdrop />
      <ModalInner size="36rem">
        <ModalActions />
        <DefaultModalContent title={t("settings.backup.restore_sync_title")}>
          <div className={css["dialog"]}>
            <p>{t("settings.backup.restore_sync_intro")}</p>
            <SyncCompareTable columns={columns} />
            <div className={css["choices"]}>
              <div className={css["choice"]}>
                <Button
                  disabled={busy}
                  onClick={() => void run("push")}
                  variant="primary"
                >
                  {t("settings.backup.restore_overwrite")}
                </Button>
                <p className={css["choice-help"]}>
                  {t("settings.backup.restore_overwrite_help")}
                </p>
              </div>
              <div className={css["choice"]}>
                <Button disabled={busy} onClick={() => void run("local-only")}>
                  {t("settings.backup.restore_local_only")}
                </Button>
                <p className={css["choice-help"]}>
                  {t("settings.backup.restore_local_only_help")}
                </p>
              </div>
              <Button
                className={css["choice-cancel"]}
                disabled={busy}
                onClick={onClose}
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
