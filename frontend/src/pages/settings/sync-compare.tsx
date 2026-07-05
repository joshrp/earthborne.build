import type { SyncEntityType } from "@earthborne-build/shared";
import { useTranslation } from "react-i18next";
import type { SyncEntitySummary } from "@/store/lib/sync-summary";
import { formatDateTime } from "@/utils/formatting";
import css from "./sync-compare.module.css";

export type SyncCompareColumn = {
  key: string;
  label: string;
  summary: SyncEntitySummary | null;
  loading?: boolean;
};

const ENTITY_ROWS: SyncEntityType[] = ["deck", "campaign", "folder"];

// Side-by-side entity counts + last-change time for local / remote / backup.
export function SyncCompareTable({
  columns,
}: {
  columns: SyncCompareColumn[];
}) {
  const { t } = useTranslation();

  return (
    <div className={css["wrapper"]}>
      <table className={css["table"]}>
        <thead>
          <tr>
            <th aria-hidden />
            {columns.map((column) => (
              <th key={column.key}>{column.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ENTITY_ROWS.map((type) => (
            <tr key={type}>
              <td className={css["row-label"]}>
                {t(`settings.sync.compare.${type}s`)}
              </td>
              {columns.map((column) => (
                <td className={css["value"]} key={column.key}>
                  {cellText(column, (summary) => summary.counts[type], t)}
                </td>
              ))}
            </tr>
          ))}
          <tr>
            <td className={css["row-label"]}>
              {t("settings.sync.compare.last_change")}
            </td>
            {columns.map((column) => (
              <td key={column.key}>
                {cellText(
                  column,
                  (summary) =>
                    summary.lastChange
                      ? formatDateTime(summary.lastChange)
                      : t("settings.sync.compare.never"),
                  t,
                )}
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function cellText(
  column: SyncCompareColumn,
  read: (summary: SyncEntitySummary) => React.ReactNode,
  t: ReturnType<typeof useTranslation>["t"],
): React.ReactNode {
  if (column.loading) return t("settings.sync.compare.loading");
  if (!column.summary) return t("settings.sync.compare.unavailable");
  return read(column.summary);
}
