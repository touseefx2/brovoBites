import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { StockCount, StockMovementType } from "@bravobites/domain";

/**
 * A copy of every hand stock change (receive / waste / recount / closing count) on this PC
 * until the server has it. Firestore's own offline queue belongs to the person
 * signed in, and drops a change the server refuses (e.g. that person was
 * disabled before the line came back) — this copy outlives both, so the next
 * permitted login here can still put it on (see redoWaitingStockChanges).
 *
 * Its own database: never touches the POS sales queue.
 */
export type StockOutboxEntry = {
  /** Missing on entries saved before closing counts (all movements). */
  kind?: "movement";
  /** The stock movement's id — the same id when redone, so it lands once. */
  id: string;
  branchId: string;
  inventoryItemId: string;
  productId: string;
  productName: string;
  variationId?: string;
  movementType: Extract<StockMovementType, "purchase" | "waste" | "adjustment">;
  delta: number;
  notes: string;
  byUid: string;
  byName: string;
  /** When it was made (ISO). */
  at: string;
  log: { summary: string; detail: string };
  savedAt: number;
  /** Last redo that the server refused (ms) — wait before asking again. */
  refusedAt?: number;
};

/**
 * A closing count's own doc (its movements are ordinary entries above), kept
 * until the server has it: the redo creates it once if it is missing.
 */
export type StockCountOutboxEntry = {
  kind: "count";
  /** The count doc's id. */
  id: string;
  branchId: string;
  /** The count doc's fields, without who wrote it (set by whoever uploads). */
  count: Omit<StockCount, "id" | "createdBy" | "createdByName" | "actorUid" | "pendingSync">;
  byUid: string;
  byName: string;
  at: string;
  log: { summary: string; detail: string };
  savedAt: number;
  refusedAt?: number;
};

export type StockOutboxRecord = StockOutboxEntry | StockCountOutboxEntry;

export function isCountOutboxEntry(e: StockOutboxRecord): e is StockCountOutboxEntry {
  return e.kind === "count";
}

interface StockOutboxDb extends DBSchema {
  changes: { key: string; value: StockOutboxRecord };
}

let dbPromise: Promise<IDBPDatabase<StockOutboxDb>> | null = null;

function getDb() {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("No IndexedDB"));
  dbPromise ??= openDB<StockOutboxDb>("bravobites-stock-outbox", 1, {
    upgrade(db) {
      if (!db.objectStoreNames.contains("changes")) db.createObjectStore("changes", { keyPath: "id" });
    },
  });
  return dbPromise;
}

export async function putStockOutbox(entry: StockOutboxRecord): Promise<void> {
  await (await getDb()).put("changes", entry);
}

/** Several entries in one transaction (a closing count: its doc + every movement). */
export async function putStockOutboxMany(entries: StockOutboxRecord[]): Promise<void> {
  if (entries.length === 0) return;
  const tx = (await getDb()).transaction("changes", "readwrite");
  await Promise.all([...entries.map((e) => tx.store.put(e)), tx.done]);
}

export async function removeStockOutbox(id: string): Promise<void> {
  await (await getDb()).delete("changes", id);
}

export async function removeStockOutboxMany(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const tx = (await getDb()).transaction("changes", "readwrite");
  await Promise.all([...ids.map((id) => tx.store.delete(id)), tx.done]);
}

export async function listStockOutbox(): Promise<StockOutboxRecord[]> {
  return (await getDb()).getAll("changes");
}
