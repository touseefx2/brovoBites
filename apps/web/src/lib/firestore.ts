import {
  collection,
  count,
  deleteDoc,
  arrayUnion,
  deleteField,
  doc,
  documentId,
  getAggregateFromServer,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  sum,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type DocumentReference,
  type QueryConstraint,
  type Unsubscribe,
} from "firebase/firestore";
import type {
  ActivityAction,
  ActivityChange,
  ActivityEntityType,
  ActivityExpenseSnapshot,
  ActivityLog,
  ActivityOrderSnapshot,
  AppUser,
  Branch,
  CartLine,
  CashDrawerSession,
  Category,
  DiscountType,
  Expense,
  ExpenseCategory,
  InventoryItem,
  Order,
  OrderItem,
  OrderItemPart,
  OrderType,
  PaymentMethod,
  Product,
  ShopSettings,
  StockCount,
  StockCountLine,
  StockMovement,
  StockMovementType,
  StockRecipe,
  StockRecipeLine,
  StockRecipeMap,
  StockUnit,
} from "@bravobites/domain";
import {
  DEFAULT_SETTINGS,
  SHARED_MENU_ID,
  cleanParts,
  orderItemKey,
  phoneKey,
  readChanged,
  amendOrderTotals,
  businessDateKey,
  businessDayHoursFromSettings,
  computeOrderTotals,
  formatPkr,
  inventoryDocId,
  isWebSale,
  lineTotal,
  isFullyRefunded,
  restockKey,
  fullRefundLife,
  money,
  orderRefundableAmount,
  orderRefundedAmount,
  orderTaxPercent,
  shiftBusinessDateKey,
  stockKey,
  toOrderItems,
  cleanStockUse,
  cleanPartStockUse,
  partUseOf,
  recipesAsOf,
  expandItemsForStock,
  isPickPart,
  normStockName,
  stockDealParts,
  stockNameKeys,
  stockRecipeId,
  stockRecipeMap,
  stockUseOf,
  STOCK_RECIPE_MAX_LINES,
  STOCK_COUNT_LINES_PER_BATCH,
  STOCK_COUNT_MAX_LINES,
  stockCountId,
  stockCountLine,
  stockCountMovementId,
  stockCountMoves,
  stockCountNotes,
  stockCountTotals,
} from "@bravobites/domain";
import { getClientAuth, getClientDb } from "@/lib/firebase/client";
import {
  asActivityLog,
  asCashDrawer,
  asCategory,
  asExpense,
  asInventoryItem,
  asOrder,
  asOrderItem,
  asOrderRefunds,
  asOrderRestores,
  asProduct,
  asStockCount,
  asStockMovement,
  asStockRecipe,
  parseShopSettings,
  resolveCreatedAt,
  resolveServerTime,
} from "@/lib/firestore-parse";
import {
  parseReportEmailSettings,
  REPORT_EMAIL_COLLECTION,
  REPORT_EMAIL_DOC_ID,
  REPORT_EMAIL_LOG_COLLECTION,
  type ReportEmailSettings,
} from "@/lib/report-email";
import { shopNow, type SaleTimeSource } from "@/lib/shop-clock";
import { invalidatePublicMenuCache } from "@/lib/menu-data";
import {
  isCountOutboxEntry,
  listStockOutbox,
  putStockOutbox,
  putStockOutboxMany,
  removeStockOutbox,
  removeStockOutboxMany,
  type StockCountOutboxEntry,
  type StockOutboxRecord,
} from "@/lib/stock-outbox";

