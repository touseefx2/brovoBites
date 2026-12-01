"use client";

/**
 * One web order, laid out like the POS review-bill dialog: the same print
 * copies / Payment status controls in the header, the live receipt preview in
 * the middle. A "new" order is Confirmed (a real sale through the normal POS
 * queue) or Cancelled here; a handled one opens read-only (Ready / On the
 * way, Picked up / Delivered, Finish, and Cancel order = the sale's own cancel).
 *
 * "Edit order" (Round 4, after calling the customer): type, name, address,
 * qty / remove / line notes, add items from the active menu, the order note.
 * The edits stay in this dialog — nothing new is written to webOrders — and the
 * preview, totals, confirmedTotal and the sale all follow them. They are saved
 * on this PC when the claim is sent (pos:webEdit:<id>) so a Finish after a
 * reload makes the same sale.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  addToCart,
  computeOrderTotals,
  CUSTOM_DEAL_ID,
  dealNeedsChoice,
  DEFAULT_SETTINGS,
  formatOrderDateTime,
  formatPhone,
  formatPkr,
  googleMapsUrl,
  isWebOrderMissed,
  partText,
  picksFromParts,
  swapPicksInParts,
  toOrderItems,
  WEB_ORDER_LIMITS,
  WEB_ORDER_STAFF_CANCEL_REASONS,
  webOrderClientId,
  webOrderReadyAt,
  type AppUser,
  type CartLine,
  type Customer,
  type DealPick,
  type Product,
  type ShopSettings,
  type WebOrder,
  type WebOrderCancelReason,
  type WebOrderFulfilment,
  type WebOrderType,
} from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import type { MessageKey } from "@/i18n/dictionaries";
import { ReceiptPreview } from "@/components/ReceiptPreview";
import { autoPicks, DealChoiceSheet, missingChoices } from "@/components/DealChoiceSheet";
import { useStockLookup } from "@/lib/use-stock-lookup";
import { resolveProductImage } from "@/lib/menu-images";
import { cdnImageLoader, isServedByImageKit } from "@/lib/image-cdn";
import { ReadyInPicker } from "@/components/web-orders/ReadyInPicker";
import { readyClock } from "@/lib/web-orders/ready-time";
import { buildReceiptHtml, printReceipt, receiptLabels, type ReceiptCopy, type ReceiptOptions } from "@/lib/print-receipt";
import { reviewUrlOf } from "@/lib/review-request";
import { mapFirebaseError } from "@/lib/errors";
import { orderItemsTotal } from "@/lib/firestore";
import { enqueueCheckout, kickSync, peekLocalNextOrderNumber } from "@/lib/pos-queue";
import { assertPcClockUsable, PcClockWrongError, shopNowIso } from "@/lib/shop-clock";
import { fetchCustomerByPhone } from "@/lib/customers";
import {
  cancelWebOrder,
  claimWebOrder,
  forgetWebClaim,
  forgetWebEdit,
  getPosDeviceId,
  markWebOrderFulfilled,
  readWebEdit,
  rememberWebClaim,
  rememberWebEdit,
  type StaffCancelReason,
  type WebOrderEdit,
} from "@/lib/web-orders/pos";
import { notifyWebOrderCustomer } from "@/lib/web-orders/notify-client";

export const WO_REASON_KEY: Record<WebOrderCancelReason, MessageKey> = {
  busy: "woReasonBusy",
  unavailable: "woReasonUnavailable",
  fake: "woReasonFake",
  other: "woReasonOther",
  customer: "woPosReasonCustomer",
};

/** The order's state chip / label: Confirmed · Ready · On the way · Done (picked up / delivered). */
export function woStateKey(o: Pick<WebOrder, "status" | "orderType" | "fulfilment" | "cancelReason">): MessageKey {
  if (o.status === "cancelled") return o.cancelReason === "customer" ? "woPosByCustomer" : "woStatusCancelled";
  const f = o.fulfilment;
  if (f === "done") return o.orderType === "delivery" ? "woPosStatusDelivered" : "woPosStatusPickedUp";
  if (f === "out") return "woStatusOut";
  if (f === "ready") return "woStatusReady";
  return "woStatusConfirmed";
}

/** Ready / On the way, then Picked up / Delivered (straight from Confirmed too). */
export function woNextSteps(o: Pick<WebOrder, "status" | "orderType" | "fulfilment">): WebOrderFulfilment[] {
  if (o.status !== "confirmed" || o.fulfilment === "done") return [];
  const first: WebOrderFulfilment = o.orderType === "delivery" ? "out" : "ready";
  return o.fulfilment ? ["done"] : [first, "done"];
}

/** Button label for a fulfil step. */
export function woStepKey(step: WebOrderFulfilment, isDelivery: boolean): MessageKey {
  if (step === "done") return isDelivery ? "woPosBtnDelivered" : "woPosBtnPickedUp";
  return step === "out" ? "woBtnOut" : "woBtnReady";
}

/** "3:45 PM" in shop time. */
export function woTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  return d
    .toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Karachi" })
    .toUpperCase();
}

/** The web order's lines as the sale gets them: the customer's note rides on the first line (kitchen slip). */
export function webSaleLines(o: { lines: CartLine[]; note?: string }): CartLine[] {
  const note = (o.note || "").trim();
  if (!note || o.lines.length === 0) return o.lines;
  const [first, ...rest] = o.lines;
  const webNote = `Web note: ${note}`;
  return [{ ...first!, note: first!.note ? `${first!.note}; ${webNote}` : webNote }, ...rest];
}

/** Saved customer behind the order's phone (also through a merged number). */
export function findCustomer(customers: Customer[], phone: string): Customer | null {
  if (!phone) return null;
  return customers.find((c) => c.id === phone || c.altPhones?.includes(phone)) ?? null;
}

/** What the customer sent, in the shape "Edit order" changes. */
function sentAsEdit(o: WebOrder): WebOrderEdit {
  return {
    orderType: o.orderType,
    customerName: o.customerName,
    deliveryAddress: o.deliveryAddress ?? "",
    note: o.note ?? "",
    lines: o.lines,
  };
}

/** Same order for the sale (whitespace aside)? Then it is not "edited". */
function editKey(e: WebOrderEdit): string {
  return JSON.stringify([
    e.orderType,
    e.customerName.trim(),
    e.orderType === "delivery" ? e.deliveryAddress.trim() : "",
    e.note.trim(),
    e.lines.map((l) => [l.key, l.qty, l.unitPrice, (l.note ?? "").trim()]),
  ]);
}

/**
 * A deal line with other picks (drink), keyed like addToCart (same deal + same
 * picks = one line): merged into an identical plain line if there is one, else
 * rebuilt in place — qty, price and line note kept.
 */
