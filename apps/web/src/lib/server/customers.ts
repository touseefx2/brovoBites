import { FieldValue, Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";
import {
  CUSTOMER_MAX_OTHER_NAMES,
  formatPhone,
  historyMerge,
  otherNamesFor,
  phoneKey,
  type CustomerHistoryEntry,
  statsFromOrders,
  type CustomerOrderLike,
  type CustomerStats,
} from "@bravobites/domain";

/**
 * Customers on the server (admin SDK). A customer's numbers are always
 * rebuilt from their orders (statsFromOrders) — never "+1 per sale" — so a
 * sale uploaded twice, a cancel, refund, edit or a phone changed later can't
 * leave them wrong, and running it again changes nothing.
 *
 * What only people write stays as it is: the note, a name the owner set by
 * hand, merged numbers.
 */

export const CUSTOMERS = "customers";
/** Firestore `in` takes at most 30 values. */
const IN_MAX = 30;
/** Where the hourly safety net remembers how far it got (server-only; rules deny clients). */
const CRON_STATE = { collection: "serverState", doc: "customersCron" } as const;
/** How many merge stubs to follow at most (a merge keeps it to one). */
const MAX_HOPS = 10;

const str = (v: unknown) => (typeof v === "string" ? v : "");

function asOrderLike(id: string, d: DocumentData): CustomerOrderLike {
  return {
    id,
    createdAt: str(d.createdAt),
    status: str(d.status),
    total: Number(d.total) || 0,
    refundAmount: Number(d.refundAmount) || 0,
    customerName: str(d.customerName),
    altCustomerName: str(d.altCustomerName),
    deliveryAddress: str(d.deliveryAddress),
    // A web sale's name / address the counter changed: written by staff, not the customer.
    ...(d.nameBy === "counter" ? { nameBy: "counter" as const } : {}),
    ...(d.addressBy === "counter" ? { addressBy: "counter" as const } : {}),
    branchId: str(d.branchId),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Names the owner set by hand, newest first (older docs: only `name` with nameLocked). */
function ownerNamesOf(data: DocumentData | undefined): string[] {
  const list = Array.isArray(data?.ownerNames) ? (data!.ownerNames as unknown[]).map(str).filter(Boolean) : [];
  if (list.length) return list;
  return data?.nameLocked && str(data?.name) ? [str(data.name)] : [];
}

/** The owner's hand-set names with when (newest first). Older docs: ownerNames, the first with nameSetAt. */
function ownerLogOf(data: DocumentData | undefined): { value: string; at: string }[] {
  const log = Array.isArray(data?.ownerNameLog)
    ? (data!.ownerNameLog as unknown[])
        .map((e) => (e && typeof e === "object" ? (e as Record<string, unknown>) : {}))
        .map((e) => ({ value: str(e.value), at: str(e.at) }))
        .filter((e) => e.value)
    : [];
  if (log.length) return log;
  return ownerNamesOf(data).map((value, i) => ({ value, at: i === 0 ? str(data?.nameSetAt) : "" }));
}

/**
 * When the owner set their name. Docs from before nameSetAt was kept have no time: the
 * lock then held over every order the doc knew of (lastOrderAt — counted orders only), and
 * over cancelled ones too (the old rebuild skipped them). So: a counted order newer than
 * the doc's lastOrderAt is a newer order (it leads); otherwise the lock counts from the
 * newest order now.
 */
function ownerSetAt(data: DocumentData | undefined, stats: CustomerStats): string {
  const at = str(data?.nameSetAt);
  if (at || !data?.nameLocked) return at;
  const known = str(data.lastOrderAt);
  const newestCounted = stats.orderCount > 0 ? stats.lastOrderAt : "";
  if (newestCounted > known) return known;
  return stats.newestAt > known ? stats.newestAt : known;
}

/**
 * The stats fields a customer doc gets from their orders. Owner rule: the latest order's
 * name and delivery address are the main ones; older names / addresses stay as history
 * (otherNames, addresses after the first). A name the owner set by hand leads only until
 * a newer order: whichever came last — the owner's name or an order — is the main name,
 * and every earlier name (the owner's too) stays in otherNames. Decided from the times
 * alone (an order that later leaves this number gives the lead back); only the owner's
 * "Use order name" (ownerCleared) stops their name leading. nameLocked is written for
 * display only — never read here as "the owner's name leads".
 */
export function statsDoc(key: string, data: DocumentData | undefined, stats: CustomerStats) {
  const ownerNames = ownerNamesOf(data);
  const ownerAt = ownerSetAt(data, stats);
  const ownerLeads = ownerNames.length > 0 && !data?.ownerCleared && Boolean(ownerAt) && stats.newestAt <= ownerAt;
  const name = ownerLeads ? ownerNames[0]! : stats.name;
  const otherNames = otherNamesFor(
    name,
    ownerLeads ? [stats.name, ...stats.otherNames, ...ownerNames.slice(1)] : [...stats.otherNames, ...ownerNames],
  );
  // Who wrote each name and when: orders (website / counter) and the owner (Admin).
  const owned: CustomerHistoryEntry[] = ownerLogOf(data).map((e) => ({ value: e.value, at: e.at, by: "owner" }));
  const history = historyMerge([...stats.nameLog, ...owned]);
  // The main name first, whatever its time.
  const nameHistory = [
    ...history.filter((e) => e.value.toLowerCase() === name.toLowerCase()),
    ...history.filter((e) => e.value.toLowerCase() !== name.toLowerCase()),
  ];
  return {
    phone: key,
    name,
    otherNames,
    nameHistory,
    addressHistory: stats.addressLog,
    addresses: stats.addresses,
    orderCount: stats.orderCount,
    webOrderCount: stats.webOrderCount,
    totalSpent: stats.totalSpent,
    firstOrderAt: stats.firstOrderAt,
    lastOrderAt: stats.lastOrderAt,
    lastOrderId: stats.lastOrderId,
    lastBranchId: stats.lastBranchId,
    ...(ownerNames.length ? { ownerNames, nameSetAt: ownerAt, nameLocked: ownerLeads } : {}),
  };
}

/** What to do with a customer doc given their orders' stats: write these fields, delete, or nothing. */
function plan(key: string, data: DocumentData | undefined, stats: CustomerStats | null):
  | { op: "set"; fields: Record<string, unknown> }
  | { op: "delete" }
  | { op: "none" } {
  // A merged number's stub only points to its customer: never counted, never removed.
  if (str(data?.mergedInto)) return { op: "none" };
  if (!stats) {
    if (!data) return { op: "none" };
    // No order counts any more: keep a customer someone wrote a note for, named, or merged
    // numbers into (their stubs point here); drop the rest.
    if (str(data.note) || data.nameLocked || ownerNamesOf(data).length > 0 || ((data.altPhones as unknown[] | undefined)?.length ?? 0) > 0) {
      return data.orderCount === 0 && data.totalSpent === 0
        ? { op: "none" }
        : { op: "set", fields: { orderCount: 0, webOrderCount: 0, totalSpent: 0 } };
    }
    return { op: "delete" };
  }
  const next = statsDoc(key, data, stats);
  const unchanged = data && (Object.keys(next) as (keyof typeof next)[]).every((k) => same(data[k], next[k]));
  return unchanged ? { op: "none" } : { op: "set", fields: next };
}

export type ReconcileResult = { key: string; status: "updated" | "unchanged" | "removed" | "none"; into?: string };

/**
 * Rebuild one customer from their orders, in a transaction: two runs at once
 * (two PCs, the cron) can't write older numbers over newer ones.
 */
export async function reconcileCustomer(db: Firestore, rawKey: string): Promise<ReconcileResult> {
  const asked = phoneKey(rawKey);
  if (!asked) return { key: rawKey, status: "none" };
  return db.runTransaction(async (tx) => {
    // The customer this number belongs to now (follows owner merges; a merge points every
    // stub straight at the kept customer, so this is one hop — more only for old data).
    let key = asked;
    let snap = await tx.get(db.collection(CUSTOMERS).doc(key));
    const seen = new Set([key]);
    while (str(snap.data()?.mergedInto) && !seen.has(str(snap.data()?.mergedInto)) && seen.size <= MAX_HOPS) {
      key = str(snap.data()!.mergedInto);
      seen.add(key);
      snap = await tx.get(db.collection(CUSTOMERS).doc(key));
    }
    const data = snap.data();
    // Still on a stub (a loop or a very long chain): write nothing rather than onto the stub.
    if (str(data?.mergedInto)) return { key: asked, status: "none" as const };
    const phones = [key, ...((data?.altPhones as unknown[]) ?? []).map(str).filter(Boolean)].slice(0, IN_MAX);
    const orders = await tx.get(db.collection("orders").where("customerKey", "in", phones));
    const p = plan(key, data, statsFromOrders(orders.docs.map((d) => asOrderLike(d.id, d.data()))));
    const ref = db.collection(CUSTOMERS).doc(key);
    const into = key !== asked ? { into: key } : {};
    if (p.op === "none") return { key: asked, status: data ? "unchanged" : "none", ...into };
    if (p.op === "delete") {
      tx.delete(ref);
      return { key: asked, status: "removed", ...into };
    }
    tx.set(ref, { ...p.fields, statsUpdatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { key: asked, status: "updated", ...into };
  });
}

/** Rebuild several customers (each once). */
export async function reconcileCustomers(db: Firestore, keys: readonly string[]): Promise<ReconcileResult[]> {
  const unique = [...new Set(keys.map(phoneKey).filter(Boolean))];
  const out: ReconcileResult[] = [];
  // A few at a time: quick for a PC's handful, gentle on the database for many.
  for (let i = 0; i < unique.length; i += 8) {
    out.push(...(await Promise.all(unique.slice(i, i + 8).map((k) => reconcileCustomer(db, k)))));
  }
  return out;
}

/**
 * Hourly safety net: customers of orders that reached the cloud or were
 * changed since the last run (a watermark, so each order is looked at about
 * once — not re-read every hour). Catches an update a PC couldn't send.
 *
 * Edits, cancels, refunds and deletes made offline carry the time they were
 * made, not when they reached the cloud — their activity log rows carry the
 * cloud time (syncedAtServer / createdAtServer) and the bill before / after,
 * so the old number of a phone change and a deleted order's customer are
 * found too.
 */
export async function reconcileChangedCustomers(db: Firestore, now = new Date()): Promise<{ keys: number; changed: number }> {
  const stateRef = db.collection(CRON_STATE.collection).doc(CRON_STATE.doc);
  const last = (await stateRef.get()).data()?.lastRunAt;
  const sinceMs = last instanceof Timestamp ? last.toMillis() - 10 * 60_000 : now.getTime() - 48 * 3600_000;
  const since = Timestamp.fromMillis(sinceMs);
  const [synced, created, edited, logSynced, logCreated] = await Promise.all([
    db.collection("orders").where("syncedAtServer", ">=", since).get(),
    db.collection("orders").where("createdAtServer", ">=", since).get(),
    db.collection("orders").where("updatedAt", ">=", new Date(sinceMs).toISOString()).get(),
    db.collection("activityLogs").where("syncedAtServer", ">=", since).get(),
    db.collection("activityLogs").where("createdAtServer", ">=", since).get(),
  ]);
  const keys = new Set<string>();
  const add = (phone: unknown) => {
    const k = phoneKey(str(phone));
    if (k) keys.add(k);
  };
  // An order written by an older app (still cached on a counter PC) may have no customerKey,
  // or an old one after a phone edit: put the right one on it first, so the rebuild counts it.
  const fixes = new Map<string, { ref: FirebaseFirestore.DocumentReference; key: string }>();
  for (const d of [...synced.docs, ...created.docs, ...edited.docs]) {
    const key = phoneKey(str(d.data().customerPhone));
    const had = str(d.data().customerKey);
    if (key) keys.add(key);
    if (had) keys.add(had);
    if (had !== key) fixes.set(d.id, { ref: d.ref, key });
  }
  const fixList = [...fixes.values()];
  for (let i = 0; i < fixList.length; i += 400) {
    const batch = db.batch();
    for (const { ref, key } of fixList.slice(i, i + 400)) batch.update(ref, { customerKey: key || FieldValue.delete() });
    await batch.commit().catch((e) => console.warn("[customers] order keys not fixed", e));
  }
  for (const d of [...logSynced.docs, ...logCreated.docs]) {
    const log = d.data();
    if (log.entityType !== "order") continue;
    add(log.change?.before?.customerPhone);
    add(log.change?.after?.customerPhone);
  }
  const res = await reconcileCustomers(db, [...keys]);
  await stateRef.set({ lastRunAt: Timestamp.fromDate(now) }, { merge: true });
  return { keys: keys.size, changed: res.filter((r) => r.status === "updated" || r.status === "removed").length };
}

/**
 * Every customer from every order, in one pass (owner "Recount", first setup):
 * orders read once, grouped in memory, only changed customers written.
 * Orders with a phone but no customerKey (made before keys existed) get it.
 * `dryRun`: count only, write nothing.
 */
export async function rebuildAllCustomers(
  db: Firestore,
  opts: { dryRun?: boolean } = {},
): Promise<{ orders: number; keyed: number; customers: number; updated: number; removed: number }> {
  const [orders, existing] = await Promise.all([db.collection("orders").get(), db.collection(CUSTOMERS).get()]);
  const docs = new Map(existing.docs.map((d) => [d.id, d.data()]));
  const readAt = new Map(existing.docs.map((d) => [d.id, d.updateTime]));
  // A number's customer now: merged stubs and other numbers point to the one kept.
  const altOwner = new Map<string, string>();
  for (const [id, d] of docs) for (const alt of (d.altPhones as unknown[]) ?? []) if (str(alt)) altOwner.set(str(alt), id);
  const target = (key: string): string => {
    let k = altOwner.get(key) ?? key;
    for (let i = 0; i < MAX_HOPS && str(docs.get(k)?.mergedInto); i++) k = str(docs.get(k)!.mergedInto);
    return k;
  };

  const writes: {
    kind: "create" | "update" | "delete";
    ref: FirebaseFirestore.DocumentReference;
    data?: Record<string, unknown>;
    /** A customer doc as it was read: the write applies only if nobody changed it since. */
    readAt?: Timestamp;
    customer?: string;
  }[] = [];
  const groups = new Map<string, CustomerOrderLike[]>();
  let keyed = 0;
  for (const d of orders.docs) {
    const data = d.data();
    const key = phoneKey(str(data.customerPhone));
    if (!key) continue;
    if (data.customerKey !== key) {
      keyed++;
      writes.push({ kind: "update", ref: d.ref, data: { customerKey: key } });
    }
    const t = target(key);
    const list = groups.get(t) ?? [];
    list.push(asOrderLike(d.id, data));
    groups.set(t, list);
  }

  let updated = 0;
  let removed = 0;
  const keys = new Set<string>([...groups.keys(), ...[...docs.keys()].filter((k) => !str(docs.get(k)?.mergedInto))]);
  for (const key of keys) {
    const p = plan(key, docs.get(key), statsFromOrders(groups.get(key) ?? []));
    const ref = db.collection(CUSTOMERS).doc(key);
    const at = readAt.get(key);
    if (p.op === "set") {
      updated++;
      const data = { ...p.fields, statsUpdatedAt: FieldValue.serverTimestamp() };
      writes.push(at ? { kind: "update", ref, data, readAt: at, customer: key } : { kind: "create", ref, data, customer: key });
    } else if (p.op === "delete") {
      removed++;
      writes.push({ kind: "delete", ref, readAt: at, customer: key });
    }
  }

  if (!opts.dryRun) {
    // Each write on its own, guarded by the time its customer was read: a note saved, a
    // merge or a sale counted while this ran makes that write fail instead of undoing it —
    // that customer is then rebuilt on its own (in a transaction) from the fresh doc.
    const stale = new Set<string>();
    const bw = db.bulkWriter();
    bw.onWriteError((e) => {
      const failed = writes.find((w) => w.ref.path === e.documentRef.path && w.customer);
      if (failed?.customer && (e.code === 9 || e.code === 6 || e.code === 5)) {
        stale.add(failed.customer); // FAILED_PRECONDITION / ALREADY_EXISTS / NOT_FOUND
        return false;
      }
      return e.failedAttempts < 3;
    });
    const errors: unknown[] = [];
    for (const w of writes) {
      const pre = w.readAt ? { lastUpdateTime: w.readAt } : undefined;
      const done =
        w.kind === "create"
          ? bw.create(w.ref, w.data!)
          : w.kind === "update"
            ? pre
              ? bw.update(w.ref, w.data!, pre)
              : bw.update(w.ref, w.data!)
            : pre
              ? bw.delete(w.ref, pre)
              : bw.delete(w.ref);
      done.catch((e) => {
        if (!w.customer || !stale.has(w.customer)) errors.push(e);
      });
    }
    await bw.close();
    if (stale.size > 0) await reconcileCustomers(db, [...stale]);
    if (errors.length > 0) throw errors[0];
  }
  return { orders: orders.size, keyed, customers: groups.size, updated, removed };
}

/**
 * Merge: the names the owner set by hand on `from` join `into`'s (history, otherNames).
 * `into`'s own stay first — its main hand-set name and nameSetAt don't change. {} when
 * `from` has none.
 */
export function mergedOwnerNames(
  intoData: DocumentData | undefined,
  fromData: DocumentData | undefined,
): { ownerNames: string[]; ownerNameLog: { value: string; at: string }[] } | Record<string, never> {
  const fromLog = ownerLogOf(fromData);
  if (fromLog.length === 0) return {};
  const lowerOf = (v: string) => v.toLowerCase();
  const intoNames = ownerNamesOf(intoData);
  const ownerNames = [...intoNames, ...fromLog.map((e) => e.value)]
    .filter((v, i, all) => all.findIndex((x) => lowerOf(x) === lowerOf(v)) === i)
    .slice(0, CUSTOMER_MAX_OTHER_NAMES);
  const seen = new Set<string>();
  const ownerNameLog = [...ownerLogOf(intoData), ...fromLog]
    // Newest first (unknown times last); each name once.
    .sort((a, b) => (a.at && b.at ? b.at.localeCompare(a.at) : a.at ? -1 : b.at ? 1 : 0))
    .filter((e) => (seen.has(lowerOf(e.value)) ? false : (seen.add(lowerOf(e.value)), true)))
    .slice(0, CUSTOMER_MAX_OTHER_NAMES);
  return { ownerNames, ownerNameLog };
}

/** Owner: merge customer `from` into `into` (two numbers, one person). */
export async function mergeCustomers(db: Firestore, fromRaw: string, intoRaw: string): Promise<ReconcileResult> {
  const from = phoneKey(fromRaw);
  const into = phoneKey(intoRaw);
  if (!from || !into || from === into) throw new Error("Pick two different customers");
  const fromRef = db.collection(CUSTOMERS).doc(from);
  const intoRef = db.collection(CUSTOMERS).doc(into);
  await db.runTransaction(async (tx) => {
    const [f, t] = await Promise.all([tx.get(fromRef), tx.get(intoRef)]);
    const fd = f.data() ?? {};
    const td = t.data() ?? {};
    // Merging a number twice (or into a merged one) would count its orders twice.
    if (str(fd.mergedInto)) throw new Error("This number was already merged into another customer");
    if (str(td.mergedInto)) throw new Error("That customer was merged into another one");
    if (((td.altPhones as unknown[]) ?? []).map(str).includes(from)) throw new Error("Already merged");
    const alt = [...new Set([...((td.altPhones as unknown[]) ?? []).map(str), from, ...((fd.altPhones as unknown[]) ?? []).map(str)])]
      .filter((p) => p && p !== into);
    // One customer's numbers are read in one query (Firestore `in`: 30 values).
    if (alt.length > IN_MAX - 1) throw new Error(`A customer can have at most ${IN_MAX} numbers`);
    const notes = [str(td.note), str(fd.note)].filter(Boolean);
    tx.set(
      intoRef,
      {
        phone: into,
        altPhones: alt,
        ...(notes.length > 1 ? { note: notes.join(" · ").slice(0, 300) } : notes[0] ? { note: notes[0] } : {}),
        ...mergedOwnerNames(td, fd),
      },
      { merge: true },
    );
    // A stub that points to the kept customer: later sales on this number count there
    // (replaces the whole doc — its numbers, note and hand-set names moved to `into` above).
    tx.set(fromRef, { phone: from, mergedInto: into, mergedAt: FieldValue.serverTimestamp() });
    // Numbers merged into `from` earlier now point straight here too (one hop, never a chain).
    for (const old of ((fd.altPhones as unknown[]) ?? []).map(str)) {
      if (old && old !== into && old !== from) {
        tx.set(db.collection(CUSTOMERS).doc(old), { phone: old, mergedInto: into }, { merge: true });
      }
    }
  });
  return reconcileCustomer(db, into);
}

/**
 * Owner: set a customer's name by hand. It is the main name until a newer order comes
 * (that order's name then leads; this one stays in the history). null: back to the
 * name on their newest order now (the owner's names stay in the history).
 */
export async function renameCustomer(db: Firestore, rawKey: string, name: string | null): Promise<ReconcileResult> {
  const key = phoneKey(rawKey);
  if (!key) throw new Error("Not a phone number");
  const clean = (name ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const ref = db.collection(CUSTOMERS).doc(key);
  await db.runTransaction(async (tx) => {
    const data = (await tx.get(ref)).data();
    const before = ownerNamesOf(data);
    if (!clean) {
      // "Use order name": the owner's names stop leading (kept in the history) until a new rename.
      tx.set(ref, { phone: key, ...(before.length ? { ownerNames: before } : {}), nameLocked: false, ownerCleared: true }, { merge: true });
      return;
    }
    const ownerNames = [clean, ...before.filter((n) => n.toLowerCase() !== clean.toLowerCase())].slice(0, CUSTOMER_MAX_OTHER_NAMES);
    const at = new Date().toISOString();
    // When each hand-set name was set (the history shows "Admin · date").
    const ownerNameLog = [
      { value: clean, at },
      ...ownerLogOf(data).filter((e) => e.value.toLowerCase() !== clean.toLowerCase()),
    ].slice(0, CUSTOMER_MAX_OTHER_NAMES);
    tx.set(
      ref,
      { phone: key, name: clean, nameLocked: true, ownerNames, ownerNameLog, nameSetAt: at, ownerCleared: FieldValue.delete() },
      { merge: true },
    );
  });
  return reconcileCustomer(db, key);
}

/** A clean name as the owner typed it ("" when blank). */
const cleanName = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim().slice(0, 80);

/** Thrown when a number already belongs to a saved customer (the route answers 409 with it). */
export class CustomerExistsError extends Error {
  constructor(
    readonly existing: { key: string; name: string },
  ) {
    super(`This number is already saved${existing.name ? `: ${existing.name}` : ""} (${existing.key})`);
  }
}

/**
 * The saved customer a number belongs to now — its own doc, the customer a merged
 * stub points to, or the one that has it among their other numbers. null = free.
 */
async function customerOwning(
  db: Firestore,
  tx: FirebaseFirestore.Transaction,
  key: string,
): Promise<{ key: string; name: string } | null> {
  const snap = await tx.get(db.collection(CUSTOMERS).doc(key));
  const into = str(snap.data()?.mergedInto);
  if (into) {
    const owner = await tx.get(db.collection(CUSTOMERS).doc(into));
    return { key: into, name: str(owner.data()?.name) };
  }
  if (snap.exists) return { key, name: str(snap.data()?.name) };
  const alt = await tx.get(db.collection(CUSTOMERS).where("altPhones", "array-contains", key).limit(1));
  const d = alt.docs[0];
  return d ? { key: d.id, name: str(d.data().name) } : null;
}

/** Write `fields` on every order of these numbers (batches of 400). How many orders. */
async function updateOrdersOf(
  db: Firestore,
  keys: readonly string[],
  fields: (d: DocumentData) => Record<string, unknown> | null,
): Promise<number> {
  const list = [...new Set(keys.filter(Boolean))].slice(0, IN_MAX);
  if (list.length === 0) return 0;
  const snap = await db.collection("orders").where("customerKey", "in", list).get();
  // Not marked as an order edit (updatedAt): the sale itself didn't change, only whose it is.
  const writes = snap.docs.flatMap((d) => {
    const data = fields(d.data());
    return data ? [{ ref: d.ref, data }] : [];
  });
  for (let i = 0; i < writes.length; i += 400) {
    const batch = db.batch();
    for (const w of writes.slice(i, i + 400)) batch.update(w.ref, w.data);
    await batch.commit();
  }
  return writes.length;
}

/**
 * Owner: a customer typed in by hand (no order yet). Refused when the number is
 * already someone's (their own, a merged one, or another number of theirs).
 */
export async function addCustomer(
  db: Firestore,
  input: { phone: string; name: string; note?: string },
  by: { uid: string; name: string },
): Promise<ReconcileResult> {
  const key = phoneKey(input.phone);
  if (!key) throw new Error("Not a phone number");
  const name = cleanName(input.name);
  if (!name) throw new Error("Enter a name");
  const note = (input.note ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const ref = db.collection(CUSTOMERS).doc(key);
  await db.runTransaction(async (tx) => {
    const taken = await customerOwning(db, tx, key);
    if (taken) throw new CustomerExistsError(taken);
    const at = new Date().toISOString();
    tx.create(ref, {
      phone: key,
      name,
      otherNames: [],
      addresses: [],
      orderCount: 0,
      webOrderCount: 0,
      totalSpent: 0,
      firstOrderAt: "",
      lastOrderAt: "",
      // A name the owner set: it leads until their first order (like a rename).
      nameLocked: true,
      ownerNames: [name],
      ownerNameLog: [{ value: name, at }],
      nameSetAt: at,
      addedByHand: true,
      addedAt: FieldValue.serverTimestamp(),
      ...(note ? { note, noteUpdatedBy: by.uid, noteUpdatedByName: by.name, noteUpdatedAt: FieldValue.serverTimestamp() } : {}),
    });
  });
  // Orders already on this number (none saved as a customer yet) count at once.
  return reconcileCustomer(db, key);
}

/**
 * Owner: give a customer another main number. `moveOrders`: their orders on the old
 * number get the new one too (receipts, history) and the old number is let go;
 * otherwise the orders stay as they are and the old number becomes one of the
 * customer's other numbers (still counted, later sales on it count here). Refused
 * when the new number is already another customer's (merge them instead).
 */
export async function changeCustomerPhone(
  db: Firestore,
  rawFrom: string,
  rawTo: string,
  moveOrders: boolean,
): Promise<{ key: string; orders: number }> {
  const from = phoneKey(rawFrom);
  const to = phoneKey(rawTo);
  if (!from || !to) throw new Error("Not a phone number");
  if (from === to) return { key: from, orders: 0 };
  const fromRef = db.collection(CUSTOMERS).doc(from);
  const toRef = db.collection(CUSTOMERS).doc(to);
  await db.runTransaction(async (tx) => {
    const f = await tx.get(fromRef);
    const fd = f.data();
    if (!fd || str(fd.mergedInto)) throw new Error("Customer not found");
    const taken = await customerOwning(db, tx, to);
    // One of their own other numbers may become the main one.
    if (taken && taken.key !== from) throw new CustomerExistsError(taken);
    const oldAlts = ((fd.altPhones as unknown[]) ?? []).map(str).filter((p) => p && p !== to && p !== from);
    const altPhones = moveOrders ? oldAlts : [from, ...oldAlts];
    if (altPhones.length > IN_MAX - 1) throw new Error(`A customer can have at most ${IN_MAX} numbers`);
    // Everything moves (note, hand-set names, stats — rebuilt below), under the new number.
    const { mergedInto: _m, mergedAt: _a, ...rest } = fd;
    void _m;
    void _a;
    tx.set(toRef, { ...rest, phone: to, altPhones, numberChangedAt: FieldValue.serverTimestamp() });
    if (moveOrders) tx.delete(fromRef);
    else tx.set(fromRef, { phone: from, mergedInto: to, mergedAt: FieldValue.serverTimestamp() });
    // Their other numbers now point at the new one.
    for (const old of oldAlts) tx.set(db.collection(CUSTOMERS).doc(old), { phone: old, mergedInto: to }, { merge: true });
  });
  const phone = formatPhone(to);
  const orders = moveOrders
    ? await updateOrdersOf(db, [from], () => ({ customerPhone: phone, customerKey: to }))
    : 0;
  // Both: a sale counted on the old number while this ran ends up in the right place.
  await reconcileCustomers(db, [to, from]);
  return { key: to, orders };
}

/**
 * Owner: this name on every order of the customer (all their numbers) — receipts,
 * order history and the customer's name from their orders all say it. How many orders.
 */
export async function renameCustomerOrders(db: Firestore, rawKey: string, name: string): Promise<number> {
  const key = phoneKey(rawKey);
  const clean = cleanName(name);
  if (!key || !clean) return 0;
  const data = (await db.collection(CUSTOMERS).doc(key).get()).data();
  const keys = [key, ...((data?.altPhones as unknown[]) ?? []).map(str)];
  const n = await updateOrdersOf(db, keys, (d) =>
    str(d.customerName) === clean ? null : { customerName: clean, nameBy: "counter" },
  );
  await reconcileCustomer(db, key);
  return n;
}