function parseOptionalCoord(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function asBranch(id: string, data: DocumentData): Branch {
  return {
    id,
    name: String(data.name),
    phone: String(data.phone ?? ""),
    address: String(data.address ?? ""),
    latitude: parseOptionalCoord(data.latitude),
    longitude: parseOptionalCoord(data.longitude),
    isActive: data.isActive !== false,
    createdAt: String(data.createdAt ?? ""),
  };
}

async function readDocAfterWrite<T>(
  ref: ReturnType<typeof doc>,
  mapFn: (id: string, data: DocumentData) => T,
): Promise<T | null> {
  try {
    const snap = await getDocFromServer(ref);
    if (snap.exists()) return mapFn(snap.id, snap.data());
  } catch {
    // Fall through to cache read.
  }
  try {
    const cached = await getDoc(ref);
    if (cached.exists()) return mapFn(cached.id, cached.data());
  } catch {
    // Never fail the caller — write already succeeded.
  }
  return null;
}

/** Max lastOrderNumber from legacy per-branch counters (owner-only list). */
async function maxLegacyCounterValue(): Promise<number> {
  try {
    const allCounters = await getDocs(collection(getClientDb(), "counters"));
    let max = 0;
    for (const d of allCounters.docs) {
      if (d.id === "global") continue;
      const val = Number(d.data().lastOrderNumber ?? 0);
      if (Number.isFinite(val) && val > max) max = val;
    }
    return max;
  } catch {
    // Staff cannot list every counter doc (permission-denied). Skip migrate.
    return 0;
  }
}

/** Firestore-safe order lines (no undefined fields). */
export function sanitizeOrderItems(items: OrderItem[]): OrderItem[] {
  return items
    .filter((i) => i.qty > 0)
    .map((i) => {
      const unitPrice = money(i.unitPrice);
      const qty = Math.max(0, Math.floor(Number(i.qty) || 0));
      const item: OrderItem = {
        productId: String(i.productId),
        productName: String(i.productName),
        unitPrice,
        qty,
        lineTotal: lineTotal(unitPrice, qty),
      };
      if (i.variationId) item.variationId = String(i.variationId);
      if (i.variationLabel) item.variationLabel = String(i.variationLabel);
      if (i.note) item.note = String(i.note);
      if (Array.isArray(i.parts) && i.parts.length > 0) {
        item.parts = cleanParts(i.parts);
        item.changed = readChanged(i);
      }
      // What one of the line takes from stock, as sold ([] = nothing): kept as is.
      const stockUse = cleanStockUse(i.stockUse);
      if (stockUse) item.stockUse = stockUse;
      const partStockUse = cleanPartStockUse(i.partStockUse);
      if (partStockUse) item.partStockUse = partStockUse;
      return item;
    });
}

export function orderItemsTotal(items: OrderItem[]): number {
  return money(items.reduce((sum, i) => sum + lineTotal(i.unitPrice, i.qty), 0));
}

/** Human-readable add / remove / qty changes for activity logs. */
function orderItemLineKey(item: OrderItem): string {
  return orderItemKey(item);
}

function orderItemLabel(item: OrderItem): string {
  const name = item.productName.trim() || item.productId;
  const sized = item.variationLabel ? `${name} (${item.variationLabel})` : name;
  // Menu deals carry their contents too; the log only spells out changed ones.
  if (!item.changed || !item.parts?.length) return sized;
  const inside = item.parts.map((p) => (p.qty > 0 ? `${p.qty}x ${p.label}` : `no ${p.label}`)).join(", ");
  return `${sized} [${inside}]`;
}

/**
 * The bill as an activity log keeps it, so the log can show "before → after"
 * (items, discount, tax, delivery, total…). No undefined fields — Firestore
 * refuses them.
 */
export function orderLogSnapshot(o: {
  orderNumber: number;
  items: OrderItem[];
  subtotal: number;
  discountType?: DiscountType | null;
  discountValue?: number | null;
  discountAmount?: number | null;
  taxAmount?: number;
  deliveryCharges?: number;
  total: number;
  paymentMethod: PaymentMethod;
  orderType?: OrderType;
  customerName?: string;
  customerPhone?: string;
  tableNumber?: string;
  deliveryAddress?: string;
  refundAmount?: number;
  createdAt?: string;
  paymentStatus?: "pending";
}): ActivityOrderSnapshot {
  const snap: ActivityOrderSnapshot = {
    orderNumber: Number(o.orderNumber) || 0,
    items: o.items.map((i) => ({
      name: orderItemLabel(i),
      qty: Number(i.qty) || 0,
      unitPrice: money(i.unitPrice),
      lineTotal: money(i.lineTotal),
    })),
    subtotal: money(o.subtotal),
    discountAmount: money(o.discountAmount ?? 0),
    taxAmount: money(o.taxAmount ?? 0),
    deliveryCharges: money(o.deliveryCharges ?? 0),
    total: money(o.total),
    paymentMethod: o.paymentMethod,
  };
  if (o.discountType === "percent" && (o.discountValue ?? 0) > 0 && snap.discountAmount > 0) {
    snap.discountLabel = `${o.discountValue}%`;
  }
  if (o.orderType) snap.orderType = o.orderType;
  for (const k of ["customerName", "customerPhone", "tableNumber", "deliveryAddress"] as const) {
    const v = (o[k] ?? "").trim();
    if (v) snap[k] = v;
  }
  if ((o.refundAmount ?? 0) > 0) snap.refundAmount = money(o.refundAmount ?? 0);
  if (o.createdAt) snap.createdAt = o.createdAt;
  // Only when unpaid — paid snapshots stay exactly as before (old == new).
  if (o.paymentStatus === "pending") snap.paymentStatus = "pending";
  return snap;
}

export function expenseLogSnapshot(e: {
  category: string;
  description: string;
  amount: number;
  date: string;
  fromDrawer?: boolean;
}): ActivityExpenseSnapshot {
  return {
    category: String(e.category),
    description: (e.description ?? "").trim(),
    amount: money(e.amount),
    date: e.date ?? "",
    // Only when not from the drawer — drawer ones log exactly as before.
    ...(e.fromDrawer === false ? { fromDrawer: false as const } : {}),
  };
}

export function describeOrderItemsDiff(
  previous: OrderItem[],
  next: OrderItem[],
): string {
  const before = new Map<string, OrderItem>();
  for (const item of previous) {
    const key = orderItemLineKey(item);
    const existing = before.get(key);
    if (existing) existing.qty += item.qty;
    else before.set(key, { ...item });
  }
  const after = new Map<string, OrderItem>();
  for (const item of next) {
    const key = orderItemLineKey(item);
    const existing = after.get(key);
    if (existing) existing.qty += item.qty;
    else after.set(key, { ...item });
  }

  const parts: string[] = [];
  for (const [key, item] of after) {
    const prev = before.get(key);
    if (!prev) {
      parts.push(`Added item: ${orderItemLabel(item)} ×${item.qty}`);
    } else if (prev.qty !== item.qty) {
      parts.push(
        `Qty change: ${orderItemLabel(item)} ${prev.qty} → ${item.qty}`,
      );
    }
  }
  for (const [key, item] of before) {
    if (!after.has(key)) {
      parts.push(`Removed item: ${orderItemLabel(item)} ×${item.qty}`);
    }
  }

  return parts.join(" · ");
}

function describeDiscountLine(params: {
  discountType?: DiscountType | null;
  discountValue?: number | null;
  discountAmount?: number | null;
}): string {
  const amount = money(params.discountAmount ?? 0);
  if (!(amount > 0)) return "";
  if (params.discountType === "percent" && (params.discountValue ?? 0) > 0) {
    return `Discount ${params.discountValue}% (−${formatPkr(amount)})`;
  }
  return `Discount (−${formatPkr(amount)})`;
}

function describeOrderMetaDiff(
  previous: Order,
  next: {
    orderType: OrderType;
    paymentMethod: PaymentMethod;
    customerName: string;
    customerPhone: string;
    deliveryAddress: string;
    tableNumber: string;
    deliveryCharges: number;
    discountType?: DiscountType | null;
    discountValue?: number | null;
    discountAmount?: number | null;
  },
): string {
  const parts: string[] = [];
  const prevType = previous.orderType ?? "dine-in";
  if (prevType !== next.orderType) {
    parts.push(`Type: ${prevType} → ${next.orderType}`);
  }
  if (previous.paymentMethod !== next.paymentMethod) {
    parts.push(`Payment: ${previous.paymentMethod} → ${next.paymentMethod}`);
  }
  const prevName = (previous.customerName || "").trim();
  if (prevName !== next.customerName) {
    parts.push(`Customer: “${prevName || "—"}” → “${next.customerName || "—"}”`);
  }
  const prevPhone = (previous.customerPhone || "").trim();
  if (prevPhone !== next.customerPhone) {
    parts.push(`Phone: ${prevPhone || "—"} → ${next.customerPhone || "—"}`);
  }
  const prevAddr = (previous.deliveryAddress || "").trim();
  if (prevAddr !== next.deliveryAddress) {
    parts.push(`Address: “${prevAddr || "—"}” → “${next.deliveryAddress || "—"}”`);
  }
  const prevTable = (previous.tableNumber || "").trim();
  if (prevTable !== next.tableNumber) {
    parts.push(`Table: ${prevTable || "—"} → ${next.tableNumber || "—"}`);
  }
  const prevDlv = money(previous.deliveryCharges ?? 0);
  if (prevDlv !== next.deliveryCharges) {
    parts.push(
      `Delivery: ${formatPkr(prevDlv)} → ${formatPkr(next.deliveryCharges)}`,
    );
  }
  const prevDiscount = describeDiscountLine({
    discountType: previous.discountType,
    discountValue: previous.discountValue,
    discountAmount: previous.discountAmount,
  });
  const nextDiscount = describeDiscountLine({
    discountType: next.discountType,
    discountValue: next.discountValue,
    discountAmount: next.discountAmount,
  });
  if (prevDiscount !== nextDiscount) {
    parts.push(
      `Discount: ${prevDiscount || "—"} → ${nextDiscount || "—"}`,
    );
  }
  return parts.join(" · ");
}

function describeOrderItemsList(items: OrderItem[]): string {
  if (items.length === 0) return "";
  return items
    .map((i) => `${orderItemLabel(i)} ×${i.qty}`)
    .join(", ");
}

export async function fetchBranches(): Promise<Branch[]> {
  const snap = await getDocs(collection(getClientDb(), "branches"));
  return snap.docs.map((d) => asBranch(d.id, d.data()));
}

/** Real-time all branches (caller filters active / access). */
export function onBranchesSnapshot(
  callback: (branches: Branch[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  return onSnapshot(
    collection(getClientDb(), "branches"),
    (snap) => {
      callback(snap.docs.map((d) => asBranch(d.id, d.data())));
    },
    (err) => onError?.(err),
  );
}

/** Central menu — `branchId` arg ignored (kept for call-site compat). */
export async function fetchCategories(_branchId?: string): Promise<Category[]> {
  const snap = await getDocs(collection(getClientDb(), "categories"));
  return snap.docs
    .map((d) => asCategory(d.id, d.data()))
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/** Central menu — `branchId` arg ignored (kept for call-site compat). */
export async function fetchProducts(_branchId?: string): Promise<Product[]> {
  const snap = await getDocs(collection(getClientDb(), "products"));
  return snap.docs
    .map((d) => asProduct(d.id, d.data()))
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/**
 * The whole menu (hidden items too) from the server only — never this
 * browser's partial offline copy. Rejects when the server can't be reached.
 */
export async function fetchMenuFromServer(): Promise<{ categories: Category[]; products: Product[] }> {
  const db = getClientDb();
  const [cats, prods] = await Promise.all([
    getDocsFromServer(collection(db, "categories")),
    getDocsFromServer(collection(db, "products")),
  ]);
  return {
    categories: cats.docs.map((d) => asCategory(d.id, d.data())).sort((a, b) => a.sortOrder - b.sortOrder),
    products: prods.docs.map((d) => asProduct(d.id, d.data())).sort((a, b) => a.sortOrder - b.sortOrder),
  };
}

export async function fetchSettings(): Promise<ShopSettings> {
  const snap = await getDocs(collection(getClientDb(), "settings"));
  const first = snap.docs[0];
  if (!first) return DEFAULT_SETTINGS;
  return parseShopSettings(first.data());
}

export async function saveSettings(settings: Partial<ShopSettings>): Promise<void> {
  const snap = await getDocs(collection(getClientDb(), "settings"));
  const first = snap.docs[0];
  const docRef = first ? doc(getClientDb(), "settings", first.id) : doc(collection(getClientDb(), "settings"));
  await setDoc(docRef, settings, { merge: true });
  invalidatePublicMenuCache();
}

export async function fetchOrders(
  branchId: string,
  /** Keep orders from the last N days. Pass `null` for all history. */
  limitDays: number | null = 30,
  opts?: {
    createdBy?: string;
    /** "cache" reads only the local Firestore cache — instant, never waits on the network. */
    source?: "cache";
    /** Only orders with createdAt >= this ISO time — queried on the server, not the whole history. */
    sinceIso?: string;
  },
): Promise<Order[]> {
  const since =
    limitDays == null
      ? null
      : (() => {
          const d = new Date();
          d.setDate(d.getDate() - limitDays);
          return d;
        })();
  const constraints = [where("branchId", "==", branchId)];
  if (opts?.createdBy) constraints.push(where("createdBy", "==", opts.createdBy));
  const base = query(collection(getClientDb(), "orders"), ...constraints);
  const ranged = opts?.sinceIso
    ? query(base, where("createdAt", ">=", opts.sinceIso))
    : base;
  const read = (q: typeof base) =>
    opts?.source === "cache" ? getDocsFromCache(q) : getDocs(q);
  let snap;
  try {
    snap = await read(ranged);
  } catch (err) {
    // Date index not deployed yet → whole branch (old behaviour), filtered below.
    if (ranged === base || !isMissingIndex(err)) throw err;
    snap = await read(base);
  }
  const orders = snap.docs
    .map((d) => asOrder(d.id, d.data()))
    .filter((o) => (since ? new Date(o.createdAt) >= since : true))
    .filter((o) => (opts?.sinceIso ? o.createdAt >= opts.sinceIso : true))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  // Email backfill hits the network per user — skip it on the instant cache read.
  if (opts?.source === "cache") return orders;

  // Older orders lack createdByEmail — fill from users/{uid} when readable
  const needEmail = [
    ...new Set(
      orders
        .filter((o) => !o.createdByEmail?.trim() && o.createdBy)
        .map((o) => o.createdBy),
    ),
  ];
  if (needEmail.length === 0) return orders;

  const emailByUid = new Map<string, string>();
  const nameByUid = new Map<string, string>();
  await Promise.all(
    needEmail.map(async (uid) => {
      try {
        const userSnap = await getDoc(doc(getClientDb(), "users", uid));
        if (!userSnap.exists()) return;
        const data = userSnap.data();
        const email = String(data.email ?? "").trim();
        const displayName = String(data.displayName ?? "").trim();
        if (email) emailByUid.set(uid, email);
        if (displayName) nameByUid.set(uid, displayName);
      } catch {
        // Staff can only read own user doc — skip others
      }
    }),
  );

  return orders.map((o) => {
    if (o.createdByEmail?.trim()) return o;
    const email = emailByUid.get(o.createdBy);
    const name = nameByUid.get(o.createdBy);
    if (!email && !name) return o;
    return {
      ...o,
      ...(email ? { createdByEmail: email } : {}),
      ...(name && (!o.createdByName || o.createdByName.includes("@"))
        ? { createdByName: name }
        : {}),
    };
  });
}

export async function fetchUsers(): Promise<AppUser[]> {
  const snap = await getDocs(collection(getClientDb(), "users"));
  return snap.docs.map((d) => {
    const data = d.data();
    return {
      uid: d.id,
      email: String(data.email ?? ""),
      displayName: String(data.displayName ?? ""),
      phone: String(data.phone ?? ""),
      role: data.role === "owner" ? "owner" : "counter",
      branchIds: Array.isArray(data.branchIds) ? data.branchIds.map(String) : [],
      isActive: data.isActive !== false,
      createdAt: String(data.createdAt ?? ""),
      isPrimaryOwner: data.isPrimaryOwner === true,
      permissions: data.permissions && typeof data.permissions === "object"
        ? {
            canAddExpenses: (data.permissions as Record<string, unknown>).canAddExpenses !== false,
            canDeleteExpenses: (data.permissions as Record<string, unknown>).canDeleteExpenses !== false,
            canApplyDiscount: (data.permissions as Record<string, unknown>).canApplyDiscount !== false,
            canEditOrders: (data.permissions as Record<string, unknown>).canEditOrders !== false,
            canCancelOrders: (data.permissions as Record<string, unknown>).canCancelOrders !== false,
            canManageInventory: (data.permissions as Record<string, unknown>).canManageInventory !== false,
          }
        : undefined,
    };
  });
}

export async function createOrder(params: {
  branchId: string;
  branchName?: string;
  lines: CartLine[];
  paymentMethod: PaymentMethod;
  orderType: OrderType;
  /** Optional counter-entered customer name */
  customerName?: string;
  /** Optional counter-entered customer phone */
  customerPhone?: string;
  /** Delivery address (delivery orders) */
  deliveryAddress?: string;
  /** Optional table number (dine-in) */
  tableNumber?: string;
  taxAmount: number;
  /** Rate used for taxAmount — stored so amendments can re-derive tax */
  taxPercent?: number;
  deliveryCharges: number;
  discountType?: DiscountType;
  discountValue?: number;
  discountAmount?: number;
  user: AppUser;
}): Promise<Order> {
  const { branchId, branchName, lines, paymentMethod, orderType, deliveryCharges, user, discountType, discountValue } = params;
  const customerName = (params.customerName || "").trim();
  const customerPhone = (params.customerPhone || "").trim();
  const deliveryAddress =
    orderType === "delivery" ? (params.deliveryAddress || "").trim() : "";
  const tableNumber =
    orderType === "dine-in" ? (params.tableNumber || "").trim() : "";
  const items = toOrderItems(lines);
  const taxPercent = params.taxPercent ?? 0;
  const totals = computeOrderTotals({
    subtotal: orderItemsTotal(items),
    taxPercent,
    taxAmount: params.taxAmount,
    deliveryCharges,
    discountType,
    discountValue,
    discountAmount: params.discountAmount,
  });
  const { subtotal, taxAmount, discountAmount, total } = totals;
  const db = getClientDb();
  const counterRef = doc(db, "counters", "global");
  const orderRef = doc(collection(db, "orders"));
  const branchLabel = (branchName || "").trim();

  // Seed migrate OUTSIDE the transaction. Listing all counters fails for staff
  // (rules only allow global + own-branch counter docs) → permission-denied on checkout.
  let seedLast = 0;
  {
    const pre = await getDoc(counterRef);
    if (!pre.exists()) {
      seedLast = await maxLegacyCounterValue();
    }
  }

  const orderNumber = await runTransaction(db, async (tx) => {
    const counterSnap = await tx.get(counterRef);
    let last = counterSnap.exists()
      ? Number(counterSnap.data().lastOrderNumber ?? 0)
      : seedLast;
    if (!Number.isFinite(last) || last < 0) last = 0;
    last = Math.floor(last);

    const next = last + 1;
    tx.set(
      counterRef,
      { lastOrderNumber: next },
      { merge: true },
    );
    const createdAt = new Date().toISOString();
    const payload = {
      branchId,
      ...(branchLabel ? { branchName: branchLabel } : {}),
      orderNumber: next,
      orderType,
      ...(customerName ? { customerName } : {}),
      ...(customerPhone ? { customerPhone } : {}),
      ...(deliveryAddress ? { deliveryAddress } : {}),
      ...(tableNumber ? { tableNumber } : {}),
      items,
      subtotal,
      ...(taxAmount > 0 ? { taxAmount } : {}),
      ...(taxPercent > 0 ? { taxPercent } : {}),
      ...(deliveryCharges > 0 ? { deliveryCharges } : {}),
      ...(discountAmount > 0 ? { discountType, discountValue, discountAmount } : {}),
      total,
      paymentMethod,
      status: "completed" as const,
      createdBy: user.uid,
      createdByName: user.displayName || user.email,
      createdByEmail: user.email || "",
      createdAt,
      createdAtServer: serverTimestamp(),
    };
    tx.set(orderRef, payload);
    return next;
  });

  // Normal POS sale is already in `orders` — skip activity write to save quota.
  // Fraud-sensitive actions (edit / cancel / delete / refund) still write logs.

  // Re-read so receipt/UI use Firebase server time, not the POS PC clock.
  const fresh = await readDocAfterWrite(orderRef, asOrder);
  if (fresh) return fresh;

  return {
    id: orderRef.id,
    branchId,
    ...(branchLabel ? { branchName: branchLabel } : {}),
    orderNumber,
    orderType,
    ...(customerName ? { customerName } : {}),
    ...(customerPhone ? { customerPhone } : {}),
    ...(deliveryAddress ? { deliveryAddress } : {}),
    ...(tableNumber ? { tableNumber } : {}),
    items,
    subtotal,
    ...(taxAmount > 0 ? { taxAmount } : {}),
    ...(taxPercent > 0 ? { taxPercent } : {}),
    ...(deliveryCharges > 0 ? { deliveryCharges } : {}),
    ...(discountAmount > 0 ? { discountType, discountValue, discountAmount } : {}),
    total,
    paymentMethod,
    status: "completed",
    createdBy: user.uid,
    createdByName: user.displayName || user.email,
    createdByEmail: user.email || "",
    createdAt: new Date().toISOString(),
  };
}

/** Next order # for receipt preview (assigned for real on checkout). */
export async function peekNextOrderNumber(_branchId?: string): Promise<number> {
  const last = await getCloudLastOrderNumber();
  return last + 1;
}

/** Current `counters/global.lastOrderNumber` (0 if missing). */
export async function getCloudLastOrderNumber(opts?: {
  /** Throw instead of falling back to the offline cache — required before lowering the local counter. */
  fromServer?: boolean;
}): Promise<number> {
  const db = getClientDb();
  const counterRef = doc(db, "counters", "global");
  const counterSnap = opts?.fromServer
    ? await getDocFromServer(counterRef)
    : await getDoc(counterRef);
  let last = counterSnap.exists()
    ? Number(counterSnap.data().lastOrderNumber ?? 0)
    : 0;

  if (!counterSnap.exists()) {
    last = await maxLegacyCounterValue();
  }
  if (!Number.isFinite(last) || last < 0) last = 0;
  return Math.floor(last);
}

/**
 * Does another cloud order already use this number? The counter alone can't
 * tell: sales syncing out of order (an earlier one failed first) push it past
 * numbers nobody used. Staff may only query their own branch (rules).
 */
export async function isOrderNumberTaken(params: {
  orderNumber: number;
  clientId: string;
  branchId: string;
  isOwner: boolean;
}): Promise<boolean> {
  const constraints = [where("orderNumber", "==", params.orderNumber)];
  if (!params.isOwner) constraints.push(where("branchId", "==", params.branchId));
  const snap = await getDocs(
    query(collection(getClientDb(), "orders"), ...constraints, limit(2)),
  );
  if (snap.metadata.fromCache) throw new Error("Order number check needs the server");
  return snap.docs.some((d) => d.id !== params.clientId);
}

export class OrderNumberCollisionError extends Error {
  constructor(
    public readonly orderNumber: number,
    public readonly cloudLast: number,
  ) {
    super(
      `Order #${orderNumber} collides with cloud counter (last=${cloudLast})`,
    );
    this.name = "OrderNumberCollisionError";
  }
}

/**
 * Idempotent POS sync: write `orders/{clientId}` with a fixed orderNumber,
 * bumping `counters/global` by exactly +1 when last+1 === orderNumber.
 * If the doc already exists, returns it without touching the counter.
 */
export async function syncQueuedOrderToFirestore(params: {
  clientId: string;
  orderNumber: number;
  branchId: string;
  branchName?: string;
  orderType: OrderType;
  customerName?: string;
  /** Web order: the typed name when the saved one was kept (the customer's other names). */
  altCustomerName?: string;
  /** Web order: the counter changed the customer's name / address at Confirm (history: by staff). */
  nameBy?: "counter";
  addressBy?: "counter";
  customerPhone?: string;
  deliveryAddress?: string;
  tableNumber?: string;
  items: OrderItem[];
  subtotal: number;
  taxAmount?: number;
  taxPercent?: number;
  deliveryCharges?: number;
  discountType?: DiscountType;
  discountValue?: number;
  discountAmount?: number;
  total: number;
  paymentMethod: PaymentMethod;
  /** "pending" = the customer pays later. Written only when pending (paid sales stay byte-identical). */
  paymentStatus?: "pending";
  createdBy: string;
  createdByName: string;
  createdByEmail?: string;
  createdAt: string;
  /** Where createdAt came from (offline clock check) — audit only. */
  timeSource?: SaleTimeSource;
  /** Raw PC time of the sale, when createdAt was corrected away from it. */
  deviceCreatedAt?: string;
  /**
   * The counter is past this number but no order uses it (checked by
   * isOrderNumberTaken) — write it anyway instead of renumbering.
   */
  allowBelowCounter?: boolean;
  /** Number printed on the receipt, when sync had to give the sale a new one. */
  printedOrderNumber?: number;
  /** POS offline queue — aborted when the sync gave up waiting: a late wake-up stops instead of committing. */
  signal?: AbortSignal;
}): Promise<Order> {
  const db = getClientDb();
  const counterRef = doc(db, "counters", "global");
  const orderRef = doc(db, "orders", params.clientId);
  const branchLabel = (params.branchName || "").trim();
  const items = sanitizeOrderItems(params.items);

  // Fast path: already on server (retry after mid-write drop).
  try {
    const existing = await getDocFromServer(orderRef);
    if (existing.exists()) {
      return asOrder(existing.id, existing.data());
    }
  } catch {
    const cached = await getDoc(orderRef);
    if (cached.exists()) return asOrder(cached.id, cached.data());
  }

  params.signal?.throwIfAborted();
  let seedLast = 0;
  {
    const pre = await getDoc(counterRef);
    if (!pre.exists()) {
      seedLast = await maxLegacyCounterValue();
    }
  }

  await runTransaction(db, async (tx) => {
    params.signal?.throwIfAborted();
    const existing = await tx.get(orderRef);
    if (existing.exists()) return;

    const counterSnap = await tx.get(counterRef);
    let last = counterSnap.exists()
      ? Number(counterSnap.data().lastOrderNumber ?? 0)
      : seedLast;
    if (!Number.isFinite(last) || last < 0) last = 0;
    last = Math.floor(last);

    if (last >= params.orderNumber && !params.allowBelowCounter) {
      throw new OrderNumberCollisionError(params.orderNumber, last);
    }
    // Allow gaps: multiple offline terminals legitimately produce non-consecutive numbers.
    // The counter only moves up (an out-of-order sale below it leaves it as is).
    if (params.orderNumber > last) {
      tx.set(
        counterRef,
        { lastOrderNumber: params.orderNumber },
        { merge: true },
      );
    }

    const payload = {
      clientId: params.clientId,
      branchId: params.branchId,
      ...(branchLabel ? { branchName: branchLabel } : {}),
      orderNumber: params.orderNumber,
      orderType: params.orderType,
      ...(params.customerName ? { customerName: params.customerName } : {}),
      ...(params.customerName && params.altCustomerName ? { altCustomerName: params.altCustomerName } : {}),
      ...(params.customerName && params.nameBy === "counter" ? { nameBy: "counter" } : {}),
      ...(params.deliveryAddress && params.addressBy === "counter" ? { addressBy: "counter" } : {}),
      ...(params.customerPhone ? { customerPhone: params.customerPhone } : {}),
      // The phone as typed stays for the receipt; the key finds the customer's orders.
      ...(phoneKey(params.customerPhone) ? { customerKey: phoneKey(params.customerPhone) } : {}),
      ...(params.deliveryAddress
        ? { deliveryAddress: params.deliveryAddress }
        : {}),
      ...(params.tableNumber ? { tableNumber: params.tableNumber } : {}),
      items,
      subtotal: params.subtotal,
      ...(params.taxAmount && params.taxAmount > 0
        ? { taxAmount: params.taxAmount }
        : {}),
      ...(params.taxPercent && params.taxPercent > 0
        ? { taxPercent: params.taxPercent }
        : {}),
      ...(params.deliveryCharges && params.deliveryCharges > 0
        ? { deliveryCharges: params.deliveryCharges }
        : {}),
      ...(params.discountAmount && params.discountAmount > 0
        ? {
            discountType: params.discountType,
            discountValue: params.discountValue,
            discountAmount: params.discountAmount,
          }
        : {}),
      total: params.total,
      paymentMethod: params.paymentMethod,
      ...(params.paymentStatus === "pending" ? { paymentStatus: "pending" as const } : {}),
      status: "completed" as const,
      createdBy: params.createdBy,
      createdByName: params.createdByName,
      createdByEmail: params.createdByEmail || "",
      // Order time = the sale time the POS saved (clock corrected via
      // shopNow), never the sync time — so local and cloud always agree and a
      // late sync can't move the sale into another business day.
      // syncedAtServer = when it reached the cloud (rules' staff window anchor).
      createdAt: params.createdAt,
      ...(params.timeSource ? { timeSource: params.timeSource } : {}),
      ...(params.deviceCreatedAt
        ? { deviceCreatedAt: params.deviceCreatedAt }
        : {}),
      ...(params.printedOrderNumber &&
      params.printedOrderNumber !== params.orderNumber
        ? { printedOrderNumber: params.printedOrderNumber }
        : {}),
      syncedAtServer: serverTimestamp(),
      ...uploadStamp(params.createdBy),
    };
    tx.set(orderRef, payload);
  });

  params.signal?.throwIfAborted();
  const fresh = await readDocAfterWrite(orderRef, asOrder);
  if (fresh) return fresh;

  return {
    id: params.clientId,
    clientId: params.clientId,
    branchId: params.branchId,
    ...(branchLabel ? { branchName: branchLabel } : {}),
    orderNumber: params.orderNumber,
    orderType: params.orderType,
    ...(params.customerName ? { customerName: params.customerName } : {}),
    ...(params.customerPhone ? { customerPhone: params.customerPhone } : {}),
    ...(phoneKey(params.customerPhone) ? { customerKey: phoneKey(params.customerPhone) } : {}),
    ...(params.deliveryAddress
      ? { deliveryAddress: params.deliveryAddress }
      : {}),
    ...(params.tableNumber ? { tableNumber: params.tableNumber } : {}),
    items,
    subtotal: params.subtotal,
    ...(params.taxAmount && params.taxAmount > 0
      ? { taxAmount: params.taxAmount }
      : {}),
    ...(params.taxPercent && params.taxPercent > 0
      ? { taxPercent: params.taxPercent }
      : {}),
    ...(params.deliveryCharges && params.deliveryCharges > 0
      ? { deliveryCharges: params.deliveryCharges }
      : {}),
    ...(params.discountAmount && params.discountAmount > 0
      ? {
          discountType: params.discountType,
          discountValue: params.discountValue,
          discountAmount: params.discountAmount,
        }
      : {}),
    total: params.total,
    paymentMethod: params.paymentMethod,
    ...(params.paymentStatus === "pending" ? { paymentStatus: "pending" as const } : {}),
    status: "completed",
    createdBy: params.createdBy,
    createdByName: params.createdByName,
    createdByEmail: params.createdByEmail || "",
    createdAt: params.createdAt,
  };
}

/** Amend order lines + meta (type / payment / customer / discount). Owner or staff with edit access. */
/**
 * A queued edit hit an order the owner already deleted or cancelled.
 * "paid": a queued payment change found the order already in that payment
 * state (e.g. marked paid on another device). "unpaid": a queued refund found
 * the order payment pending (no money came in, so none can go back).
 */
export class OrderConflictError extends Error {
  constructor(public reason: "deleted" | "cancelled" | "refunded" | "paid" | "unpaid" | "restored" | "unrefunded") {
    super(
      reason === "paid"
        ? "Order payment was already changed before this synced"
        : reason === "unpaid"
          ? "Order payment is pending — it cannot be refunded"
          : reason === "restored"
            ? "Order was already restored (not cancelled) before this synced"
            : reason === "unrefunded"
              ? "The refund was already undone (or changed) before this synced"
            : `Order was ${reason} before this edit synced`,
    );
    this.name = "OrderConflictError";
  }
}

export async function updateOrderItems(params: {
  order: Order;
  items: OrderItem[];
  user: AppUser;
  orderType?: OrderType;
  paymentMethod?: PaymentMethod;
  customerName?: string;
  customerPhone?: string;
  deliveryAddress?: string;
  tableNumber?: string;
  /** Shop delivery fee — used when orderType is delivery */
  deliveryFee?: number;
  /** When set, replaces the order's discount (0 clears it). */
  discountType?: DiscountType | null;
  discountValue?: number | null;
  /** POS offline queue — skip if this mutation already applied. */
  clientMutationId?: string;
  /** POS offline queue — when the edit was made (activity log time). */
  occurredAt?: string;
  /**
   * POS offline queue — aborted when the sync gave up waiting (timeout): stop
   * before the next write so a late wake-up never writes from a stale check.
   */
  signal?: AbortSignal;
}): Promise<Order> {
  if (params.order.status === "cancelled") {
    throw new Error("Cancelled orders cannot be edited");
  }
  if (orderRefundedAmount(params.order) > 0) {
    throw new Error("Refunded orders cannot be edited");
  }

  // POS offline queue: look at the live order first. No answer from the
  // server (e.g. the line is down while the PC still says "online") → fail
  // and retry later: a write sent blind would wait in the SDK's own queue,
  // hang this sync pass, and could land much later over newer changes.
  let alreadyApplied = false;
  // Payment fields belong to setOrderPayment, never to an edit. When the live
  // order's payment changed since this edit was made (e.g. another PC marked
  // it paid by card), keep the live paymentMethod instead of the stale one.
  let livePaymentMethod: PaymentMethod | undefined;
  // The live order's updatedAt: a late queued edit never moves it back (the
  // drawer finds an order changed on its day by updatedAt — e.g. a restore).
  let liveUpdatedAt = "";
  if (params.clientMutationId) {
    const existing = await getDocFromServer(doc(getClientDb(), "orders", params.order.id));
    // Owner deleted or cancelled it meanwhile → their change wins; the sync
    // marks this edit "dropped" instead of failing forever.
    if (!existing.exists()) throw new OrderConflictError("deleted");
    if (asOrder(existing.id, existing.data()).status === "cancelled") {
      throw new OrderConflictError("cancelled");
    }
    // Refunded meanwhile (e.g. by the owner on another device) → edit dropped.
    if (
      existing.data().lastClientMutationId !== params.clientMutationId &&
      orderRefundedAmount(asOrder(existing.id, existing.data())) > 0
    ) {
      throw new OrderConflictError("refunded");
    }
    // Write already landed (ack lost): skip the write but still finish the
    // stock movements and log — both have fixed ids, so no double counting.
    alreadyApplied = existing.data().lastClientMutationId === params.clientMutationId;
    const rawUpdatedAt = existing.data().updatedAt;
    liveUpdatedAt = typeof rawUpdatedAt === "string" ? rawUpdatedAt : "";
    const live = asOrder(existing.id, existing.data());
    if (
      (live.paymentStatus ?? "") !== (params.order.paymentStatus ?? "") ||
      (live.paidAt ?? "") !== (params.order.paidAt ?? "")
    ) {
      livePaymentMethod = live.paymentMethod;
    }
  }
  const items = sanitizeOrderItems(params.items);
  if (items.length === 0) {
    throw new Error("Order must have at least one item");
  }

  const orderType = params.orderType ?? params.order.orderType ?? "dine-in";
  const requestedPaymentMethod = params.paymentMethod ?? params.order.paymentMethod;
  // Write the method only when this edit itself changed it — and never over a
  // live payment change made after this edit's "before".
  const paymentMethodChanged =
    requestedPaymentMethod !== params.order.paymentMethod && livePaymentMethod === undefined;
  const paymentMethod = livePaymentMethod ?? requestedPaymentMethod;
  const customerName = (params.customerName ?? params.order.customerName ?? "").trim();
  const customerPhone = (params.customerPhone ?? params.order.customerPhone ?? "").trim();
  const deliveryAddress =
    orderType === "delivery"
      ? (params.deliveryAddress ?? params.order.deliveryAddress ?? "").trim()
      : "";
  const tableNumber =
    orderType === "dine-in"
      ? (params.tableNumber ?? params.order.tableNumber ?? "").trim()
      : "";
  const deliveryCharges =
    orderType === "delivery"
      ? money(
          params.deliveryFee ??
            params.order.deliveryCharges ??
            0,
        )
      : 0;

  const discountProvided = params.discountType !== undefined;
  const nextDiscountType = discountProvided
    ? params.discountType
    : params.order.discountType;
  const nextDiscountValue = discountProvided
    ? money(params.discountValue ?? 0)
    : money(params.order.discountValue ?? 0);
  const hasDiscount =
    Boolean(nextDiscountType) && nextDiscountValue > 0;

  // Re-apply tax % and discount against the new subtotal (or the edited discount).
  const totals = amendOrderTotals(
    {
      ...params.order,
      deliveryCharges,
      discountType: hasDiscount ? nextDiscountType : null,
      discountValue: hasDiscount ? nextDiscountValue : 0,
      // Clearing must not fall back to a stale stored amount.
      discountAmount: hasDiscount ? params.order.discountAmount : 0,
    },
    orderItemsTotal(items),
  );
  const taxPercent = orderTaxPercent(params.order);
  // Queued edit keeps the real edit time (no server stamp = sync time) —
  // unless the order changed later (e.g. restored): then that time stays.
  const updatedAt = params.occurredAt
    ? liveUpdatedAt > params.occurredAt
      ? liveUpdatedAt
      : params.occurredAt
    : shopNow().toISOString();
  const updatedBy = params.user.uid;
  const updatedByName = params.user.displayName || params.user.email;
  const sameText = (a: string, b: string | undefined) =>
    a.replace(/\s+/g, " ") === (b ?? "").trim().replace(/\s+/g, " ");
  // A web sale's name / address changed here was written by staff (customer history: not the website).
  const staffWrote = isWebSale(params.order)
    ? {
        ...(customerName && !sameText(customerName, params.order.customerName) ? { nameBy: "counter" } : {}),
        ...(deliveryAddress && !sameText(deliveryAddress, params.order.deliveryAddress) ? { addressBy: "counter" } : {}),
      }
    : {};
  // Moved to another number: the old number's saved name (altCustomerName) is not this customer's.
  const movedNumber = phoneKey(customerPhone) !== phoneKey(params.order.customerPhone ?? "");
  // Name / number are written only when this edit changed them: an edit queued offline (or
  // made on a stale screen) never puts back a name or number changed since in Customers.
  const nameEdited = !sameText(customerName, params.order.customerName);
  const phoneEdited = customerPhone !== (params.order.customerPhone ?? "").trim();

  params.signal?.throwIfAborted();
  if (!alreadyApplied) await setDoc(
    doc(getClientDb(), "orders", params.order.id),
    {
      items,
      orderType,
      ...(paymentMethodChanged ? { paymentMethod } : {}),
      subtotal: totals.subtotal,
      taxAmount: totals.taxAmount,
      ...(taxPercent > 0 ? { taxPercent } : {}),
      ...(totals.discountAmount > 0 && hasDiscount
        ? {
            discountType: nextDiscountType,
            discountValue: nextDiscountValue,
            discountAmount: totals.discountAmount,
          }
        : {
            discountType: deleteField(),
            discountValue: deleteField(),
            discountAmount: deleteField(),
          }),
      total: totals.total,
      deliveryCharges: deliveryCharges > 0 ? deliveryCharges : deleteField(),
      ...(nameEdited ? { customerName: customerName ? customerName : deleteField() } : {}),
      ...(phoneEdited
        ? {
            customerPhone: customerPhone ? customerPhone : deleteField(),
            customerKey: phoneKey(customerPhone) || deleteField(),
          }
        : {}),
      ...(movedNumber ? { altCustomerName: deleteField() } : {}),
      deliveryAddress: deliveryAddress ? deliveryAddress : deleteField(),
      ...staffWrote,
      tableNumber: tableNumber ? tableNumber : deleteField(),
      updatedAt,
      updatedBy,
      updatedByName,
      updatedAtServer: params.occurredAt ? deleteField() : serverTimestamp(),
      ...uploadStamp(updatedBy),
      ...(params.clientMutationId
        ? { lastClientMutationId: params.clientMutationId }
        : {}),
    },
    { merge: true },
  );

  // Keep inventory in sync when line qtys change (add → deduct, remove → restock).
  params.signal?.throwIfAborted();
  await syncStockForOrderAmend({
    branchId: params.order.branchId,
    previousItems: params.order.items,
    nextItems: items,
    user: params.user,
    orderNumber: params.order.orderNumber,
    idempotencyKey: params.clientMutationId,
    occurredAt: params.occurredAt,
    saleAt: params.order.createdAt,
  });

  params.signal?.throwIfAborted();
  try {
    const staffName = params.user.displayName || params.user.email;
    const itemDiff = describeOrderItemsDiff(params.order.items, items);
    // The log shows only what this edit changed (not a live payment change).
    const loggedPaymentMethod = paymentMethodChanged ? paymentMethod : params.order.paymentMethod;
    const metaDiff = describeOrderMetaDiff(params.order, {
      orderType,
      paymentMethod: loggedPaymentMethod,
      customerName,
      customerPhone,
      deliveryAddress,
      tableNumber,
      deliveryCharges,
      discountType: hasDiscount ? nextDiscountType : null,
      discountValue: hasDiscount ? nextDiscountValue : 0,
      discountAmount: totals.discountAmount,
    });
    const beforeItems = describeOrderItemsList(params.order.items);
    const afterItems = describeOrderItemsList(items);
    const detail = [
      itemDiff,
      metaDiff,
      beforeItems ? `Before: ${beforeItems}` : "",
      afterItems ? `After: ${afterItems}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    await writeActivityLog({
      branchId: params.order.branchId,
      entityType: "order",
      entityId: params.order.id,
      action: "update",
      summary: `Edited order #${params.order.orderNumber} · ${formatPkr(params.order.total)} → ${formatPkr(totals.total)} · by ${staffName}`,
      detail: detail || "Updated",
      change: {
        kind: "order",
        before: orderLogSnapshot(params.order),
        after: orderLogSnapshot({
          ...params.order,
          items,
          orderType,
          paymentMethod: loggedPaymentMethod,
          subtotal: totals.subtotal,
          taxAmount: totals.taxAmount,
          discountType: hasDiscount ? nextDiscountType : null,
          discountValue: hasDiscount ? nextDiscountValue : 0,
          discountAmount: hasDiscount ? totals.discountAmount : 0,
          deliveryCharges,
          total: totals.total,
          customerName,
          customerPhone,
          deliveryAddress,
          tableNumber,
        }),
      },
      user: params.user,
      ...queuedLogFields(params.clientMutationId, params.occurredAt),
    });
  } catch {
    // ignore audit failure
  }

  const orderRef = doc(getClientDb(), "orders", params.order.id);
  const fresh = await readDocAfterWrite(orderRef, asOrder);
  if (fresh) return fresh;

  return {
    ...params.order,
    items,
    orderType,
    paymentMethod,
    ...(customerName ? { customerName } : { customerName: undefined }),
    ...(customerPhone ? { customerPhone } : { customerPhone: undefined }),
    ...(phoneKey(customerPhone) ? { customerKey: phoneKey(customerPhone) } : { customerKey: undefined }),
    ...(deliveryAddress ? { deliveryAddress } : { deliveryAddress: undefined }),
    ...(tableNumber ? { tableNumber } : { tableNumber: undefined }),
    subtotal: totals.subtotal,
    taxAmount: totals.taxAmount,
    ...(taxPercent > 0 ? { taxPercent } : {}),
    ...(totals.discountAmount > 0 && hasDiscount
      ? {
          discountType: nextDiscountType ?? undefined,
          discountValue: nextDiscountValue,
          discountAmount: totals.discountAmount,
        }
      : {
          discountType: undefined,
          discountValue: undefined,
          discountAmount: undefined,
        }),
    deliveryCharges: deliveryCharges > 0 ? deliveryCharges : undefined,
    total: totals.total,
    updatedAt,
    updatedBy,
    updatedByName,
  };
}

export async function cancelOrder(params: {
  order: Order;
  user: AppUser;
  /** POS offline queue — retries must not double-cancel / double-restock. */
  clientMutationId?: string;
  /** Skip stock restore when stock was never deducted (e.g. cancel before stock sync). */
  skipStockRestore?: boolean;
  /** POS offline queue — when the cancel was made (activity log time). */
  occurredAt?: string;
  /**
   * POS offline queue — aborted when the sync gave up waiting (timeout): stop
   * before the next write so a late wake-up never writes from a stale check.
   */
  signal?: AbortSignal;
}): Promise<Order> {
  const orderRef = doc(getClientDb(), "orders", params.order.id);
  let liveStatus = params.order.status;
  let alreadyApplied = false;
  let exists = true;
  let readFromServer = false;
  // The sale "life" this cancel ends. Queued: fixed by the copy it was made
  // from (never re-read on a retry — a restore elsewhere moves the live count);
  // online: the live count.
  const queuedLife = Number(params.order.restoredCount ?? 0);
  let liveRestoredCount = queuedLife;
  let appliedIds: string[] = [];
  // The order as the cloud had it at the check (items may differ from the
  // queued copy: edited on another PC meanwhile).
  let preLive: Order | null = null;
  try {
    const snap = await getDocFromServer(orderRef);
    readFromServer = true;
    exists = snap.exists();
    if (exists) {
      const data = snap.data()!;
      preLive = asOrder(snap.id, data);
      liveStatus = data.status === "cancelled" ? "cancelled" : "completed";
      liveRestoredCount = Number(data.restoredCount ?? 0);
      appliedIds = Array.isArray(data.appliedClientMutationIds)
        ? (data.appliedClientMutationIds as string[])
        : [];
      // lastClientMutationId alone is not enough any more: a restore made
      // after this cancel landed overwrites it.
      if (
        params.clientMutationId &&
        (data.lastClientMutationId === params.clientMutationId ||
          appliedIds.includes(params.clientMutationId))
      ) {
        alreadyApplied = true;
      }
      // A cancel from before appliedClientMutationIds: it landed if the
      // restore that ended its life undid a cancel made at its own time.
      const ended = Array.isArray(data.restores)
        ? (data.restores[queuedLife] as { cancelAt?: unknown } | undefined)
        : undefined;
      if (
        params.clientMutationId &&
        !alreadyApplied &&
        params.occurredAt &&
        liveRestoredCount > queuedLife &&
        ended?.cancelAt === params.occurredAt
      ) {
        alreadyApplied = true;
      }
    }
  } catch (err) {
    // Queued cancel: never write blind (see updateOrderItems) — retry later.
    if (params.clientMutationId) throw err;
    // fall through with params.order
  }

  if (liveStatus === "cancelled" && !params.clientMutationId) {
    throw new Error("Order is already cancelled");
  }
  // Queued cancel, but someone else already deleted / cancelled the order:
  // their change wins and they already restocked — the sync marks ours
  // "dropped" (no second restock, no endless retry against the rules).
  if (params.clientMutationId && readFromServer && !alreadyApplied) {
    if (!exists) throw new OrderConflictError("deleted");
    if (liveStatus === "cancelled") throw new OrderConflictError("cancelled");
    // Cancelled and restored elsewhere since this cancel was made: it was
    // meant for an earlier "life" of the sale — never end the restored one.
    if (liveRestoredCount > queuedLife) throw new OrderConflictError("restored");
  }
  const restockLife = params.clientMutationId ? queuedLife : liveRestoredCount;

  const updatedAt = params.occurredAt ?? shopNow().toISOString();
  // What this cancel gives back (and logs): the order as it was cancelled.
  // Landed earlier: the live copy while it is still that cancelled "life"
  // (a cancelled order can't be edited), else the queued copy.
  let cancelled: Order =
    alreadyApplied && preLive?.status === "cancelled" && liveRestoredCount === queuedLife
      ? preLive
      : params.order;
  params.signal?.throwIfAborted();
  if (exists && liveStatus !== "cancelled" && !alreadyApplied) {
    const fields = {
      status: "cancelled",
      // The cancel's own time (drawerCash): updatedAt moves on a restore.
      cancelledAt: updatedAt,
      updatedAt,
      updatedBy: params.user.uid,
      updatedByName: params.user.displayName || params.user.email,
      updatedAtServer: params.occurredAt ? deleteField() : serverTimestamp(),
      ...uploadStamp(params.user.uid),
    };
    const id = params.clientMutationId;
    if (id) {
      // Queued: check and write in one transaction. A plain write sent after
      // the check could land on an order cancelled + restored meanwhile on
      // another device (or, held in the SDK's offline queue, much later) and
      // end that restored sale; a transaction needs the server and re-checks.
      await runTransaction(getClientDb(), async (tx) => {
        params.signal?.throwIfAborted();
        const snap = await tx.get(orderRef);
        if (!snap.exists()) throw new OrderConflictError("deleted");
        const data = snap.data();
        const ids = Array.isArray(data.appliedClientMutationIds) ? (data.appliedClientMutationIds as string[]) : [];
        const txLive = asOrder(snap.id, data);
        if (data.lastClientMutationId === id || ids.includes(id)) {
          // Landed meanwhile: its own life still → the live cancelled copy.
          if (txLive.status === "cancelled" && Number(data.restoredCount ?? 0) === queuedLife) cancelled = txLive;
          return;
        }
        if (data.status === "cancelled") throw new OrderConflictError("cancelled");
        if (Number(data.restoredCount ?? 0) > queuedLife) throw new OrderConflictError("restored");
        // Cancels the order as it is on the cloud now (maybe edited elsewhere).
        cancelled = txLive;
        tx.set(
          orderRef,
          {
            ...fields,
            lastClientMutationId: id,
            // Added, never rewritten (another device's id stays).
            appliedClientMutationIds: arrayUnion(id),
          },
          { merge: true },
        );
      });
    } else {
      await setDoc(orderRef, fields, { merge: true });
      if (preLive) cancelled = preLive;
    }
  }

  // Also on a retry where the cancel already landed: the restock and log ids are
  // fixed, so a step that finished is skipped and one that didn't is completed.
  params.signal?.throwIfAborted();
  if (!params.skipStockRestore && !isFullyRefunded(cancelled)) {
    await restoreStockForOrder({
      branchId: params.order.branchId,
      items: cancelled.items,
      user: params.user,
      notes: `Cancel #${params.order.orderNumber}`,
      idempotencyKey: restockKey(params.order.id, restockLife),
      occurredAt: params.occurredAt,
      saleAt: cancelled.createdAt,
    });
  }

  params.signal?.throwIfAborted();
  if (exists && (alreadyApplied || liveStatus !== "cancelled")) {
    try {
      const staffName = params.user.displayName || params.user.email;
      const itemsLine = describeOrderItemsList(cancelled.items);
      await writeActivityLog({
        branchId: params.order.branchId,
        entityType: "order",
        entityId: params.order.id,
        action: "cancel",
        summary: `Cancelled order #${params.order.orderNumber} · ${formatPkr(cancelled.total)} · by ${staffName}`,
        detail: itemsLine
          ? `Cancelled items: ${itemsLine}`
          : "Order cancelled",
        change: { kind: "order", before: orderLogSnapshot(cancelled) },
        user: params.user,
        ...queuedLogFields(params.clientMutationId, params.occurredAt),
      });
    } catch {
      // ignore
    }
  }

  if (!exists) {
    return {
      ...params.order,
      status: "cancelled",
      updatedAt,
      updatedBy: params.user.uid,
      updatedByName: params.user.displayName || params.user.email,
    };
  }

  const fresh = await readDocAfterWrite(orderRef, asOrder);
  if (fresh) return fresh;

  return {
    ...params.order,
    status: "cancelled",
    updatedAt,
    updatedBy: params.user.uid,
    updatedByName: params.user.displayName || params.user.email,
  };
}

/**
 * Undo a cancel: the order is a sale again. Status back to "completed", the
 * stock its cancel gave back is taken again (unless it was fully refunded —
 * then the cancel gave nothing back), and it is logged as an order "update"
 * with `change.restored`. Payment status, refunds and items stay as they were.
 * Each restore bumps `restoredCount`, so this take-again and the give-back of
 * a later cancel are separate retry-safe stock steps (restockKey).
 */
export async function restoreOrder(params: {
  orderId: string;
  user: AppUser;
  /** POS offline queue — idempotency (appliedClientMutationIds) + fixed log id. */
  clientMutationId?: string;
  /** POS offline queue — when the restore was done (activity log / stock time). */
  occurredAt?: string;
  /**
   * POS offline queue — the restoredCount of the cancelled copy this restore
   * was made on. A different live count means the order was restored (and
   * maybe cancelled again) elsewhere since: this restore is stale — dropped.
   */
  expectedRestoredCount?: number;
  /**
   * POS offline queue — the queued cancel (same PC) this restore undoes. If
   * that cancel never landed (dropped: someone else cancelled first), this
   * restore must not undo THEIR cancel — dropped.
   */
  cancelMutationId?: string;
  /**
   * POS offline queue — the cancelled copy the restore was made on: what a
   * retry takes from stock when the order no longer records it (restoreTake
   * overwritten by a later restore). Never the live order (edited since?).
   */
  fallbackOrder?: Order;
  /** POS offline queue — aborted when the sync gave up waiting: a late wake-up stops instead of committing. */
  signal?: AbortSignal;
}): Promise<{ order?: Order; skippedDuplicate: boolean }> {
  const { orderId, user, clientMutationId } = params;
  const db = getClientDb();
  const orderRef = doc(db, "orders", orderId);
  const updatedAt = params.occurredAt ?? shopNow().toISOString();
  const actorName = user.displayName || user.email;

  const meta = await runTransaction(db, async (tx) => {
    params.signal?.throwIfAborted();
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new OrderConflictError("deleted");
    const data = snap.data();
    const live = asOrder(snap.id, data);
    const appliedIds = Array.isArray(data.appliedClientMutationIds)
      ? (data.appliedClientMutationIds as string[])
      : [];

    if (clientMutationId && appliedIds.includes(clientMutationId)) {
      // Landed already (answer lost, e.g. during the stock step): no second
      // write; the stock step (keyed by this restore) and the log (fixed id)
      // are completed below — with what THIS restore took (recorded on the
      // order), not with the order as it is now (edited / refunded since).
      const recorded = live.restoreTake?.id === clientMutationId ? live.restoreTake : null;
      const fallback = params.fallbackOrder;
      const takeItems = recorded ? recorded.items : (fallback ?? live).items;
      const take = recorded ? recorded.take : !isFullyRefunded(fallback ?? live);
      return {
        order: live,
        restoredCount: Number(data.restoredCount ?? 0),
        skippedDuplicate: true,
        before: orderLogSnapshot({ ...live, items: takeItems }),
        takeItems,
        take,
      };
    }
    // Restored meanwhile on another device (or never cancelled): nothing to undo.
    if (live.status !== "cancelled") {
      if (clientMutationId) throw new OrderConflictError("restored");
      throw new Error("This order is not cancelled");
    }
    if (clientMutationId) {
      // Made on an older cancel: restored (and cancelled again) elsewhere since.
      if (
        params.expectedRestoredCount !== undefined &&
        Number(data.restoredCount ?? 0) !== params.expectedRestoredCount
      ) {
        throw new OrderConflictError("restored");
      }
      // It undoes this PC's own cancel, which never landed: the cancel on the
      // cloud is someone else's — theirs wins.
      if (
        params.cancelMutationId &&
        data.lastClientMutationId !== params.cancelMutationId &&
        !appliedIds.includes(params.cancelMutationId)
      ) {
        throw new OrderConflictError("cancelled");
      }
    }

    const restoredCount = Number(data.restoredCount ?? 0) + 1;
    // The cancel it undoes and the restore, appended to the order's log: the
    // drawer counts each hand-back and take-in at its own time (drawerCash).
    // The cancel time exactly as stored (the rule compares the raw field —
    // the parsed updatedAt prefers the server stamp of an online cancel).
    const rawCancelAt =
      "cancelledAt" in data ? data.cancelledAt : "updatedAt" in data ? data.updatedAt : data.createdAt;
    const restores = [
      ...(Array.isArray(data.restores) ? data.restores : []),
      { cancelAt: rawCancelAt, at: updatedAt },
    ];
    // What this restore takes from stock (a retry takes the same).
    const restoreTake = {
      id: clientMutationId ?? `r${restoredCount}`,
      items: live.items,
      take: !isFullyRefunded(live),
    };
    const nextApplied = clientMutationId
      ? [...appliedIds, clientMutationId].slice(-40)
      : appliedIds;
    tx.set(
      orderRef,
      {
        status: "completed",
        restoredCount,
        restores,
        restoreTake: { ...restoreTake, items: sanitizeOrderItems(restoreTake.items) },
        updatedAt,
        updatedBy: user.uid,
        updatedByName: actorName,
        updatedAtServer: params.occurredAt ? deleteField() : serverTimestamp(),
        ...uploadStamp(user.uid),
        ...(clientMutationId
          ? { lastClientMutationId: clientMutationId, appliedClientMutationIds: nextApplied }
          : {}),
      },
      { merge: true },
    );
    return {
      order: {
        ...live,
        status: "completed" as const,
        restoredCount,
        restores: asOrderRestores(restores),
        restoreTake,
        updatedAt,
      },
      restoredCount,
      skippedDuplicate: false,
      before: orderLogSnapshot(live),
      takeItems: live.items,
      take: restoreTake.take,
    };
  });

  const order = meta.order;
  // The cancel gave the stock back (unless the order was fully refunded):
  // the sale takes it again, dated at the restore.
  params.signal?.throwIfAborted();
  if (meta.take) {
    await deductStockForOrder({
      branchId: order.branchId,
      items: meta.takeItems,
      user,
      // Keyed by this restore itself (queued), so a retry finishes ITS take
      // even if the order was cancelled / restored again elsewhere meanwhile.
      idempotencyKey: clientMutationId
        ? `resale_${order.id}_${clientMutationId}`
        : `resale_${order.id}_r${meta.restoredCount}`,
      occurredAt: updatedAt,
      saleAt: order.createdAt,
      signal: params.signal,
    });
  }

  params.signal?.throwIfAborted();
  try {
    const itemsLine = describeOrderItemsList(order.items);
    await writeActivityLog({
      branchId: order.branchId,
      entityType: "order",
      entityId: orderId,
      action: "update",
      summary: `Restored order #${order.orderNumber} · ${formatPkr(order.total)} · by ${actorName}`,
      detail: itemsLine ? `Cancel undone · Items: ${itemsLine}` : "Cancel undone",
      change: {
        kind: "order",
        before: meta.before,
        after: orderLogSnapshot(order),
        restored: true,
      },
      user,
      ...queuedLogFields(clientMutationId, params.occurredAt),
    });
  } catch {
    // ignore audit failure
  }

  const fresh = await readDocAfterWrite(orderRef, asOrder);
  return { order: fresh ?? order, skippedDuplicate: meta.skippedDuplicate };
}

/**
 * Undo the refund(s) of an order — OWNER ONLY (rules: staff paths keep every
 * refund field unchanged). The refunded money is back: refundAmount → 0, an
 * entry is appended to `refundUndos` (the drawer counts the cash coming back
 * at its time; `refunds` keeps when it left). The order is a full sale again
 * and can be edited. If the refund was full, its stock went back to the shelf:
 * the sale takes it again, and the sale "life" moves on (restoredCount + 1) so
 * a later cancel / full refund gives back under a new key (restockKey).
 */
export async function undoRefund(params: {
  orderId: string;
  user: AppUser;
  /** POS offline queue — idempotency (appliedClientMutationIds) + fixed log id. */
  clientMutationId?: string;
  /** POS offline queue — when the undo was done (drawer / log / stock time). */
  occurredAt?: string;
  /**
   * POS offline queue — the refund total the owner saw. A different live
   * total (refunded again / undone elsewhere) makes this undo stale: dropped.
   */
  expectedRefund?: number;
  /** POS offline queue — the copy it was made on (a retry takes its items). */
  fallbackOrder?: Order;
  /** POS offline queue — aborted when the sync gave up waiting. */
  signal?: AbortSignal;
}): Promise<{ order?: Order; skippedDuplicate: boolean }> {
  const { orderId, user, clientMutationId } = params;
  const db = getClientDb();
  const orderRef = doc(db, "orders", orderId);
  const at = params.occurredAt ?? shopNow().toISOString();
  const actorName = user.displayName || user.email;

  const meta = await runTransaction(db, async (tx) => {
    params.signal?.throwIfAborted();
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new OrderConflictError("deleted");
    const data = snap.data();
    const live = asOrder(snap.id, data);
    const appliedIds = Array.isArray(data.appliedClientMutationIds)
      ? (data.appliedClientMutationIds as string[])
      : [];
    if (clientMutationId && appliedIds.includes(clientMutationId)) {
      // Landed already: finish the stock step / log with the undo it recorded.
      const undos = live.refundUndos ?? [];
      const mine = undos[undos.length - 1];
      const base = params.fallbackOrder ?? live;
      const lifeNow = Number(data.restoredCount ?? 0);
      const wasFullDup = base ? isFullyRefunded(base) : false;
      return {
        order: live,
        amount: mine?.amount ?? 0,
        wasFull: wasFullDup,
        items: base.items,
        life: lifeNow,
        // The life the full refund gave its stock back in (on its entry; else
        // the count before this undo bumped it).
        prevLife: wasFullDup ? fullRefundLife(base.refunds, lifeNow - 1) : lifeNow,
        skippedDuplicate: true,
        before: orderLogSnapshot(base),
      };
    }
    if (live.status === "cancelled") {
      if (clientMutationId) throw new OrderConflictError("cancelled");
      throw new Error("Cancelled order — restore it first");
    }
    const refunded = money(live.refundAmount ?? 0);
    if (!(refunded > 0)) {
      if (clientMutationId) throw new OrderConflictError("unrefunded");
      throw new Error("This order has no refund");
    }
    if (clientMutationId && params.expectedRefund !== undefined && money(params.expectedRefund) !== refunded) {
      throw new OrderConflictError("unrefunded");
    }
    const wasFull = isFullyRefunded(live);
    const life = Number(data.restoredCount ?? 0) + (wasFull ? 1 : 0);
    const refundUndos = [...(Array.isArray(data.refundUndos) ? data.refundUndos : []), { amount: refunded, at }];
    tx.set(
      orderRef,
      {
        refundAmount: 0,
        refundUndos,
        ...(wasFull ? { restoredCount: life } : {}),
        // Never back in time (the drawer finds the order by updatedAt).
        updatedAt: typeof data.updatedAt === "string" && data.updatedAt > at ? data.updatedAt : at,
        updatedBy: user.uid,
        updatedByName: actorName,
        updatedAtServer: params.occurredAt ? deleteField() : serverTimestamp(),
        ...uploadStamp(user.uid),
        ...(clientMutationId
          ? { lastClientMutationId: clientMutationId, appliedClientMutationIds: [...appliedIds, clientMutationId].slice(-40) }
          : {}),
      },
      { merge: true },
    );
    const after: Order = { ...live, refundAmount: 0, refundUndos, restoredCount: life || undefined };
    return {
      order: after,
      amount: refunded,
      wasFull,
      items: live.items,
      life,
      // The life the full refund gave its stock back in — a cancel + restore
      // since then moved restoredCount on, so read it off the refund entry.
      prevLife: fullRefundLife(live.refunds, Number(data.restoredCount ?? 0)),
      skippedDuplicate: false,
      before: orderLogSnapshot(live),
    };
  });

  // A full refund put the stock back: the sale takes it again. First make sure
  // that give-back happened (the refund's own stock step may have failed and
  // be waiting for a retry on another PC, which would then see refundAmount 0
  // and skip it): same fixed key, so a give-back that exists is "already".
  params.signal?.throwIfAborted();
  if (meta.wasFull) {
    await restoreStockForOrder({
      branchId: meta.order.branchId,
      items: meta.items,
      user,
      notes: `Refund #${meta.order.orderNumber}`,
      idempotencyKey: restockKey(orderId, meta.prevLife),
      occurredAt: at,
      saleAt: meta.order.createdAt,
    });
    params.signal?.throwIfAborted();
    await deductStockForOrder({
      branchId: meta.order.branchId,
      items: meta.items,
      user,
      idempotencyKey: clientMutationId
        ? `unrefund_${orderId}_${clientMutationId}`
        : `unrefund_${orderId}_r${meta.life}`,
      occurredAt: at,
      saleAt: meta.order.createdAt,
      signal: params.signal,
    });
  }

  params.signal?.throwIfAborted();
  try {
    await writeActivityLog({
      branchId: meta.order.branchId,
      entityType: "order",
      entityId: orderId,
      action: "update",
      summary: `Refund undone for order #${meta.order.orderNumber} · ${formatPkr(meta.amount)} · by ${actorName}`,
      detail: meta.wasFull ? "Refund undone · Stock taken again" : "Refund undone",
      change: {
        kind: "order",
        before: meta.before,
        after: orderLogSnapshot({ ...meta.order, refundAmount: 0 }),
        refundUndo: { amount: meta.amount },
      },
      user,
      ...queuedLogFields(clientMutationId, params.occurredAt),
    });
  } catch {
    // ignore audit failure
  }

  const fresh = await readDocAfterWrite(orderRef, asOrder);
  return { order: fresh ?? meta.order, skippedDuplicate: meta.skippedDuplicate };
}

export async function deleteOrder(
  order: Order,
  user: AppUser,
  opts?: {
    skipStockRestore?: boolean;
    clientMutationId?: string;
    /** POS offline queue — when the delete was made (activity log time). */
    occurredAt?: string;
    /** POS offline queue — aborted when the sync gave up waiting (see updateOrderItems). */
    signal?: AbortSignal;
  },
) {
  const orderRef = doc(getClientDb(), "orders", order.id);
  const queued = Boolean(opts?.clientMutationId);
  let existed = false;
  let readFromServer = false;
  // The order as the cloud has it now: since a cancel can be undone
  // (restore), the queued copy's status / items may be stale — the give-back
  // follows the live order (and its sale "life", restockKey).
  let live: Order = order;
  try {
    const snap = await getDocFromServer(orderRef);
    readFromServer = true;
    existed = snap.exists();
    if (existed) live = asOrder(snap.id, snap.data()!);
  } catch (err) {
    // Queued delete: never write blind (see updateOrderItems) — retry later.
    if (queued) throw err;
    existed = true;
  }
  // Queued delete that finds the order already gone: either our earlier
  // attempt finished (queued deletes restock BEFORE deleting) or someone else
  // deleted it (and restocked). Either way stock is done — never restock again.
  const alreadyGone = queued && readFromServer && !existed;

  const restock = async () => {
    if (alreadyGone || opts?.skipStockRestore) return;
    opts?.signal?.throwIfAborted();
    if (live.status === "cancelled" || isFullyRefunded(live)) return;
    await restoreStockForOrder({
      branchId: live.branchId,
      items: live.items,
      user,
      notes: `Delete #${order.orderNumber}`,
      idempotencyKey: restockKey(order.id, live.restoredCount ?? 0),
      occurredAt: opts?.occurredAt,
      saleAt: live.createdAt,
    });
  };

  // Queued: restock first, so a retry after a dropped ack never needs to.
  if (queued) await restock();
  // Real failures (e.g. permission) must surface — the sync retries them
  // instead of marking a delete that never happened as done.
  opts?.signal?.throwIfAborted();
  if (existed) await deleteDoc(orderRef);
  if (!queued) await restock();

  opts?.signal?.throwIfAborted();
  if (existed || opts?.clientMutationId) {
    try {
      const staffName = user.displayName || user.email;
      // The order as it was deleted (the live copy when it was read).
      const itemsLine = describeOrderItemsList(live.items);
      await writeActivityLog({
        branchId: order.branchId,
        entityType: "order",
        entityId: order.id,
        action: "delete",
        summary: `Deleted order #${order.orderNumber} · ${formatPkr(live.total)} · by ${staffName}`,
        detail: itemsLine ? `Deleted items: ${itemsLine}` : undefined,
        change: { kind: "order", before: orderLogSnapshot(live) },
        user,
        ...queuedLogFields(opts?.clientMutationId, opts?.occurredAt),
      });
    } catch {
      // ignore
    }
  }
}

export async function upsertBranch(branch: Omit<Branch, "createdAt"> & { createdAt?: string }) {
  await setDoc(
    doc(getClientDb(), "branches", branch.id),
    {
      name: branch.name,
      phone: branch.phone,
      address: branch.address,
      latitude: branch.latitude,
      longitude: branch.longitude,
      isActive: branch.isActive,
      createdAt: branch.createdAt ?? new Date().toISOString(),
    },
    { merge: true },
  );
}

export async function saveCategory(cat: Category) {
  const { id, ...rest } = cat;
  await setDoc(
    doc(getClientDb(), "categories", id),
    { ...rest, branchId: SHARED_MENU_ID },
    { merge: true },
  );
  invalidatePublicMenuCache();
}

export async function saveProduct(product: Product) {
  const { id, ...rest } = product;
  await setDoc(
    doc(getClientDb(), "products", id),
    { ...rest, branchId: SHARED_MENU_ID },
    { merge: true },
  );
  invalidatePublicMenuCache();
}

export async function fetchProduct(productId: string): Promise<Product | null> {
  const snap = await getDoc(doc(getClientDb(), "products", productId));
  if (!snap.exists()) return null;
  return asProduct(snap.id, snap.data());
}

export async function fetchCategory(categoryId: string): Promise<Category | null> {
  const snap = await getDoc(doc(getClientDb(), "categories", categoryId));
  if (!snap.exists()) return null;
  return asCategory(snap.id, snap.data());
}

export async function deleteProduct(productId: string) {
  await deleteDoc(doc(getClientDb(), "products", productId));
  invalidatePublicMenuCache();
}

/** Deletes a category and optionally all of its products (cascade). */
export async function deleteCategory(
  categoryId: string,
  productIds: string[] = [],
) {
  const db = getClientDb();
  const ids = [...new Set(productIds.filter(Boolean))];

  // Firestore batch max = 500 writes
  let batch = writeBatch(db);
  let ops = 0;
  const commitIfNeeded = async (force = false) => {
    if (ops === 0) return;
    if (!force && ops < 450) return;
    await batch.commit();
    batch = writeBatch(db);
    ops = 0;
  };

  for (const pid of ids) {
    batch.delete(doc(db, "products", pid));
    ops += 1;
    await commitIfNeeded();
  }
  batch.delete(doc(db, "categories", categoryId));
  ops += 1;
  await commitIfNeeded(true);

  invalidatePublicMenuCache();
}

export async function setUserActive(uid: string, isActive: boolean) {
  const snap = await getDoc(doc(getClientDb(), "users", uid));
  if (snap.exists() && snap.data()?.isPrimaryOwner === true && !isActive) {
    throw new Error("Main owner cannot be disabled");
  }
  await setDoc(
    doc(getClientDb(), "users", uid),
    { isActive },
    { merge: true },
  );
}

/** Firestore says the query needs a composite index that isn't deployed yet. */
function isMissingIndex(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    String((err as { code: unknown }).code).includes("failed-precondition")
  );
}

export function onOrdersSnapshot(
  branchId: string,
  /** fromCache: served from this PC's Firestore cache (offline), not the server. */
  callback: (orders: Order[], fromCache: boolean) => void,
  onError?: (err: Error) => void,
  opts?: {
    createdBy?: string;
    /** Only orders with sinceIso <= createdAt <= untilIso (one report day), not the whole history. */
    sinceIso?: string;
    untilIso?: string;
    /** Only the newest N orders (a list with no start date), not the whole history. */
    limitCount?: number;
    /**
     * Also call back when the same data is confirmed by the server (fromCache
     * true → false). Without it an empty result that the cache already had
     * never reports that it came from the server.
     */
    serverConfirm?: boolean;
  },
): Unsubscribe {
  const constraints = [where("branchId", "==", branchId)];
  if (opts?.createdBy) constraints.push(where("createdBy", "==", opts.createdBy));
  const base = query(collection(getClientDb(), "orders"), ...constraints);
  let ranged = base;
  if (opts?.sinceIso) ranged = query(ranged, where("createdAt", ">=", opts.sinceIso));
  if (opts?.untilIso) ranged = query(ranged, where("createdAt", "<=", opts.untilIso));
  if (opts?.limitCount) {
    ranged = query(ranged, orderBy("createdAt", "desc"), limit(opts.limitCount));
  }
  const inRange = (o: Order) =>
    (!opts?.sinceIso || o.createdAt >= opts.sinceIso) &&
    (!opts?.untilIso || o.createdAt <= opts.untilIso);

  let unsub: Unsubscribe = () => {};
  const listen = (q: typeof base) =>
    onSnapshot(
      q,
      { includeMetadataChanges: Boolean(opts?.serverConfirm) },
      (snap) => {
        const orders = snap.docs
          .map((d) => asOrder(d.id, d.data()))
          .filter(inRange)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        // Whole-branch fallback still hands over only the newest N.
        callback(
          opts?.limitCount ? orders.slice(0, opts.limitCount) : orders,
          snap.metadata.fromCache,
        );
      },
      (err) => {
        // Date / newest-first index not deployed yet → whole-branch listener (old behaviour).
        if (q !== base && isMissingIndex(err)) {
          unsub = listen(base);
          return;
        }
        onError?.(err);
      },
    );
  unsub = listen(ranged);
  return () => unsub();
}

/**
 * All-time count + sum(total) of a branch's orders that aren't cancelled
 * (refunds not subtracted) — server aggregates, about one read per 1000
 * orders instead of the whole history. Throws offline (never from cache) and
 * until the aggregate index is deployed.
 */
export async function fetchActiveOrderTotals(
  branchId: string,
): Promise<{ orders: number; sales: number }> {
  const all = query(collection(getClientDb(), "orders"), where("branchId", "==", branchId));
  const cancelled = query(all, where("status", "==", "cancelled"));
  const spec = { orders: count(), sales: sum("total") };
  try {
    const [a, c] = await Promise.all([
      getAggregateFromServer(all, spec),
      getAggregateFromServer(cancelled, spec),
    ]);
    return {
      orders: a.data().orders - c.data().orders,
      sales: a.data().sales - c.data().sales,
    };
  } catch (err) {
    // sum() index not deployed yet: no number rather than reading the branch's
    // whole history on every dashboard open (the card shows "—" until then).
    if (isMissingIndex(err)) console.warn("[dashboard] all-time totals need the orders sum index");
    throw err;
  }
}

/**
 * Non-cancelled orders of a branch sold in [sinceIso, untilIso): count +
 * sum(total) from server aggregates (~1 read per 1000 orders) instead of
 * reading every order. Until the (branchId, createdAt, total) indexes are
 * deployed: one plain read of the range, as before. Throws offline.
 */
export async function fetchOrderTotalsBetween(
  branchId: string,
  sinceIso: string,
  untilIso: string,
): Promise<{ orders: number; sales: number }> {
  const range = query(
    collection(getClientDb(), "orders"),
    where("branchId", "==", branchId),
    where("createdAt", ">=", sinceIso),
    where("createdAt", "<", untilIso),
  );
  const cancelled = query(range, where("status", "==", "cancelled"));
  const spec = { orders: count(), sales: sum("total") };
  try {
    const [a, c] = await Promise.all([
      getAggregateFromServer(range, spec),
      getAggregateFromServer(cancelled, spec),
    ]);
    return {
      orders: (a.data().orders ?? 0) - (c.data().orders ?? 0),
      sales: (a.data().sales ?? 0) - (c.data().sales ?? 0),
    };
  } catch (err) {
    // Offline: nothing to fall back to. Otherwise (index missing or still
    // building, …) read the range once so the card still shows a number.
    if (typeof navigator !== "undefined" && !navigator.onLine) throw err;
    console.warn("[dashboard] month totals: server count/sum failed, reading the orders instead", err);
    const snap = await getDocs(range);
    if (snap.metadata.fromCache) throw new Error("Server data needed");
    let orders = 0;
    let sales = 0;
    for (const d of snap.docs) {
      const o = asOrder(d.id, d.data());
      if (o.status === "cancelled") continue;
      orders += 1;
      sales += o.total;
    }
    return { orders, sales };
  }
}

/**
 * Every owner (staff may read owners' profiles only): who counts as an owner
 * in the owner report.
 */
export async function fetchOwners(): Promise<{ uid: string; isPrimaryOwner: boolean }[]> {
  const snap = await getDocs(query(collection(getClientDb(), "users"), where("role", "==", "owner")));
  return snap.docs.map((d) => ({ uid: d.id, isPrimaryOwner: d.data().isPrimaryOwner === true }));
}

/** Who gets the owner report by email (owner-only doc — never the public settings). */
export async function fetchReportEmailSettings(): Promise<ReportEmailSettings> {
  const snap = await getDocFromServer(doc(getClientDb(), REPORT_EMAIL_COLLECTION, REPORT_EMAIL_DOC_ID));
  return parseReportEmailSettings(snap.data());
}

export async function saveReportEmailSettings(settings: ReportEmailSettings, user: AppUser): Promise<void> {
  await setDoc(doc(getClientDb(), REPORT_EMAIL_COLLECTION, REPORT_EMAIL_DOC_ID), {
    emails: settings.emails,
    autoDaily: settings.autoDaily,
    updatedAt: new Date().toISOString(),
    updatedBy: user.uid,
  });
}

/** One sent-report log row (the daily email's result). Owners only. */
export async function fetchReportEmailLog(id: string): Promise<{
  status: "sending" | "sent" | "failed";
  dateKey?: string;
  sentAt?: string;
  error?: string;
} | null> {
  const snap = await getDocFromServer(doc(getClientDb(), REPORT_EMAIL_LOG_COLLECTION, id));
  const d = snap.data();
  if (!d) return null;
  return {
    status: d.status === "sent" || d.status === "failed" ? d.status : "sending",
    ...(d.dateKey ? { dateKey: String(d.dateKey) } : {}),
    ...(d.sentAt ? { sentAt: String(d.sentAt) } : {}),
    ...(d.error ? { error: String(d.error) } : {}),
  };
}

/**
 * One small server read (the signed-in user's own profile). Throws while this
 * PC can't reach the cloud — also for a few seconds after the line comes
 * back, until the SDK has reconnected.
 */
export async function pingCloud(): Promise<void> {
  const uid = getClientAuth().currentUser?.uid;
  if (!uid) throw new Error("Not signed in");
  await getDocFromServer(doc(getClientDb(), "users", uid));
}

/**
 * How many orders a branch has between two times (cancelled included) —
 * one server count (~1 read per 1000 orders), asked before a long report
 * period is read. Throws offline.
 */
export async function countOrdersInRange(
  branchId: string,
  sinceIso: string | undefined,
  untilIso: string,
): Promise<number> {
  let q = query(collection(getClientDb(), "orders"), where("branchId", "==", branchId));
  if (sinceIso) q = query(q, where("createdAt", ">=", sinceIso));
  q = query(q, where("createdAt", "<=", untilIso));
  const snap = await getAggregateFromServer(q, { n: count() });
  return snap.data().n ?? 0;
}

/**
 * Order ids this PC's Firestore cache knows nothing about — not even that they
 * were deleted. Orders synced in a transaction only reach the cache once a
 * listener sees them, so a day never opened online can be missing offline.
 */
export async function uncachedOrderIds(ids: string[]): Promise<string[]> {
  return uncachedDocIds("orders", ids);
}

/** Same for expenses (an uploaded expense reaches the cache only once a listener sees it). */
export async function uncachedExpenseIds(ids: string[]): Promise<string[]> {
  return uncachedDocIds("expenses", ids);
}

async function uncachedDocIds(collectionId: string, ids: string[]): Promise<string[]> {
  const db = getClientDb();
  const res = await Promise.all(
    ids.map((id) =>
      getDocFromCache(doc(db, collectionId, id)).then(
        () => null,
        () => id,
      ),
    ),
  );
  return res.filter((id): id is string => id !== null);
}

/** Central menu — branchId arg ignored. */
export function onCategoriesSnapshot(
  _branchId: string,
  callback: (categories: Category[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  return onSnapshot(
    collection(getClientDb(), "categories"),
    (snap) => {
      const cats = snap.docs
        .map((d) => asCategory(d.id, d.data()))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      callback(cats);
    },
    (err) => onError?.(err),
  );
}

/** Central menu — branchId arg ignored. */
export function onProductsSnapshot(
  _branchId: string,
  callback: (products: Product[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  return onSnapshot(
    collection(getClientDb(), "products"),
    (snap) => {
      const prods = snap.docs
        .map((d) => asProduct(d.id, d.data()))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      callback(prods);
    },
    (err) => onError?.(err),
  );
}

export function onSettingsSnapshot(
  callback: (settings: ShopSettings) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  return onSnapshot(
    collection(getClientDb(), "settings"),
    (snap) => {
      const first = snap.docs[0];
      if (!first) {
        callback(DEFAULT_SETTINGS);
        return;
      }
      callback(parseShopSettings(first.data()));
    },
    (err) => onError?.(err),
  );
}

/* ── Expenses ── */

export function expenseSnapshotLabel(e: {
  category: string;
  description: string;
  amount: number;
  date: string;
}): string {
  const desc = e.description.trim() ? ` · ${e.description.trim()}` : "";
  return `${e.category}${desc} · ${formatPkr(e.amount)} · ${e.date}`;
}

/**
 * Offline-queue audit fields: fixed log id (a retry's second create is
 * rejected by rules → no duplicate) + the time the action really happened.
 */
function queuedLogFields(
  clientMutationId?: string,
  occurredAt?: string,
): { id?: string; occurredAt?: string } {
  return {
    ...(clientMutationId ? { id: `act_${clientMutationId}` } : {}),
    ...(occurredAt ? { occurredAt } : {}),
  };
}

/**
 * Create a new doc. If the network drops the reply, the SDK sends the write
 * again — the rules refuse that second copy (its server stamp would change),
 * though the first one was saved: then it's a success, not an error.
 */
async function setOnce(ref: DocumentReference, data: Record<string, unknown>): Promise<void> {
  try {
    await setDoc(ref, data);
  } catch (err) {
    const saved = await getDocFromServer(ref).then((d) => d.exists(), () => false);
    if (!saved) throw err;
  }
}

/**
 * Offline queue on a shared PC: A acted, B is signed in at sync. The row keeps
 * A as author; rules let B write it only with B stamped as uploader at this
 * write. Empty when the signed-in user is the one who acted.
 */
function uploadStamp(actorUid: string): Record<string, unknown> {
  const signedIn = getClientAuth().currentUser;
  if (!signedIn || signedIn.uid === actorUid) return {};
  return {
    uploadedBy: signedIn.uid,
    uploadedByName: signedIn.displayName || signedIn.email || "",
    uploadedAt: serverTimestamp(),
  };
}

async function writeActivityLog(params: {
  /** Fixed doc id makes retries idempotent (second create is rejected). */
  id?: string;
  /**
   * When the action happened (offline queue). Stored as createdAt with no
   * createdAtServer, so the log sorts/displays by action time, not sync time.
   */
  occurredAt?: string;
  branchId: string;
  entityType: ActivityEntityType;
  entityId: string;
  action: ActivityAction;
  summary: string;
  detail?: string;
  /** Before / after of the order or expense (shown as a comparison). */
  change?: ActivityChange;
  user: AppUser;
}): Promise<void> {
  const createdAt = params.occurredAt || shopNow().toISOString();
  const ref = params.id
    ? doc(getClientDb(), "activityLogs", params.id)
    : doc(collection(getClientDb(), "activityLogs"));
  const actorName = params.user.displayName || params.user.email;
  // Offline queue: A acted, then B signed in on this PC before sync. Rules only
  // let B write rows as B, so keep A as the visible name and record who synced.
  const signedIn = getClientAuth().currentUser;
  const syncedByOther = Boolean(signedIn && signedIn.uid !== params.user.uid);
  const syncedByName = signedIn?.displayName || signedIn?.email || "";
  const detail = syncedByOther
    ? [params.detail, `Synced by ${syncedByName}`].filter(Boolean).join(" · ")
    : params.detail;
  const base = {
    branchId: params.branchId,
    entityType: params.entityType,
    entityId: params.entityId,
    action: params.action,
    summary: params.summary,
    ...(detail ? { detail } : {}),
    ...(params.change ? { change: params.change } : {}),
    createdByName: actorName,
    createdAt,
    ...(params.occurredAt
      ? { syncedAtServer: serverTimestamp() }
      : { createdAtServer: serverTimestamp() }),
  };
  if (!syncedByOther) {
    await setDoc(ref, { ...base, createdBy: params.user.uid });
    return;
  }
  // Someone else is signed in at sync: file the log under the person who acted
  // (so it shows in their own activity), with syncedBy on record. If rules
  // refuse (e.g. that person was deactivated), fall back to the signed-in uid
  // with the actor kept in actorUid.
  try {
    await setDoc(ref, { ...base, createdBy: params.user.uid, syncedBy: signedIn!.uid });
  } catch {
    await setDoc(ref, { ...base, createdBy: signedIn!.uid, actorUid: params.user.uid });
  }
}

export async function createExpense(params: {
  branchId: string;
  category: ExpenseCategory;
  description: string;
  amount: number;
  date: string;
  /** false = paid by bank / own pocket (not from the drawer). Default: from the drawer. */
  fromDrawer?: boolean;
  user: AppUser;
}): Promise<Expense> {
  if (!params.branchId.trim()) {
    throw new Error("Branch is required");
  }
  const db = getClientDb();
  const ref = doc(collection(db, "expenses"));
  const createdAt = new Date().toISOString();
  const hours = businessDayHoursFromSettings(await fetchSettings());
  const businessDate = params.date.trim() || businessDateKey(shopNow(), hours);
  const payload = {
    branchId: params.branchId,
    category: params.category,
    description: params.description,
    amount: money(params.amount),
    date: businessDate,
    // Stored only when not from the drawer: drawer expenses look as before.
    ...(params.fromDrawer === false ? { fromDrawer: false } : {}),
    createdBy: params.user.uid,
    createdByName: params.user.displayName || params.user.email,
    createdAt,
    createdAtServer: serverTimestamp(),
  };
  await setOnce(ref, payload);
  try {
    await writeActivityLog({
      branchId: params.branchId,
      entityType: "expense",
      entityId: ref.id,
      action: "create",
      summary: `Added expense · ${formatPkr(money(params.amount))}`,
      detail: expenseSnapshotLabel(payload),
      change: { kind: "expense", after: expenseLogSnapshot(payload) },
      user: params.user,
    });
  } catch {
    // Expense already saved — don't fail the user action on audit write.
  }

  const fresh = await readDocAfterWrite(ref, asExpense);
  if (fresh) return fresh;

  return { id: ref.id, ...payload, createdAt, date: businessDate };
}

/**
 * Write a POS-queued expense. Doc id = clientId, so a retry after a dropped
 * ack never duplicates. Keeps the client `createdAt` (no createdAtServer) so
 * offline entries sort by when they were entered, not when they synced.
 */
export async function syncQueuedExpenseToFirestore(params: {
  clientId: string;
  branchId: string;
  category: ExpenseCategory;
  description: string;
  amount: number;
  date: string;
  /** false = paid by bank / own pocket (not from the drawer). */
  fromDrawer?: boolean;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  user: AppUser;
  /** POS offline queue — aborted when the sync gave up waiting: a late wake-up stops instead of committing. */
  signal?: AbortSignal;
}): Promise<void> {
  const db = getClientDb();
  const ref = doc(db, "expenses", params.clientId);

  const payload = {
    branchId: params.branchId,
    category: params.category,
    description: params.description,
    amount: money(params.amount),
    date: params.date,
    ...(params.fromDrawer === false ? { fromDrawer: false } : {}),
    createdBy: params.createdBy,
    createdByName: params.createdByName,
    createdAt: params.createdAt,
    syncedAtServer: serverTimestamp(),
    source: "pos",
    ...uploadStamp(params.createdBy),
  };
  // Created once: a retry after a lost ack finds it and leaves it alone (a
  // blind re-write would be refused — its server stamp can't change). The
  // activity log is still made sure of below (fixed id → never duplicated).
  await runTransaction(db, async (tx) => {
    params.signal?.throwIfAborted();
    if ((await tx.get(ref)).exists()) return;
    tx.set(ref, payload);
  });
  params.signal?.throwIfAborted();
  // A transaction writes to the server only: pull the row into this PC's
  // cache, so an offline Expenses list / Day End report still shows it.
  try {
    await getDocFromServer(ref);
  } catch {
    // best effort — the offline view falls back to the PC's synced copy
  }
  try {
    await writeActivityLog({
      ...queuedLogFields(params.clientId, params.createdAt),
      branchId: params.branchId,
      entityType: "expense",
      entityId: params.clientId,
      action: "create",
      summary: `Added expense · ${formatPkr(money(params.amount))}`,
      detail: expenseSnapshotLabel(payload),
      change: { kind: "expense", after: expenseLogSnapshot(payload) },
      user: params.user,
    });
  } catch {
    // Expense already saved — don't fail sync on audit write.
  }
}

export async function updateExpense(
  expenseId: string,
  params: {
    category: ExpenseCategory;
    description: string;
    amount: number;
    date: string;
    /** Paid from the drawer or not; undefined (an edit queued before this field) leaves it as it is. */
    fromDrawer?: boolean;
    user: AppUser;
    previous: Expense;
    /** POS offline queue op — fixed log id + real edit time. */
    queued?: { opId: string; occurredAt: string };
    /** POS offline queue — aborted when the sync gave up waiting (see updateOrderItems). */
    signal?: AbortSignal;
  },
): Promise<void> {
  const ref = doc(getClientDb(), "expenses", expenseId);
  if (params.queued && !(await getDocFromServer(ref)).exists()) {
    // Owner deleted it meanwhile — nothing left to edit.
    return;
  }
  params.signal?.throwIfAborted();
  await updateDoc(ref, {
    category: params.category,
    description: params.description,
    amount: money(params.amount),
    date: params.date,
    ...(params.fromDrawer !== undefined ? { fromDrawer: params.fromDrawer } : {}),
    updatedAt: params.queued?.occurredAt ?? shopNow().toISOString(),
    updatedBy: params.user.uid,
    updatedByName: params.user.displayName || params.user.email,
    // Queued edits keep the real edit time (client) instead of sync time.
    updatedAtServer: params.queued ? deleteField() : serverTimestamp(),
    ...uploadStamp(params.user.uid),
  });
  params.signal?.throwIfAborted();
  try {
    await writeActivityLog({
      branchId: params.previous.branchId,
      entityType: "expense",
      entityId: expenseId,
      action: "update",
      summary: `Edited expense → ${formatPkr(money(params.amount))}`,
      detail: `Before: ${expenseSnapshotLabel(params.previous)} → After: ${expenseSnapshotLabel({
        category: params.category,
        description: params.description,
        amount: money(params.amount),
        date: params.date,
      })}`,
      change: {
        kind: "expense",
        before: expenseLogSnapshot(params.previous),
        after: expenseLogSnapshot({
          category: params.category,
          description: params.description,
          amount: params.amount,
          date: params.date,
          fromDrawer: params.fromDrawer ?? params.previous.fromDrawer,
        }),
      },
      user: params.user,
      ...queuedLogFields(params.queued?.opId, params.queued?.occurredAt),
    });
  } catch {
    // ignore audit failure
  }
}

export async function deleteExpense(
  expenseId: string,
  params: {
    user: AppUser;
    previous: Expense;
    /** POS offline queue op — fixed log id + real delete time. */
    queued?: { opId: string; occurredAt: string };
    /** POS offline queue — aborted when the sync gave up waiting (see updateOrderItems). */
    signal?: AbortSignal;
  },
): Promise<void> {
  const ref = doc(getClientDb(), "expenses", expenseId);
  // Retry after a dropped ack: doc already gone → rules would deny (no resource).
  const exists = params.queued ? (await getDocFromServer(ref)).exists() : true;
  params.signal?.throwIfAborted();
  if (exists) {
    // Someone else signed in (shared PC): a delete carries no data, so stamp
    // who deleted it and who uploads it first — rules require that step.
    const stamp = uploadStamp(params.user.uid);
    if (Object.keys(stamp).length > 0) {
      await updateDoc(ref, { deleteRequestedBy: params.user.uid, ...stamp });
    }
    params.signal?.throwIfAborted();
    await deleteDoc(ref);
  }
  params.signal?.throwIfAborted();
  try {
    await writeActivityLog({
      branchId: params.previous.branchId,
      entityType: "expense",
      entityId: expenseId,
      action: "delete",
      summary: `Deleted expense ${expenseSnapshotLabel(params.previous)}`,
      change: { kind: "expense", before: expenseLogSnapshot(params.previous) },
      user: params.user,
      ...queuedLogFields(params.queued?.opId, params.queued?.occurredAt),
    });
  } catch {
    // ignore audit failure
  }
}

/**
 * Expenses dated fromKey..toKey as one `in` filter — equality only, so no
 * composite index needed. Undated ("") rows come too: screens count those by
 * their createdAt day. Null when the span is too long for `in` (30 values).
 */
function expenseDaysFilter(fromKey: string, toKey: string): QueryConstraint | null {
  const keys = [""];
  for (let k = fromKey; k <= toKey; k = shiftBusinessDateKey(k, 1)) {
    if (keys.length >= 30) return null;
    keys.push(k);
  }
  return where("date", "in", keys);
}

export function onExpensesSnapshot(
  branchId: string | "all",
  /** fromCache: served from this PC's Firestore cache (offline), not the server. */
  callback: (expenses: Expense[], fromCache: boolean) => void,
  onError?: (err: Error) => void,
  opts?: {
    /** Only expenses dated fromKey..toKey (YYYY-MM-DD, inclusive) + undated ones, not the whole history. */
    fromKey?: string;
    toKey?: string;
    /**
     * Also call back when the same data is confirmed by the server (fromCache
     * true → false) or the connection drops — for screens that fill gaps from
     * this PC's own copy only while the data comes from the cache.
     */
    serverConfirm?: boolean;
  },
): Unsubscribe {
  const col = collection(getClientDb(), "expenses");
  const base = branchId === "all" ? query(col) : query(col, where("branchId", "==", branchId));
  const fromKey = opts?.fromKey;
  const toKey = opts?.toKey;
  const days = fromKey && toKey ? expenseDaysFilter(fromKey, toKey) : null;
  const queries = [base];
  if (days) {
    queries[0] = query(base, days);
  } else if (fromKey || toKey) {
    // Longer span → date range; a range skips "", so undated rows get their own query.
    if (fromKey) queries[0] = query(queries[0], where("date", ">=", fromKey));
    if (toKey) queries[0] = query(queries[0], where("date", "<=", toKey));
    if (fromKey) queries.push(query(base, where("date", "==", "")));
  }
  const inRange = (e: Expense) =>
    !e.date || ((!fromKey || e.date >= fromKey) && (!toKey || e.date <= toKey));

  const parts: (Expense[] | undefined)[] = queries.map(() => undefined);
  const cached: boolean[] = queries.map(() => false);
  const unsubs: Unsubscribe[] = [];
  const emit = () => {
    if (parts.some((p) => !p)) return;
    const byId = new Map<string, Expense>();
    for (const p of parts) for (const e of p!) byId.set(e.id, e);
    callback(
      [...byId.values()]
        .filter(inRange)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      cached.some(Boolean),
    );
  };
  const listen = (q: typeof base, i: number): Unsubscribe =>
    onSnapshot(
      q,
      { includeMetadataChanges: Boolean(opts?.serverConfirm) },
      (snap) => {
        parts[i] = snap.docs.map((d) => asExpense(d.id, d.data()));
        cached[i] = snap.metadata.fromCache;
        emit();
      },
      (err) => {
        // Date index not deployed yet → whole-branch listener (old behaviour), filtered above.
        if (q !== base && isMissingIndex(err)) {
          unsubs[i] = listen(base, i);
          return;
        }
        onError?.(err);
      },
    );
  queries.forEach((q, i) => {
    unsubs[i] = listen(q, i);
  });
  return () => unsubs.forEach((u) => u());
}

/**
 * Activity feed — bounded query only (never full collection).
 * Opens only when the Activity page is visited.
 */
export function onActivityLogsSnapshot(
  opts: {
    branchId: string | "all";
    entityType: ActivityEntityType;
    /** Staff: pass their uid — rules only allow reading own rows. */
    createdBy?: string;
    limitCount?: number;
    /** Only logs at/after this ISO time (date filters) — same index as the sort. */
    sinceIso?: string;
  },
  callback: (logs: ActivityLog[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  const limitCount = Math.min(Math.max(opts.limitCount ?? 50, 1), 100);
  const createdBy = opts.createdBy?.trim();
  const constraints: QueryConstraint[] = [
    where("entityType", "==", opts.entityType),
  ];
  if (opts.branchId !== "all") {
    constraints.push(where("branchId", "==", opts.branchId));
  }
  if (createdBy) {
    constraints.push(where("createdBy", "==", createdBy));
  }
  if (opts.sinceIso) {
    constraints.push(where("createdAt", ">=", opts.sinceIso));
  }
  constraints.push(orderBy("createdAt", "desc"));
  constraints.push(limit(limitCount));

  return onSnapshot(
    query(collection(getClientDb(), "activityLogs"), ...constraints),
    (snap) => {
      callback(snap.docs.map((d) => asActivityLog(d.id, d.data())));
    },
    (err) => onError?.(err),
  );
}

/**
 * One branch's logs of one type between two times, newest first (owner
 * report). Only sensitive changes are logged, so a period holds few rows;
 * `limitCount` (default 2000) is a guard, not paging. Same index as the feed.
 */
export function onActivityLogsInRange(
  opts: {
    branchId: string;
    entityType: ActivityEntityType;
    /** Omit for "from the beginning". */
    sinceIso?: string;
    untilIso: string;
    limitCount?: number;
  },
  callback: (logs: ActivityLog[], fromCache: boolean) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  const constraints: QueryConstraint[] = [
    where("entityType", "==", opts.entityType),
    where("branchId", "==", opts.branchId),
  ];
  if (opts.sinceIso) constraints.push(where("createdAt", ">=", opts.sinceIso));
  constraints.push(where("createdAt", "<=", opts.untilIso));
  constraints.push(orderBy("createdAt", "desc"));
  constraints.push(limit(Math.min(Math.max(opts.limitCount ?? 2000, 1), 5000)));
  return onSnapshot(
    query(collection(getClientDb(), "activityLogs"), ...constraints),
    (snap) =>
      callback(
        snap.docs.map((d) => asActivityLog(d.id, d.data())),
        snap.metadata.fromCache,
      ),
    (err) => onError?.(err),
  );
}

/* ── Inventory ── */

/**
 * Inventory writes are offline-first: Firestore applies them to its local
 * cache at once (the list updates) and sends them when the net is back, even
 * after a restart. Online, wait briefly for the server so a refusal (rules)
 * still shows; offline, don't wait at all.
 */
async function settleLocalFirst(write: Promise<unknown>): Promise<void> {
  write.catch((err) => console.warn("Inventory write refused by the server", err));
  trackInventoryWrite(write);
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const queued = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 4000);
  });
  try {
    await Promise.race([write, queued]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * This page's inventory writes the server hasn't answered yet. Not Firestore's
 * waitForPendingWrites: when the signed-in person has nothing waiting, it can
 * pick another person's leftover write on a shared PC and wait forever.
 */
const pendingInventoryWrites = new Set<Promise<unknown>>();

/**
 * Counted until the server answers — the logout guard waits for it. Also used
 * for other writes made in one person's name (a customer note), so a shared
 * PC never leaves them in the next login's queue.
 */
export function trackInventoryWrite(write: Promise<unknown>): void {
  pendingInventoryWrites.add(write);
  void write.then(
    () => pendingInventoryWrites.delete(write),
    () => pendingInventoryWrites.delete(write),
  );
}

/** True once every inventory write this page made has been answered (taken or refused). */
export async function inventoryWritesSettled(timeoutMs: number): Promise<boolean> {
  const all = [...pendingInventoryWrites];
  if (all.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([Promise.allSettled(all).then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

function logInventory(params: Parameters<typeof writeActivityLog>[0]): void {
  // Local first like the write itself — never hold the screen for the log.
  // Tracked like the stock write: it waits in the same per-person queue, so
  // logout must not leave it behind for someone else's login.
  const write = writeActivityLog(params);
  write.catch(() => {});
  trackInventoryWrite(write);
}

function stockChangeText(item: Pick<InventoryItem, "productName" | "variationLabel">): string {
  return item.variationLabel ? `${item.productName} · ${item.variationLabel}` : item.productName;
}

/** Add an item (or one size of it) to a branch's stock list, or edit its details. */
export async function saveInventoryItem(params: {
  /** Existing row when editing. */
  previous?: InventoryItem;
  branchId: string;
  productId: string;
  productName: string;
  variationId?: string;
  variationLabel?: string;
  description?: string;
  /** Opening count when adding. Editing never touches the count — use recordStockChange. */
  openingStock?: number;
  lowStockThreshold: number;
  unit: StockUnit;
  user: AppUser;
}): Promise<void> {
  if (!params.branchId.trim()) {
    throw new Error("Branch is required");
  }
  const db = getClientDb();
  const prev = params.previous;
  const id = prev?.id ?? inventoryDocId(params.branchId, params.productId, params.variationId);
  const ref = doc(db, "inventory", id);
  const now = shopNow().toISOString();
  const by = params.user.displayName || params.user.email;
  const description = params.description?.trim() ?? "";
  const payload: Record<string, unknown> = {
    lowStockThreshold: params.lowStockThreshold,
    unit: params.unit,
    description,
    lastUpdated: now,
    lastUpdatedServer: serverTimestamp(),
  };
  if (!prev) {
    Object.assign(payload, {
      branchId: params.branchId,
      productId: params.productId,
      productName: params.productName,
      ...(params.variationId
        ? { variationId: params.variationId, variationLabel: params.variationLabel ?? "" }
        : {}),
      currentStock: Math.max(0, params.openingStock ?? 0),
      createdBy: params.user.uid,
      createdByName: by,
      createdAt: now,
    });
  } else {
    Object.assign(payload, { updatedBy: params.user.uid, updatedByName: by, updatedAt: now });
  }
  await settleLocalFirst(setDoc(ref, payload, { merge: true }));

  const name = stockChangeText({ productName: params.productName, variationLabel: params.variationLabel });
  if (!prev) {
    logInventory({
      branchId: params.branchId,
      entityType: "inventory",
      entityId: id,
      action: "create",
      summary: `Added “${name}” to stock · ${Math.max(0, params.openingStock ?? 0)} ${params.unit}`,
      user: params.user,
    });
    return;
  }
  const changes = [
    prev.lowStockThreshold !== params.lowStockThreshold
      ? `Alert: ${prev.lowStockThreshold} → ${params.lowStockThreshold}`
      : "",
    prev.unit !== params.unit ? `Unit: ${prev.unit} → ${params.unit}` : "",
    (prev.description ?? "") !== description ? `Note: “${prev.description ?? ""}” → “${description}”` : "",
  ].filter(Boolean);
  if (changes.length === 0) return;
  logInventory({
    branchId: params.branchId,
    entityType: "inventory",
    entityId: id,
    action: "update",
    summary: `Edited stock item “${name}”`,
    detail: changes.join(" · "),
    user: params.user,
  });
}

/**
 * Receive, waste or recount stock. The count moves by a delta (increment), so
 * a change made offline adds onto sales that synced meanwhile instead of
 * overwriting them. A recount (adjustment) is the delta from the count shown.
 */
export async function recordStockChange(params: {
  item: InventoryItem;
  movementType: "purchase" | "waste" | "adjustment";
  /** Received / wasted amount, or the counted stock for an adjustment. */
  quantity: number;
  notes: string;
  user: AppUser;
}): Promise<void> {
  const { item } = params;
  const qty = Math.abs(params.quantity);
  const prevStock = item.currentStock;
  const delta =
    params.movementType === "purchase"
      ? qty
      : params.movementType === "waste"
        ? -qty
        : Math.max(0, params.quantity) - prevStock;
  if (delta === 0 && params.movementType === "adjustment") return;
  const newStock = prevStock + delta;
  const db = getClientDb();
  const now = shopNow().toISOString();
  const by = params.user.displayName || params.user.email;
  const movRef = doc(collection(db, "stockMovements"));
  const batch = writeBatch(db);
  batch.update(doc(db, "inventory", item.id), {
    currentStock: increment(delta),
    lastUpdated: now,
    lastUpdatedServer: serverTimestamp(),
  });
  batch.set(movRef, {
    branchId: item.branchId,
    inventoryItemId: item.id,
    productId: item.productId,
    productName: item.productName,
    ...(item.variationId ? { variationId: item.variationId } : {}),
    movementType: params.movementType,
    quantity: Math.abs(delta),
    previousStock: prevStock,
    newStock,
    delta,
    notes: params.notes.trim(),
    createdBy: params.user.uid,
    createdByName: by,
    createdAt: now,
    createdAtServer: serverTimestamp(),
  });
  const verb =
    params.movementType === "purchase"
      ? "Received stock"
      : params.movementType === "waste"
        ? "Recorded waste"
        : "Adjusted stock";
  const log = {
    summary: `${verb} “${stockChangeText(item)}” · ${prevStock} → ${newStock}`,
    detail: [
      `Type: ${params.movementType}`,
      `Qty: ${delta > 0 ? "+" : "−"}${Math.abs(delta)} ${item.unit}`,
      params.notes.trim() ? `Notes: ${params.notes.trim()}` : "",
    ]
      .filter(Boolean)
      .join(" · "),
  };
  // A copy outside Firestore's per-person queue until the server has it.
  await putStockOutbox({
    id: movRef.id,
    branchId: item.branchId,
    inventoryItemId: item.id,
    productId: item.productId,
    productName: item.productName,
    ...(item.variationId ? { variationId: item.variationId } : {}),
    movementType: params.movementType,
    delta,
    notes: params.notes.trim(),
    byUid: params.user.uid,
    byName: by,
    at: now,
    log,
    savedAt: Date.now(),
  }).catch(() => {});
  const write = batch.commit();
  // Refused: the copy stays for redoWaitingStockChanges.
  write.then(() => removeStockOutbox(movRef.id)).catch(() => {});
  await settleLocalFirst(write);

  logInventory({
    branchId: item.branchId,
    entityType: "inventory",
    entityId: item.id,
    action: "update",
    ...log,
    user: params.user,
  });
}

/**
 * Hand stock changes still in this PC's copy (see stock-outbox): normally the
 * server took them and the copy is just stale; if the server refused one
 * (its author was disabled when the line came back) or it is still in a
 * signed-out person's queue, put it on now as the signed-in user — under its
 * author's name, dated when it was made. The movement keeps its id and
 * movements can't be rewritten, so it lands once: a late original is refused.
 */
export async function redoWaitingStockChanges(
  user: AppUser,
  /** Aborted when the sync gave up waiting: stop instead of overlapping the next pass. */
  signal?: AbortSignal,
): Promise<void> {
  let list: StockOutboxRecord[];
  try {
    list = await listStockOutbox();
  } catch {
    return;
  }
  const now = Date.now();
  // Nobody here could put it on for a week (row gone, no one permitted): give up.
  const stale = list.filter((e) => now - e.savedAt > REDO_GIVE_UP_MS);
  for (const e of stale) await removeStockOutbox(e.id).catch(() => {});
  const due = list.filter(
    (e) =>
      now - e.savedAt <= REDO_GIVE_UP_MS &&
      now - e.savedAt > REDO_AFTER_MS &&
      (!e.refusedAt || now - e.refusedAt > REDO_REFUSED_WAIT_MS) &&
      (user.role === "owner" || user.branchIds.includes(e.branchId)),
  );
  if (due.length === 0) return;
  // This page's own changes go up first (they may be these very ones). A redo
  // racing an original can't double it: a movement id is written once.
  await inventoryWritesSettled(20_000);
  for (const e of due) {
    signal?.throwIfAborted();
    if (isCountOutboxEntry(e)) {
      await redoStockCountDoc(e, user, now, signal);
      continue;
    }
    try {
      const outcome = await applyStockMovementTx({
        branchId: e.branchId,
        inventoryItemId: e.inventoryItemId,
        productId: e.productId,
        productName: e.productName,
        variationId: e.variationId,
        movementType: e.movementType,
        quantity: Math.abs(e.delta),
        signedDelta: e.delta,
        notes: e.notes,
        user: { ...user, uid: e.byUid, displayName: e.byName },
        movementId: e.id,
        occurredAt: e.at,
        // A row (re)added after the change was counted with it already on the shelf.
        saleAt: e.at,
        signal,
      });
      if (outcome === "no-row") {
        // The row isn't on the server (yet): its add may still come up — keep, ask again later.
        await putStockOutbox({ ...e, refusedAt: now });
        continue;
      }
      await removeStockOutbox(e.id);
      if (outcome === "applied") {
        const by = user.displayName || user.email;
        logInventory({
          branchId: e.branchId,
          entityType: "inventory",
          entityId: e.inventoryItemId,
          action: "update",
          summary: `${e.log.summary} · by ${e.byName}`,
          detail: [e.log.detail, `Uploaded later by ${by}`].filter(Boolean).join(" · "),
          user,
        });
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      if (/permission-denied/.test(errorCodeOf(err) ?? "")) {
        await putStockOutbox({ ...e, refusedAt: now }).catch(() => {});
      }
      // Anything else (line down): tried again on the next pass.
    }
  }
}

/**
 * A closing count's doc still in the outbox: create it once if the server
 * doesn't have it (its movements are their own entries). Written as the
 * signed-in person (rules), the counter kept as the name and actorUid.
 */
async function redoStockCountDoc(
  e: StockCountOutboxEntry,
  user: AppUser,
  now: number,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const db = getClientDb();
    const ref = doc(db, "stockCounts", e.id);
    const writerUid = getClientAuth().currentUser?.uid ?? user.uid;
    const outcome = await runTransaction<"applied" | "already">(db, async (tx) => {
      signal?.throwIfAborted();
      if ((await tx.get(ref)).exists()) return "already";
      tx.set(ref, {
        ...e.count,
        createdBy: writerUid,
        createdByName: e.byName,
        ...(writerUid !== e.byUid ? { actorUid: e.byUid } : {}),
        createdAtServer: serverTimestamp(),
      });
      return "applied";
    });
    await removeStockOutbox(e.id);
    if (outcome === "applied") {
      const by = user.displayName || user.email;
      // Same fixed id as the first log: if that one landed after all, this is refused.
      logInventory({
        id: stockCountLogId(e.id),
        occurredAt: e.at,
        branchId: e.branchId,
        entityType: "inventory",
        entityId: e.id,
        action: "create",
        summary: `${e.log.summary} · by ${e.byName}`,
        detail: [e.log.detail, `Uploaded later by ${by}`].filter(Boolean).join(" · "),
        user,
      });
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    if (/permission-denied/.test(errorCodeOf(err) ?? "")) {
      await putStockOutbox({ ...e, refusedAt: now }).catch(() => {});
    }
    // Anything else (line down): tried again on the next pass.
  }
}

/** A hand change waits this long before a redo (the normal upload takes seconds). */
const REDO_AFTER_MS = 2 * 60_000;
/** Refused for the signed-in person, or no row yet: ask again only after this long. */
const REDO_REFUSED_WAIT_MS = 15 * 60_000;
/** Still not on after a week (row gone for good, nobody here permitted): dropped. */
const REDO_GIVE_UP_MS = 7 * 24 * 60 * 60_000;

function errorCodeOf(err: unknown): string | undefined {
  return typeof err === "object" && err && "code" in err ? String((err as { code: unknown }).code) : undefined;
}

export function onInventorySnapshot(
  branchId: string,
  callback: (items: InventoryItem[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  return onSnapshot(
    query(collection(getClientDb(), "inventory"), where("branchId", "==", branchId)),
    // Metadata too: a row's "waiting to sync" mark clears when the server confirms.
    { includeMetadataChanges: true },
    (snap) => {
      const items = snap.docs
        .map((d) => asInventoryItem(d.id, d.data(), d.metadata.hasPendingWrites))
        .sort((a, b) => stockChangeText(a).localeCompare(stockChangeText(b)));
      callback(items);
    },
    (err) => onError?.(err),
  );
}

/** A branch's stock movements since `sinceIso`, live (owner report: the day's stock). */
export function onStockMovementsSince(
  branchId: string,
  sinceIso: string,
  callback: (movements: StockMovement[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  return onSnapshot(
    query(
      collection(getClientDb(), "stockMovements"),
      where("branchId", "==", branchId),
      where("createdAt", ">=", sinceIso),
    ),
    (snap) => callback(snap.docs.map((d) => asStockMovement(d.id, d.data()))),
    (err) => onError?.(err),
  );
}

/** One item's newest stock movements (history popup), not the branch's whole log. */
export function onStockMovementsSnapshot(
  branchId: string,
  inventoryItemId: string,
  callback: (movements: StockMovement[]) => void,
  onError?: (err: Error) => void,
  limitCount = 50,
): Unsubscribe {
  // branchId filter: staff may only read their own branches (rules).
  const base = query(
    collection(getClientDb(), "stockMovements"),
    where("branchId", "==", branchId),
    where("inventoryItemId", "==", inventoryItemId),
  );
  let unsub: Unsubscribe = () => {};
  const listen = (q: typeof base) =>
    onSnapshot(
      q,
      (snap) => {
        const items = snap.docs
          .map((d) => asStockMovement(d.id, d.data()))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, limitCount);
        callback(items);
      },
      (err) => {
        // Newest-first index not deployed yet → all of this item's movements, cut above.
        if (q !== base && isMissingIndex(err)) {
          unsub = listen(base);
          return;
        }
        onError?.(err);
      },
    );
  unsub = listen(query(base, orderBy("createdAt", "desc"), limit(limitCount)));
  return () => unsub();
}

export async function deleteInventoryItem(params: {
  item: InventoryItem;
  user: AppUser;
}): Promise<void> {
  const { item } = params;
  await settleLocalFirst(deleteDoc(doc(getClientDb(), "inventory", item.id)));
  logInventory({
    branchId: item.branchId,
    entityType: "inventory",
    entityId: item.id,
    action: "delete",
    summary: `Deleted stock item “${stockChangeText(item)}” · had ${item.currentStock} ${item.unit}`,
    user: params.user,
  });
}

/* ── Closing count (staff count the real stock at night) ── */

/** Count ids this page already sent — a double tap or retry after success is a no-op. */
const sentStockCountIds = new Set<string>();

/** The count's activity log id: one log per count, however often it is sent or redone. */
function stockCountLogId(countId: string): string {
  return `stockcount_${countId}`;
}

/** Rows listed in a count's log detail; the rest are summed up as "+N more". */
const STOCK_COUNT_LOG_ROWS = 60;

function signedQty(n: number): string {
  return `${n > 0 ? "+" : "−"}${Math.abs(n)}`;
}

function stockCountLogText(lines: StockCountLine[], note: string): { summary: string; detail: string } {
  const t = stockCountTotals(lines);
  const n = lines.length;
  const changed = lines.filter((l) => l.diff !== 0 || l.wasted > 0);
  const rows = changed.slice(0, STOCK_COUNT_LOG_ROWS).map((l) =>
    [
      `${l.name}: expected ${l.expected}`,
      l.wasted > 0 ? `waste ${l.wasted}` : "",
      `counted ${l.counted}`,
      l.diff < 0 ? `short ${-l.diff}` : l.diff > 0 ? `over ${l.diff}` : "matches",
    ]
      .filter(Boolean)
      .join(", ") + ` ${l.unit}`,
  );
  if (changed.length > STOCK_COUNT_LOG_ROWS) rows.push(`+${changed.length - STOCK_COUNT_LOG_ROWS} more`);
  return {
    summary: `Closing count · ${n} ${n === 1 ? "item" : "items"} · short ${t.short} · over ${t.over}`,
    detail: [...rows, t.wasted > 0 ? `Waste: ${t.wasted}` : "", note ? `Note: ${note}` : ""]
      .filter(Boolean)
      .join(" · "),
  };
}

/** One counted row: the row as the screen shows it, and what was counted. */
export interface StockCountInput {
  /** The row with this PC's waiting sales applied (withPendingStock): its currentStock is `expected`. */
  item: InventoryItem;
  /** Whole units on the shelf (≥ 0). */
  counted: number;
  /** Thrown away at the count (≥ 0). */
  wasted?: number;
}

/**
 * Save a closing count — offline-safe like recordStockChange. Each counted
 * row: waste (if any) and the difference become movements with fixed ids
 * (`${countId}__w__${row}`, `${countId}__a__${row}`, notes `count:${countId}`),
 * the stock moves by increment(counted − expected) — never an absolute value,
 * so sales syncing meanwhile still count. Plus the count doc, one activity log.
 * One write batch up to STOCK_COUNT_LINES_PER_BATCH rows, chunked above that.
 * Every movement and the count doc wait in the stock outbox until the server
 * has them (redoWaitingStockChanges puts them on once). Same countClientId =
 * same count: sending it twice writes it once.
 */
export async function saveStockCount(params: {
  branchId: string;
  /** Business date key of the day counted. */
  date: string;
  /** Made once when the count form opened. */
  countClientId: string;
  lines: StockCountInput[];
  note?: string;
  user: AppUser;
}): Promise<StockCount> {
  const branchId = params.branchId.trim();
  if (!branchId) throw new Error("Branch is required");
  const countId = stockCountId(branchId, params.date, params.countClientId);
  // One line per row (the last wins).
  const byRow = new Map<string, StockCountInput>();
  for (const l of params.lines) {
    if (l.item.branchId !== branchId) throw new Error("A counted item belongs to another branch");
    byRow.set(l.item.id, l);
  }
  if (byRow.size === 0) throw new Error("Count at least one item");
  if (byRow.size > STOCK_COUNT_MAX_LINES) throw new Error(`At most ${STOCK_COUNT_MAX_LINES} items per count`);
  const inputs = [...byRow.values()];
  const lines: StockCountLine[] = inputs.map(({ item, counted, wasted }) => ({
    inventoryItemId: item.id,
    productId: item.productId,
    ...(item.variationId ? { variationId: item.variationId } : {}),
    name: stockChangeText(item),
    unit: item.unit,
    ...stockCountLine(item.currentStock, counted, wasted ?? 0),
  }));
  const totals = stockCountTotals(lines);
  const note = params.note?.trim() ?? "";
  const now = shopNow().toISOString();
  const by = params.user.displayName || params.user.email;
  // Rules want the signed-in person as the writer; the counter stays the name.
  const writerUid = getClientAuth().currentUser?.uid ?? params.user.uid;
  const actor = writerUid !== params.user.uid ? { actorUid: params.user.uid } : {};
  const countFields: StockCountOutboxEntry["count"] = {
    branchId,
    date: params.date,
    countClientId: params.countClientId,
    lines,
    totals,
    ...(note ? { note } : {}),
    createdAt: now,
  };
  const saved: StockCount = { id: countId, ...countFields, createdBy: writerUid, createdByName: by, ...actor };
  if (sentStockCountIds.has(countId)) return saved;

  const log = stockCountLogText(lines, note);
  const notes = stockCountNotes(countId);
  const db = getClientDb();
  const savedAt = Date.now();
  const outbox: StockOutboxRecord[] = [
    { kind: "count", id: countId, branchId, count: countFields, byUid: params.user.uid, byName: by, at: now, log, savedAt },
  ];
  const chunks: { batch: ReturnType<typeof writeBatch>; ids: string[] }[] = [];
  for (let start = 0; start < lines.length; start += STOCK_COUNT_LINES_PER_BATCH) {
    const batch = writeBatch(db);
    const ids: string[] = [];
    if (start === 0) {
      batch.set(doc(db, "stockCounts", countId), {
        ...countFields,
        createdBy: writerUid,
        createdByName: by,
        ...actor,
        createdAtServer: serverTimestamp(),
      });
      ids.push(countId);
    }
    for (let i = start; i < Math.min(start + STOCK_COUNT_LINES_PER_BATCH, lines.length); i++) {
      const line = lines[i];
      const { item } = inputs[i];
      const moves = stockCountMoves(line);
      if (moves.length === 0) continue;
      const net = line.counted - line.expected;
      if (net !== 0) {
        batch.update(doc(db, "inventory", item.id), {
          currentStock: increment(net),
          lastUpdated: now,
          lastUpdatedServer: serverTimestamp(),
        });
      }
      for (const m of moves) {
        const movId = stockCountMovementId(countId, m.kind, item.id);
        batch.set(doc(db, "stockMovements", movId), {
          branchId,
          inventoryItemId: item.id,
          productId: item.productId,
          productName: item.productName,
          ...(item.variationId ? { variationId: item.variationId } : {}),
          movementType: m.movementType,
          quantity: Math.abs(m.delta),
          previousStock: m.previousStock,
          newStock: m.newStock,
          delta: m.delta,
          notes,
          createdBy: writerUid,
          createdByName: by,
          ...actor,
          createdAt: now,
          createdAtServer: serverTimestamp(),
        });
        ids.push(movId);
        outbox.push({
          id: movId,
          branchId,
          inventoryItemId: item.id,
          productId: item.productId,
          productName: item.productName,
          ...(item.variationId ? { variationId: item.variationId } : {}),
          movementType: m.movementType,
          delta: m.delta,
          notes,
          byUid: params.user.uid,
          byName: by,
          at: now,
          log: {
            summary: `Closing count “${line.name}” · ${m.previousStock} → ${m.newStock}`,
            detail: `Type: ${m.movementType} · Qty: ${signedQty(m.delta)} ${line.unit}`,
          },
          savedAt,
        });
      }
    }
    chunks.push({ batch, ids });
  }

  sentStockCountIds.add(countId);
  // A copy outside Firestore's per-person queue until the server has it.
  await putStockOutboxMany(outbox).catch(() => {});
  const commits = chunks.map(({ batch, ids }) => {
    const write = batch.commit();
    // Refused: the copies stay for redoWaitingStockChanges.
    write.then(() => removeStockOutboxMany(ids)).catch(() => {});
    return write;
  });
  // Settled only when every chunk is answered (logout waits for all of them).
  let answers: PromiseSettledResult<unknown>[] = [];
  const all = Promise.allSettled(commits).then((rs) => {
    answers = rs;
    const refused = rs.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (refused) throw refused.reason;
  });
  try {
    await settleLocalFirst(all);
  } catch (err) {
    // Refused at once (online): the person may try again with the same count.
    sentStockCountIds.delete(countId);
    // They were told it failed: a refused chunk's copies must not be put on
    // later by the redo (a changed retry or a fresh count would move twice).
    const refusedIds = chunks.flatMap((c, i) => (answers[i]?.status === "rejected" ? c.ids : []));
    await removeStockOutboxMany(refusedIds).catch(() => {});
    throw err;
  }

  logInventory({
    id: stockCountLogId(countId),
    branchId,
    entityType: "inventory",
    entityId: countId,
    action: "create",
    ...log,
    user: params.user,
  });
  return saved;
}

/**
 * A branch's closing counts since `sinceIso` (shop-clock createdAt), newest
 * first, live — from this PC's cache offline. A count saved here and not on
 * the server yet comes with pendingSync.
 */
export function onStockCountsSince(
  branchId: string,
  sinceIso: string,
  callback: (counts: StockCount[], fromCache: boolean) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  const base = query(collection(getClientDb(), "stockCounts"), where("branchId", "==", branchId));
  let unsub: Unsubscribe = () => {};
  const listen = (q: typeof base) =>
    onSnapshot(
      q,
      // Metadata too: the "waiting to upload" mark clears when the server confirms.
      { includeMetadataChanges: true },
      (snap) => {
        const counts = snap.docs
          .map((d) => asStockCount(d.id, d.data(), d.metadata.hasPendingWrites))
          .filter((c) => c.createdAt >= sinceIso)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
        callback(counts, snap.metadata.fromCache);
      },
      (err) => {
        // Index not deployed yet → the branch's counts, cut here.
        if (q !== base && isMissingIndex(err)) {
          unsub = listen(base);
          return;
        }
        onError?.(err);
      },
    );
  unsub = listen(query(base, where("createdAt", ">=", sinceIso)));
  return () => unsub();
}

/* ── Stock recipes ("Stock use": what one sale takes from stock) ── */

/**
 * The newest recipes this page has seen from a listener — what checkout copies
 * onto a sale (withStockUse) without a network read. Null until a listener
 * answered (pos-catalog's cachedStockRecipes then falls back to the saved
 * catalog).
 */
let seenStockRecipes: StockRecipe[] | null = null;

export function lastSeenStockRecipes(): StockRecipe[] | null {
  return seenStockRecipes;
}

/**
 * Every stock recipe, live. Shared by all branches like the menu; small (one
 * per item at most). `fromCache`: the answer came from this PC's cache — an
 * empty one may only mean nothing was cached yet. Not set when this listener
 * saw the recipes go (the last one deleted, e.g. offline): that empty list is
 * real.
 */
export function onStockRecipesSnapshot(
  callback: (recipes: StockRecipe[], fromCache: boolean) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  let hadRecipes = false;
  return onSnapshot(
    collection(getClientDb(), "stockRecipes"),
    (snap) => {
      const recipes = snap.docs.map((d) => asStockRecipe(d.id, d.data()));
      const removed = hadRecipes || snap.docChanges().some((c) => c.type === "removed");
      const fromCache = snap.metadata.fromCache && !removed;
      if (recipes.length > 0) hadRecipes = true;
      if (!(fromCache && recipes.length === 0)) seenStockRecipes = recipes;
      callback(recipes, fromCache);
    },
    (err) => onError?.(err),
  );
}

/** Every stock recipe, once (the POS catalog's first load). */
export async function fetchStockRecipes(): Promise<StockRecipe[]> {
  const snap = await getDocs(collection(getClientDb(), "stockRecipes"));
  return snap.docs.map((d) => asStockRecipe(d.id, d.data()));
}

function stockUseText(lines: Pick<StockRecipeLine, "name" | "qty">[]): string {
  return lines.length === 0 ? "takes nothing" : lines.map((l) => `${l.name} ×${l.qty}`).join(" · ");
}

/**
 * Set what one sale of an item (or one size) takes from stock — for every
 * branch. Owner only (rules). Local first like the other inventory writes,
 * so it saves offline; the same row twice is one line (qtys added). An empty
 * list = "takes nothing"; deleteStockRecipe goes back to Auto.
 */
export async function saveStockRecipe(params: {
  /** Branch the change was made from — the activity log's branch only. */
  branchId: string;
  productId: string;
  variationId?: string;
  productName: string;
  variationLabel?: string;
  lines: StockRecipeLine[];
  /** The recipe being replaced (log "was"). */
  previous?: StockRecipe;
  user: AppUser;
}): Promise<StockRecipe> {
  const merged = new Map<string, StockRecipeLine>();
  for (const l of params.lines) {
    const qty = Math.floor(Number(l.qty) || 0);
    if (!l.productId || qty < 1) throw new Error("Each stock line needs an item and a quantity of 1 or more");
    const key = stockKey(l.productId, l.variationId);
    const prev = merged.get(key);
    if (prev) prev.qty += qty;
    else
      merged.set(key, {
        productId: l.productId,
        ...(l.variationId ? { variationId: l.variationId } : {}),
        name: l.name.trim() || l.productId,
        qty,
      });
  }
  const lines = [...merged.values()];
  if (lines.length > STOCK_RECIPE_MAX_LINES) {
    throw new Error(`At most ${STOCK_RECIPE_MAX_LINES} stock lines per item`);
  }
  const id = stockRecipeId(params.productId, params.variationId);
  const data: Omit<StockRecipe, "id"> = {
    productId: params.productId,
    ...(params.variationId ? { variationId: params.variationId } : {}),
    productName: params.productName,
    ...(params.variationLabel ? { variationLabel: params.variationLabel } : {}),
    lines,
    updatedAt: shopNow().toISOString(),
    // The rules want the signed-in person.
    updatedBy: getClientAuth().currentUser?.uid ?? params.user.uid,
    updatedByName: params.user.displayName || params.user.email,
  };
  // A whole replace (not merge): a line taken out must go.
  await settleLocalFirst(
    setDoc(doc(getClientDb(), "stockRecipes", id), { ...data, updatedAtServer: serverTimestamp() }),
  );
  const recipe: StockRecipe = { id, ...data };

  const name = stockChangeText({ productName: params.productName, variationLabel: params.variationLabel });
  logInventory({
    branchId: params.branchId,
    entityType: "inventory",
    entityId: id,
    action: params.previous ? "update" : "create",
    summary: `Stock use for “${name}”: ${stockUseText(lines)}`,
    ...(params.previous ? { detail: `Was: ${stockUseText(params.previous.lines)}` } : {}),
    user: params.user,
  });
  return recipe;
}

/** Back to Auto: the item's sales take stock the automatic way again. */
export async function deleteStockRecipe(params: {
  /** Branch the change was made from — the activity log's branch only. */
  branchId: string;
  recipe: StockRecipe;
  user: AppUser;
}): Promise<void> {
  const { recipe } = params;
  await settleLocalFirst(deleteDoc(doc(getClientDb(), "stockRecipes", recipe.id)));
  // Checkout copies recipes from this list: never the deleted one (even the last, offline).
  if (seenStockRecipes) seenStockRecipes = seenStockRecipes.filter((r) => r.id !== recipe.id);
  const name = stockChangeText({ productName: recipe.productName, variationLabel: recipe.variationLabel });
  logInventory({
    branchId: params.branchId,
    entityType: "inventory",
    entityId: recipe.id,
    action: "delete",
    summary: `Stock use for “${name}”: back to Auto`,
    detail: `Was: ${stockUseText(recipe.lines)}`,
    user: params.user,
  });
}

/**
 * Order lines → the stock rows they move, without the network (same matching
 * as a synced sale: recipes, deals, sizes). For showing a not-yet-synced sale
 * at once — pass this PC's cached recipes so it gives the cloud's numbers.
 */
export function stockLinesForLocal(
  items: OrderItem[],
  products: Product[],
  inventory: InventoryItem[],
  recipes?: StockRecipeMap,
  /** When the order was made: recipes saved later are left out, as in the cloud (recipesAsOf). */
  saleAt?: string,
): { inv: InventoryItem; line: OrderItem }[] {
  const invByKey = new Map<string, InventoryItem>();
  for (const i of inventory) {
    if (!i.productId.startsWith("manual_")) invByKey.set(stockKey(i.productId, i.variationId), i);
  }
  return expandItemsForStock(items, products, invByKey, recipesAsOf(recipes, saleAt))
    .map((line) => ({ inv: invForLine(invByKey, line), line }))
    .filter((x): x is { inv: InventoryItem; line: OrderItem } => Boolean(x.inv) && x.line.qty > 0);
}

/** Stock row of an expanded line (see expandItemsForStock). */
function invForLine(invMap: Map<string, InventoryItem>, line: OrderItem): InventoryItem | undefined {
  return invMap.get(stockKey(line.productId, line.variationId));
}

/** Deterministic movement id — product rows keep the old `{key}__{productId}` form. */
function stockMovementId(key: string, line: OrderItem): string {
  return line.variationId ? `${key}__${line.productId}__${line.variationId}` : `${key}__${line.productId}`;
}

/**
 * Menu for stock expansion without reading the whole catalog per sale: the
 * local cache (the POS keeps it live with a listener), re-reading only the
 * order's deals from the server — their contents decide what moves. Anything
 * the lines need that isn't cached → the server catalog, as before.
 */
async function fetchProductsForStock(items: OrderItem[]): Promise<Product[]> {
  const db = getClientDb();
  const byId = new Map<string, Product>();
  try {
    const cached = await getDocsFromCache(collection(db, "products"));
    for (const d of cached.docs) byId.set(d.id, asProduct(d.id, d.data()));
  } catch {
    // nothing cached
  }
  // A changed / custom deal needs its parts' products, not its own (a custom deal has none).
  const lineIds = [
    ...new Set(
      items.flatMap((i) =>
        i.parts?.length
          ? i.parts.flatMap((p) => (p.productId ? [p.productId] : []))
          : [i.productId],
      ),
    ),
  ];
  if (lineIds.some((id) => !byId.has(id))) return fetchProducts();

  const dealIds = lineIds.filter((id) => byId.get(id)?.type === "bundle");
  const fresh = await Promise.all(dealIds.map((id) => getDoc(doc(db, "products", id))));
  for (const snap of fresh) {
    if (snap.exists()) byId.set(snap.id, asProduct(snap.id, snap.data()));
    else byId.delete(snap.id);
  }
  const partMissing = dealIds.some((id) =>
    byId.get(id)?.dealItems.some((d) => d.productId && !byId.has(d.productId)),
  );
  if (partMissing) return fetchProducts();
  return [...byId.values()].sort((a, b) => a.sortOrder - b.sortOrder);
}

/** Branch inventory by productId — only these products' rows, or all of them. */
async function fetchInventoryByProduct(
  branchId: string,
  productIds?: string[],
): Promise<Map<string, InventoryItem>> {
  const col = collection(getClientDb(), "inventory");
  // branchId equality is what lets the rules allow the query.
  const inBranch = where("branchId", "==", branchId);
  // `in` takes up to 30 values per query.
  const queries = productIds
    ? Array.from({ length: Math.ceil(productIds.length / 30) }, (_, i) =>
        query(col, inBranch, where("productId", "in", productIds.slice(i * 30, i * 30 + 30))),
      )
    : [query(col, inBranch)];
  const snaps = await Promise.all(queries.map((q) => getDocs(q))).catch((err) => {
    if (!productIds) throw err;
    return null;
  });
  // Targeted query refused (e.g. an index) — read the whole branch as before.
  if (!snaps) return fetchInventoryByProduct(branchId);
  // A dropped connection answers from the cache: rows it lacks would be
  // skipped and the sale marked stock-synced — fail so the stock step retries.
  if (snaps.some((snap) => snap.metadata.fromCache)) {
    throw new Error("Stock update needs the server");
  }
  const map = new Map<string, InventoryItem>();
  for (const snap of snaps) {
    for (const d of snap.docs) {
      const item = asInventoryItem(d.id, d.data());
      // Skip legacy manual entries — they never match POS product ids.
      if (item.productId.startsWith("manual_")) continue;
      map.set(stockKey(item.productId, item.variationId), item);
    }
  }
  return map;
}

/**
 * Stock rows added or changed on this PC go up through Firestore's own queue,
 * a sale's stock through a transaction that reads the server: let this page's
 * stock writes land first. A row still missing on the server after that (added
 * before a reload) is caught per line — see stockRowStillComing.
 */
async function stockChangesOnServer(timeoutMs = 20_000): Promise<void> {
  await inventoryWritesSettled(timeoutMs);
}

/**
 * The server has no such row but this PC does (its add is still on the way):
 * the stock step must wait, not skip the line.
 */
async function stockRowStillComing(inventoryItemId: string): Promise<boolean> {
  try {
    return (await getDocFromCache(doc(getClientDb(), "inventory", inventoryItemId))).exists();
  } catch {
    return false;
  }
}

/**
 * The stock recipes these lines can use, fresh from the server: the sold
 * items' (each size's and the all-sizes one) and those of their deals' whole
 * linked parts. Read in one `documentId in` query per 30 ids — ids that come
 * back missing have no recipe (Auto). A cached answer would let an edited or
 * deleted recipe move the wrong rows, so like the inventory read this needs
 * the server (the stock step retries offline).
 */
async function fetchRecipesForStock(items: OrderItem[], products: Product[]): Promise<StockRecipeMap> {
  const byId = new Map(products.map((p) => [p.id, p]));
  const ids = new Set<string>();
  const addFor = (productId: string, variationId?: string) => {
    ids.add(stockRecipeId(productId));
    if (variationId) ids.add(stockRecipeId(productId, variationId));
  };
  for (const item of items) {
    // A sale-time snapshot already says what the line takes (picks aside).
    if (!item.stockUse) addFor(item.productId, item.variationId);
    for (const d of stockDealParts(item, byId.get(item.productId)) ?? []) {
      if (!d.productId || d.pieces || d.noStock || d.qty <= 0) continue;
      // A part whose recipe was copied on when sold (partStockUse) needs no read.
      if (partUseOf(item, d, undefined)) continue;
      addFor(d.productId, d.variationId);
    }
  }
  if (ids.size === 0) return new Map();
  const col = collection(getClientDb(), "stockRecipes");
  const list = [...ids];
  const snaps = await Promise.all(
    Array.from({ length: Math.ceil(list.length / 30) }, (_, i) =>
      getDocsFromServer(query(col, where(documentId(), "in", list.slice(i * 30, i * 30 + 30)))),
    ),
  );
  return stockRecipeMap(snaps.flatMap((snap) => snap.docs.map((d) => asStockRecipe(d.id, d.data()))));
}

/**
 * Order lines → stock lines (recipes, deals expanded) + the inventory rows
 * they hit. Reads only the rows those lines can match: every product id
 * expandItemsForStock may look up (recipe and stockUse rows included), and
 * the whole branch only when a deal part can match an inventory row by name
 * alone.
 */
async function stockLinesForOrder(
  branchId: string,
  items: OrderItem[],
  /** When the order was made: a line without a sale-time copy ignores recipes saved later (recipesAsOf). */
  saleAt?: string,
): Promise<{ lines: OrderItem[]; invMap: Map<string, InventoryItem> }> {
  if (items.length === 0) return { lines: [], invMap: new Map() };
  await stockChangesOnServer();
  const products = await fetchProductsForStock(items);
  const recipes = recipesAsOf(await fetchRecipesForStock(items, products), saleAt);
  const byId = new Map(products.map((p) => [p.id, p]));
  const byName = new Map(products.map((p) => [normStockName(p.name), p]));
  const ids = new Set<string>();
  const parts: OrderItemPart[] = [];
  for (const item of items) {
    ids.add(item.productId);
    // Same order as expandItemsForStock: the snapshot / recipe decides the
    // line, and then only the deal's picks still go through the parts.
    const use = stockUseOf(item, recipes);
    for (const l of use ?? []) ids.add(l.productId);
    const dealParts = stockDealParts(item, byId.get(item.productId));
    if (!dealParts) continue;
    for (const d of dealParts) {
      if (d.noStock || d.qty <= 0) continue;
      if (use && !isPickPart(d)) continue;
      const own = partUseOf(item, d, recipes);
      if (own) {
        for (const l of own) ids.add(l.productId);
        continue;
      }
      if (d.productId) ids.add(d.productId);
      for (const k of stockNameKeys(d)) {
        const named = byName.get(k);
        if (named) ids.add(named.id);
      }
      parts.push(d);
    }
  }
  let invMap = await fetchInventoryByProduct(branchId, [...ids]);
  // Not stocked under its own product and named like no product: only the
  // inventory names (all rows) can still match it.
  const byInventoryName = parts.some(
    (d) =>
      !(
        d.productId &&
        (invMap.has(d.productId) ||
          (d.variationId ? invMap.has(stockKey(d.productId, d.variationId)) : false))
      ) &&
      !stockNameKeys(d).some((k) => byName.has(k)),
  );
  if (byInventoryName) invMap = await fetchInventoryByProduct(branchId);
  return { lines: expandItemsForStock(items, products, invMap, recipes), invMap };
}

/** The row was added to stock after `saleAt` (rows without a date: always tracked). */
export function isTrackedAfter(createdAt: unknown, saleAt: string): boolean {
  return typeof createdAt === "string" && createdAt !== "" && Date.parse(createdAt) > Date.parse(saleAt);
}

/**
 * applied: written now. already: this movement id is on the server. no-row:
 * no stock row on the server (deleted, or its offline add never got there).
 * untracked: the row was added after the sale.
 */
type StockTxOutcome = "applied" | "already" | "no-row" | "untracked";

async function applyStockMovementTx(params: {
  branchId: string;
  inventoryItemId: string;
  productId: string;
  productName: string;
  variationId?: string;
  movementType: StockMovementType;
  quantity: number;
  /** Applied as newStock = prev + signedDelta when absoluteStock omitted (may go below 0). */
  signedDelta: number;
  /** When set (adjustment), stock becomes this value (min 0) regardless of concurrent writes. */
  absoluteStock?: number;
  notes: string;
  user: AppUser;
  /** Deterministic id for idempotent POS queue stock sync. */
  movementId?: string;
  /**
   * POS offline queue: when the sale / cancel / edit really happened. The
   * movement is dated then (no createdAtServer) instead of at sync time.
   */
  occurredAt?: string;
  /** When the order was made: a row added to stock after it is left alone. */
  saleAt?: string;
  /** POS offline queue — aborted when the sync gave up waiting: a late wake-up stops instead of committing. */
  signal?: AbortSignal;
}): Promise<StockTxOutcome> {
  const db = getClientDb();
  const invRef = doc(db, "inventory", params.inventoryItemId);
  const movRef = params.movementId
    ? doc(db, "stockMovements", params.movementId)
    : doc(collection(db, "stockMovements"));
  const createdAt = new Date().toISOString();
  const movementAt = params.occurredAt ?? createdAt;
  // Offline queue: A acted, B is signed in at sync. Rules require createdBy =
  // signed-in user, so B is the writer and A stays the visible name (actorUid).
  const signedIn = getClientAuth().currentUser;
  const writerUid = signedIn?.uid ?? params.user.uid;

  return runTransaction<StockTxOutcome>(db, async (tx) => {
    params.signal?.throwIfAborted();
    if (params.movementId) {
      const existingMov = await tx.get(movRef);
      if (existingMov.exists()) return "already";
    }
    const snap = await tx.get(invRef);
    if (!snap.exists()) return "no-row";
    // Counted when added: a sale from before that (synced late, offline) is
    // already off the shelf — and so its cancel / edit has nothing to give back.
    if (params.saleAt && isTrackedAfter(snap.data().createdAt, params.saleAt)) return "untracked";
    const prev = Number(snap.data().currentStock ?? 0);
    // A delta applies in full, even below 0: selling more than was counted
    // shows as negative (oversold), a cancel gives back exactly what its sale
    // took, and the next purchase lands on the right number. Only a counted
    // (absolute) stock is floored at 0.
    const newStock =
      params.absoluteStock != null
        ? Math.max(0, params.absoluteStock)
        : prev + params.signedDelta;
    const quantity = Math.abs(newStock - prev) || params.quantity;
    tx.set(
      invRef,
      {
        currentStock: newStock,
        lastUpdated: createdAt,
        lastUpdatedServer: serverTimestamp(),
      },
      { merge: true },
    );
    tx.set(movRef, {
      branchId: params.branchId,
      inventoryItemId: params.inventoryItemId,
      productId: params.productId,
      productName: params.productName,
      ...(params.variationId ? { variationId: params.variationId } : {}),
      movementType: params.movementType,
      quantity,
      previousStock: prev,
      newStock,
      delta: newStock - prev,
      notes: params.notes,
      createdBy: writerUid,
      createdByName: params.user.displayName || params.user.email,
      ...(writerUid !== params.user.uid ? { actorUid: params.user.uid } : {}),
      createdAt: movementAt,
      ...(params.occurredAt
        ? { syncedAtServer: serverTimestamp() }
        : { createdAtServer: serverTimestamp() }),
    });
    return "applied";
  });
}

/** Deduct stock for each order item after a successful checkout. */
export async function deductStockForOrder(params: {
  branchId: string;
  items: OrderItem[];
  user: AppUser;
  /**
   * When set (POS queue sync), movement docs use deterministic ids so retries
   * never double-deduct: `stockMovements/{key}__{productId}`.
   */
  idempotencyKey?: string;
  /** POS offline queue — date the movements at the sale time. */
  occurredAt?: string;
  /** When the order was made (see applyStockMovementTx). */
  saleAt?: string;
  /** POS offline queue — aborted when the sync gave up waiting: a late wake-up stops instead of committing. */
  signal?: AbortSignal;
}): Promise<void> {
  const { lines, invMap } = await stockLinesForOrder(params.branchId, params.items, params.saleAt);
  const deducted: OrderItem[] = [];
  try {
    for (const line of lines) {
      const inv = invForLine(invMap, line);
      if (!inv || line.qty <= 0) continue;
      const movementId = params.idempotencyKey
        ? stockMovementId(params.idempotencyKey, line)
        : undefined;
      const outcome = await applyStockMovementTx({
        branchId: params.branchId,
        inventoryItemId: inv.id,
        productId: line.productId,
        productName: line.productName,
        variationId: line.variationId,
        movementType: "sale",
        quantity: line.qty,
        signedDelta: -line.qty,
        notes: params.idempotencyKey
          ? `queue:${params.idempotencyKey}`
          : "",
        user: params.user,
        movementId,
        occurredAt: params.occurredAt,
        saleAt: params.saleAt,
        signal: params.signal,
      });
      if (outcome === "no-row" && (await stockRowStillComing(inv.id))) {
        throw new Error("Stock update needs the server");
      }
      deducted.push(line);
    }
  } catch (err) {
    // Undo partial deduct so checkout can safely roll back the order.
    // Queued sync path should pass idempotencyKey and NOT roll back the order;
    // undo still keeps inventory consistent for a failed attempt without key reuse.
    if (deducted.length > 0 && !params.idempotencyKey) {
      try {
        await restoreStockForOrder({
          branchId: params.branchId,
          items: deducted,
          user: params.user,
          notes: "Rollback failed checkout deduct",
        });
      } catch {
        // ignore nested failure
      }
    }
    throw err;
  }
}

/** Put deducted stock back after cancel or delete of a completed order. */
export async function restoreStockForOrder(params: {
  branchId: string;
  items: OrderItem[];
  user: AppUser;
  notes?: string;
  idempotencyKey?: string;
  /** POS offline queue — date the movements at the cancel / edit time. */
  occurredAt?: string;
  /** When the order was made (see applyStockMovementTx). */
  saleAt?: string;
}): Promise<void> {
  const { lines, invMap } = await stockLinesForOrder(params.branchId, params.items, params.saleAt);
  for (const line of lines) {
    const inv = invForLine(invMap, line);
    if (!inv || line.qty <= 0) continue;
    const movementId = params.idempotencyKey
      ? stockMovementId(params.idempotencyKey, line)
      : undefined;
    const outcome = await applyStockMovementTx({
      branchId: params.branchId,
      inventoryItemId: inv.id,
      productId: line.productId,
      productName: line.productName,
      variationId: line.variationId,
      movementType: "restock",
      quantity: line.qty,
      signedDelta: line.qty,
      notes: params.notes || "Order restock",
      user: params.user,
      movementId,
      occurredAt: params.occurredAt,
      saleAt: params.saleAt,
    });
    if (outcome === "no-row" && (await stockRowStillComing(inv.id))) {
      throw new Error("Stock update needs the server");
    }
  }
}

/** An order edit as stock lines: qty added (to deduct) and taken off (to restock), per item and size. */
export function amendStockLines(
  previousItems: OrderItem[],
  nextItems: OrderItem[],
): { toDeduct: OrderItem[]; toRestock: OrderItem[] } {
  // Per item and size — a 1.5 Litre swapped for a Tin Can moves both sizes.
  const qtyMap = (items: OrderItem[]) => {
    const map = new Map<string, { qty: number; line: OrderItem }>();
    for (const it of items) {
      // A changed deal is its own line: its contents differ from the menu deal's.
      const key = orderItemKey(it);
      const prev = map.get(key);
      if (prev) prev.qty += it.qty;
      else map.set(key, { qty: it.qty, line: it });
    }
    return map;
  };
  const before = qtyMap(previousItems);
  const after = qtyMap(nextItems);
  const keys = new Set([...before.keys(), ...after.keys()]);

  const toDeduct: OrderItem[] = [];
  const toRestock: OrderItem[] = [];
  for (const key of keys) {
    const oldQty = before.get(key)?.qty ?? 0;
    const newQty = after.get(key)?.qty ?? 0;
    const delta = newQty - oldQty;
    if (delta === 0) continue;
    const src = (after.get(key) ?? before.get(key))!.line;
    // Stock use as sold: more of a line takes what the edited line says, less
    // of it gives back what the earlier line took.
    const sold = (delta > 0 ? (after.get(key) ?? before.get(key)) : (before.get(key) ?? after.get(key)))!.line;
    const use = sold.stockUse;
    const line: OrderItem = {
      productId: src.productId,
      ...(src.variationId ? { variationId: src.variationId, variationLabel: src.variationLabel } : {}),
      productName: src.productName || src.productId,
      qty: Math.abs(delta),
      unitPrice: 0,
      lineTotal: 0,
      ...(src.parts?.length ? { parts: src.parts } : {}),
      ...(src.changed !== undefined ? { changed: src.changed } : {}),
      ...(use ? { stockUse: use } : {}),
      ...(sold.partStockUse ? { partStockUse: sold.partStockUse } : {}),
    };
    if (delta > 0) toDeduct.push(line);
    else toRestock.push(line);
  }
  return { toDeduct, toRestock };
}

/**
 * After an order amend: deduct stock for qty increases, restock for qty decreases.
 * Products without an inventory row are skipped (same as checkout).
 */
export async function syncStockForOrderAmend(params: {
  branchId: string;
  previousItems: OrderItem[];
  nextItems: OrderItem[];
  user: AppUser;
  orderNumber: number;
  /** When set, sale/restock movements use deterministic ids (offline mutation retry). */
  idempotencyKey?: string;
  /** POS offline queue — when the edit was made. */
  occurredAt?: string;
  /** When the order was made (see applyStockMovementTx). */
  saleAt?: string;
}): Promise<void> {
  const { toDeduct, toRestock } = amendStockLines(params.previousItems, params.nextItems);

  if (toDeduct.length > 0) {
    await deductStockForOrder({
      branchId: params.branchId,
      items: toDeduct,
      user: params.user,
      idempotencyKey: params.idempotencyKey
        ? `${params.idempotencyKey}_d`
        : undefined,
      occurredAt: params.occurredAt,
      saleAt: params.saleAt,
    });
  }
  if (toRestock.length > 0) {
    await restoreStockForOrder({
      branchId: params.branchId,
      items: toRestock,
      user: params.user,
      notes: `Amend #${params.orderNumber}`,
      idempotencyKey: params.idempotencyKey
        ? `${params.idempotencyKey}_r`
        : undefined,
      occurredAt: params.occurredAt,
      saleAt: params.saleAt,
    });
  }
}

/* ── Refund ── */

/**
 * Issue a refund. Partial refunds accumulate, so the stored `refundAmount` is
 * always the lifetime total and can never exceed the order total.
 * Runs in a transaction because two owners could refund the same order at once.
 * When the order becomes fully refunded, stock is restored (same as cancel).
 */
export async function refundOrder(params: {
  orderId: string;
  refundAmount: number;
  refundReason: string;
  user: AppUser;
  /** POS offline queue — same id must never add money twice. */
  clientMutationId?: string;
  /** POS offline queue — when the refund was made (activity log time). */
  occurredAt?: string;
  /**
   * POS offline queue — the sale "life" (restoredCount) of the copy the refund
   * was made on: a retry finishes the full-refund give-back of THAT life, even
   * if the order was cancelled and restored elsewhere meanwhile.
   */
  restoredCount?: number;
  /** POS offline queue — aborted when the sync gave up waiting: a late wake-up stops instead of committing. */
  signal?: AbortSignal;
}): Promise<{ refundAmount: number; stockRestored: boolean; order?: Order }> {
  const { orderId, refundAmount, refundReason, user, clientMutationId } = params;
  const requested = money(refundAmount);
  if (!(requested > 0)) {
    throw new Error("Refund amount must be greater than zero");
  }

  const db = getClientDb();
  const orderRef = doc(db, "orders", orderId);

  const meta = await runTransaction(db, async (tx) => {
    params.signal?.throwIfAborted();
    const snap = await tx.get(orderRef);
    if (!snap.exists()) {
      // Queued refund on an order someone deleted meanwhile — drop, don't loop.
      if (clientMutationId) throw new OrderConflictError("deleted");
      throw new Error("Order not found");
    }
    const data = snap.data();

    if (data.status === "cancelled") {
      if (clientMutationId) throw new OrderConflictError("cancelled");
      throw new Error("Cancelled orders cannot be refunded");
    }

    const appliedIds = Array.isArray(data.appliedClientMutationIds)
      ? (data.appliedClientMutationIds as string[])
      : [];
    const alreadyApplied = Boolean(clientMutationId && appliedIds.includes(clientMutationId));
    // Payment pending: no money came in, so none can go back (anyone, owner
    // too). Lower the bill by editing items / discount, or cancel the order.
    if (!alreadyApplied && data.paymentStatus === "pending") {
      if (clientMutationId) throw new OrderConflictError("unpaid");
      throw new Error("Payment is pending — this order cannot be refunded");
    }
    if (clientMutationId && alreadyApplied) {
      // Already applied this offline mutation (the answer was lost, e.g. the
      // line dropped during the stock restore) — no second bump. Rebuild the
      // bill as it was before this refund, so the activity log can still be
      // completed below (its id is fixed: written once, never twice).
      const items = Array.isArray(data.items) ? data.items.map(asOrderItem) : [];
      const nextTotal = money(Number(data.refundAmount ?? 0));
      const entries = asOrderRefunds(Array.isArray(data.refunds) ? data.refunds : []);
      let own = -1;
      entries.forEach((r, i) => {
        if (money(r.amount) === requested && (!params.occurredAt || r.at === params.occurredAt)) own = i;
      });
      const beforeRefund = {
        ...asOrder(snap.id, data),
        refundAmount: money(Math.max(0, nextTotal - requested)),
        refunds: entries.filter((_, i) => i !== own),
      };
      return {
        nextTotal,
        branchId: String(data.branchId ?? ""),
        orderNumber: Number(data.orderNumber ?? 0),
        createdAt: String(data.createdAt ?? ""),
        // Landed earlier: the life it landed in (recorded on its entry), not
        // today's count. Older entries: the queued copy's, else the live one.
        restoredCount:
          own >= 0 && typeof entries[own]!.life === "number"
            ? entries[own]!.life!
            : (params.restoredCount ?? Number(data.restoredCount ?? 0)),
        total: Number(data.total ?? 0),
        items,
        fullyRefunded: isFullyRefunded({
          total: Number(data.total ?? 0),
          refundAmount: nextTotal,
        }),
        skippedDuplicate: true,
        requested,
        snapshot: orderLogSnapshot(beforeRefund) as ActivityOrderSnapshot | undefined,
      };
    }

    const current = {
      total: Number(data.total ?? 0),
      refundAmount: Number(data.refundAmount ?? 0),
    };
    const remaining = orderRefundableAmount(current);
    // Queued refund that no longer fits (refunded meanwhile on another device):
    // drop it like a conflict instead of failing and retrying forever.
    if (clientMutationId && requested > remaining) {
      throw new OrderConflictError("refunded");
    }
    if (remaining <= 0) {
      throw new Error("This order is already fully refunded");
    }
    if (requested > remaining) {
      throw new Error("Refund amount is more than the remaining balance");
    }

    const nextTotal = money(orderRefundedAmount(current) + requested);
    const nextApplied = clientMutationId
      ? [...appliedIds, clientMutationId].slice(-40)
      : appliedIds;
    // Queued refund keeps the real refund time instead of sync time.
    const refundedAt = params.occurredAt ?? shopNow().toISOString();
    const refunds = [
      ...(Array.isArray(data.refunds) ? asOrderRefunds(data.refunds) : []),
      // The sale "life" it lands in: a retry gives a full refund's stock back
      // under THAT life's key, whatever happens to the order meanwhile.
      { amount: requested, at: refundedAt, life: Number(data.restoredCount ?? 0) },
    ];

    tx.set(
      orderRef,
      {
        refundAmount: nextTotal,
        refundReason,
        refunds,
        ...(params.occurredAt
          ? {
              refundedAt: params.occurredAt,
              refundedAtServer: deleteField(),
              // Never back in time: a later change (e.g. a restore on another
              // day) must stay findable by the drawer (updatedAt).
              updatedAt:
                typeof data.updatedAt === "string" && data.updatedAt > params.occurredAt
                  ? data.updatedAt
                  : params.occurredAt,
              updatedAtServer: deleteField(),
            }
          : {
              refundedAt,
              refundedAtServer: serverTimestamp(),
              updatedAtServer: serverTimestamp(),
            }),
        refundedBy: user.uid,
        refundedByName: user.displayName || user.email,
        refundCount: Number(data.refundCount ?? 0) + 1,
        // Someone else signed in on the shared PC uploads it: on record.
        ...uploadStamp(user.uid),
        ...(clientMutationId
          ? {
              lastClientMutationId: clientMutationId,
              appliedClientMutationIds: nextApplied,
            }
          : {}),
      },
      { merge: true },
    );

    const items = Array.isArray(data.items) ? data.items.map(asOrderItem) : [];
    return {
      nextTotal,
      branchId: String(data.branchId ?? ""),
      orderNumber: Number(data.orderNumber ?? 0),
      createdAt: String(data.createdAt ?? ""),
      restoredCount: Number(data.restoredCount ?? 0),
      total: current.total,
      items,
      fullyRefunded: isFullyRefunded({
        total: current.total,
        refundAmount: nextTotal,
      }),
      skippedDuplicate: false,
      requested,
      snapshot: orderLogSnapshot(asOrder(snap.id, data)) as ActivityOrderSnapshot | undefined,
    };
  });

  let stockRestored = false;
  params.signal?.throwIfAborted();
  if (meta.fullyRefunded && meta.items.length > 0 && meta.branchId) {
    await restoreStockForOrder({
      branchId: meta.branchId,
      items: meta.items,
      user,
      notes: `Refund #${meta.orderNumber}`,
      idempotencyKey: restockKey(orderId, meta.restoredCount),
      occurredAt: params.occurredAt,
      saleAt: meta.createdAt || undefined,
    });
    stockRestored = true;
  }

  // Also on a queued retry whose refund already landed: the log id is fixed,
  // so a log that was written is refused again (ignored) and a missing one is made.
  if (!meta.skippedDuplicate || clientMutationId) {
    try {
      const staffName = user.displayName || user.email;
      const itemsLine = describeOrderItemsList(meta.items);
      await writeActivityLog({
        branchId: meta.branchId,
        entityType: "order",
        entityId: orderId,
        action: "update",
        summary: `Refunded order #${meta.orderNumber} · ${formatPkr(meta.requested)} (total refunded ${formatPkr(meta.nextTotal)}) · by ${staffName}`,
        ...(meta.snapshot
          ? {
              change: {
                kind: "order" as const,
                before: meta.snapshot,
                refund: {
                  amount: meta.requested,
                  ...(refundReason.trim() ? { reason: refundReason.trim() } : {}),
                  totalRefunded: meta.nextTotal,
                },
              },
            }
          : {}),
        detail: [
          refundReason.trim(),
          itemsLine ? `Items: ${itemsLine}` : "",
          stockRestored
            ? "Stock restored"
            : "Partial — stock unchanged until fully refunded",
        ]
          .filter(Boolean)
          .join(" · "),
        user,
        ...queuedLogFields(clientMutationId, params.occurredAt),
      });
    } catch {
      // ignore
    }
  }

  const fresh = await readDocAfterWrite(orderRef, asOrder);

  return {
    refundAmount: meta.nextTotal,
    stockRestored,
    order: fresh ?? undefined,
  };
}

const PAYMENT_LOG_LABEL: Record<PaymentMethod, string> = {
  cash: "Cash",
  card: "Card",
  digital: "Online",
};

/**
 * Change an order's payment status: mark a payment-pending order paid (with
 * the method actually used), or — owner only — set it back to pending.
 *
 * A transaction modelled on refundOrder. It writes ONLY the payment fields
 * (+ mutation ids and the uploader stamp): never updatedAt / updatedBy — a
 * payment is not an edit, so it must not show "Edited", print "REPRINT" or
 * move the order in the drawer's cancel window.
 *
 * Conflicts (OrderConflictError): "deleted" (no doc), "cancelled", "paid"
 * (already in the target state, e.g. marked paid on another device),
 * "refunded" (back to pending on an order with a refund).
 * A retry of a mutation that already landed skips the write but still writes
 * the activity log (fixed id → once).
 */
export async function setOrderPayment(params: {
  orderId: string;
  to: "paid" | "pending";
  /** The method the customer actually paid with (required when to = "paid"). */
  method?: PaymentMethod;
  user: AppUser;
  /** POS offline queue — idempotency (appliedClientMutationIds) + fixed log id. */
  clientMutationId?: string;
  /** Shop time (shopNow ISO) of the tap — stored as paidAt, never the sync time. */
  occurredAt?: string;
  /** POS offline queue — aborted when the sync gave up waiting: a late wake-up stops instead of committing. */
  signal?: AbortSignal;
}): Promise<{ order?: Order; skippedDuplicate: boolean }> {
  const { orderId, to, user, clientMutationId } = params;
  if (to === "paid" && !params.method) {
    throw new Error("Choose how the order was paid");
  }
  const db = getClientDb();
  const orderRef = doc(db, "orders", orderId);
  const paidAt = params.occurredAt ?? shopNow().toISOString();
  const actorName = user.displayName || user.email;

  const meta = await runTransaction(db, async (tx) => {
    params.signal?.throwIfAborted();
    const snap = await tx.get(orderRef);
    if (!snap.exists()) throw new OrderConflictError("deleted");
    const data = snap.data();
    const live = asOrder(snap.id, data);
    if (live.status === "cancelled") throw new OrderConflictError("cancelled");

    const appliedIds = Array.isArray(data.appliedClientMutationIds)
      ? (data.appliedClientMutationIds as string[])
      : [];
    const amount = money(Math.max(0, live.total - orderRefundedAmount(live)));
    const base = {
      branchId: live.branchId,
      orderNumber: live.orderNumber,
      amount,
    };

    if (clientMutationId && appliedIds.includes(clientMutationId)) {
      // Landed already (answer lost): no second write. Rebuild before/after
      // so the log (fixed id) can still be completed once.
      const after = live;
      const before: Order =
        to === "paid"
          ? { ...live, paymentStatus: "pending", paidAt: undefined, paidBy: undefined, paidByName: undefined }
          : { ...live, paymentStatus: undefined };
      return {
        ...base,
        method: to === "paid" ? (params.method ?? live.paymentMethod) : live.paymentMethod,
        skippedDuplicate: true,
        before: orderLogSnapshot(before),
        after: orderLogSnapshot(after),
      };
    }

    const livePending = live.paymentStatus === "pending";
    if ((to === "paid" && !livePending) || (to === "pending" && livePending)) {
      throw new OrderConflictError("paid");
    }
    // A payment-pending order never has refunds: the drawer counts its whole
    // total when it is paid (the rules refuse it too).
    if (to === "pending" && orderRefundedAmount(live) > 0) {
      throw new OrderConflictError("refunded");
    }

    const method: PaymentMethod = to === "paid" ? params.method! : live.paymentMethod;
    const nextApplied = clientMutationId
      ? [...appliedIds, clientMutationId].slice(-40)
      : appliedIds;
    const mutationFields = clientMutationId
      ? { lastClientMutationId: clientMutationId, appliedClientMutationIds: nextApplied }
      : {};

    if (to === "paid") {
      tx.set(
        orderRef,
        {
          paymentStatus: deleteField(),
          paymentMethod: method,
          paidAt,
          // Server stamp only when written online at the tap; a queued
          // payment keeps the shop time it was really taken.
          paidAtServer: params.occurredAt ? deleteField() : serverTimestamp(),
          paidBy: user.uid,
          paidByName: actorName,
          ...uploadStamp(user.uid),
          ...mutationFields,
        },
        { merge: true },
      );
    } else {
      tx.set(
        orderRef,
        {
          paymentStatus: "pending",
          paidAt: deleteField(),
          paidAtServer: deleteField(),
          paidBy: deleteField(),
          paidByName: deleteField(),
          ...uploadStamp(user.uid),
          ...mutationFields,
        },
        { merge: true },
      );
    }

    const after: Order =
      to === "paid"
        ? { ...live, paymentStatus: undefined, paymentMethod: method, paidAt, paidBy: user.uid, paidByName: actorName }
        : { ...live, paymentStatus: "pending", paidAt: undefined, paidBy: undefined, paidByName: undefined };
    return {
      ...base,
      method,
      skippedDuplicate: false,
      before: orderLogSnapshot(live),
      after: orderLogSnapshot(after),
    };
  });

  // Also on a retry whose write already landed: the log id is fixed, so a
  // written log is refused again (ignored) and a missing one is made.
  if (!meta.skippedDuplicate || clientMutationId) {
    try {
      const head =
        to === "paid"
          ? `Payment received for order #${meta.orderNumber}`
          : `Payment set back to pending for order #${meta.orderNumber}`;
      await writeActivityLog({
        branchId: meta.branchId,
        entityType: "order",
        entityId: orderId,
        action: "update",
        summary: `${head} · ${formatPkr(meta.amount)} · ${PAYMENT_LOG_LABEL[meta.method]} · by ${actorName}`,
        detail: `Payment status: ${to === "paid" ? "pending → paid" : "paid → pending"}`,
        change: {
          kind: "order",
          before: meta.before,
          after: meta.after,
          payment: { to, method: meta.method, amount: meta.amount },
        },
        user,
        ...queuedLogFields(clientMutationId, params.occurredAt),
      });
    } catch {
      // ignore audit failure
    }
  }

  const fresh = await readDocAfterWrite(orderRef, asOrder);
  return { order: fresh ?? undefined, skippedDuplicate: meta.skippedDuplicate };
}

/* ── Cash Drawer ── */

export async function openCashDrawer(params: {
  branchId: string;
  openingBalance: number;
  user: AppUser;
}): Promise<{ session: CashDrawerSession; alreadyOpen: boolean }> {
  const db = getClientDb();
  const hours = businessDayHoursFromSettings(await fetchSettings());
  const date = businessDateKey(shopNow(), hours);
  // One open drawer per branch: another device may have opened it a moment ago
  // (two open drawers would each count the day's cash sales).
  const open = await getDocs(
    query(
      collection(db, "cashDrawers"),
      where("branchId", "==", params.branchId),
      where("status", "==", "open"),
    ),
  );
  const alreadyOpen = open.docs
    .map((d) => asCashDrawer(d.id, d.data()))
    .find((s) => s.date === date);
  if (alreadyOpen) return { session: alreadyOpen, alreadyOpen: true };

  const ref = doc(collection(db, "cashDrawers"));
  const openedAt = new Date().toISOString();
  const data = {
    branchId: params.branchId,
    date,
    openingBalance: money(params.openingBalance),
    closingCount: null,
    expectedCash: null,
    difference: null,
    status: "open",
    openedBy: params.user.uid,
    openedByName: params.user.displayName || params.user.email,
    openedAt,
    createdAtServer: serverTimestamp(),
  };
  await setOnce(ref, data);

  const fresh = await readDocAfterWrite(ref, asCashDrawer);
  return { session: fresh ?? asCashDrawer(ref.id, data), alreadyOpen: false };
}

/**
 * One business day's orders + that day's expenses, read from the SERVER.
 * Throws when only the local cache answered — a drawer auto-close writes money
 * totals permanently and must never use stale (cached) data.
 */
export async function fetchDayFromServer(params: {
  branchId: string;
  sinceIso: string;
  untilIso: string;
}): Promise<{ orders: Order[]; expenses: Expense[] }> {
  const db = getClientDb();
  const branch = where("branchId", "==", params.branchId);
  let ordersSnap;
  try {
    ordersSnap = await getDocs(
      query(
        collection(db, "orders"),
        branch,
        where("createdAt", ">=", params.sinceIso),
        where("createdAt", "<=", params.untilIso),
      ),
    );
  } catch (err) {
    // Date index not deployed yet → whole branch, filtered by the caller.
    if (!isMissingIndex(err)) throw err;
    ordersSnap = await getDocs(query(collection(db, "orders"), branch));
  }
  // Only the calendar days this window touches (+ undated rows) — the caller
  // matches each expense by its (date || createdAt) day, not the whole history.
  const days = expenseDaysFilter(
    businessDateKey(new Date(params.sinceIso)),
    businessDateKey(new Date(params.untilIso)),
  );
  let expensesSnap;
  try {
    expensesSnap = await getDocs(
      query(collection(db, "expenses"), branch, ...(days ? [days] : [])),
    );
  } catch (err) {
    // Index merge refused → whole branch, filtered by the caller (old behaviour).
    if (!days || !isMissingIndex(err)) throw err;
    expensesSnap = await getDocs(query(collection(db, "expenses"), branch));
  }
  if (ordersSnap.metadata.fromCache || expensesSnap.metadata.fromCache) {
    throw new Error("Server data needed");
  }
  return {
    orders: ordersSnap.docs.map((d) => asOrder(d.id, d.data())),
    expenses: expensesSnap.docs.map((d) => asExpense(d.id, d.data())),
  };
}

export async function closeCashDrawer(params: {
  sessionId: string;
  closingCount: number;
  expectedCash: number;
  user: AppUser;
  /** System close at business-day end — nobody counted: no count, no difference. */
  auto?: boolean;
}): Promise<void> {
  const expectedCash = money(params.expectedCash);
  const closingCount = params.auto ? null : money(params.closingCount);
  const difference = closingCount == null ? null : money(closingCount - expectedCash);
  const ref = doc(getClientDb(), "cashDrawers", params.sessionId);
  // Auto close never overwrites a drawer already closed (e.g. by hand on another device).
  if (params.auto) {
    const current = await getDocFromServer(ref);
    if (current.data()?.status !== "open") return;
  }
  await setDoc(
    ref,
    {
      closingCount,
      expectedCash,
      difference,
      status: "closed",
      closedBy: params.auto ? "system" : params.user.uid,
      closedByName: params.auto
        ? "Auto close"
        : params.user.displayName || params.user.email,
      closedAt: new Date().toISOString(),
      updatedAtServer: serverTimestamp(),
      ...(params.auto ? { autoClosed: true } : { autoClosed: false }),
    },
    { merge: true },
  );
}

// No upper bound: refundedAt is only the LATEST refund, so an order refunded
// in a window and again later must still come back — callers match each
// refund (order.refunds) to their window.
function refundedSince(branchId: string, sinceIso: string) {
  return query(
    collection(getClientDb(), "orders"),
    where("branchId", "==", branchId),
    where("refundedAt", ">=", sinceIso),
  );
}

/** Changed since (a cancel stamps updatedAt with its time — the cash goes back then). */
function changedSince(branchId: string, sinceIso: string) {
  return query(
    collection(getClientDb(), "orders"),
    where("branchId", "==", branchId),
    where("updatedAt", ">=", sinceIso),
  );
}

/**
 * Paid since (a credit sale marked paid — the cash comes in at paidAt, any
 * day it was sold). No upper bound: paidAt is the payment's own time, so an
 * order paid in this drawer is found even when it was sold days earlier.
 * Needs the (branchId, paidAt) index.
 */
function paidSince(branchId: string, sinceIso: string) {
  return query(
    collection(getClientDb(), "orders"),
    where("branchId", "==", branchId),
    where("paidAt", ">=", sinceIso),
  );
}

/** Paid in [sinceIso, untilIso] — "old bills collected" on a report day / range. */
function paidBetween(branchId: string, sinceIso: string, untilIso: string) {
  return query(
    collection(getClientDb(), "orders"),
    where("branchId", "==", branchId),
    where("paidAt", ">=", sinceIso),
    where("paidAt", "<=", untilIso),
  );
}

/** A paid query's orders — never one set back to pending (paidAt is deleted then, but be safe). */
function paidOrdersOf(docs: { id: string; data: () => DocumentData }[]): Order[] {
  return docs.map((d) => asOrder(d.id, d.data())).filter((o) => o.paymentStatus !== "pending" && !!o.paidAt);
}

/**
 * Orders that may have moved drawer cash since sinceIso, whatever day they
 * were sold: refunded, or changed (cancelled) since then — the cash leaves
 * the drawer when that happens — and paid since then (a credit sale paid
 * later: the cash comes in at paidAt). Until an index ((branchId, refundedAt)
 * / (branchId, updatedAt)) is deployed those parts are empty, as before.
 * The paid part needs (branchId, paidAt); when it fails, its part is empty
 * and `onPaidError` is called (the screen should warn: the expected cash may
 * miss old bills collected).
 */
export function onCashBackOrdersSnapshot(
  branchId: string,
  sinceIso: string,
  callback: (orders: Order[]) => void,
  onPaidError?: (err: Error) => void,
): Unsubscribe {
  const parts: (Order[] | undefined)[] = [undefined, undefined, undefined];
  const emit = () => {
    if (parts.some((p) => !p)) return;
    const byId = new Map<string, Order>();
    for (const p of parts) for (const o of p!) byId.set(o.id, o);
    callback([...byId.values()]);
  };
  const queries = [
    refundedSince(branchId, sinceIso),
    changedSince(branchId, sinceIso),
    paidSince(branchId, sinceIso),
  ];
  const unsubs = queries.map((q, i) =>
    onSnapshot(
      q,
      (snap) => {
        parts[i] = i === 2 ? paidOrdersOf(snap.docs) : snap.docs.map((d) => asOrder(d.id, d.data()));
        emit();
      },
      (err) => {
        parts[i] = [];
        emit();
        if (i === 2) onPaidError?.(err);
      },
    ),
  );
  return () => unsubs.forEach((u) => u());
}

/**
 * Server-only twin of onCashBackOrdersSnapshot, for the drawer auto close.
 * The paid part (orders paid since sinceIso) has NO fallback: any failure —
 * offline, cache only, or the (branchId, paidAt) index missing — throws, so
 * the auto close never saves an expectedCash that misses collected cash.
 */
export async function fetchCashBackFromServer(params: {
  branchId: string;
  sinceIso: string;
}): Promise<Order[]> {
  const one = async (q: ReturnType<typeof refundedSince>) => {
    let snap;
    try {
      snap = await getDocs(q);
    } catch (err) {
      if (isMissingIndex(err)) return [];
      throw err;
    }
    if (snap.metadata.fromCache) throw new Error("Server data needed");
    return snap.docs.map((d) => asOrder(d.id, d.data()));
  };
  const [refunded, changed, paid] = await Promise.all([
    one(refundedSince(params.branchId, params.sinceIso)),
    one(changedSince(params.branchId, params.sinceIso)),
    fetchPaidSinceFromServer(params),
  ]);
  const byId = new Map<string, Order>();
  for (const o of [...refunded, ...changed, ...paid]) byId.set(o.id, o);
  return [...byId.values()];
}

/**
 * Orders of a branch marked paid at or after sinceIso (credit sales paid
 * later), from the server only. Throws on any failure (offline, cache only,
 * missing (branchId, paidAt) index) — never an empty list by mistake.
 */
export async function fetchPaidSinceFromServer(params: {
  branchId: string;
  sinceIso: string;
}): Promise<Order[]> {
  const snap = await getDocsFromServer(paidSince(params.branchId, params.sinceIso));
  return paidOrdersOf(snap.docs);
}

/**
 * Orders of a branch marked paid in [sinceIso, untilIso] — the report's
 * "Old bills collected" (filter out the ones sold in the same window: those
 * already count under their paid method). On any error (offline with no
 * cache, (branchId, paidAt) index missing) it calls back with [] and then
 * onError, so a screen waiting for it never hangs.
 */
export function onPaidInRangeSnapshot(
  branchId: string,
  sinceIso: string,
  untilIso: string,
  callback: (orders: Order[], fromCache: boolean) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  return onSnapshot(
    paidBetween(branchId, sinceIso, untilIso),
    (snap) => callback(paidOrdersOf(snap.docs), snap.metadata.fromCache),
    (err) => {
      callback([], false);
      onError?.(err);
    },
  );
}

/** Server-only twin of onPaidInRangeSnapshot. Throws on any failure. */
export async function fetchPaidInRangeFromServer(params: {
  branchId: string;
  sinceIso: string;
  untilIso: string;
}): Promise<Order[]> {
  const snap = await getDocsFromServer(paidBetween(params.branchId, params.sinceIso, params.untilIso));
  return paidOrdersOf(snap.docs);
}

function unpaidQuery(branchId: string, newestFirst: boolean) {
  const base = query(
    collection(getClientDb(), "orders"),
    where("branchId", "==", branchId),
    where("paymentStatus", "==", "pending"),
  );
  return newestFirst ? query(base, orderBy("createdAt", "desc")) : base;
}

function unpaidOrdersOf(docs: { id: string; data: () => DocumentData }[]): Order[] {
  return docs
    .map((d) => asOrder(d.id, d.data()))
    .filter((o) => o.paymentStatus === "pending" && o.status !== "cancelled")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Every payment-pending order of a branch, any date (newest first, cancelled
 * left out) — the customer comes back days later to pay. Uses the
 * (branchId, paymentStatus, createdAt DESC) index; until it is deployed, the
 * same two equality filters without the sort (Firestore merges single-field
 * indexes) — NEVER the branch's whole history.
 */
export function onUnpaidOrdersSnapshot(
  branchId: string,
  callback: (orders: Order[], fromCache: boolean) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  let unsub: Unsubscribe = () => {};
  const listen = (newestFirst: boolean) =>
    onSnapshot(
      unpaidQuery(branchId, newestFirst),
      (snap) => callback(unpaidOrdersOf(snap.docs), snap.metadata.fromCache),
      (err) => {
        if (newestFirst && isMissingIndex(err)) {
          unsub = listen(false);
          return;
        }
        onError?.(err);
      },
    );
  unsub = listen(true);
  return () => unsub();
}

/** Server-only twin of onUnpaidOrdersSnapshot. Throws offline / cache only. */
export async function fetchUnpaidOrdersFromServer(branchId: string): Promise<Order[]> {
  let snap;
  try {
    snap = await getDocsFromServer(unpaidQuery(branchId, true));
  } catch (err) {
    if (!isMissingIndex(err)) throw err;
    snap = await getDocsFromServer(unpaidQuery(branchId, false));
  }
  return unpaidOrdersOf(snap.docs);
}

/**
 * A branch's drawer sessions for business days fromKey..toKey (owner report)
 * — not the whole history. One day needs no extra index; a longer span uses
 * (branchId, date) and, until that index is deployed, the branch's sessions
 * (one per day) filtered here.
 */
export function onCashDrawersInRange(
  branchId: string,
  /** null = from the beginning. */
  fromKey: string | null,
  toKey: string,
  callback: (sessions: CashDrawerSession[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  const base = query(collection(getClientDb(), "cashDrawers"), where("branchId", "==", branchId));
  const ranged =
    fromKey === toKey
      ? query(base, where("date", "==", toKey))
      : fromKey
        ? query(base, where("date", ">=", fromKey), where("date", "<=", toKey))
        : query(base, where("date", "<=", toKey));
  const inRange = (s: CashDrawerSession) => (!fromKey || s.date >= fromKey) && s.date <= toKey;
  let unsub: Unsubscribe = () => {};
  const listen = (q: typeof base) =>
    onSnapshot(
      q,
      (snap) =>
        callback(
          snap.docs
            .map((d) => asCashDrawer(d.id, d.data()))
            .filter(inRange)
            .sort((a, b) => b.openedAt.localeCompare(a.openedAt)),
        ),
      (err) => {
        if (q !== base && isMissingIndex(err)) {
          unsub = listen(base);
          return;
        }
        onError?.(err);
      },
    );
  unsub = listen(ranged);
  return () => unsub();
}

export function onCashDrawersSnapshot(
  branchId: string,
  callback: (sessions: CashDrawerSession[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  const q = query(
    collection(getClientDb(), "cashDrawers"),
    where("branchId", "==", branchId),
  );
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs
        .map((d) => asCashDrawer(d.id, d.data()))
        .sort((a, b) => b.openedAt.localeCompare(a.openedAt));
      callback(items);
    },
    (err) => onError?.(err),
  );
}
