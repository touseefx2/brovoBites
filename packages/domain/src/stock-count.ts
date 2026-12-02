import {
  DEFAULT_BUSINESS_DAY_HOURS,
  businessDateKey,
  openingOfBusinessDay,
  shiftBusinessDateKey,
  type BusinessDayHours,
} from "./time";
import type { StockCount, StockCountLine, StockCountTotals } from "./types";

/**
 * Closing count (pure): what one counted row means — the difference, the
 * movements it writes — and the totals / latest count reports read.
 */

/** Rows one closing count may hold (rules allow the same). */
export const STOCK_COUNT_MAX_LINES = 400;

/**
 * Rows per write batch: each row writes at most 3 docs (waste, adjustment,
 * stock row) + the count doc ≤ 500 — so a count up to this size is one batch.
 */
export const STOCK_COUNT_LINES_PER_BATCH = 160;

/**
 * Count doc id: `${branchId}__${date}__${countClientId}`. The client id is made
 * once per opened count form, so a retry or a double tap lands on one doc.
 * Not sanitized (the rules compare it to the doc's fields as is).
 */
export function stockCountId(branchId: string, date: string, countClientId: string): string {
  const parts = [branchId, date, countClientId];
  if (parts.some((p) => !p || p.includes("/"))) throw new Error("Bad closing count id");
  return parts.join("__");
}

/** Fixed movement id of one count row's waste (w) or difference (a) — written once. */
export function stockCountMovementId(countId: string, kind: "w" | "a", inventoryItemId: string): string {
  return `${countId}__${kind}__${inventoryItemId}`;
}

/** Notes on every movement a count writes (ties it back to the count). */
export function stockCountNotes(countId: string): string {
  return `count:${countId}`;
}

