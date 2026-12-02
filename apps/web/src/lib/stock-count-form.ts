import type { InventoryItem, StockCountLine } from "@bravobites/domain";
import { inventoryItemName, stockCountLine } from "@bravobites/domain";

/**
 * The closing count form (Inventory → Closing count): what was typed per row,
 * the live difference and totals, and the unsaved draft kept in this
 * browser's localStorage per branch + business day — so an accidental close
 * (or a page reload) loses nothing. Pure, except the storage helpers, which
 * never throw (private window, blocked storage).
 */

/** What was typed for one stock row (raw text: "" = not counted). */
export interface CountEntry {
  counted: string;
  wasted: string;
  /** The waste box is shown. */
  wasteOpen?: boolean;
}

export type CountEntries = Record<string, CountEntry>;

export interface CountDraft {
  v: 1;
  /** Made once per count form; kept so a retry lands on the same count doc. */
  countClientId: string;
  entries: CountEntries;
  note: string;
  savedAt: number;
}

const DRAFT_PREFIX = "bravobites-stock-count-draft:";

export function countDraftKey(branchId: string, date: string): string {
  return `${DRAFT_PREFIX}${branchId}:${date}`;
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

function browserStorage(): DraftStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** A new id for one count form (no `/`, no `__`: it goes into the doc id). */
export function newCountClientId(): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return raw.replace(/[^A-Za-z0-9-]/g, "");
}

/** Whole units ≥ 0 from what was typed; "" (or junk) = not counted. */
export function parseWhole(text: string | undefined): number | null {
  const s = (text ?? "").trim();
  if (s === "") return null;
  const n = Math.floor(Number(s));
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

function cleanEntries(raw: unknown): CountEntries {
  const out: CountEntries = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const e = v as Record<string, unknown>;
    const counted = typeof e.counted === "string" ? e.counted : "";
    const wasted = typeof e.wasted === "string" ? e.wasted : "";
    if (!counted && !wasted && !e.wasteOpen) continue;
    out[id] = { counted, wasted, ...(e.wasteOpen ? { wasteOpen: true } : {}) };
  }
  return out;
}

/** Rows with something typed in (a count or a waste). */
export function draftFilled(entries: CountEntries): number {
  return Object.values(entries).filter((e) => e.counted.trim() !== "" || e.wasted.trim() !== "").length;
}

export function readCountDraft(branchId: string, date: string, storage = browserStorage()): CountDraft | null {
  try {
    const raw = storage?.getItem(countDraftKey(branchId, date));
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<CountDraft>;
    if (d?.v !== 1 || typeof d.countClientId !== "string" || !d.countClientId) return null;
    return {
      v: 1,
      countClientId: d.countClientId,
      entries: cleanEntries(d.entries),
      note: typeof d.note === "string" ? d.note : "",
      savedAt: Number(d.savedAt) || 0,
    };
  } catch {
    return null;
  }
}

/** Keep the draft (an empty one is removed). */
export function writeCountDraft(
  branchId: string,
  date: string,
  draft: Omit<CountDraft, "v" | "savedAt">,
  storage = browserStorage(),
): void {
  try {
    if (!storage) return;
    const key = countDraftKey(branchId, date);
    if (draftFilled(draft.entries) === 0 && !draft.note.trim()) {
      storage.removeItem(key);
      return;
    }
    const body: CountDraft = { v: 1, ...draft, entries: cleanEntries(draft.entries), savedAt: Date.now() };
    storage.setItem(key, JSON.stringify(body));
  } catch {
    /* storage full / blocked: the form still works, only the draft is lost */
  }
}

export function clearCountDraft(branchId: string, date: string, storage = browserStorage()): void {
  try {
    storage?.removeItem(countDraftKey(branchId, date));
  } catch {
    /* ignore */
  }
}

/** Drop this branch's drafts of other days (a draft belongs to its day). */
export function pruneCountDrafts(branchId: string, keepDate: string, storage = browserStorage()): void {
  try {
    if (!storage) return;
    const prefix = `${DRAFT_PREFIX}${branchId}:`;
    const keep = countDraftKey(branchId, keepDate);
    const stale: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(prefix) && k !== keep) stale.push(k);
    }
    stale.forEach((k) => storage.removeItem(k));
  } catch {
    /* ignore */
  }
}

/** One row of the form as it stands: null line = not counted. */
export interface CountRowState {
  counted: number | null;
  wasted: number;
  line: Pick<StockCountLine, "expected" | "wasted" | "counted" | "diff"> | null;
}

/** The row's live result against the stock shown now (`item.currentStock`). */
export function countRowState(item: Pick<InventoryItem, "currentStock">, entry: CountEntry | undefined): CountRowState {
  const counted = parseWhole(entry?.counted);
  const wasted = parseWhole(entry?.wasted) ?? 0;
  return { counted, wasted, line: counted === null ? null : stockCountLine(item.currentStock, counted, wasted) };
}

export interface CountListLine {
  name: string;
  unit: InventoryItem["unit"];
  /** Size of the shortage / overage (positive). */
  n: number;
}

export interface CountFormSummary {
  /** Rows on the form. */
  total: number;
  /** Rows counted. */
  counted: number;
  short: number;
  over: number;
  wasted: number;
  matching: number;
  /** Waste typed on a row with no count (not saved). */
  wasteNoCount: number;
  /** Biggest first. */
  shortList: CountListLine[];
  overList: CountListLine[];
}

/** Totals of the form now (the sticky footer and the confirm). */
export function countFormSummary(items: InventoryItem[], entries: CountEntries): CountFormSummary {
  const s: CountFormSummary = {
    total: items.length,
    counted: 0,
    short: 0,
    over: 0,
    wasted: 0,
    matching: 0,
    wasteNoCount: 0,
    shortList: [],
    overList: [],
  };
  for (const item of items) {
    const st = countRowState(item, entries[item.id]);
    if (!st.line) {
      if (st.wasted > 0) s.wasteNoCount += 1;
      continue;
    }
    s.counted += 1;
    s.wasted += st.line.wasted;
    const d = st.line.diff;
    const row = { name: inventoryItemName(item), unit: item.unit, n: Math.abs(d) };
    if (d < 0) {
      s.short += -d;
      s.shortList.push(row);
    } else if (d > 0) {
      s.over += d;
      s.overList.push(row);
    } else s.matching += 1;
  }
  const byN = (a: CountListLine, b: CountListLine) => b.n - a.n || a.name.localeCompare(b.name);
  s.shortList.sort(byN);
  s.overList.sort(byN);
  return s;
}

/** Rows with waste typed but no count (countInputs leaves them out): what is left of the form after a save. */
export function wasteOnlyEntries(items: InventoryItem[], entries: CountEntries): CountEntries {
  const out: CountEntries = {};
  for (const item of items) {
    const e = entries[item.id];
    const st = countRowState(item, e);
    if (e && st.counted === null && st.wasted > 0) out[item.id] = { counted: "", wasted: e.wasted, wasteOpen: true };
  }
  return out;
}

/** The rows to save: counted ones only, against the LIVE row (a sale may have synced meanwhile). */
export function countInputs(
  items: InventoryItem[],
  entries: CountEntries,
): { item: InventoryItem; counted: number; wasted: number }[] {
  const out: { item: InventoryItem; counted: number; wasted: number }[] = [];
  for (const item of items) {
    const st = countRowState(item, entries[item.id]);
    if (st.counted === null) continue;
    out.push({ item, counted: st.counted, wasted: st.wasted });
  }
  return out;
}
