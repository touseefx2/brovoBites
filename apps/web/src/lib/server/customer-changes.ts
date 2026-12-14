import { FieldValue, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { formatPhone, phoneKey } from "@bravobites/domain";
import {
  addCustomer,
  changeCustomerPhone,
  CUSTOMERS,
  CustomerExistsError,
  reconcileCustomers,
  renameCustomer,
  renameCustomerOrders,
} from "@/lib/server/customers";

/**
 * The owner's customer changes, on record: who changed what and when, with
 * what every touched customer and order said before — so a mistake can be
 * undone from the customer's sheet. Written by the server only (clients
 * can't read or write this collection; the owner reads it through the API).
 */

export const CUSTOMER_CHANGES = "customerChanges";
/** Order rows per chunk doc (a doc holds at most 1 MB). */
const CHUNK = 300;
const IN_MAX = 30;

const str = (v: unknown) => (typeof v === "string" ? v : "");
const cleanName = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim().slice(0, 80);

export type ChangeBy = { uid: string; name: string };

/** One order as it was before the change (only the customer fields). */
type OrderBefore = {
  id: string;
  customerName: string | null;
  customerPhone: string | null;
  customerKey: string | null;
  nameBy: string | null;
};

/** What the owner sees in the history. */
export type CustomerChangeView = {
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

function view(id: string, d: DocumentData): CustomerChangeView {
  const pair = (v: unknown) => {
    const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    return { name: str(o.name), phone: str(o.phone) };
  };
  return {
    id,
    kind: d.kind === "add" ? "add" : d.kind === "undo" ? "undo" : "edit",
    status: ["pending", "done", "failed", "undone"].includes(d.status) ? d.status : "done",
    at: str(d.at),
    byName: str(d.byName),
    keys: ((d.keys as unknown[]) ?? []).map(str).filter(Boolean),
    before: pair(d.before),
    after: pair(d.after),
    applyToOrders: d.applyToOrders === true,
    orders: Number(d.orders) || 0,
    ...(d.undoneAt ? { undoneAt: str(d.undoneAt) } : {}),
    ...(d.undoneByName ? { undoneByName: str(d.undoneByName) } : {}),
    ...(d.undoOf ? { undoOf: str(d.undoOf) } : {}),
    ...(d.skipped ? { skipped: Number(d.skipped) || 0 } : {}),
    ...(d.error ? { error: str(d.error) } : {}),
  };
}

/** The customer docs a change may touch, as they are now (null = no doc). */
async function readDocs(db: Firestore, ids: readonly string[]): Promise<Record<string, DocumentData | null>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return {};
  const snaps = await db.getAll(...unique.map((id) => db.collection(CUSTOMERS).doc(id)));
  return Object.fromEntries(snaps.map((s) => [s.id, s.exists ? (s.data() ?? null) : null]));
}

async function ordersOf(db: Firestore, keys: readonly string[]): Promise<OrderBefore[]> {
  const list = [...new Set(keys.filter(Boolean))].slice(0, IN_MAX);
  if (list.length === 0) return [];
  const snap = await db.collection("orders").where("customerKey", "in", list).get();
  return snap.docs.map((d) => {
    const x = d.data();
    return {
      id: d.id,
      customerName: typeof x.customerName === "string" ? x.customerName : null,
      customerPhone: typeof x.customerPhone === "string" ? x.customerPhone : null,
      customerKey: typeof x.customerKey === "string" ? x.customerKey : null,
      nameBy: typeof x.nameBy === "string" ? x.nameBy : null,
    };
  });
}

/** Save the record (pending) with everything as it was. Returns its ref. */
async function openRecord(
  db: Firestore,
  fields: Record<string, unknown>,
  docsBefore: Record<string, DocumentData | null>,
  orders: OrderBefore[],
) {
  const ref = db.collection(CUSTOMER_CHANGES).doc();
  const chunks = Math.ceil(orders.length / CHUNK);
  const batch = db.batch();
  batch.set(ref, {
    ...fields,
    status: "pending",
    at: new Date().toISOString(),
    atServer: FieldValue.serverTimestamp(),
    // Merge stubs / docs that didn't exist are kept as null (restored as "no doc").
    docsBefore,
    orderChunks: chunks,
    orders: 0,
  });
  for (let i = 0; i < chunks; i++) {
    batch.set(ref.collection("orders").doc(String(i)), { rows: orders.slice(i * CHUNK, (i + 1) * CHUNK) });
  }
  await batch.commit();
  return ref;
}

/**
 * Owner: edit a customer (name and / or number, optionally on all their orders),
 * on record. Number first (the customer then lives under the new one), then the name.
 */
export async function editCustomerLogged(
  db: Firestore,
  input: { key: string; phone?: string; name?: string; nameChanged?: boolean; applyToOrders?: boolean },
  by: ChangeBy,
): Promise<{ key: string; orders: number; changeId: string }> {
  const from = phoneKey(input.key);
  if (!from) throw new Error("Not a phone number");
  const to = input.phone?.trim() ? phoneKey(input.phone) : from;
  if (!to) throw new Error("Not a phone number");
  const name = cleanName(input.name);
  const moveOrders = input.applyToOrders === true;
  const phoneChanged = to !== from;
  const renaming = Boolean(name) && input.nameChanged === true;
  const nameOnOrders = Boolean(name) && moveOrders;
  if (!phoneChanged && !renaming && !nameOnOrders) return { key: from, orders: 0, changeId: "" };

  const fromBefore = (await readDocs(db, [from]))[from];
  if (!fromBefore || str(fromBefore.mergedInto)) throw new Error("Customer not found");
  const alts = ((fromBefore.altPhones as unknown[]) ?? []).map(str).filter(Boolean);
  const docsBefore = await readDocs(db, [from, to, ...alts]);
  // Orders this may rewrite: the name goes on all their numbers' orders, a number on the old number's.
  const orders = moveOrders && (phoneChanged || nameOnOrders) ? await ordersOf(db, nameOnOrders ? [from, ...alts] : [from]) : [];

  const ref = await openRecord(
    db,
    {
      kind: "edit",
      byUid: by.uid,
      byName: by.name,
      keys: [...new Set([from, to])],
      before: { name: str(fromBefore.name), phone: from },
      after: { name: renaming ? name : str(fromBefore.name), phone: to },
      applyToOrders: moveOrders,
      // What the orders were changed to (undo reverts an order only while it still says this).
      wrote: {
        ...(moveOrders && phoneChanged ? { phoneFrom: from, phoneTo: to, phoneText: formatPhone(to) } : {}),
        ...(nameOnOrders ? { name } : {}),
      },
    },
    docsBefore,
    orders,
  );

  try {
    let key = from;
    let count = 0;
    if (phoneChanged) {
      const moved = await changeCustomerPhone(db, from, to, moveOrders);
      key = moved.key;
      count = moved.orders;
    }
    if (renaming) await renameCustomer(db, key, name);
    if (nameOnOrders) count = Math.max(count, await renameCustomerOrders(db, key, name));
    await ref.update({ status: "done", orders: count });
    return { key, orders: count, changeId: ref.id };
  } catch (err) {
    // Refused before anything was written: nothing to keep. Otherwise kept (undo still works).
    if (err instanceof CustomerExistsError) await db.recursiveDelete(ref).catch(() => {});
    else await ref.update({ status: "failed", error: err instanceof Error ? err.message.slice(0, 300) : "Failed" }).catch(() => {});
    throw err;
  }
}

/** Owner: add a customer by hand, on record. */
export async function addCustomerLogged(
  db: Firestore,
  input: { phone: string; name: string; note?: string },
  by: ChangeBy,
) {
  const key = phoneKey(input.phone);
  if (!key) throw new Error("Not a phone number");
  const ref = await openRecord(
    db,
    {
      kind: "add",
      byUid: by.uid,
      byName: by.name,
      keys: [key],
      before: { name: "", phone: "" },
      after: { name: cleanName(input.name), phone: key },
      applyToOrders: false,
    },
    { [key]: null },
    [],
  );
  try {
    const result = await addCustomer(db, input, by);
    await ref.update({ status: "done" });
    return result;
  } catch (err) {
    await db.recursiveDelete(ref).catch(() => {});
    throw err;
  }
}

/** One customer's changes (any of their numbers), newest first. */
export async function listCustomerChanges(db: Firestore, rawKey: string): Promise<CustomerChangeView[]> {
  const key = phoneKey(rawKey);
  if (!key) return [];
  const doc = (await db.collection(CUSTOMERS).doc(key).get()).data();
  const keys = [key, ...((doc?.altPhones as unknown[]) ?? []).map(str).filter(Boolean)].slice(0, IN_MAX);
  const snap = await db.collection(CUSTOMER_CHANGES).where("keys", "array-contains-any", keys).get();
  // A number they had in these changes (moved away and back): its changes are theirs too.
  const more = [...new Set(snap.docs.flatMap((d) => ((d.data().keys as unknown[]) ?? []).map(str)))]
    .filter((k) => k && !keys.includes(k))
    .slice(0, IN_MAX);
  const extra = more.length ? (await db.collection(CUSTOMER_CHANGES).where("keys", "array-contains-any", more).get()).docs : [];
  const byId = new Map([...snap.docs, ...extra].map((d) => [d.id, d]));
  return [...byId.values()]
    .map((d) => view(d.id, d.data()))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 50);
}

