import {
  AlertTriangleIcon,
  CloudIcon,
  CloudOffIcon,
  LogInIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "wouter";
import { useStore } from "@/store";
import type { SyncStatus } from "@/store/slices/sync.types";
import { formatDateTime } from "@/utils/formatting";
import css from "./sync-status-indicator.module.css";
import { Button } from "./ui/button";

// Passive status affordance: reflects `sync.status`/`lastSyncedAt` and links to
// the settings section. All sync actions live in settings; this only informs.
export function SyncStatusIndicator() {
  const { t } = useTranslation();

  const enabled = useStore((state) => state.sync.enabled);
  const status = useStore((state) => state.sync.status);
  const lastSyncedAt = useStore((state) => state.sync.lastSyncedAt);
  const blockedByVersion = useStore((state) => state.sync.blockedByVersion);

  if (!enabled) return null;

  // A version block outranks the transient status: nothing progresses until
  // the app is updated.
  const { Icon, className } = blockedByVersion
    ? { Icon: AlertTriangleIcon, className: css["error"] }
    : iconForStatus(status);

  const tooltip = blockedByVersion
    ? t("settings.sync.status.version_blocked")
    : status === "idle" && lastSyncedAt
      ? t("settings.sync.status.last_synced", {
          time: formatDateTime(lastSyncedAt),
        })
      : t(`settings.sync.status.${status === "disabled" ? "idle" : status}`);

  return (
    <Link asChild href="~/settings?tab=backup">
      <Button
        as="a"
        data-testid="sync-status-indicator"
        iconOnly
        size="lg"
        tooltip={tooltip}
        variant="bare"
      >
        <Icon className={className} />
      </Button>
    </Link>
  );
}

function iconForStatus(status: SyncStatus): {
  Icon: typeof CloudIcon;
  className?: string;
} {
  switch (status) {
    case "syncing":
      return { Icon: RefreshCwIcon, className: css["syncing"] };
    case "offline":
      return { Icon: CloudOffIcon, className: css["offline"] };
    case "error":
      return { Icon: AlertTriangleIcon, className: css["error"] };
    case "reauth_required":
      return { Icon: LogInIcon, className: css["reauth"] };
    default:
      return { Icon: CloudIcon };
  }
}
