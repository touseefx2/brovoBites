"use client";

/**
 * One web order, laid out like the POS review-bill dialog: the same print
 * copies / Payment status controls in the header, the live receipt preview in
 * the middle. A "new" order is Confirmed (a real sale through the normal POS
 * queue) or Cancelled here; a handled one opens read-only (Ready / On the
 * way, Picked up / Delivered, Finish, and Cancel order = the sale's own cancel).
 *
 * "Edit order" (Round 4, after calling the customer): type, name, address,
 * qty / remove / line notes, add items from the active menu, the order note —
 * and like the POS cart: customise a deal (DealEditorSheet), make a custom
 * deal, give an order discount. Nothing new is written to webOrders before the
 * claim; the preview, totals, confirmedTotal and the sale all follow the edits.
 * They are kept on this PC while editing (pos:webEdit:<id>, debounced) so a
 * closed dialog or a reload keeps them, and a Finish after a reload makes the
 * same sale. Offline-safe: local state + localStorage only.
 */
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  addToCart,
  canApplyDiscount,
  computeOrderTotals,
  CUSTOM_DEAL_ID,
  dealNeedsChoice,
  DEFAULT_SETTINGS,
  formatOrderDateTime,
  formatPhone,
  formatPkr,
  isWebOrderMissed,
  partsSignature,
  picksFromParts,
  toOrderItems,
  WEB_ORDER_LIMITS,
  WEB_ORDER_STAFF_CANCEL_REASONS,
  webOrderClientId,
  webOrderReadyAt,
  type AppUser,
  type CartLine,
  type Category,
  type Customer,
  type DealPick,
  type DiscountType,
  type Order,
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
import { autoPicks, choiceAvailable, DealChoiceSheet, missingChoices } from "@/components/DealChoiceSheet";
import { DealEditorSheet, type DealEditResult } from "@/components/DealEditorSheet";
import { applyDealEditToLines, withLinePicks } from "@/lib/cart-deal-edit";
import { useStockLookup } from "@/lib/use-stock-lookup";
import { resolveProductImage } from "@/lib/menu-images";
import { cdnImageLoader, cdnThumb, isServedByImageKit } from "@/lib/image-cdn";
import { OptIcon } from "@/components/PosOptIcon";
import { ReadyInPicker } from "@/components/web-orders/ReadyInPicker";
import { readyClock } from "@/lib/web-orders/ready-time";
import {
  buildReceiptHtml,
  printReceipt,
  receiptLabels,
  type ReceiptCopy,
  type ReceiptOptions,
  type ReceiptOrder,
} from "@/lib/print-receipt";
import { reviewUrlOf } from "@/lib/review-request";
import { mapFirebaseError } from "@/lib/errors";
import { orderItemsTotal } from "@/lib/firestore";
import { enqueueCheckout, kickSync, peekLocalNextOrderNumber } from "@/lib/pos-queue";
import { assertPcClockUsable, PcClockWrongError, shopNowIso } from "@/lib/shop-clock";
import { flushCustomerUpdates, queueCustomerUpdate } from "@/lib/customer-outbox";
import { fetchCustomerByPhone } from "@/lib/customers";
import {
  billLinesAsItems,
  cancelWebOrder,
  claimedSaleDiscount,
  claimWebOrder,
  followSentAddress,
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
import { withWebNote } from "@/lib/web-orders/web-note";
import {
  isGroupPick,
  linePickGroups,
  partsBesidePicks,
  partShort,
  withGroupPick,
  type LinePickGroup,
} from "@/lib/web-orders/line-picks";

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
  return [withWebNote(first!, `Web note: ${note}`), ...rest];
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
    sentAddress: o.deliveryAddress ?? "",
    note: o.note ?? "",
    lines: o.lines,
  };
}

/** The order discount an edit gives (null = none). */
function discountOf(e: Pick<WebOrderEdit, "discountType" | "discountValue">): { type: DiscountType; value: number } | null {
  return e.discountType && (e.discountValue ?? 0) > 0 ? { type: e.discountType, value: e.discountValue! } : null;
}

/** Same order for the sale (whitespace aside)? Then it is not "edited". Deal contents and the discount count. */
function editKey(e: WebOrderEdit): string {
  const d = discountOf(e);
  return JSON.stringify([
    e.orderType,
    e.customerName.trim(),
    e.orderType === "delivery" ? e.deliveryAddress.trim() : "",
    e.note.trim(),
    e.lines.map((l) => [
      l.key,
      l.qty,
      l.unitPrice,
      (l.note ?? "").trim(),
      l.productName,
      partsSignature(l.parts),
      l.changed === true,
    ]),
    d ? [d.type, d.value] : null,
  ]);
}