function withLinePicks(lines: CartLine[], lineKey: string, product: Product, picks: readonly DealPick[]): CartLine[] {
  const target = lines.find((l) => l.key === lineKey);
  if (!target || target.changed) return lines;
  const fresh = addToCart([], product, target.qty, target.variationId, picks)[0];
  if (!fresh) return lines;
  // Only the picks change: the rest of a plain line stays as it was added / sold.
  const built: CartLine =
    !target.changed && target.parts?.length ? { ...fresh, parts: swapPicksInParts(product, target.parts, picks) } : fresh;
  if (built.key === target.key) return lines;
  const twin = lines.find((l) => l !== target && l.key === built.key && !l.changed);
  if (twin) {
    const note =
      twin.note && target.note && twin.note !== target.note ? `${twin.note}; ${target.note}` : twin.note || target.note;
    return lines
      .filter((l) => l !== target)
      .map((l) => (l === twin ? { ...l, qty: Math.min(EDIT_MAX_QTY, l.qty + target.qty), ...(note ? { note } : {}) } : l));
  }
  const next: CartLine = { ...built, unitPrice: target.unitPrice, ...(target.note ? { note: target.note } : {}) };
  return lines.map((l) => (l === target ? next : l));
}

/** Small photo for a picker row: ImageKit resizes it; anything else loads unchanged (never Vercel's optimizer). */
function pickerThumb(src: string): string {
  return isServedByImageKit(src) ? cdnImageLoader({ src, width: 128, quality: 75 }) : src;
}

/** DealChoiceSheet with the branch's live stock (listener only while open). */
function WebDealChoice({
  branchId,
  ...props
}: { branchId: string } & Omit<Parameters<typeof DealChoiceSheet>[0], "stock">) {
  const stock = useStockLookup(branchId);
  return <DealChoiceSheet {...props} stock={stock} />;
}

/** Highest qty one line takes in Edit order (the counter's own sanity cap). */
/** As much as the website lets a customer order of one item. */
const EDIT_MAX_QTY = WEB_ORDER_LIMITS.maxQty;
/** Search results shown at once. */
const EDIT_MAX_RESULTS = 12;

/** The POS menu's own search: name, a size label, or what is inside a deal. */
function matchesMenu(p: Product, q: string): boolean {
  if (p.name.toLowerCase().includes(q)) return true;
  if (p.variations.some((v) => v.label.toLowerCase().includes(q))) return true;
  return p.dealItems.some((d) => d.label.toLowerCase().includes(q));
}

