import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  where,
  type DocumentData,
  type Unsubscribe,
} from "firebase/firestore";
import {
  CUSTOMER_NOTE_MAX,
  phoneKey,
  type AppUser,
  type Customer,
  type CustomerHistoryEntry,
  type Order,
} from "@bravobites/domain";
import { getClientAuth, getClientDb } from "@/lib/firebase/client";
import { asOrder } from "@/lib/firestore-parse";
import { trackInventoryWrite } from "@/lib/firestore";
import { apiFetch } from "@/lib/http";

/**
 * Customers in the app: the list (live, and from this browser's cache when
 * offline), the counter note, a customer's orders, and the owner's changes
 * (sent to the server, which rebuilds the numbers from the orders).
 */

const str = (v: unknown, max = 500) => (typeof v === "string" ? v.slice(0, max) : "");
const strList = (v: unknown, max: number) =>
  (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, max).map((x) => x.slice(0, 300));

const SOURCES = new Set(["owner", "web", "counter"]);
const history = (v: unknown): CustomerHistoryEntry[] =>
  (Array.isArray(v) ? v : [])
    .map((e) => (e && typeof e === "object" ? (e as Record<string, unknown>) : {}))
    .filter((e) => typeof e.value === "string" && e.value.trim() !== "" && SOURCES.has(String(e.by)))
    .slice(0, 12)
    .map((e) => ({ value: str(e.value, 300), at: str(e.at, 40), by: e.by as CustomerHistoryEntry["by"] }));

/** Firestore doc → Customer (every field coerced; missing numbers = 0). */
export function asCustomer(id: string, d: DocumentData): Customer {
  const c: Customer = {
    id,
    phone: str(d.phone, 20) || id,
    name: str(d.name, 80),
    otherNames: strList(d.otherNames, 10),
    addresses: strList(d.addresses, 10),
    note: str(d.note, CUSTOMER_NOTE_MAX),
    orderCount: Math.max(0, Math.floor(Number(d.orderCount) || 0)),
    totalSpent: Math.max(0, Number(d.totalSpent) || 0),
    firstOrderAt: str(d.firstOrderAt, 40),
    lastOrderAt: str(d.lastOrderAt, 40),
  };
  if (typeof d.webOrderCount === "number") c.webOrderCount = Math.min(c.orderCount, Math.max(0, Math.floor(d.webOrderCount)));
  if (d.lastOrderId) c.lastOrderId = str(d.lastOrderId, 64);
  if (d.lastBranchId) c.lastBranchId = str(d.lastBranchId, 64);
  if (d.noteUpdatedByName) c.noteUpdatedByName = str(d.noteUpdatedByName, 120);
  if (d.nameLocked === true) c.nameLocked = true;
  const names = history(d.nameHistory);
  if (names.length) c.nameHistory = names;
  const addrs = history(d.addressHistory);
  if (addrs.length) c.addressHistory = addrs;
  const alt = strList(d.altPhones, 30);
  if (alt.length) c.altPhones = alt;
  if (d.mergedInto) c.mergedInto = str(d.mergedInto, 20);
  return c;
}

/**
 * Every customer, live. Works offline from this browser's copy (the POS
 * search never waits for the network). Merged-away numbers are left out.
 */