/** Without the UI-only fields (typed delivery charge / rider pays) the autosave adds. */
function editCore(e: WebOrderEdit): WebOrderEdit {
  const { deliveryText: _d, riderPays: _r, ...core } = e;
  void _d;
  void _r;
  return core;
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
/**
 * Deal parts as "A · B · C", each part its own <bdi>: a line that mixes English
 * names with Urdu ("Regular Bottle نہیں") keeps its order when it wraps.
 */
function partsList(parts: readonly (string | { text: string; dir?: "ltr" | "rtl" })[]): ReactNode {
  const shown = parts.map((p) => (typeof p === "string" ? { text: p } : p)).filter((p) => p.text.trim());
  if (!shown.length) return null;
  // The " · " belongs to the part after it, so a wrapped line never ends on a dangling dot.
  return shown.map((p, i) => (
    <Fragment key={i}>
      {i > 0 ? " " : null}
      <span className="wo-part">
        {i > 0 ? <span className="wo-parts-sep" aria-hidden>·{"\u00a0"}</span> : null}
        <bdi dir={p.dir}>{p.text}</bdi>
      </span>
    </Fragment>
  ));
}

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
  categories = [],
  customers,
  counterReady,
  notReadyReason,
  printCopies,
  onPrintCopiesChange,
  needsFinish = false,
  saleCancelled = false,
  sale,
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
  /** The POS's active categories (menu order, the deal editor's tabs and photos). */
  categories?: Category[];
  customers: Customer[];
  counterReady: boolean;
  notReadyReason?: string | null;
  printCopies: Set<ReceiptCopy>;
  onPrintCopiesChange: (next: Set<ReceiptCopy>) => void;
  /** Confirmed on this PC but the sale never got saved: offer Finish. */
  needsFinish?: boolean;
  /** Its sale (orders/web_<id>) is cancelled, as far as this PC knows. */
  saleCancelled?: boolean;
  /** This PC's copy of its sale (queue / cache), if any: a confirmed order is shown as it was sold. */
  sale?: Order;
  /** Open the confirmed order's sale (OrderDetailSheet) — its Cancel, with the usual permissions. */
  onOpenSale?: (order: WebOrder) => void;
  onClose: () => void;
}) {
  const { t, dir } = useLocale();
  const isNew = order.status === "new";
  /** What the customer sent; "Edit order" works on a copy (edit), never on the web order. */
  const sent = useMemo(() => sentAsEdit(order), [order]);
  // Edits kept on this PC: a reopened dialog / a reload goes on with them; a Finish after a reload
  // (or a retry after a lost reply) makes the sale from them.
  const [saved] = useState<WebOrderEdit | null>(() =>
    order.status === "new" || (order.status === "confirmed" && needsFinish) ? readWebEdit(order.id) : null,
  );
  const [ownEdit, setEdit] = useState<WebOrderEdit | null>(() => (saved ? editCore(saved) : null));
  // The customer can still change the address on the website: an edit the counter didn't touch there follows it.
  const edit = useMemo(() => ownEdit && followSentAddress(ownEdit, sent.deliveryAddress), [ownEdit, sent]);
  const [editing, setEditing] = useState(false);
  const cur = edit ?? sent;
  const edited = edit !== null && editKey(edit) !== editKey(sent);
  // Finish: the claim is already on the server — its charge / ready time stay as recorded.
  const [claimed, setClaimed] = useState(order.status === "confirmed" && needsFinish);
  // Once a claim was sent it may be on the server (a lost reply): the charge / ready time are locked.
  const [claimSent, setClaimSent] = useState(false);
  const editable = isNew && !claimed && !claimSent;
  const canRun = isNew || claimed;
  /*
   * A handled (confirmed) order shows what was sold — customised deals, custom
   * deals, the discount — not what the customer sent: this PC's sale when it
   * has one (the lines already come from it, webOrderAsSold), else the claim's
   * snapshot (confirmedLines + confirmed* totals). No snapshot (an older
   * order): the lines as sent.
   */
  const soldView = !canRun && order.status === "confirmed";
  const soldSale = soldView && sale && sale.items.length > 0 ? sale : undefined;
  const soldSnap = soldView && !soldSale && order.confirmedLines?.length ? order.confirmedLines : undefined;
  const isDelivery = (soldSnap && order.confirmedOrderType ? order.confirmedOrderType : cur.orderType) === "delivery";
  /** The discount (Rs) the claim recorded: Finish / a retry sell exactly that, whoever is signed in. */
  const [claimedDisc, setClaimedDisc] = useState<number | undefined>(() =>
    order.status === "confirmed" && needsFinish ? order.confirmedDiscount : undefined,
  );

  const [showPayStatus, setShowPayStatus] = useState(true);
  const [paymentPending, setPaymentPending] = useState(true);
  /** Starts as the customer chose on the website (EasyPaisa = Online); the counter can change it on the call. */
  const [payMethod, setPayMethod] = useState<"cash" | "digital">(order.payBy === "easypaisa" ? "digital" : "cash");
  const [readyIn, setReadyIn] = useState<number | null>(order.readyInMin ?? null);
  /** The counter typed a delivery charge / ticked rider pays (kept with the edits; the type switch resets it). */
  const [dlvTouched, setDlvTouched] = useState(() => isNew && saved?.deliveryText != null);
  const [riderPays, setRiderPays] = useState(
    () => order.deliveryPay === "rider" || (isNew && saved?.deliveryText != null && saved.riderPays === true),
  );
  /**
   * The delivery charge to start from for a type. Always the shop's charge: the
   * website sends no location (an old order's stored `freeDelivery` is not
   * trusted), and the counter decides the charge here.
   */
  const defaultDlv = (type: WebOrderType) => {
    if (type !== "delivery") return "0";
    return String(settings?.deliveryCharges ?? 0);
  };
  const [dlvText, setDlvText] = useState(() =>
    order.confirmedDeliveryCharges != null
      ? String(order.confirmedDeliveryCharges)
      : isNew && saved?.deliveryText != null
        ? saved.deliveryText
        : defaultDlv(cur.orderType),
  );
  const [menuQuery, setMenuQuery] = useState("");
  /** A sized product tapped in the search: its sizes show under it. */
  const [sizeFor, setSizeFor] = useState<Product | null>(null);
  /** "Which drink?" for a deal being added (no lineKey) or a line already on the order. */
  const [dealChoice, setDealChoice] = useState<{ productId: string; lineKey?: string } | null>(null);
  /** DealEditorSheet: customise a deal line (lineKey) or make / change a custom deal. */
  const [dealEditor, setDealEditor] = useState<{ mode: "deal" | "custom"; lineKey?: string } | null>(null);
  /** % or Rs for the order discount (the value lives in the edit). */
  const [discMode, setDiscMode] = useState<DiscountType>(() => saved?.discountType ?? "percent");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  /** A last word ("The customer cancelled this order") shown before the dialog closes itself. */
  const [closingMsg, setClosingMsg] = useState<string | null>(null);
  const [openedAsNew] = useState(isNew);
  const [previewNumber, setPreviewNumber] = useState<number | null>(null);
  const [previewAt] = useState(() => shopNowIso());
  const lockRef = useRef(false);
  // The right column (ready in · delivery · payment) can run past the fold: a fade says there is more.
  const sideRef = useRef<HTMLDivElement>(null);
  const [sideMore, setSideMore] = useState(false);
  useEffect(() => {
    const el = sideRef.current;
    if (!el) return;
    const check = () => setSideMore(el.scrollTop + el.clientHeight < el.scrollHeight - 4);
    check();
    el.addEventListener("scroll", check, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    ro?.observe(el);
    // Its sections come and go (delivery, discount, the "Other" time).
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(check);
    mo?.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("scroll", check);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, []);

  /** "Choose Ready in first": bring the times into view and start there. */
  function showReadyIn() {
    const el = sideRef.current;
    if (!el) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTop = 0;
    el.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
    el.querySelector<HTMLButtonElement>('[data-testid="wo-ready"] button')?.focus({ preventScroll: true });
  }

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
    if (!openedAsNew || !customerCancelled || claimed) return;
    setClosingMsg(t("woPosCustomerCancelled"));
    dropSavedEdit();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dropSavedEdit only uses refs + the order id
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
      if (dealEditor) setDealEditor(null);
      else if (cancelOpen) setCancelOpen(false);
      else if (sizeFor) setSizeFor(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cancelOpen, sizeFor, dealChoice, dealEditor, onClose]);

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
  // Saved before website orders were counted apart: ask the server to recount this one (the live list then has it).
  const splitMissing = Boolean(listed && listed.orderCount > 0 && listed.webOrderCount === undefined);
  useEffect(() => {
    if (!splitMissing) return;
    queueCustomerUpdate(order.customerPhone);
    void flushCustomerUpdates();
  }, [splitMissing, order.customerPhone]);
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
  /** A deal option the counter can still sell (its item is active, its size exists). */
  const isChoiceSold = useMemo(() => choiceAvailable(products), [products]);
  const categoryById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  /** The deal editor's menu: category order, then the item's order and name (as the POS menu). */
  const menuInOrder = useMemo(() => {
    const rank = new Map<string, [number, number]>();
    categories.forEach((c, i) => rank.set(c.id, [c.sortOrder ?? 0, i]));
    const missing: [number, number] = [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
    return products
      .filter((p) => p.isActive && p.id !== CUSTOM_DEAL_ID)
      .sort((a, b) => {
        const ca = rank.get(a.categoryId) ?? missing;
        const cb = rank.get(b.categoryId) ?? missing;
        return ca[0] - cb[0] || ca[1] - cb[1] || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name);
      });
  }, [products, categories]);
  // A custom deal is never a menu item, and a customised deal sells its own contents: neither is "gone".
  const goneLines = cur.lines.filter((l) => {
    if (l.productId === CUSTOM_DEAL_ID || l.changed) return false;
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
  /** Branch stock, only in Edit order: an option out of stock turns the pick chips into the choice sheet (its warning). */
  const editStock = useStockLookup(showEdit ? order.branchId : null);
  const patch = (fn: (e: WebOrderEdit) => WebOrderEdit) => 
    setEdit((prev) => fn(prev ? followSentAddress(prev, sent.deliveryAddress) : sent));
  function setType(type: WebOrderType) {
    if (type === cur.orderType) return;
    patch((e) => ({ ...e, orderType: type }));
    setDlvText(defaultDlv(type));
    setDlvTouched(false);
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
    applyLinePicks(open.lineKey, product, picks);
  }
  /** New picks for a deal line (chips on the line or the choice sheet). */
  function applyLinePicks(lineKey: string, product: Product, picks: DealPick[]) {
    if (!editable) return;
    try {
      // The drink is part of the order the counter sells: kept like any other edit (and the web price).
      const next = withLinePicks(cur.lines, lineKey, product, picks, { maxQty: EDIT_MAX_QTY, keepPrice: true });
      if (next !== cur.lines) patch((e) => ({ ...e, lines: next }));
      setError(null);
    } catch (e) {
      setError(mapFirebaseError(e));
    }
  }
  /** A plain menu-deal line with a choice ("Chilled Drink"): the deal and its pick groups, else null. */
  function linePicks(l: CartLine): { product: Product; groups: LinePickGroup[] } | null {
    if (l.changed || l.productId === CUSTOM_DEAL_ID) return null;
    const product = activeIds.get(l.productId);
    if (!product || product.type !== "bundle" || !dealNeedsChoice(product)) return null;
    const groups = linePickGroups(product, l.parts, isChoiceSold, showEdit ? editStock : undefined);
    return groups.length ? { product, groups } : null;
  }
  /**
   * The line's parts, short, " · " between them (the picks shown on their own
   * row are left out). Each part is its own <bdi>, so a wrapped line keeps its
   * order in Urdu (English names next to "نہیں").
   */
  function partsLine(l: CartLine, picks: { groups: LinePickGroup[] } | null): ReactNode {
    const parts = picks ? partsBesidePicks(l.parts, picks.groups) : (l.parts ?? []);
    // "{name} نہیں" reads in the page's direction (the name alone keeps its own).
    return partsList(
      parts.map((p) => ({ text: partShort(p, t("woEdPartNone")), dir: p.qty <= 0 && dir === "rtl" ? "rtl" : undefined })),
    );
  }
  /**
   * "Choose Chilled Drink" (amber: still to pick) / "Change Chilled Drink" — opens the full choice sheet.
   * `compact`: beside the customer's pick on the order (before Confirm), just "Change".
   */
  function chooseButton(l: CartLine, g: LinePickGroup, compact = false) {
    const full = (g.picked ? t("woEdChangePick") : t("dealChooseNeeded")).replace("{label}", g.label);
    return (
      <button
        type="button"
        className={`wo-line-choose${g.picked ? "" : " is-needed"}${compact ? " is-compact" : ""}`}
        disabled={busy}
        aria-label={compact ? full : undefined}
        data-testid="wo-line-choose"
        onClick={() => {
          setSizeFor(null);
          setDealChoice({ productId: l.productId, lineKey: l.key });
        }}
      >
        {g.picked ? null : (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 8v5M12 16.5v.01" /><circle cx="12" cy="12" r="9" /></svg>
        )}
        {compact ? t("dealChooseChange") : full}
      </button>
    );
  }
  /** "Chilled Drink: Fizzup 350ml" — a pick as a labelled value. */
  function pickValue(g: LinePickGroup) {
    if (!g.value) return null;
    return (
      <span className="wo-pick" data-testid="wo-line-pick-value">
        <bdi className="wo-pick-label">{g.label}:</bdi> <bdi className="wo-pick-value">{g.value}</bdi>
      </span>
    );
  }
  /**
   * The picks of a deal line. Edit order: one-tap chips (2–4 options), else the
   * value + a button to the choice sheet. Read-only: the value only — plus the
   * amber "Choose …" while a pick is missing (Confirm waits for it).
   */
  function pickRows(l: CartLine, picks: { product: Product; groups: LinePickGroup[] } | null, inEdit: boolean) {
    if (!picks) return null;
    const live = editable && !closingMsg;
    return picks.groups.map((g) => {
      if (inEdit && live && g.mode === "chips") {
        return (
          <div key={g.part} className={`wo-pick-group${g.picked ? "" : " is-needed"}`}>
            <p className="wo-pick-title" id={`wo-pick-${l.key}-${g.part}`}>
              {g.picked ? g.label : t("dealChooseNeeded").replace("{label}", g.label)}
            </p>
            <div
              className="wo-pick-seg"
              role="radiogroup"
              aria-labelledby={`wo-pick-${l.key}-${g.part}`}
              data-testid="wo-line-picks"
              data-group={g.label}
            >
              {g.options.map((o) => {
                const on = isGroupPick(g, o);
                return (
                  <button
                    key={`${o.productId}|${o.variationId ?? ""}`}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    title={o.label}
                    className={`wo-pick-chip${on ? " is-on" : ""}`}
                    disabled={busy}
                    data-testid="wo-line-pick"
                    onClick={() => {
                      if (on) return;
                      setSizeFor(null);
                      applyLinePicks(l.key, picks.product, withGroupPick(picks.product, l.parts, g, o));
                    }}
                  >
                    {on ? (
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
                    ) : null}
                    <span className="truncate">{o.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      }
      // Before Confirm the counter can change the customer's pick right here (no Edit order needed).
      const button = live && g.mode !== "value" ? chooseButton(l, g, !inEdit && g.picked) : null;
      const value = pickValue(g);
      if (!value && !button) return null;
      return (
        <div key={g.part} className="wo-pick-line">
          {value}
          {button}
        </div>
      );
    });
  }
  // An older website (or a drink hidden since) sent a deal without its pick: the counter picks before Confirm.
  const lineNeedsChoice = editable ? cur.lines.find((l) => (lineChoiceNeeded(l)?.length ?? 0) > 0) : undefined;

  /** A menu deal (with contents) or a custom deal: the deal editor can open it (as the POS cart). */
  function canCustomizeLine(l: CartLine): boolean {
    if (l.productId === CUSTOM_DEAL_ID) return true;
    return activeIds.get(l.productId)?.type === "bundle";
  }
  function openDealEditor(l?: CartLine) {
    if (!editable || closingMsg) return;
    setSizeFor(null);
    setDealChoice(null);
    setDealEditor(
      l ? { mode: l.productId === CUSTOM_DEAL_ID ? "custom" : "deal", lineKey: l.key } : { mode: "custom" },
    );
  }
  /** What the deal editor saved: split / replace / back to the menu deal — the same rules as the POS cart. */
  function applyDealEdit(result: DealEditResult) {
    const open = dealEditor;
    setDealEditor(null);
    if (!open || !editable) return;
    patch((e) => ({
      ...e,
      lines: applyDealEditToLines(e.lines, open, result, products, { maxQty: EDIT_MAX_QTY, keepPrice: true }),
    }));
    setError(null);
  }

  /** Order discount — the POS checkout's limits: % up to 100, Rs up to the subtotal. */
  function setDiscount(mode: DiscountType, value: number) {
    const v = Math.max(0, Number.isFinite(value) ? value : 0);
    patch((e) => {
      const { discountType: _t, discountValue: _v, ...rest } = e;
      void _t;
      void _v;
      return v > 0 ? { ...rest, discountType: mode, discountValue: v } : rest;
    });
  }

  function resetEdit() {
    dropSavedEdit();
    setEdit(null);
    setDlvText(defaultDlv(order.orderType));
    setDlvTouched(false);
    setRiderPays(false);
    setDiscMode("percent");
    setSizeFor(null);
    setDealEditor(null);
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
  // Discounts and prices under the menu: the owner, or staff allowed to give discounts (as the POS).
  const canDiscount = canApplyDiscount(profile.role, "fixed", 1, profile.permissions);
  const itemsSubtotal = orderItemsTotal(items);
  const totalsFor = (d: { type: DiscountType; value: number } | null) =>
    computeOrderTotals({
      subtotal: itemsSubtotal,
      taxPercent: order.taxPercent,
      taxAmount: order.taxAmount,
      deliveryCharges: dlvCharges,
      ...(d ? { discountType: d.type, discountValue: d.value } : {}),
    });
  // The discount is part of the order, whoever opens it (never dropped because of who is signed in).
  // Once claimed (Finish / a retry), the claim's amount decides — what the customer was told.
  const editDiscount = discountOf(cur);
  const editTotals = totalsFor(editDiscount);
  const discount = claimed
    ? claimedSaleDiscount(editDiscount, editTotals.discountAmount, claimedDisc)
    : editDiscount;
  const totals = discount === editDiscount ? editTotals : totalsFor(discount);
  const saleDiscount =
    discount && totals.discountAmount > 0 ? { discountType: discount.type, discountValue: discount.value } : null;
  /**
   * A discount is on this order but the signed-in user may not give one (the
   * orders rule would refuse the sale): Confirm / Finish wait for someone who
   * may. Before the claim the discount can be taken off (shown, never silent).
   */
  const discountBlocked = canRun && !canDiscount && saleDiscount !== null;
  /** % or Rs as shown: the counter's pick while editing, else the discount's own kind. */
  const shownDiscMode = editable ? discMode : (discount?.type ?? discMode);

  /* ── Autosave: the edits survive a closed dialog or a reload (this PC only, no network) ── */
  /** Something to keep: an edited order, or a typed delivery charge / rider pays. */
  const hasDraft = edited || dlvTouched;
  function draftToSave(): WebOrderEdit {
    const core = editCore(cur);
    return dlvTouched ? { ...core, deliveryText: dlvText, ...(riderPays ? { riderPays: true } : {}) } : core;
  }
  /** The save waiting for its debounce (flushed if the dialog closes first). */
  const pendingSave = useRef<(() => void) | null>(null);
  function dropSavedEdit() {
    pendingSave.current = null;
    forgetWebEdit(order.id);
  }
  useEffect(() => {
    if (!editable || closingMsg) {
      pendingSave.current = null;
      return;
    }
    const draft = hasDraft ? draftToSave() : null;
    const run = () => {
      if (pendingSave.current !== run) return; // dropped (Reset / cancel / claim sent) or superseded
      pendingSave.current = null;
      if (draft) rememberWebEdit(order.id, draft);
      else forgetWebEdit(order.id);
    };
    pendingSave.current = run;
    const timer = window.setTimeout(run, 300);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- draftToSave reads exactly these
  }, [editable, closingMsg, order.id, hasDraft, edit, dlvText, riderPays, dlvTouched]);
  // Closed within the debounce: keep the last change too.
  useEffect(() => () => pendingSave.current?.(), []);
  const shownTotal = soldSale
    ? soldSale.total
    : !canRun && order.confirmedTotal != null
      ? order.confirmedTotal
      : totals.total;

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
    ...(saleDiscount ? { ...saleDiscount, discountAmount: totals.discountAmount } : {}),
    total: totals.total,
    paymentMethod: payMethod,
    ...(paymentPending ? { paymentStatus: "pending" as const } : {}),
    customerName: saleName,
    customerPhone: order.customerPhone,
    ...(isDelivery ? { deliveryAddress: cur.deliveryAddress.trim() } : {}),
    createdByName: canRun ? profile.displayName || profile.email : order.handledByName || "",
  };
  /** A confirmed order without its sale on this PC: the claim's snapshot, as sold. */
  const snapDraft = (lines: NonNullable<WebOrder["confirmedLines"]>): ReceiptOrder => {
    const subtotal = order.confirmedSubtotal ?? lines.reduce((sum, l) => sum + l.lineTotal, 0);
    const tax = order.confirmedTaxAmount ?? order.taxAmount;
    const dlv = order.confirmedDeliveryCharges ?? 0;
    const disc = order.confirmedDiscount ?? 0;
    return {
      orderNumber: null,
      createdAt: draft.createdAt,
      orderType: isDelivery ? "delivery" : "pickup",
      items: billLinesAsItems(lines),
      subtotal,
      ...(tax > 0 ? { taxAmount: tax, taxPercent: order.taxPercent } : {}),
      ...(dlv > 0 ? { deliveryCharges: dlv } : {}),
      ...(disc > 0 ? { discountType: "fixed" as const, discountValue: disc, discountAmount: disc } : {}),
      total: order.confirmedTotal ?? Math.max(0, subtotal + tax + dlv - disc),
      paymentMethod: payMethod,
      ...(paymentPending ? { paymentStatus: "pending" as const } : {}),
      customerName: draft.customerName,
      customerPhone: draft.customerPhone,
      ...(isDelivery ? { deliveryAddress: cur.deliveryAddress.trim() } : {}),
      createdByName: draft.createdByName,
    };
  };
  const previewOrder: ReceiptOrder = soldSale ?? (soldSnap ? snapDraft(soldSnap) : draft);
  const previewHtml = buildReceiptHtml({ ...receiptBase, order: previewOrder });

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
    if (lockRef.current || !readyIn || itemGone || editProblem || discountBlocked) return;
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
      // Changed at the counter (e.g. fixed on the call): the customer list shows it as the team's, not the website's.
      const sameText = (a: string, b: string | undefined) =>
        a.trim().replace(/\s+/g, " ") === (b ?? "").trim().replace(/\s+/g, " ");
      const saleAddress = isDelivery ? cur.deliveryAddress.trim() : "";
      const nameBy = finalName && !sameText(finalName, order.customerName) ? { nameBy: "counter" as const } : {};
      const addressBy = saleAddress && !sameText(saleAddress, order.deliveryAddress) ? { addressBy: "counter" as const } : {};

      // 1. Claim on the server first: two counters can never both make this sale.
      let finalDlv = dlvCharges;
      let finalDiscount = saleDiscount;
      try {
        // The edits only live on this PC: kept with the claim, so a Finish after a reload sells the same order.
        pendingSave.current = null;
        if (hasDraft) rememberWebEdit(order.id, draftToSave());
        else forgetWebEdit(order.id);
        rememberWebClaim(order.id);
        setEditing(false);
        setSizeFor(null);
        setDealEditor(null);
        setClaimSent(true);
        const res = await claimWebOrder({
          id: order.id,
          user: profile,
          deviceId: getPosDeviceId(),
          readyInMin: readyIn,
          confirmedDeliveryCharges: dlvCharges,
          ...(isDelivery ? { deliveryPay: riderPays ? ("rider" as const) : ("bill" as const) } : {}),
          confirmedTotal: totals.total,
          ...(isDelivery ? { seenAddress: order.deliveryAddress ?? "" } : {}),
          // Exactly what the sale below gets: the customer's page shows it until the sale is on the server.
          bill: {
            lines: saleLines,
            subtotal: totals.subtotal,
            taxAmount: totals.taxAmount,
            discountAmount: totals.discountAmount,
            orderType: isDelivery ? "delivery" : "pickup",
          },
        });
        if (res === "customer_cancelled") {
          forgetWebClaim(order.id); // also drops the saved edits
          setClosingMsg(t("woPosCustomerCancelled"));
          return;
        }
        if (res === "address_changed") {
          // Nothing was confirmed: the new address shows by itself, the counter's other edits stay.
          forgetWebClaim(order.id);
          if (hasDraft) rememberWebEdit(order.id, draftToSave());
          setClaimSent(false);
          setError(t("woAddrJustChanged"));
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
          // …and the discount it recorded (none recorded: an older claim — the saved edit's).
          const claimedAmt = res.mine.confirmedDiscount ?? claimedDisc;
          setClaimedDisc(claimedAmt);
          const d = claimedSaleDiscount(editDiscount, editTotals.discountAmount, claimedAmt);
          finalDiscount = d ? { discountType: d.type, discountValue: d.value } : null;
          if (finalDiscount && !canDiscount) {
            // The rerender shows why (discountBlocked): someone allowed to give discounts finishes it.
            setClaimed(true);
            return;
          }
        } else {
          setClaimedDisc(totals.discountAmount);
        }
      } catch (e) {
        setError(mapFirebaseError(e));
        // Never committed, maybe: the edits stay on this PC for a retry, a reopened dialog or a reload.
        if (hasDraft) rememberWebEdit(order.id, draftToSave());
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
          paymentMethod: payMethod,
          ...(paymentPending ? { paymentStatus: "pending" as const } : {}),
          orderType: isDelivery ? "delivery" : "pickup",
          ...(finalName ? { customerName: finalName } : {}),
          ...(altName ? { altCustomerName: altName } : {}),
          ...nameBy,
          customerPhone: order.customerPhone,
          ...(saleAddress ? { deliveryAddress: saleAddress, ...addressBy } : {}),
          taxAmount: order.taxAmount,
          taxPercent: order.taxPercent,
          deliveryCharges: finalDlv,
          ...(finalDiscount ?? {}),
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
        dropSavedEdit();
        onClose();
        return;
      }
      if (res === "customer_cancelled") {
        dropSavedEdit();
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

  const chosenWay = t(order.payBy === "easypaisa" ? "woPayByOnline" : "cash");
  const customerChose = t("woCustomerChose").replace("{way}", chosenWay);
  // The pill in the title, like the list: once sold, the sale's method.
  const nowOnline = soldSale ? soldSale.paymentMethod === "digital" : order.payBy === "easypaisa";
  const missed = isWebOrderMissed(order);
  const readyAt = webOrderReadyAt(order);
  const statusLabel = saleCancelled && order.status === "confirmed" ? t("woPosSaleCancelled") : t(woStateKey(order));
  const steps =
    !canRun && !saleCancelled ? woNextSteps({ ...order, orderType: isDelivery ? "delivery" : "pickup" }) : [];
  // Picked up / Delivered = finished: no Cancel (Recent orders still can, for the owner).
  const canOpenSale =
    !canRun && order.status === "confirmed" && order.fulfilment !== "done" && !saleCancelled && Boolean(onOpenSale);

  const phoneIcon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
  );
  const editToggle = canEdit ? (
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
  ) : null;
  /* Pickup | Delivery and the address are open to change without "Edit order": they are what a call is usually about. */
  const typeSwitch = canEdit ? (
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
  ) : null;
  /** The customer's address while the counter has typed another one (they changed it on the website since). */
  const theirAddress =
    order.addressChangedAt && order.deliveryAddress && cur.deliveryAddress.trim() !== order.deliveryAddress.trim()
      ? order.deliveryAddress
      : "";
  const addressField = isDelivery ? (
    <div className="wo-deliver" data-testid="wo-deliver-to">
      <span className="wo-deliver-icon" aria-hidden>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z" /><circle cx="12" cy="9.5" r="2.5" /></svg>
      </span>
      <div className="wo-deliver-body">
        {canEdit ? (
          <label className="wo-edit-field">
            <span className="wo-deliver-label">
              {t("woEdAddress")} <span aria-hidden>*</span>
            </span>
            <textarea
              value={cur.deliveryAddress}
              rows={2}
              maxLength={WEB_ORDER_LIMITS.addressMax}
              required
              aria-invalid={!cur.deliveryAddress.trim()}
              placeholder={t("woEdAddressPh")}
              dir="auto"
              onChange={(e) => patch((x) => ({ ...x, deliveryAddress: e.target.value }))}
              className="wo-edit-input wo-edit-textarea"
              data-testid="wo-edit-address"
            />
          </label>
        ) : (
          <>
            <p className="wo-deliver-label">{t("woEdAddress")}</p>
            <p className="wo-address">
              <bdi>{cur.deliveryAddress || "—"}</bdi>
            </p>
          </>
        )}
        {order.addressChangedAt && isNew ? (
          <p className="wo-addr-changed" role="status" data-testid="wo-address-changed">
            {t("woAddrChanged").replace("{time}", woTime(order.addressChangedAt))}
          </p>
        ) : null}
        {canEdit && theirAddress ? (
          <div className="wo-addr-theirs">
            <p>
              <bdi>{t("woAddrTheirs").replace("{address}", theirAddress)}</bdi>
            </p>
            <button
              type="button"
              className="wo-edit-reset"
              data-testid="wo-address-use"
              onClick={() => patch((x) => ({ ...x, deliveryAddress: theirAddress }))}
            >
              {t("woAddrUse")}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  ) : null;
  /** "Kept on this PC" + back to what the customer sent. */
  const draftRow = (
    <div className="wo-info-row">
      <span className="wo-edit-hint">{t("woEdHint")}</span>
      <button
        type="button"
        className="wo-edit-reset"
        disabled={!hasDraft}
        data-testid="wo-edit-reset"
        onClick={resetEdit}
      >
        {t("woEdReset")}
      </button>
    </div>
  );
  /** Returning customer (+ the name saved before) or the red "NEW customer" note (a pill in Edit order). */
  function customerBadge(compact: boolean) {
    if (known && known.orderCount > 0) {
      return (
        <div className="wo-cust-badges">
          <span className="pos-cust-badge">
            {t(known.orderCount === 1 ? "woReturningOne" : "woReturning")
              .replace("{n}", String(known.orderCount))
              .replace("{date}", known.lastOrderAt ? formatOrderDateTime(known.lastOrderAt).split(" · ")[0]! : "—")}
          </span>
          {known.webOrderCount !== undefined ? (
            <span className="wo-names" data-testid="wo-order-split">
              {t("woOrderSplit")
                .replace("{web}", String(known.webOrderCount))
                .replace("{counter}", String(known.orderCount - known.webOrderCount))}
            </span>
          ) : null}
          {nameDiffers ? (
            <span className="wo-names" data-testid="wo-saved-as">
              {t("woSavedAs")}: <bdi>{savedName}</bdi>
            </span>
          ) : null}
        </div>
      );
    }
    return (
      <p className={`wo-new-banner${compact ? " is-compact" : ""}`} role="note">
        {t("woNewCustomer")}
      </p>
    );
  }
  const COPY_KEY: Record<ReceiptCopy, MessageKey> = {
    customer: "woCopyCustomer",
    branch: "woCopyBranch",
    kitchen: "woCopyKitchen",
  };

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
      <div className="pos-dialog relative z-10 flex max-h-[min(96dvh,52rem)] w-full max-w-6xl flex-col overflow-hidden rounded-t-2xl shadow-[0_25px_80px_rgba(0,0,0,0.45)] sm:rounded-2xl">
        {/* Header — title + print controls (as review bill) */}
        <div className="modal-dark-head shrink-0 px-4 pb-3.5 pt-4 sm:px-5 sm:pt-[1.125rem]">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 id="wo-confirm-title" className="pos-dialog-title text-xl sm:text-[1.375rem]">
                {t("woTitle")}
                <span className={`wo-type-pill ms-2 align-middle${isDelivery ? " is-delivery" : ""}`}>
                  {isDelivery ? t("woDelivery") : t("woPickup")}
                </span>
                <span
                  className={`wo-type-pill ms-1.5 align-middle ${nowOnline ? "is-online" : "is-cash"}`}
                  title={customerChose}
                  data-testid="wo-payby"
                >
                  {nowOnline ? t("woPayByOnline") : t(soldSale?.paymentMethod === "card" ? "card" : "cash")}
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
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-0.5 sm:shrink-0">
              {/* These ticks say which slips print */}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="modal-dark-muted shrink-0" aria-hidden><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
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
                  <span className="text-xs font-medium text-stone-300">{t(COPY_KEY[copy])}</span>
                </label>
              ))}
              {/* Print "Cash - PENDING" on the slip — on for web orders, so the rider knows to collect. */}
              <label
                className="flex cursor-pointer items-center gap-1.5 border-white/15 select-none sm:border-s sm:ps-3"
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
        </div>

        {/* Who + what · the slip · what the counter sets. Phones: one scroll, the slip last. */}
        <div className={`wo-body${showEdit ? " is-edit" : ""}${canRun ? "" : " is-view"}`}>
          {/* Left — the customer, where it goes, and the items */}
          <div className="pos-rail wo-left">
            <div className="wo-left-bar">
              <p className="pos-rail-title">{t("woCustomerTitle")}</p>
              {editToggle}
            </div>
            <div className="wo-left-scroll">
              {/* Who, where to, and the note — Edit order: the same card as a form */}
              {showEdit ? (
                <section className="wo-box wo-info" data-testid="wo-edit-panel">
                  {typeSwitch}
                  <label className="wo-edit-field">
                    <span className="wo-edit-label">{t("woEdName")}</span>
                    <span className="wo-edit-control">
                      <svg className="wo-edit-field-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></svg>
                      <input
                        type="text"
                        value={cur.customerName}
                        placeholder={t("woEdNamePh")}
                        maxLength={WEB_ORDER_LIMITS.nameMax}
                        autoComplete="off"
                        onChange={(e) => patch((x) => ({ ...x, customerName: e.target.value }))}
                        className="wo-edit-input"
                        data-testid="wo-edit-name"
                      />
                    </span>
                  </label>
                  {addressField}
                  <label className="wo-edit-field">
                    <span className="wo-edit-label">{t("woEdNote")}</span>
                    <span className="wo-edit-control">
                      <svg className="wo-edit-field-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-5A8 8 0 1 1 21 12z" /><path d="M8.5 10.5h7M8.5 13.5h4.5" /></svg>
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
                    </span>
                  </label>
                  <div className="wo-info-row">
                    <a
                      className="wo-cust-phone"
                      href={`tel:${order.customerPhone}`}
                      dir="ltr"
                      title={t("woEdPhoneFixed")}
                    >
                      {phoneIcon}
                      {formatPhone(order.customerPhone)}
                      <svg className="wo-cust-lock" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
                      <span className="sr-only">{t("woEdPhoneFixed")}</span>
                    </a>
                    {customerBadge(true)}
                  </div>
                  {draftRow}
                </section>
              ) : (
                <section className="wo-box wo-info">
                  <p className="wo-cust-name">
                    <bdi>{saleName || "—"}</bdi>
                  </p>
                  <div className="wo-info-row wo-info-phone">
                    <a className="wo-cust-phone" href={`tel:${order.customerPhone}`} dir="ltr">
                      {phoneIcon}
                      {formatPhone(order.customerPhone)}
                    </a>
                    <span className="wo-unverified">{t("woPhoneNotVerified")}</span>
                  </div>
                  {customerBadge(false)}
                  {typeSwitch}
                  {addressField}
                  {cur.note.trim() ? (
                    <p className="wo-note">
                      <span className="font-bold">{t("woCustomerNote")}:</span> <bdi>{cur.note}</bdi>
                    </p>
                  ) : null}
                  {canEdit && edited ? draftRow : null}
                </section>
              )}

              <p className="pos-rail-title mb-2 mt-4">{t("woItemsTitle")}</p>
              {showEdit ? (
                <ul className="wo-items wo-edit-lines">
                  {cur.lines.map((l) => {
                    const gone = goneLines.includes(l);
                    const label = `${l.productName}${l.variationLabel ? ` (${l.variationLabel})` : ""}`;
                    const custom = l.productId === CUSTOM_DEAL_ID;
                    const picks = linePicks(l);
                    const sub = partsLine(l, picks);
                    return (
                      <li key={l.key} className={`wo-edit-line${gone ? " is-gone" : ""}`} data-testid={`wo-edit-line-${l.key}`}>
                        <div className="wo-edit-head">
                          <p className="wo-item-name wo-edit-title">
                            <bdi>{label}</bdi>
                            {custom ? (
                              <span className="wo-deal-chip ms-1.5" data-testid="wo-edit-custom-chip">
                                {t("woEdCustomDeal")}
                              </span>
                            ) : l.changed ? (
                              <span className="wo-deal-chip ms-1.5" data-testid="wo-edit-customised-chip">
                                {t("woEdCustomised")}
                              </span>
                            ) : null}
                          </p>
                          <span className="wo-edit-price" dir="ltr">
                            {formatPkr(l.unitPrice * l.qty)}
                          </span>
                        </div>
                        {sub || l.qty > 1 ? (
                          <div className="wo-edit-sub">
                            <p className="wo-edit-parts">{sub}</p>
                            {l.qty > 1 ? (
                              <span className="wo-edit-each" dir="ltr">
                                {t("woEdEach").replace("{price}", formatPkr(l.unitPrice))}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                        {pickRows(l, picks, true)}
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
                          <div className="wo-edit-actions">
                            {canCustomizeLine(l) ? (
                              <button
                                type="button"
                                className="wo-edit-customise"
                                aria-label={t(custom ? "woEdEditItemsName" : "woEdCustomiseName").replace("{name}", label)}
                                title={t(custom ? "woEdEditItemsName" : "woEdCustomiseName").replace("{name}", label)}
                                disabled={busy}
                                data-testid="wo-edit-customise"
                                onClick={() => openDealEditor(l)}
                              >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/></svg>
                                {t(custom ? "woEdEditItems" : "woEdCustomise")}
                              </button>
                            ) : null}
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
                        </div>
                        <div className="wo-edit-note-wrap">
                          <svg className="wo-edit-note-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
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
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : soldSnap ? (
                <ul className="wo-items wo-view-lines wo-box" data-testid="wo-sold-lines">
                  {soldSnap.map((l, i) => (
                    <li key={i} className="wo-view-line">
                      <span className="wo-item-qty" dir="ltr">{l.qty}×</span>
                      <span className="wo-item-name">
                        <bdi>
                          {l.name}
                          {l.size ? ` (${l.size})` : ""}
                        </bdi>
                      </span>
                      <span className="wo-view-price" dir="ltr">{formatPkr(l.lineTotal)}</span>
                      {l.custom || l.parts?.length ? (
                        <p className="wo-item-sub">
                          {l.custom ? <span className="wo-deal-chip">{t("woEdCustomised")}</span> : null}
                          {l.parts?.length ? partsList(l.parts) : null}
                        </p>
                      ) : null}
                      {l.note ? <p className="wo-item-sub is-note">{l.note}</p> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <ul className="wo-items wo-view-lines wo-box">
                  {cur.lines.map((l) => {
                    const gone = editable && goneLines.includes(l);
                    const picks = linePicks(l);
                    const sub = partsLine(l, picks);
                    // "Custom deal" / "Customised" leads the parts row (same place on every line).
                    const chip =
                      l.productId === CUSTOM_DEAL_ID ? (
                        <span className="wo-deal-chip">{t("woEdCustomDeal")}</span>
                      ) : l.changed ? (
                        <span className="wo-deal-chip">{t("woEdCustomised")}</span>
                      ) : null;
                    return (
                      <li key={l.key} className={`wo-view-line${gone ? " is-gone" : ""}`}>
                        <span className="wo-item-qty" dir="ltr">{l.qty}×</span>
                        <span className="wo-item-name">
                          <bdi>
                            {l.productName}
                            {l.variationLabel ? ` (${l.variationLabel})` : ""}
                          </bdi>
                        </span>
                        <span className="wo-view-price" dir="ltr">{formatPkr(l.unitPrice * l.qty)}</span>
                        {chip || sub ? (
                          <p className="wo-item-sub">
                            {chip}
                            {sub}
                          </p>
                        ) : null}
                        {picks ? <div className="wo-view-picks">{pickRows(l, picks, false)}</div> : null}
                        {l.note ? <p className="wo-item-sub is-note">{l.note}</p> : null}
                      </li>
                    );
                  })}
                </ul>
              )}
              {cur.lines.length === 0 && !soldSnap ? <p className="wo-hint text-center">{t("woEdNoItems")}</p> : null}
              {showEdit ? (
                <section className="wo-edit-add mt-3" aria-label={t("woEdAddItem")}>
                  <div className="flex items-center justify-between gap-2">
                    <label className="wo-edit-label" htmlFor="wo-edit-search">
                      {t("woEdAddItem")}
                    </label>
                    <button
                      type="button"
                      className="wo-edit-custom-deal"
                      title={t("woEdCustomDealHint")}
                      disabled={busy}
                      data-testid="wo-edit-custom-deal"
                      onClick={() => openDealEditor()}
                    >
                      <span className="wo-edit-plus" aria-hidden>
                        +
                      </span>
                      {t("woEdNewCustomDeal")}
                    </button>
                  </div>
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
          </div>

          {/* Center — the exact slips that print */}
          <div className="pos-receipt-stage wo-slip">
            <ReceiptPreview html={previewHtml} title={t("receiptPreview")} />
          </div>

          {/* Right — ready time, delivery charge, payment (or the status when handled) */}
          <div
            ref={sideRef}
            className="pos-rail wo-side-rail"
          >
            {canRun ? (
              <>
                <ReadyInPicker value={readyIn} onChange={setReadyIn} disabled={!editable} />

                {isDelivery || saleDiscount || (canDiscount && editable) ? (
                  <div className="wo-box wo-charges">
                  {isDelivery ? (
                    <section>
                      <label htmlFor="wo-dlv" className="pos-rail-title mb-2 block">
                        {t("woDeliveryCharge")}
                      </label>
                      <input
                        id="wo-dlv"
                        type="text"
                        inputMode="decimal"
                        dir="ltr"
                        value={riderPays ? "0" : dlvText}
                        disabled={!editable || riderPays}
                        onChange={(e) => {
                          setDlvText(e.target.value.replace(/[^\d.]/g, ""));
                          setDlvTouched(true);
                        }}
                        className="wo-input h-11 w-full rounded-xl px-3 text-base tabular-nums outline-none sm:text-sm"
                      />
                      <label className="wo-check mt-2">
                        <input
                          type="checkbox"
                          checked={riderPays}
                          disabled={!editable}
                          onChange={(e) => {
                            setRiderPays(e.target.checked);
                            setDlvTouched(true);
                          }}
                          className="size-4 shrink-0 rounded accent-amber-600"
                        />
                        <span>{t("woRiderPays")}</span>
                      </label>
                    </section>
                  ) : null}

                  {saleDiscount || (canDiscount && editable) ? (
                    <section data-testid="wo-discount">
                      <label htmlFor="wo-edit-discount" className="pos-rail-title mb-2 block">
                        {t("woEdDiscount")}
                        {/* "−Rs 100" in the title row (no extra line in a short column) */}
                        {totals.discountAmount > 0 ? (
                          <span className="wo-disc-amount is-inline" dir="ltr" data-testid="wo-discount-amount">
                            {"−"}
                            {formatPkr(totals.discountAmount)}
                          </span>
                        ) : null}
                      </label>
                      <div className="flex gap-1.5">
                        <div className="wo-disc-seg" role="radiogroup" aria-label={t("woEdDiscount")}>
                          {(["percent", "fixed"] as const).map((m) => (
                            <button
                              key={m}
                              type="button"
                              role="radio"
                              aria-checked={shownDiscMode === m}
                              aria-label={m === "percent" ? t("woEdDiscountPct") : t("woEdDiscountRs")}
                              className={`wo-disc-seg-btn${shownDiscMode === m ? " is-on" : ""}`}
                              disabled={!editable || !canDiscount}
                              data-testid={`wo-edit-discount-${m}`}
                              onClick={() => {
                                if (m === discMode) return;
                                setDiscMode(m);
                                setDiscount(m, 0);
                              }}
                            >
                              {m === "percent" ? "%" : "Rs"}
                            </button>
                          ))}
                        </div>
                        <input
                          id="wo-edit-discount"
                          type="text"
                          inputMode="decimal"
                          dir="ltr"
                          value={discount && discount.type === shownDiscMode ? String(discount.value) : ""}
                          placeholder="0"
                          disabled={!editable || !canDiscount}
                          onChange={(e) => {
                            const n = Math.max(0, Number(e.target.value.replace(/[^\d.]/g, "")) || 0);
                            setDiscount(discMode, discMode === "percent" ? Math.min(100, n) : Math.min(totals.subtotal, n));
                          }}
                          className="wo-input h-11 min-w-0 flex-1 rounded-xl px-3 text-base tabular-nums outline-none sm:text-sm"
                          data-testid="wo-edit-discount"
                        />
                      </div>
                      {discountBlocked && editable ? (
                        <button
                          type="button"
                          className="wo-edit-reset mt-1.5"
                          disabled={busy}
                          data-testid="wo-edit-discount-remove"
                          onClick={() => setDiscount(discMode, 0)}
                        >
                          {t("woEdDiscRemove")}
                        </button>
                      ) : null}
                    </section>
                  ) : null}
                  </div>
                ) : null}

                <section className="wo-box">
                  <div className="wo-pay-head">
                    <p className="pos-rail-title">{t("paymentMethod")}</p>
                    <p
                      className={`wo-chose${order.payBy === "easypaisa" ? " is-online" : ""}`}
                      data-testid="wo-customer-chose"
                    >
                      {customerChose}
                    </p>
                  </div>
                  <div className="wo-pay-methods" role="radiogroup" aria-label={t("paymentMethod")}>
                    {(["cash", "digital"] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        role="radio"
                        aria-checked={payMethod === m}
                        data-testid={`wo-method-${m}`}
                        title={m === "digital" ? t("digitalHint") : undefined}
                        className={`pos-opt wo-pay-method${payMethod === m ? " is-active" : ""}`}
                        onClick={() => setPayMethod(m)}
                      >
                        <span className="pos-opt-icon" aria-hidden>
                          <OptIcon kind={m} />
                        </span>
                        {t(m)}
                      </button>
                    ))}
                  </div>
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
                  <p className="wo-hint mt-1.5">{t(payMethod === "digital" ? "woPaymentOnlineHint" : "woPaymentPendingHint")}</p>
                </section>
              </>
            ) : (
              <section className="wo-box wo-status-box">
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
                <p className="wo-hint" data-testid="wo-customer-chose">
                  {customerChose}
                </p>
                {soldSale && !saleCancelled ? (
                  <p className="wo-hint" data-testid="wo-sale-payment">
                    {t("paymentMethod")}: {t(soldSale.paymentMethod)} ·{" "}
                    {t(soldSale.paymentStatus === "pending" ? "paymentUnpaid" : "paymentPaid")}
                  </p>
                ) : null}
                {order.cancelReason && order.cancelReason !== "customer" ? (
                  <p className="wo-hint">{t("woReason").replace("{reason}", t(WO_REASON_KEY[order.cancelReason]))}</p>
                ) : null}
              </section>
            )}
            {/* Sticks to the column's bottom edge: a fade while more is below. */}
            <div className={`wo-side-more${sideMore ? " is-on" : ""}`} aria-hidden />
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
          ) : discountBlocked && !closingMsg ? (
            <p className="wo-warn mb-2.5" role="alert" data-testid="wo-discount-blocked">
              {t(claimed ? "woEdDiscNoPermFinish" : "woEdDiscNoPerm").replace(
                "{amount}",
                formatPkr(totals.discountAmount),
              )}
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
                // Both open the sale (OrderDetailSheet, its own permissions): change it there, or cancel it.
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn btn-ghost min-h-12"
                    title={t("woChangeOrderHint")}
                    data-testid="wo-change-sale"
                    onClick={() => onOpenSale?.(order)}
                  >
                    {t("woChangeOrder")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost wo-cancel-btn min-h-12"
                    title={t("woPosCancelSaleHint")}
                    data-testid="wo-cancel-sale"
                    onClick={() => onOpenSale?.(order)}
                  >
                    {t("woCancelOrder")}
                  </button>
                </div>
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
                  disabled={
                    busy || !readyIn || itemGone || Boolean(editProblem) || Boolean(closingMsg) || discountBlocked
                  }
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
          {canRun && !readyIn ? (
            // On a phone the times are further down: this takes them there.
            <button type="button" className="wo-pick-ready" data-testid="wo-pick-ready" onClick={showReadyIn}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.2 2" /></svg>
              {t("woPickReadyIn")}
            </button>
          ) : null}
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

      {dealEditor && editable ? (() => {
        // Above the dialog's panel (z-10) like the choice sheet: it is fixed, z-[55], inside this z-[70] root.
        const line = dealEditor.lineKey ? cur.lines.find((l) => l.key === dealEditor.lineKey) : undefined;
        if (dealEditor.lineKey && !line) return null;
        const product = dealEditor.mode === "deal" && line ? activeIds.get(line.productId) : undefined;
        if (dealEditor.mode === "deal" && (!product || product.type !== "bundle")) return null;
        return (
          <DealEditorSheet
            key={dealEditor.lineKey ?? "new"}
            mode={dealEditor.mode}
            product={product}
            line={line}
            menu={menuInOrder}
            categories={categories}
            canLowerPrices={canDiscount}
            imageOf={(productId, name) => {
              const p = productId ? activeIds.get(productId) : undefined;
              const cat = p ? categoryById.get(p.categoryId) : undefined;
              // ImageKit-resized (CLAUDE.md): the editor shows plain <img>.
              return cdnThumb(resolveProductImage(p?.imageUrl, p?.name ?? name, cat?.name), 320);
            }}
            onSave={applyDealEdit}
            onClose={() => setDealEditor(null)}
          />
        );
      })() : null}
    </div>
  );
}