export function WebOrderConfirmDialog({
  order,
  profile,
  posBranchId,
  posBranchName,
  settings,
  products,
  customers,
  counterReady,
  notReadyReason,
  printCopies,
  onPrintCopiesChange,
  needsFinish = false,
  saleCancelled = false,
  onOpenSale,
  onClose,
}: {
  order: WebOrder;
  profile: AppUser;
  posBranchId: string;
  posBranchName?: string;
  settings: ShopSettings | null;
  /** The POS's ACTIVE menu items. */
  products: Product[];
  customers: Customer[];
  counterReady: boolean;
  notReadyReason?: string | null;
  printCopies: Set<ReceiptCopy>;
  onPrintCopiesChange: (next: Set<ReceiptCopy>) => void;
  /** Confirmed on this PC but the sale never got saved: offer Finish. */
  needsFinish?: boolean;
  /** Its sale (orders/web_<id>) is cancelled, as far as this PC knows. */
  saleCancelled?: boolean;
  /** Open the confirmed order's sale (OrderDetailSheet) — its Cancel, with the usual permissions. */
  onOpenSale?: (order: WebOrder) => void;
  onClose: () => void;
}) {
  const { t, dir } = useLocale();
  const isNew = order.status === "new";
  /** What the customer sent; "Edit order" works on a copy (edit), never on the web order. */
  const sent = useMemo(() => sentAsEdit(order), [order]);
  // A Finish after a reload (or a retry after a lost reply) makes the sale from the saved edits.
  const [edit, setEdit] = useState<WebOrderEdit | null>(() =>
    order.status === "new" || (order.status === "confirmed" && needsFinish) ? readWebEdit(order.id) : null,
  );
  const [editing, setEditing] = useState(false);
  const cur = edit ?? sent;
  const edited = edit !== null && editKey(edit) !== editKey(sent);
  const isDelivery = cur.orderType === "delivery";
  // Finish: the claim is already on the server — its charge / ready time stay as recorded.
  const [claimed, setClaimed] = useState(order.status === "confirmed" && needsFinish);
  // Once a claim was sent it may be on the server (a lost reply): the charge / ready time are locked.
  const [claimSent, setClaimSent] = useState(false);
  const editable = isNew && !claimed && !claimSent;
  const canRun = isNew || claimed;

  const [showPayStatus, setShowPayStatus] = useState(true);
  const [paymentPending, setPaymentPending] = useState(true);
  const [readyIn, setReadyIn] = useState<number | null>(order.readyInMin ?? null);
  const [riderPays, setRiderPays] = useState(order.deliveryPay === "rider");
  /** The delivery charge to start from for a type: free stays free only for the address the customer sent. */
  const defaultDlv = (type: WebOrderType) => {
    if (type !== "delivery") return "0";
    if (order.orderType === "delivery" && order.freeDelivery) return "0";
    return String(settings?.deliveryCharges ?? 0);
  };
  const [dlvText, setDlvText] = useState(() =>
    order.confirmedDeliveryCharges != null ? String(order.confirmedDeliveryCharges) : defaultDlv(cur.orderType),
  );
  const [menuQuery, setMenuQuery] = useState("");
  /** A sized product tapped in the search: its sizes show under it. */
  const [sizeFor, setSizeFor] = useState<Product | null>(null);
  /** "Which drink?" for a deal being added (no lineKey) or a line already on the order. */
  const [dealChoice, setDealChoice] = useState<{ productId: string; lineKey?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  /** A last word ("The customer cancelled this order") shown before the dialog closes itself. */
  const [closingMsg, setClosingMsg] = useState<string | null>(null);
  const [openedAsNew] = useState(isNew);
  const [previewNumber, setPreviewNumber] = useState<number | null>(null);
  const [previewAt] = useState(() => shopNowIso());
  const lockRef = useRef(false);

  // Next local number for the preview, like review bill (allocated for real at Confirm).
  useEffect(() => {
    if (!canRun) return;
    let alive = true;
    void peekLocalNextOrderNumber()
      .then((n) => alive && setPreviewNumber(n))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [canRun]);

  // The customer cancelled on the website while this was open: say so, then close.
  const customerCancelled = order.status === "cancelled" && order.cancelReason === "customer";
  useEffect(() => {
    if (openedAsNew && customerCancelled && !claimed) setClosingMsg(t("woPosCustomerCancelled"));
  }, [openedAsNew, customerCancelled, claimed, t]);

  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    if (!closingMsg) return;
    const id = window.setTimeout(() => {
      if (!lockRef.current) onCloseRef.current();
    }, 2500);
    return () => window.clearTimeout(id);
  }, [closingMsg]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || lockRef.current) return;
      // The choice sheet closes itself.
      if (dealChoice) return;
      if (cancelOpen) setCancelOpen(false);
      else if (sizeFor) setSizeFor(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cancelOpen, sizeFor, dealChoice, onClose]);

  // The live list may not have loaded (POS just opened, or its listener failed): read the customer directly.
  const listed = findCustomer(customers, order.customerPhone);
  const [fetched, setFetched] = useState<Customer | null>(null);
  const fetchedRef = useRef(false);
  useEffect(() => {
    if (listed || !canRun || fetchedRef.current) return;
    fetchedRef.current = true;
    void fetchCustomerByPhone(order.customerPhone)
      .then((c) => setFetched(c))
      .catch(() => {
        fetchedRef.current = false; // try again at Confirm
      });
  }, [listed, canRun, order.customerPhone]);
  const known = listed ?? fetched;
  /** The name the customer gave on this order (or the counter's fix after the call). */
  const webName = cur.customerName.trim() || order.customerName.trim();
  /**
   * Owner rule (customers are keyed by phone): the sale carries the name given on THIS order, so the
   * customer's latest order sets their main name in the customer list. The name saved before rides
   * along as altCustomerName and stays in the list's "Other names". This order's name
   * also replaces a name the owner set by hand (that one stays in the history too — see
   * lib/server/customers.ts statsDoc). Delivery address: the latest order's comes first there too.
   */
  const nameFor = (c: Customer | null) => {
    const name = webName || c?.name.trim() || "";
    const saved = c?.name.trim() || "";
    return { name, alt: saved && name && saved.toLowerCase() !== name.toLowerCase() ? saved : "" };
  };
  const savedName = known?.name.trim() || "";
  const nameDiffers = Boolean(savedName) && savedName.toLowerCase() !== webName.toLowerCase();
  const saleName = nameFor(known).name;

  const activeIds = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const goneLines = cur.lines.filter((l) => {
    const p = activeIds.get(l.productId);
    if (!p) return true;
    return Boolean(l.variationId) && !p.variations.some((v) => v.id === l.variationId);
  });
  const itemGone = editable && goneLines.length > 0;

  // Edit order: blocks Confirm until fixed (the sale needs items, a delivery needs an address).
  const editProblem: MessageKey | null = !canRun
    ? null
    : cur.lines.length === 0
      ? "woEdNoItems"
      : isDelivery && !cur.deliveryAddress.trim()
        ? "woEdNeedAddress"
        : null;

  /* ── Edit order (local only) ── */
  const canEdit = editable && !closingMsg;
  const showEdit = editing && canEdit;
  const patch = (fn: (e: WebOrderEdit) => WebOrderEdit) => setEdit((prev) => fn(prev ?? sent));
  function setType(type: WebOrderType) {
    if (type === cur.orderType) return;
    patch((e) => ({ ...e, orderType: type }));
    setDlvText(defaultDlv(type));
    if (type !== "delivery") setRiderPays(false);
  }
  function setQty(key: string, qty: number) {
    const q = Math.min(EDIT_MAX_QTY, Math.max(1, Math.round(qty)));
    patch((e) => ({ ...e, lines: e.lines.map((l) => (l.key === key ? { ...l, qty: q } : l)) }));
  }
  function removeLine(key: string) {
    patch((e) => ({ ...e, lines: e.lines.filter((l) => l.key !== key) }));
  }
  function setLineNote(key: string, text: string) {
    const note = text.slice(0, WEB_ORDER_LIMITS.lineNoteMax);
    patch((e) => ({
      ...e,
      lines: e.lines.map((l) => {
        if (l.key !== key) return l;
        const { note: _old, ...rest } = l;
        void _old;
        return note ? { ...rest, note } : rest;
      }),
    }));
  }
  function addProduct(p: Product, variationId?: string, picked?: readonly DealPick[]) {
    if (p.type === "sized" && !variationId) {
      setSizeFor(p);
      return;
    }
    // A deal with a choice ("Chilled Drink"): ask which one, unless only one can be sold.
    let picks = picked;
    if (!picks && p.type === "bundle" && dealNeedsChoice(p)) {
      const auto = autoPicks(p, products);
      if (!auto) {
        setDealChoice({ productId: p.id });
        return;
      }
      picks = auto;
    }
    try {
      const next = addToCart(cur.lines, p, 1, variationId, picks);
      patch((e) => ({ ...e, lines: next }));
      setSizeFor(null);
      setError(null);
    } catch (e) {
      setError(mapFirebaseError(e));
    }
  }
  /** A plain menu deal line with a choice: what it still has to pick (empty = all picked). */
  function lineChoiceNeeded(l: CartLine): string[] | null {
    if (l.changed || l.productId === CUSTOM_DEAL_ID) return null;
    const p = activeIds.get(l.productId);
    if (!p || p.type !== "bundle" || !dealNeedsChoice(p)) return null;
    return missingChoices(p, l.parts, products).map((g) => g.label);
  }
  function applyDealChoice(picks: DealPick[]) {
    const open = dealChoice;
    setDealChoice(null);
    if (!open) return;
    const product = activeIds.get(open.productId);
    if (!product || !editable) return;
    if (!open.lineKey) {
      addProduct(product, undefined, picks);
      return;
    }
    const lineKey = open.lineKey;
    try {
      // The drink is part of the order the counter sells: kept like any other edit.
      const next = withLinePicks(cur.lines, lineKey, product, picks);
      if (next !== cur.lines) patch((e) => ({ ...e, lines: next }));
      setError(null);
    } catch (e) {
      setError(mapFirebaseError(e));
    }
  }
  /** Small "Choose Chilled Drink" / "Change" under a deal line (while the order can still change). */
  function choiceButton(l: CartLine) {
    if (!editable || closingMsg) return null;
    const needed = lineChoiceNeeded(l);
    if (!needed) return null;
    return (
      <button
        type="button"
        className={`pos-cart-choose-btn mt-1${needed.length ? "" : " is-change"}`}
        disabled={busy}
        data-testid="wo-line-choose"
        onClick={() => {
          setSizeFor(null);
          setDealChoice({ productId: l.productId, lineKey: l.key });
        }}
      >
        {needed.length ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 8v5M12 16.5v.01" /><circle cx="12" cy="12" r="9" /></svg>
        ) : null}
        {needed.length ? t("dealChooseNeeded").replace("{label}", needed.join(", ")) : t("dealChooseChange")}
      </button>
    );
  }
  // An older website (or a drink hidden since) sent a deal without its pick: the counter picks before Confirm.
  const lineNeedsChoice = editable ? cur.lines.find((l) => (lineChoiceNeeded(l)?.length ?? 0) > 0) : undefined;

  function resetEdit() {
    setEdit(null);
    setDlvText(defaultDlv(order.orderType));
    setRiderPays(false);
    setSizeFor(null);
    setMenuQuery("");
  }
  const menuMatches = useMemo(() => {
    const q = menuQuery.trim().toLowerCase();
    if (!q) return [];
    return products
      .filter((p) => p.isActive && p.id !== CUSTOM_DEAL_ID && matchesMenu(p, q))
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name))
      .slice(0, EDIT_MAX_RESULTS);
  }, [products, menuQuery]);

  const dlvCharges = isDelivery && !riderPays ? Math.max(0, Number(dlvText) || 0) : 0;
  const saleLines = useMemo(() => webSaleLines(cur), [cur]);
  const items = useMemo(() => toOrderItems(saleLines), [saleLines]);
  const totals = computeOrderTotals({
    subtotal: orderItemsTotal(items),
    taxPercent: order.taxPercent,
    taxAmount: order.taxAmount,
    deliveryCharges: dlvCharges,
  });
  const shownTotal = !canRun && order.confirmedTotal != null ? order.confirmedTotal : totals.total;
  const mapUrl = order.deliveryLocation
    ? googleMapsUrl(order.deliveryLocation.lat, order.deliveryLocation.lng)
    : null;

  const receiptBase: Omit<ReceiptOptions, "order"> = {
    shopName: settings?.shopName ?? "Brovo Bites",
    branchName: (posBranchName || order.branchName).trim() || undefined,
    softwareCompanyName: settings?.softwareCompanyName ?? DEFAULT_SETTINGS.softwareCompanyName,
    softwareCompanyPhone: settings?.softwareCompanyPhone ?? DEFAULT_SETTINGS.softwareCompanyPhone,
    labels: receiptLabels(t),
    reviewUrl: reviewUrlOf(settings),
    dir,
    paper: settings?.receiptPaper,
    paperWidthMm: settings?.receiptPrintWidthMm,
    showPaymentStatus: showPayStatus,
    copies: [...printCopies] as ReceiptCopy[],
  };

  // The sale Confirm will make — same fields enqueueCheckout stores.
  const draft = {
    orderNumber: canRun ? previewNumber : null,
    createdAt: canRun ? previewAt : order.handledAt || order.createdAt,
    // A web pickup is ordered ahead and collected later: "pickup", not a walk-in takeaway.
    orderType: isDelivery ? ("delivery" as const) : ("pickup" as const),
    items,
    subtotal: totals.subtotal,
    ...(totals.taxAmount > 0 ? { taxAmount: totals.taxAmount, taxPercent: order.taxPercent } : {}),
    ...(totals.deliveryCharges > 0 ? { deliveryCharges: totals.deliveryCharges } : {}),
    total: totals.total,
    paymentMethod: "cash" as const,
    ...(paymentPending ? { paymentStatus: "pending" as const } : {}),
    customerName: saleName,
    customerPhone: order.customerPhone,
    ...(isDelivery ? { deliveryAddress: cur.deliveryAddress.trim() } : {}),
    createdByName: canRun ? profile.displayName || profile.email : order.handledByName || "",
  };
  const previewHtml = buildReceiptHtml({ ...receiptBase, order: draft });

  function notReadyMessage(): string | null {
    if (typeof navigator !== "undefined" && !navigator.onLine) return t("woNeedNet");
    if (!counterReady) return notReadyReason === "need_net_once" ? t("posNeedNetOnce") : t("posPreparing");
    if (posBranchId !== order.branchId) return t("woWrongBranch").replace("{name}", order.branchName || order.branchId);
    try {
      assertPcClockUsable();
    } catch {
      return t("pcClockBlocked");
    }
    return null;
  }

  async function confirm() {
    if (lockRef.current || !readyIn || itemGone || editProblem) return;
    if (lineNeedsChoice) {
      // Each deal's drink first (receipt, kitchen, stock): open the first one still to pick.
      setError(null);
      setSizeFor(null);
      setDealChoice({ productId: lineNeedsChoice.productId, lineKey: lineNeedsChoice.key });
      return;
    }
    const blocked = notReadyMessage();
    if (blocked) {
      setError(blocked);
      return;
    }
    lockRef.current = true;
    setBusy(true);
    setError(null);
    try {
      // 0. The saved customer (their old name is kept as another name), read now if the list didn't have it.
      let customer = known;
      if (!customer) {
        try {
          customer = await fetchCustomerByPhone(order.customerPhone);
          setFetched(customer);
        } catch (e) {
          setError(mapFirebaseError(e));
          return;
        }
      }
      // This order's name leads; the previously saved one is kept as the customer's other name.
      const { name: finalName, alt: altName } = nameFor(customer);

      // 1. Claim on the server first: two counters can never both make this sale.
      let finalDlv = dlvCharges;
      try {
        // The edits only live here: kept on this PC with the claim, so a Finish after a reload sells the same order.
        if (edited) rememberWebEdit(order.id, cur);
        else forgetWebEdit(order.id);
        rememberWebClaim(order.id);
        setEditing(false);
        setSizeFor(null);
        setClaimSent(true);
        const res = await claimWebOrder({
          id: order.id,
          user: profile,
          deviceId: getPosDeviceId(),
          readyInMin: readyIn,
          confirmedDeliveryCharges: dlvCharges,
          ...(isDelivery ? { deliveryPay: riderPays ? ("rider" as const) : ("bill" as const) } : {}),
          confirmedTotal: totals.total,
        });
        if (res === "customer_cancelled") {
          forgetWebClaim(order.id);
          setClosingMsg(t("woPosCustomerCancelled"));
          return;
        }
        if (res === "cancelled") {
          forgetWebClaim(order.id);
          setError(t("woWasCancelled"));
          return;
        }
        if (typeof res === "object" && "taken" in res) {
          forgetWebClaim(order.id);
          setError(t("woTakenBy").replace("{name}", res.taken || "—"));
          return;
        }
        if (typeof res === "object") {
          // Claimed earlier by this PC: the sale must match what the customer was told.
          finalDlv = isDelivery ? res.mine.confirmedDeliveryCharges : 0;
          setDlvText(String(res.mine.confirmedDeliveryCharges));
          setRiderPays(res.mine.deliveryPay === "rider");
          setReadyIn(res.mine.readyInMin);
        }
      } catch (e) {
        setError(mapFirebaseError(e));
        return;
      }
      setClaimed(true);

      // 2. The real sale, exactly like a counter sale (number, stock, customer, reports, drawer).
      // Fixed clientId: a retry / Finish returns the same queued sale.
      try {
        const sale = await enqueueCheckout({
          clientId: webOrderClientId(order.id),
          branchId: order.branchId,
          ...(posBranchName?.trim() ? { branchName: posBranchName.trim() } : {}),
          lines: saleLines,
          paymentMethod: "cash",
          ...(paymentPending ? { paymentStatus: "pending" as const } : {}),
          orderType: isDelivery ? "delivery" : "pickup",
          ...(finalName ? { customerName: finalName } : {}),
          ...(altName ? { altCustomerName: altName } : {}),
          customerPhone: order.customerPhone,
          ...(isDelivery && cur.deliveryAddress.trim() ? { deliveryAddress: cur.deliveryAddress.trim() } : {}),
          taxAmount: order.taxAmount,
          taxPercent: order.taxPercent,
          deliveryCharges: finalDlv,
          user: profile,
        });
        forgetWebClaim(order.id); // queued: the sync uploads it (also drops the saved edits)
        void kickSync();
        notifyWebOrderCustomer(order.id); // "Order confirmed · ready around …"
        if (printCopies.size > 0) printReceipt({ ...receiptBase, order: sale });
        onClose();
      } catch (e) {
        const msg = e instanceof PcClockWrongError ? t("pcClockBlocked") : mapFirebaseError(e);
        setError(t("woSaleFailed").replace("{error}", msg));
      }
    } finally {
      lockRef.current = false;
      setBusy(false);
    }
  }

  async function cancel(reason: StaffCancelReason) {
    if (lockRef.current) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      setError(t("woNeedNet"));
      return;
    }
    lockRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await cancelWebOrder(order.id, reason, profile, getPosDeviceId());
      if (res === "ok" || res === "cancelled") {
        onClose();
        return;
      }
      if (res === "customer_cancelled") {
        setCancelOpen(false);
        setClosingMsg(t("woPosCustomerCancelled"));
        return;
      }
      setCancelOpen(false);
      setError(t("woAlreadyHandled").replace("{name}", res.taken || "—"));
    } catch (e) {
      setError(mapFirebaseError(e));
    } finally {
      lockRef.current = false;
      setBusy(false);
    }
  }

  function fulfil(step: WebOrderFulfilment) {
    // Offline: Firestore's own queue sends it later — never wait for the reply.
    void markWebOrderFulfilled(order.id, step, profile).catch(() => {});
    onClose();
  }

  const missed = isWebOrderMissed(order);
  const readyAt = webOrderReadyAt(order);
  const statusLabel = saleCancelled && order.status === "confirmed" ? t("woPosSaleCancelled") : t(woStateKey(order));
  const steps = !canRun && !saleCancelled ? woNextSteps(order) : [];
  // Picked up / Delivered = finished: no Cancel (Recent orders still can, for the owner).
  const canOpenSale =
    !canRun && order.status === "confirmed" && order.fulfilment !== "done" && !saleCancelled && Boolean(onOpenSale);

  return (
    <div
      className="fixed inset-0 z-[70] flex flex-col justify-end sm:items-center sm:justify-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wo-confirm-title"
      data-testid="web-order-confirm"
    >
      <button
        type="button"
        className="absolute inset-0 bg-stone-950/65 backdrop-blur-[3px]"
        aria-label={t("close")}
        disabled={busy}
        onClick={onClose}
      />
      <div className="pos-dialog relative z-10 flex max-h-[min(96dvh,52rem)] w-full max-w-4xl flex-col overflow-hidden rounded-t-2xl shadow-[0_25px_80px_rgba(0,0,0,0.45)] sm:rounded-2xl">
        {/* Header — title + print controls (as review bill) + the customer */}
        <div
          className={`modal-dark-head shrink-0 px-4 pb-3.5 pt-4 sm:px-5 sm:pt-[1.125rem]${
            showEdit ? " max-h-[48dvh] overflow-y-auto" : ""
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 id="wo-confirm-title" className="pos-dialog-title text-xl sm:text-[1.375rem]">
                {t("woTitle")}
                <span className={`wo-type-pill ms-2 align-middle${isDelivery ? " is-delivery" : ""}`}>
                  {isDelivery ? t("woDelivery") : t("woPickup")}
                </span>
                {missed ? <span className="wo-missed-chip ms-1.5 align-middle">{t("woMissed")}</span> : null}
                {edited && canRun ? (
                  <span className="wo-edited-chip ms-1.5 align-middle" data-testid="wo-edited-chip">
                    {t("woEdEdited")}
                  </span>
                ) : null}
              </h2>
              <p className="modal-dark-muted mt-0.5 text-[11px] leading-snug sm:text-xs">
                {(isNew ? t("woSubtitle") : t("woViewSubtitle")).replace("{time}", formatOrderDateTime(order.createdAt))}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-3 pt-0.5">
              {(["customer", "branch", "kitchen"] as const).map((copy) => (
                <label key={copy} className="flex cursor-pointer items-center gap-1.5 select-none">
                  <input
                    type="checkbox"
                    checked={printCopies.has(copy)}
                    onChange={() => {
                      const next = new Set(printCopies);
                      if (next.has(copy)) next.delete(copy);
                      else next.add(copy);
                      onPrintCopiesChange(next);
                    }}
                    className="size-4 rounded accent-amber-600"
                  />
                  <span className="text-xs font-medium text-stone-300 capitalize">{copy}</span>
                </label>
              ))}
              {/* Print "Cash - PENDING" on the slip — on for web orders, so the rider knows to collect. */}
              <label
                className="flex cursor-pointer items-center gap-1.5 border-s border-white/15 ps-3 select-none"
                title={t("receiptPaymentStatusHint")}
              >
                <input
                  type="checkbox"
                  checked={showPayStatus}
                  onChange={(e) => setShowPayStatus(e.target.checked)}
                  data-testid="wo-print-payment-status"
                  className="size-4 rounded accent-amber-600"
                />
                <span className="text-xs font-medium text-stone-300">{t("receiptPaymentStatusToggle")}</span>
              </label>
            </div>
          </div>

          {/* Customer */}
          <div className="wo-cust mt-3">
            {showEdit ? (
              <div className="wo-edit-bar mb-2.5" data-testid="wo-edit-panel">
                <div className="wo-edit-seg" role="radiogroup" aria-label={t("woEdType")}>
                  {(["pickup", "delivery"] as const).map((type) => (
                    <button
                      key={type}
                      type="button"
                      role="radio"
                      aria-checked={cur.orderType === type}
                      className={`wo-edit-seg-btn${cur.orderType === type ? " is-on" : ""}`}
                      data-testid={`wo-edit-type-${type}`}
                      onClick={() => setType(type)}
                    >
                      {type === "delivery" ? t("woDelivery") : t("woPickup")}
                    </button>
                  ))}
                </div>
                <p className="wo-edit-hint">{t("woEdHint")}</p>
                <button
                  type="button"
                  className="wo-edit-reset"
                  disabled={!edited}
                  data-testid="wo-edit-reset"
                  onClick={resetEdit}
                >
                  {t("woEdReset")}
                </button>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {showEdit ? (
                <label className="wo-edit-field wo-edit-name">
                  <span className="wo-edit-label">{t("woEdName")}</span>
                  <input
                    type="text"
                    value={cur.customerName}
                    maxLength={WEB_ORDER_LIMITS.nameMax}
                    autoComplete="off"
                    onChange={(e) => patch((x) => ({ ...x, customerName: e.target.value }))}
                    className="wo-edit-input"
                    data-testid="wo-edit-name"
                  />
                </label>
              ) : (
                <p className="wo-cust-name">
                  <bdi>{saleName || "—"}</bdi>
                </p>
              )}
              <a className="wo-cust-phone" href={`tel:${order.customerPhone}`} dir="ltr">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
                {formatPhone(order.customerPhone)}
              </a>
              <span className="wo-unverified">{showEdit ? t("woEdPhoneFixed") : t("woPhoneNotVerified")}</span>
              {canEdit ? (
                <button
                  type="button"
                  className={`wo-edit-toggle${showEdit ? " is-on" : ""}`}
                  aria-pressed={showEdit}
                  data-testid="wo-edit-toggle"
                  onClick={() => {
                    setEditing((v) => !v);
                    setSizeFor(null);
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                  {showEdit ? t("woEdDone") : t("woEdEdit")}
                </button>
              ) : null}
            </div>
            {known && known.orderCount > 0 ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="pos-cust-badge">
                  {t(known.orderCount === 1 ? "woReturningOne" : "woReturning")
                    .replace("{n}", String(known.orderCount))
                    .replace("{date}", known.lastOrderAt ? formatOrderDateTime(known.lastOrderAt).split(" · ")[0]! : "—")}
                </span>
                {nameDiffers ? (
                  <span className="wo-names" data-testid="wo-saved-as">
                    {t("woSavedAs")}: <bdi>{savedName}</bdi>
                  </span>
                ) : null}
              </div>
            ) : (
              <p className="wo-new-banner mt-2" role="note">
                {t("woNewCustomer")}
              </p>
            )}
            {isDelivery && showEdit ? (
              <label className="wo-edit-field mt-2.5">
                <span className="wo-edit-label">
                  {t("woEdAddress")} <span aria-hidden>*</span>
                </span>
                <textarea
                  value={cur.deliveryAddress}
                  rows={2}
                  maxLength={WEB_ORDER_LIMITS.addressMax}
                  required
                  aria-invalid={!cur.deliveryAddress.trim()}
                  placeholder={t("woEdAddressPh")}
                  onChange={(e) => patch((x) => ({ ...x, deliveryAddress: e.target.value }))}
                  className="wo-edit-input wo-edit-textarea"
                  data-testid="wo-edit-address"
                />
              </label>
            ) : null}
            {isDelivery ? (
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                {showEdit ? null : (
                  <p className="wo-address">
                    <bdi>{cur.deliveryAddress || "—"}</bdi>
                  </p>
                )}
                {order.orderType !== "delivery" ? null : order.distanceKm != null ? (
                  <span className="wo-meta" dir="ltr">
                    {t("woDistanceKm").replace("{km}", String(order.distanceKm))}
                  </span>
                ) : (
                  <span className="wo-meta">{t("woNoLocation")}</span>
                )}
                {order.orderType === "delivery" && order.freeDelivery ? (
                  <span className="wo-free-chip">{t("woFreeDelivery")}</span>
                ) : null}
                {mapUrl ? (
                  <a className="wo-map-link" href={mapUrl} target="_blank" rel="noopener noreferrer">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>
                    {t("woOpenMap")}
                  </a>
                ) : null}
              </div>
            ) : null}
            {showEdit ? (
              <label className="wo-edit-field mt-2.5">
                <span className="wo-edit-label">{t("woEdNote")}</span>
                <input
                  type="text"
                  value={cur.note}
                  maxLength={WEB_ORDER_LIMITS.noteMax}
                  autoComplete="off"
                  placeholder={t("woEdNotePh")}
                  onChange={(e) => patch((x) => ({ ...x, note: e.target.value }))}
                  className="wo-edit-input"
                  data-testid="wo-edit-note"
                />
              </label>
            ) : cur.note.trim() ? (
              <p className="wo-note mt-2">
                <span className="font-bold">{t("woCustomerNote")}:</span> <bdi>{cur.note}</bdi>
              </p>
            ) : null}
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
          {/* Left — the items as ordered (deal parts + notes) */}
          <div
            className={`pos-rail flex shrink-0 flex-col overflow-y-auto border-b px-3 py-3 sm:px-3.5 lg:max-h-none lg:border-b-0 lg:border-e lg:py-4 ${
              showEdit ? "max-h-[46dvh] lg:w-[20rem]" : "max-h-[30dvh] lg:w-[15rem]"
            }`}
          >
            <p className="pos-rail-title mb-2.5 shrink-0 text-center">{t("woItemsTitle")}</p>
            {showEdit ? (
              <ul className="wo-items wo-edit-lines">
                {cur.lines.map((l) => {
                  const gone = goneLines.includes(l);
                  const label = `${l.productName}${l.variationLabel ? ` (${l.variationLabel})` : ""}`;
                  return (
                    <li key={l.key} className={`wo-edit-line${gone ? " is-gone" : ""}`} data-testid={`wo-edit-line-${l.key}`}>
                      <div className="wo-item-row">
                        <span className="wo-item-name flex-1">{label}</span>
                        <button
                          type="button"
                          className="wo-edit-icon is-danger"
                          aria-label={t("woEdRemove").replace("{name}", label)}
                          title={t("woEdRemove").replace("{name}", label)}
                          data-testid="wo-edit-remove"
                          onClick={() => removeLine(l.key)}
                        >
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>
                        </button>
                      </div>
                      {l.parts?.length ? <p className="wo-item-sub">{l.parts.map(partText).join(", ")}</p> : null}
                      {choiceButton(l)}
                      <div className="wo-edit-qty-row">
                        <div className="wo-edit-stepper" dir="ltr">
                          <button
                            type="button"
                            className="wo-edit-icon"
                            aria-label={t("woEdLess")}
                            disabled={l.qty <= 1}
                            data-testid="wo-edit-minus"
                            onClick={() => setQty(l.key, l.qty - 1)}
                          >
                            −
                          </button>
                          <span className="wo-edit-qty" data-testid="wo-edit-qty">
                            {l.qty}
                          </span>
                          <button
                            type="button"
                            className="wo-edit-icon"
                            aria-label={t("woEdMore")}
                            disabled={l.qty >= EDIT_MAX_QTY}
                            data-testid="wo-edit-plus"
                            onClick={() => setQty(l.key, l.qty + 1)}
                          >
                            +
                          </button>
                        </div>
                        <span className="wo-edit-price" dir="ltr">
                          {formatPkr(l.unitPrice * l.qty)}
                        </span>
                      </div>
                      <input
                        type="text"
                        value={l.note ?? ""}
                        maxLength={WEB_ORDER_LIMITS.lineNoteMax}
                        autoComplete="off"
                        placeholder={t("woEdLineNote")}
                        aria-label={`${t("woEdLineNote")} — ${label}`}
                        onChange={(e) => setLineNote(l.key, e.target.value)}
                        className="wo-edit-input wo-edit-line-note"
                        data-testid="wo-edit-note-input"
                      />
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul className="wo-items">
                {cur.lines.map((l) => {
                  const gone = editable && goneLines.includes(l);
                  return (
                    <li key={l.key} className={gone ? "is-gone" : undefined}>
                      <div className="wo-item-row">
                        <span className="wo-item-qty" dir="ltr">{l.qty}×</span>
                        <span className="wo-item-name">
                          {l.productName}
                          {l.variationLabel ? ` (${l.variationLabel})` : ""}
                        </span>
                      </div>
                      {l.parts?.length ? (
                        <p className="wo-item-sub">{l.parts.map(partText).join(", ")}</p>
                      ) : null}
                      {l.note ? <p className="wo-item-sub is-note">{l.note}</p> : null}
                      {choiceButton(l)}
                    </li>
                  );
                })}
              </ul>
            )}
            {cur.lines.length === 0 ? <p className="wo-hint text-center">{t("woEdNoItems")}</p> : null}
            {showEdit ? (
              <section className="wo-edit-add mt-3" aria-label={t("woEdAddItem")}>
                <label className="wo-edit-label" htmlFor="wo-edit-search">
                  {t("woEdAddItem")}
                </label>
                <input
                  id="wo-edit-search"
                  type="search"
                  value={menuQuery}
                  autoComplete="off"
                  placeholder={t("woEdSearch")}
                  onChange={(e) => {
                    setMenuQuery(e.target.value);
                    setSizeFor(null);
                  }}
                  className="wo-edit-input mt-1"
                  data-testid="wo-edit-search"
                />
                {menuQuery.trim() ? (
                  menuMatches.length === 0 ? (
                    <p className="wo-hint mt-1.5">{t("woEdNoMatch")}</p>
                  ) : (
                    <ul className="wo-edit-results mt-1.5">
                      {menuMatches.map((p) => {
                        const sized = p.type === "sized";
                        const from = sized && p.variations.length ? Math.min(...p.variations.map((v) => v.price)) : p.basePrice;
                        const open = sizeFor?.id === p.id;
                        return (
                          <li key={p.id}>
                            <button
                              type="button"
                              className={`wo-edit-result${open ? " is-open" : ""}`}
                              aria-expanded={sized ? open : undefined}
                              data-testid={`wo-edit-result-${p.id}`}
                              onClick={() => (open ? setSizeFor(null) : addProduct(p))}
                            >
                              <span className="min-w-0 flex-1 truncate">{p.name}</span>
                              <span className="wo-edit-price" dir="ltr">
                                {sized ? t("woEdFrom").replace("{price}", formatPkr(from)) : formatPkr(from)}
                              </span>
                              <span className="wo-edit-plus" aria-hidden>
                                +
                              </span>
                            </button>
                            {open ? (
                              <div className="wo-edit-sizes" role="group" aria-label={t("woEdPickSize").replace("{name}", p.name)}>
                                {p.variations.map((v) => (
                                  <button
                                    key={v.id}
                                    type="button"
                                    className="wo-edit-size"
                                    data-testid={`wo-edit-size-${v.id}`}
                                    onClick={() => addProduct(p, v.id)}
                                  >
                                    <span>{v.label}</span>
                                    <span dir="ltr">{formatPkr(v.price)}</span>
                                  </button>
                                ))}
                              </div>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  )
                ) : null}
              </section>
            ) : null}
            {itemGone ? <p className="wo-warn mt-2.5">{t("woEdItemGone")}</p> : null}
          </div>

          {/* Center — the exact slips that print */}
          <div className="pos-receipt-stage order-last min-h-0 min-w-0 flex-1 overflow-y-auto px-2 py-3 lg:order-none sm:px-3">
            <ReceiptPreview html={previewHtml} title={t("receiptPreview")} />
          </div>

          {/* Right — ready time, delivery charge, payment (or the status when handled) */}
          <div className="pos-rail flex shrink-0 flex-col gap-3 overflow-y-auto border-b px-3 py-3 sm:px-3.5 lg:w-[15rem] lg:border-b-0 lg:border-s lg:py-4">
            {canRun ? (
              <>
                <ReadyInPicker value={readyIn} onChange={setReadyIn} disabled={!editable} />

                {isDelivery ? (
                  <section>
                    <label htmlFor="wo-dlv" className="pos-rail-title mb-2 block text-center">
                      {t("woDeliveryCharge")}
                    </label>
                    <input
                      id="wo-dlv"
                      type="text"
                      inputMode="decimal"
                      dir="ltr"
                      value={riderPays ? "0" : dlvText}
                      disabled={!editable || riderPays}
                      onChange={(e) => setDlvText(e.target.value.replace(/[^\d.]/g, ""))}
                      className="wo-input h-11 w-full rounded-xl px-3 text-base tabular-nums outline-none sm:text-sm"
                    />
                    <label className="wo-check mt-2">
                      <input
                        type="checkbox"
                        checked={riderPays}
                        disabled={!editable}
                        onChange={(e) => setRiderPays(e.target.checked)}
                        className="size-4 shrink-0 rounded accent-amber-600"
                      />
                      <span>{t("woRiderPays")}</span>
                    </label>
                  </section>
                ) : null}

                <section>
                  <p className="pos-rail-title mb-2 text-center">{t("paymentStatusLabel")}</p>
                  <div className="pos-paystat" role="radiogroup" aria-label={t("paymentStatusLabel")}>
                    {([false, true] as const).map((pending) => (
                      <button
                        key={pending ? "pending" : "paid"}
                        type="button"
                        role="radio"
                        aria-checked={paymentPending === pending}
                        data-testid={pending ? "wo-payment-pending" : "wo-payment-paid"}
                        className={`pos-paystat-btn${pending ? " is-unpaid" : ""}${paymentPending === pending ? " is-on" : ""}`}
                        onClick={() => setPaymentPending(pending)}
                      >
                        {pending ? t("paymentUnpaid") : t("paymentPaid")}
                      </button>
                    ))}
                  </div>
                  <p className="wo-hint mt-1.5">{t("woPaymentPendingHint")}</p>
                </section>
              </>
            ) : (
              <section className="wo-status-box">
                <p className={`wo-status-label${order.status === "cancelled" || saleCancelled ? " is-cancelled" : ""}`}>
                  {statusLabel}
                </p>
                {order.handledByName && order.cancelReason !== "customer" ? (
                  <p className="wo-hint">
                    {t("woHandledBy")
                      .replace("{status}", order.status === "cancelled" ? t("woStatusCancelled") : t("woStatusConfirmed"))
                      .replace("{name}", order.handledByName)}
                    {order.handledAt ? ` · ${woTime(order.handledAt)}` : ""}
                  </p>
                ) : null}
                {order.status === "confirmed" && readyAt ? (
                  <p className="wo-hint">{t("woReadyBy").replace("{time}", readyClock(readyAt))}</p>
                ) : null}
                {order.cancelReason && order.cancelReason !== "customer" ? (
                  <p className="wo-hint">{t("woReason").replace("{reason}", t(WO_REASON_KEY[order.cancelReason]))}</p>
                ) : null}
              </section>
            )}
          </div>
        </div>

        {/* Footer — errors · total · actions */}
        <div className="pos-foot shrink-0 px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] sm:px-5 sm:py-3.5">
          {closingMsg ? (
            <p className="wo-error mb-2.5" role="alert" data-testid="wo-customer-cancelled">
              {closingMsg}
            </p>
          ) : error ? (
            <p className="wo-error mb-2.5 whitespace-pre-line" role="alert">
              {error}
            </p>
          ) : null}
          {claimed && !error && needsFinish ? <p className="wo-hint mb-2.5">{t("woFinishHint")}</p> : null}
          {editProblem && !closingMsg ? (
            <p className="wo-warn mb-2.5" role="alert" data-testid="wo-edit-problem">
              {t(editProblem)}
            </p>
          ) : lineNeedsChoice && !closingMsg ? (
            <p className="wo-warn mb-2.5" role="alert" data-testid="wo-choose-first">
              {t("woConfirmChooseFirst")}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <div className="me-auto">
              {editable && !closingMsg ? (
                <button
                  type="button"
                  className="btn btn-ghost wo-cancel-btn min-h-12"
                  disabled={busy}
                  onClick={() => setCancelOpen(true)}
                >
                  {t("woCancelOrder")}
                </button>
              ) : canOpenSale ? (
                <button
                  type="button"
                  className="btn btn-ghost wo-cancel-btn min-h-12"
                  title={t("woPosCancelSaleHint")}
                  data-testid="wo-cancel-sale"
                  onClick={() => onOpenSale?.(order)}
                >
                  {t("woCancelOrder")}
                </button>
              ) : null}
            </div>
            <div className="text-end">
              <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-stone-500">{t("total")}</p>
              <p className="pos-foot-total text-2xl leading-tight sm:text-[1.75rem]" dir="ltr">
                {formatPkr(shownTotal)}
              </p>
              {shownTotal !== order.total ? (
                <p className="wo-hint" dir="ltr">
                  {t("woWebTotal").replace("{amount}", formatPkr(order.total))}
                </p>
              ) : null}
            </div>
            <div
              className={`grid w-full gap-2 sm:flex sm:w-auto sm:gap-3 ${
                steps.length > 1 ? "grid-cols-3" : "grid-cols-[2fr_3fr]"
              }`}
            >
              <button
                type="button"
                className="btn btn-ghost min-h-12 sm:min-w-[7.5rem] sm:px-6"
                disabled={busy}
                onClick={onClose}
              >
                {t("close")}
              </button>
              {canRun ? (
                <button
                  type="button"
                  className="btn pos-cta min-h-12 text-base sm:min-w-[10rem] sm:px-8"
                  disabled={busy || !readyIn || itemGone || Boolean(editProblem) || Boolean(closingMsg)}
                  title={!readyIn ? t("woPickReadyIn") : undefined}
                  data-testid="wo-confirm"
                  onClick={() => void confirm()}
                >
                  {claimed ? t("woFinishPrint") : t("woConfirmPrint")}
                </button>
              ) : (
                steps.map((step, i) => (
                  <button
                    key={step}
                    type="button"
                    className={`btn min-h-12 text-base sm:min-w-[9rem] sm:px-6 ${
                      i === 0 ? "pos-cta" : "btn-ghost wo-step-btn"
                    }`}
                    disabled={busy}
                    data-testid={`wo-step-${step}`}
                    onClick={() => fulfil(step)}
                  >
                    {t(woStepKey(step, isDelivery))}
                  </button>
                ))
              )}
            </div>
          </div>
          {canRun && !readyIn ? <p className="wo-hint mt-2 text-end">{t("woPickReadyIn")}</p> : null}
        </div>

        {cancelOpen ? (
          <div className="wo-cancel-layer absolute inset-0 z-20 flex items-end justify-center p-3 sm:items-center">
            <div className="pos-dialog w-full max-w-sm overflow-hidden rounded-2xl" role="dialog" aria-labelledby="wo-cancel-title">
              <div className="modal-dark-head px-4 py-3.5">
                <h3 id="wo-cancel-title" className="pos-dialog-title text-lg">
                  {t("woCancelTitle")}
                </h3>
              </div>
              <div className="grid gap-2 p-4">
                {WEB_ORDER_STAFF_CANCEL_REASONS.map((r) => (
                  <button
                    key={r}
                    type="button"
                    className="btn btn-ghost wo-reason-btn min-h-12 justify-start"
                    disabled={busy}
                    onClick={() => void cancel(r)}
                  >
                    {t(WO_REASON_KEY[r])}
                  </button>
                ))}
                <button
                  type="button"
                  className="btn btn-ghost min-h-11"
                  disabled={busy}
                  onClick={() => setCancelOpen(false)}
                >
                  {t("woBack")}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {dealChoice ? (() => {
        const product = activeIds.get(dealChoice.productId);
        if (!product || product.type !== "bundle") return null;
        const line = dealChoice.lineKey ? cur.lines.find((l) => l.key === dealChoice.lineKey) : undefined;
        if (dealChoice.lineKey && !line) return null;
        return (
          <WebDealChoice
            key={dealChoice.lineKey ?? `new:${product.id}`}
            branchId={order.branchId}
            product={product}
            menu={products}
            imageOf={(productId, name) => {
              const p = activeIds.get(productId);
              return pickerThumb(resolveProductImage(p?.imageUrl, p?.name ?? name));
            }}
            {...(line ? { initialPicks: picksFromParts(product, line.parts), confirmLabel: t("dealChooseSave") } : {})}
            onConfirm={applyDealChoice}
            onClose={() => setDealChoice(null)}
          />
        );
      })() : null}
    </div>
  );
}
