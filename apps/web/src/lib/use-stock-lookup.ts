"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { InventoryItem } from "@bravobites/domain";
import { onInventorySnapshot } from "@/lib/firestore";
import { usePendingStock, withPendingStock } from "@/lib/use-pending-stock";

/** How many of an item (or one size of it) the branch has; undefined = not tracked. */
export type StockLookup = (productId: string, variationId?: string) => number | undefined;

/**
 * The branch's stock counts with this PC's not-yet-synced sales taken off,
 * as a lookup for pickers (deal choices). Mount it only while a picker is
 * open: the POS already keeps the same inventory query live, so this listener
 * is answered from that cache (no extra download).
 *
 * Lookup follows the stock rows: a size's own row first, else the item's
 * all-sizes row (see stockKey in @bravobites/domain).
 */
export function useStockLookup(branchId: string | undefined | null): StockLookup | undefined {
  const [items, setItems] = useState<InventoryItem[]>([]);
  useEffect(() => {
    if (!branchId) {
      setItems([]);
      return;
    }
    return onInventorySnapshot(branchId, setItems, () => {});
  }, [branchId]);

  const pending = usePendingStock({ branchIds: branchId ? [branchId] : [], inventory: items, enabled: Boolean(branchId) });
  const live = useMemo(() => withPendingStock(items, pending.byItem), [items, pending.byItem]);

  const lookup = useCallback<StockLookup>(
    (productId, variationId) => {
      const own = variationId ? live.find((i) => i.productId === productId && i.variationId === variationId) : undefined;
      const row = own ?? live.find((i) => i.productId === productId && !i.variationId);
      return row ? row.currentStock : undefined;
    },
    [live],
  );
  return items.length > 0 ? lookup : undefined;
}