function whole(n: unknown): number {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * One counted row: counted and wasted are whole units ≥ 0; `expected` is the
 * stock shown (may be below 0 when oversold). diff = counted − (expected − wasted).
 */
export function stockCountLine(
  expected: number,
  counted: number,
  wasted = 0,
): Pick<StockCountLine, "expected" | "wasted" | "counted" | "diff"> {
  const e = Number.isFinite(Number(expected)) ? Number(expected) : 0;
  const c = whole(counted);
  const w = whole(wasted);
  return { expected: e, wasted: w, counted: c, diff: c - (e - w) };
}

/** A stock movement a counted row writes (in this order: waste, then the difference). */
export interface StockCountMove {
  kind: "w" | "a";
  movementType: "waste" | "adjustment";
  /** Signed change to the stock. */
  delta: number;
  previousStock: number;
  newStock: number;
}

/**
 * Movements for one counted row: waste (−wasted) when something was thrown
 * away, then an adjustment (diff) when the shelf differs. A matching row with
 * no waste writes nothing. Together they move the stock by counted − expected.
 */
export function stockCountMoves(line: Pick<StockCountLine, "expected" | "wasted" | "counted" | "diff">): StockCountMove[] {
  const moves: StockCountMove[] = [];
  const afterWaste = line.expected - line.wasted;
  if (line.wasted > 0) {
    moves.push({
      kind: "w",
      movementType: "waste",
      delta: -line.wasted,
      previousStock: line.expected,
      newStock: afterWaste,
    });
  }
  if (line.diff !== 0) {
    moves.push({
      kind: "a",
      movementType: "adjustment",
      delta: line.diff,
      previousStock: afterWaste,
      newStock: afterWaste + line.diff,
    });
  }
  return moves;
}

/** Totals of a count: rows, shortages (as a positive number), overs, waste, matching rows. */
export function stockCountTotals(lines: Pick<StockCountLine, "diff" | "wasted">[]): StockCountTotals {
  const t: StockCountTotals = { counted: lines.length, short: 0, over: 0, wasted: 0, matching: 0 };
  for (const l of lines) {
    if (l.diff < 0) t.short += -l.diff;
    else if (l.diff > 0) t.over += l.diff;
    else t.matching += 1;
    t.wasted += l.wasted;
  }
  return t;
}

export interface LatestCountLine {
  count: StockCount;
  line: StockCountLine;
}

/**
 * Each row's line from the newest count that counted it (a later count of
 * other rows doesn't hide an earlier one). Newest = latest createdAt, then id.
 */
export function latestCountByItem(counts: StockCount[]): Map<string, LatestCountLine> {
  const sorted = [...counts].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const out = new Map<string, LatestCountLine>();
  for (const count of sorted) {
    for (const line of count.lines) {
      if (!out.has(line.inventoryItemId)) out.set(line.inventoryItemId, { count, line });
    }
  }
  return out;
}

/**
 * The business day a closing count made `now` belongs to: the day being
 * closed. Same as businessDateKey while the shop is open (overnight hours
 * included); after closing time — or the next morning before opening —
 * businessDateKey already names the NEXT day, but a count then still closes
 * the day that just ended, so it files under that one (and shows in its Day
 * End Report).
 */
export function stockCountDateKey(now: Date, hours: BusinessDayHours = DEFAULT_BUSINESS_DAY_HOURS): string {
  const key = businessDateKey(now, hours);
  return now.getTime() < openingOfBusinessDay(key, hours).getTime() ? shiftBusinessDateKey(key, -1) : key;
}

/** One stock row in a report's closing counts. */
export interface StockCountItemResult {
  /** From the newest count of the period that counted the row. */
  counted: number;
  expected: number;
  /** Summed over every count of the period (each count resets the stock, so they add up). */
  wasted: number;
  diff: number;
  /** The newest count that counted it. */
  countId: string;
  at: string;
}

/** Closing counts of a report period (a day, or several). */
export interface StockCountReport {
  /** Counts in the period. */
  counts: number;
  /** The newest one. */
  latest: { id: string; branchId: string; date: string; createdAt: string; createdByName: string; pendingSync?: boolean };
  /** Per stock row (inventory item id). */
  byItem: Record<string, StockCountItemResult>;
  /** Rows counted at least once. */
  items: number;
  /** Totals over every count of the period (short as a positive number). */
  short: number;
  over: number;
  wasted: number;
  /** A count is still waiting to upload (this PC, offline). */
  pending: boolean;
}

/**
 * Closing counts whose business date is in [fromKey, toKey] (null = from the
 * beginning): per row the newest count (Counted) and the summed difference
 * (Short / over), plus the totals. Undefined when there is no count.
 */
export function stockCountReport(counts: StockCount[], fromKey: string | null, toKey: string): StockCountReport | undefined {
  const inRange = counts
    .filter((c) => (fromKey === null || c.date >= fromKey) && c.date <= toKey)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  if (inRange.length === 0) return undefined;
  const latest = latestCountByItem(inRange);
  const byItem: Record<string, StockCountItemResult> = {};
  let short = 0;
  let over = 0;
  let wasted = 0;
  for (const c of inRange) {
    for (const l of c.lines) {
      if (l.diff < 0) short += -l.diff;
      else over += l.diff;
      wasted += l.wasted;
      const newest = latest.get(l.inventoryItemId);
      if (!newest) continue;
      const cur = byItem[l.inventoryItemId];
      if (cur) {
        cur.diff += l.diff;
        cur.wasted += l.wasted;
      } else {
        byItem[l.inventoryItemId] = {
          counted: newest.line.counted,
          expected: newest.line.expected,
          wasted: l.wasted,
          diff: l.diff,
          countId: newest.count.id,
          at: newest.count.createdAt,
        };
      }
    }
  }
  const top = inRange[0]!;
  return {
    counts: inRange.length,
    latest: {
      id: top.id,
      branchId: top.branchId,
      date: top.date,
      createdAt: top.createdAt,
      createdByName: top.createdByName,
      ...(top.pendingSync ? { pendingSync: true } : {}),
    },
    byItem,
    items: Object.keys(byItem).length,
    short,
    over,
    wasted,
    pending: inRange.some((c) => c.pendingSync),
  };
}