/**
 * Owner: undo a change — the customers as they were, and each order back to what it
 * said, unless that order was changed again since (then it is left, and counted as
 * skipped). Only the newest change of those numbers can be undone (an older one
 * would undo the newer ones' work too). A note written since stays.
 */
export async function undoCustomerChange(
  db: Firestore,
  id: string,
  by: ChangeBy,
): Promise<{ restored: number; skipped: number; keys: string[] }> {
  const ref = db.collection(CUSTOMER_CHANGES).doc(id);
  const snap = await ref.get();
  const rec = snap.data();
  if (!rec) throw new Error("Change not found");
  if (rec.kind === "undo") throw new Error("An undo can't be undone — make the change again");
  if (rec.status === "undone") throw new Error("Already undone");
  if (rec.status === "pending") {
    // Still running (or the server stopped mid-way): give it a minute.
    const at = Date.parse(str(rec.at));
    if (Number.isFinite(at) && Date.now() - at < 120_000) throw new Error("This change is still being saved — try again in a minute");
  }
  const keys = ((rec.keys as unknown[]) ?? []).map(str).filter(Boolean);
  const newer = await db.collection(CUSTOMER_CHANGES).where("keys", "array-contains-any", keys.slice(0, IN_MAX)).get();
  const later = newer.docs.find(
    (d) => d.id !== id && str(d.data().at) > str(rec.at) && d.data().kind !== "undo" && d.data().status !== "undone",
  );
  if (later) throw new Error("A newer change of this customer must be undone first");

  // Orders: back to what they said, while they still say what this change wrote.
  const wrote = (rec.wrote ?? {}) as Record<string, unknown>;
  const phoneTo = str(wrote.phoneTo);
  const newName = str(wrote.name);
  const rows: OrderBefore[] = [];
  for (let i = 0; i < (Number(rec.orderChunks) || 0); i++) {
    const c = await ref.collection("orders").doc(String(i)).get();
    rows.push(...(((c.data()?.rows as OrderBefore[]) ?? [])));
  }
  let restored = 0;
  let skipped = 0;
  const writes: { ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown> }[] = [];
  const val = (v: string | null) => (v === null ? FieldValue.delete() : v);
  for (let i = 0; i < rows.length; i += 100) {
    const part = rows.slice(i, i + 100);
    const live = await db.getAll(...part.map((r) => db.collection("orders").doc(r.id)));
    part.forEach((r, j) => {
      const now = live[j]?.data();
      if (!now) return; // deleted since
      const data: Record<string, unknown> = {};
      let changedSince = false;
      if (phoneTo && r.customerKey !== phoneTo) {
        if (str(now.customerKey) === phoneTo) {
          data.customerPhone = val(r.customerPhone);
          data.customerKey = val(r.customerKey);
        } else if (str(now.customerKey) !== (r.customerKey ?? "")) changedSince = true;
      }
      if (newName && r.customerName !== newName) {
        if (str(now.customerName) === newName) {
          data.customerName = val(r.customerName);
          data.nameBy = val(r.nameBy);
        } else if (str(now.customerName) !== (r.customerName ?? "")) changedSince = true;
      }
      if (Object.keys(data).length > 0) {
        writes.push({ ref: live[j]!.ref, data });
        restored++;
      }
      // Partly or not put back (changed again since): the owner is told how many.
      if (changedSince) skipped++;
    });
  }
  for (let i = 0; i < writes.length; i += 400) {
    const batch = db.batch();
    for (const w of writes.slice(i, i + 400)) batch.update(w.ref, w.data);
    await batch.commit();
  }

  // Customers: as they were. A note written since moves back with them.
  const before = (rec.docsBefore ?? {}) as Record<string, DocumentData | null>;
  const current = await readDocs(db, Object.keys(before));
  const mainAfter = keys.length > 1 ? keys[1]! : keys[0]!;
  const mainBefore = str(rec.before?.phone) || keys[0]!;
  const noteNow = current[mainAfter] && !str(current[mainAfter]!.mergedInto) ? current[mainAfter]! : null;
  const batch = db.batch();
  for (const [docId, data] of Object.entries(before)) {
    const r = db.collection(CUSTOMERS).doc(docId);
    if (!data) {
      batch.delete(r);
      continue;
    }
    const carry =
      docId === mainBefore && noteNow && str(noteNow.note) !== str(data.note)
        ? {
            note: str(noteNow.note),
            ...(noteNow.noteUpdatedBy ? { noteUpdatedBy: noteNow.noteUpdatedBy } : {}),
            ...(noteNow.noteUpdatedByName ? { noteUpdatedByName: noteNow.noteUpdatedByName } : {}),
            ...(noteNow.noteUpdatedAt ? { noteUpdatedAt: noteNow.noteUpdatedAt } : {}),
          }
        : {};
    batch.set(r, { ...data, ...carry });
  }
  const at = new Date().toISOString();
  batch.update(ref, { status: "undone", undoneAt: at, undoneBy: by.uid, undoneByName: by.name, skipped });
  batch.set(db.collection(CUSTOMER_CHANGES).doc(), {
    kind: "undo",
    status: "done",
    undoOf: id,
    at,
    atServer: FieldValue.serverTimestamp(),
    byUid: by.uid,
    byName: by.name,
    keys,
    before: rec.after ?? {},
    after: rec.before ?? {},
    applyToOrders: rec.applyToOrders === true,
    orders: restored,
    skipped,
  });
  await batch.commit();
  // Numbers from the orders as they are now (a sale since counts where it belongs).
  const alts = Object.values(before).flatMap((d) => ((d?.altPhones as unknown[]) ?? []).map(str));
  await reconcileCustomers(db, [...keys, ...alts]);
  return { restored, skipped, keys };
}