export function onCustomersSnapshot(
  callback: (customers: Customer[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  return onSnapshot(
    collection(getClientDb(), "customers"),
    (snap) => {
      callback(
        snap.docs
          .map((d) => asCustomer(d.id, d.data()))
          .filter((c) => !c.mergedInto)
          .sort((a, b) => b.lastOrderAt.localeCompare(a.lastOrderAt) || a.name.localeCompare(b.name)),
      );
    },
    (err) => onError?.(err),
  );
}

/**
 * The saved customer behind a phone, read directly (also through a merged
 * number) — for when the live list hasn't loaded. null = no saved customer.
 */
export async function fetchCustomerByPhone(rawPhone: string): Promise<Customer | null> {
  const key = phoneKey(rawPhone);
  if (!key) return null;
  const db = getClientDb();
  const snap = await getDoc(doc(db, "customers", key));
  const into = snap.exists() ? String(snap.get("mergedInto") ?? "") : "";
  if (into) {
    const owner = await getDoc(doc(db, "customers", into));
    return owner.exists() ? asCustomer(owner.id, owner.data()) : null;
  }
  if (snap.exists()) return asCustomer(snap.id, snap.data());
  const alt = await getDocs(query(collection(db, "customers"), where("altPhones", "array-contains", key), limit(1)));
  const d = alt.docs[0];
  return d ? asCustomer(d.id, d.data()) : null;
}

/**
 * Save the counter note for a phone number. Not awaited by checkout: offline
 * it waits in Firestore's own queue and goes up with the net.
 */
export function saveCustomerNote(rawPhone: string, note: string, user: AppUser): Promise<void> {
  const key = phoneKey(rawPhone);
  if (!key) return Promise.resolve();
  const write = setDoc(
    doc(getClientDb(), "customers", key),
    {
      phone: key,
      note: note.replace(/\s+/g, " ").trim().slice(0, CUSTOMER_NOTE_MAX),
      noteUpdatedBy: user.uid,
      // Must equal the profile's name or email exactly (rules); a name over 120 letters → the email.
      noteUpdatedByName: user.displayName && user.displayName.length <= 120 ? user.displayName : user.email || "",
      noteUpdatedAt: serverTimestamp(),
    },
    { merge: true },
  );
  // Logout waits for it: on a shared PC it must not go up under the next person's login.
  trackInventoryWrite(write);
  return write;
}

/**
 * A customer's orders (all their numbers), newest first. Staff ask per branch
 * they work at (the rules only let them read their branches' orders).
 */
export async function fetchCustomerOrders(
  phoneKeys: readonly string[],
  user: Pick<AppUser, "role" | "branchIds">,
): Promise<Order[]> {
  const keys = phoneKeys.slice(0, 30);
  if (keys.length === 0) return [];
  const col = collection(getClientDb(), "orders");
  const queries =
    user.role === "owner"
      ? [query(col, where("customerKey", "in", keys))]
      : user.branchIds.map((b) => query(col, where("branchId", "==", b), where("customerKey", "in", keys)));
  const snaps = await Promise.all(queries.map((q) => getDocs(q)));
  const byId = new Map<string, Order>();
  for (const s of snaps) for (const d of s.docs) byId.set(d.id, asOrder(d.id, d.data()));
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export type CustomerManageAction =
  | { action: "rename"; key: string; name: string | null }
  | {
      action: "edit";
      key: string;
      /** New main number ("" = unchanged). */
      phone?: string;
      name?: string;
      /** The name differs from the current one (set it as the owner's name). */
      nameChanged?: boolean;
      /** Also on every order of theirs: the name, and the new number on the old number's orders. */
      applyToOrders?: boolean;
    }
  | { action: "add"; phone: string; name: string; note?: string }
  | { action: "history"; key: string }
  | { action: "undo"; id: string }
  | { action: "merge"; from: string; into: string }
  | { action: "rebuild" };

/** One row of a customer's change history (the owner's edits / adds, and their undos). */
export type CustomerChange = {
  id: string;
  kind: "edit" | "add" | "undo";
  status: "pending" | "done" | "failed" | "undone";
  at: string;
  byName: string;
  keys: string[];
  before: { name: string; phone: string };
  after: { name: string; phone: string };
  applyToOrders: boolean;
  orders: number;
  undoneAt?: string;
  undoneByName?: string;
  undoOf?: string;
  skipped?: number;
  error?: string;
};

/** The server refused: this number is already a saved customer's. */
export class CustomerExistsError extends Error {
  constructor(
    message: string,
    readonly existing: { key: string; name: string },
  ) {
    super(message);
  }
}

/**
 * The saved customer a number belongs to, in this list (their own number or
 * another number of theirs). null = not saved.
 */
export function customerWithPhone(customers: readonly Customer[], rawPhone: string): Customer | null {
  const key = phoneKey(rawPhone);
  if (!key) return null;
  return customers.find((c) => c.id === key || c.altPhones?.includes(key)) ?? null;
}

/** Owner changes, done by the server (it rebuilds the numbers). Throws with the server's message. */
export async function manageCustomer(body: CustomerManageAction): Promise<unknown> {
  const token = await getClientAuth().currentUser?.getIdToken();
  const res = await apiFetch(
    "/api/customers/manage",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    },
    { timeoutMs: 120_000 },
  );
  const data = (await res.json().catch(() => null)) as {
    error?: string;
    code?: string;
    existing?: { key: string; name: string };
    result?: unknown;
  } | null;
  if (data?.code === "exists" && data.existing) throw new CustomerExistsError(data.error || "Already saved", data.existing);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data?.result;
}
