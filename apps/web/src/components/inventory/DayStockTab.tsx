"use client";

import { useEffect, useMemo, useState } from "react";
import type { ActivityLog, InventoryItem, StockCount, StockMovement } from "@bravobites/domain";
import { stockCountReport, summarizeStockDay } from "@bravobites/domain";
import { StockSection } from "@/components/OwnerReportScreen";
import { useLocale } from "@/i18n/locale-context";
import { mapFirebaseError } from "@/lib/errors";
import { onActivityLogsInRange, onInventorySnapshot, onStockCountsSince, onStockMovementsSince } from "@/lib/firestore";
import { stockLogLines } from "@/lib/owner-report";
import { usePendingStock, withPendingStock } from "@/lib/use-pending-stock";

const NO_ITEMS: InventoryItem[] = [];

/**
 * Day End Report → Inventory: the day's stock (opening, in, sold, left) and
 * who changed it by hand — the owner report's Stock section for one branch
 * and one shop day — plus the day's closing count (Counted, Short / over)
 * when one was made. Live, and from the cache when offline.
 */
export function DayStockTab({
  branchId,
  fromIso,
  toIso,
  dayKey,
}: {
  branchId: string;
  fromIso: string;
  toIso: string;
  /** Business date of the day shown: its closing counts (one made after closing too). */
  dayKey?: string;
}) {
  const { t, locale } = useLocale();
  const [items, setItems] = useState<InventoryItem[] | null>(null);
  const [moves, setMoves] = useState<StockMovement[] | null>(null);
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [counts, setCounts] = useState<StockCount[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setItems(null);
    setMoves(null);
    setLogs([]);
    setCounts([]);
    setError(null);
    const fail = (err: Error) => setError(mapFirebaseError(err, locale));
    const unsubs = [
      onInventorySnapshot(branchId, setItems, (err) => {
        setItems([]);
        fail(err);
      }),
      // Every movement from the day's start up to now: the opening is worked back from the live count.
      onStockMovementsSince(branchId, fromIso, setMoves, (err) => {
        setMoves([]);
        fail(err);
      }),
      onActivityLogsInRange({ branchId, entityType: "inventory", sinceIso: fromIso, untilIso: toIso }, (l) => setLogs(l), fail),
      // Closing counts from the day's start (a count after closing still files under the day).
      onStockCountsSince(branchId, fromIso, setCounts, () => setCounts([])),
    ];
    return () => unsubs.forEach((u) => u());
  }, [branchId, fromIso, toIso, locale]);

  // This PC's sales not on the cloud yet: in Sold (and Left) at once.
  const pending = usePendingStock({ branchIds: [branchId], inventory: items ?? NO_ITEMS });
  const rows = useMemo(
    () =>
      items && moves
        ? summarizeStockDay({
            items: withPendingStock(items, pending.byItem),
            movements: [...moves, ...pending.movements],
            fromIso,
            toIso,
          })
        : null,
    [items, moves, pending, fromIso, toIso],
  );
  const log = useMemo(() => stockLogLines(logs, fromIso, toIso), [logs, fromIso, toIso]);
  const countReport = useMemo(
    () =>
      dayKey
        ? stockCountReport(counts, dayKey, dayKey)
        : stockCountReport(
            counts.filter((c) => c.createdAt >= fromIso && c.createdAt <= toIso),
            null,
            "9999-12-31",
          ),
    [counts, dayKey, fromIso, toIso],
  );

  if (!rows) return <p className="py-16 text-center text-sm text-stone-600">{t("loading")}</p>;
  return (
    <div className="space-y-3">
      {error ? <div className="toast-error">{error}</div> : null}
      <StockSection rows={rows} log={log} multiDay={false} counts={countReport} />
    </div>
  );
}
