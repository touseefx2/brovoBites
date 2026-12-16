"use client";

import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import type {
  AppUser,
  Category,
  Customer,
  DealPick,
  DiscountType,
  Order,
  OrderItem,
  OrderType,
  PaymentMethod,
  Product,
  ShopSettings,
} from "@bravobites/domain";
import {
  amendOrderTotals,
  businessDayHoursFromSettings,
  canApplyDiscount,
  canCancelOrder,
  canDeleteOrder,
  canEditOrder,
  canMarkOrderPaid,
  canMarkOrderUnpaid,
  canRefundOrder,
  canRestoreOrder,
  canUndoRefund,
  checkDealPicks,
  CUSTOM_DEAL_ID,
  dealNeedsChoice,
  dealParts,
  dealPartsWithPicks,
  swapPicksInParts,
  DEFAULT_SETTINGS,
  formatOrderDateTime,
  formatOrderNumber,
  formatPhone,
  formatPkr,
  isOrderUnpaid,
  isPaymentMethod,
  isWebSale,
  lineTotal,
  money,
  orderItemKey,
  orderRefundableAmount,
  orderRefundedAmount,
  partsSignature,
  partText,
  phoneKey,
  picksFromParts,
  picksSignature,
} from "@bravobites/domain";
import { CustomerPicker } from "@/components/CustomerPicker";
import { onCustomersSnapshot } from "@/lib/customers";
import { useLocale } from "@/i18n/locale-context";
import { PcClockWrongError, pcClockBlocksSales, shopNow } from "@/lib/shop-clock";
import { mapFirebaseError } from "@/lib/errors";
import {
  fetchCategories,
  fetchProducts,
  orderItemsTotal,
  sanitizeOrderItems,
} from "@/lib/firestore";
import {
  enqueueOrderCancel,
  enqueueOrderDelete,
  enqueueOrderEdit,
  enqueueOrderPayment,
  enqueueOrderRefund,
  enqueueOrderRestore,
  enqueueOrderUnrefund,
  kickSync,
} from "@/lib/pos-queue";
import { buildReceiptHtml, printReceipt, receiptLabels, type ReceiptCopy } from "@/lib/print-receipt";
import { carryWebNote } from "@/lib/web-orders/web-note";
import { ReceiptPreview } from "@/components/ReceiptPreview";
import { usePrintPaymentStatus } from "@/lib/print-prefs";
import { reviewUrlOf } from "@/lib/review-request";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { DealEditorSheet, type DealEditResult } from "@/components/DealEditorSheet";
import { resolveProductImage } from "@/lib/menu-images";
import { OrderMenuPicker } from "@/components/OrderMenuPicker";
import { autoPicks, DealChoiceSheet, missingChoices } from "@/components/DealChoiceSheet";
import { useStockLookup } from "@/lib/use-stock-lookup";
import { cdnImageLoader, cdnThumb, isServedByImageKit } from "@/lib/image-cdn";
import { appendCustomDealItem } from "@/lib/cart-deal-edit";

/** Same breakpoint as Tailwind's lg: the menu sits beside the bill. */
const WIDE_QUERY = "(min-width: 1024px)";

function cloneItems(items: OrderItem[]): OrderItem[] {
  return items.map((i) => ({ ...i }));
}

function itemsEqual(a: OrderItem[], b: OrderItem[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, idx) => {
    const o = b[idx];
    return (
      o &&
      item.productId === o.productId &&
      item.variationId === o.variationId &&
      partsSignature(item.parts) === partsSignature(o.parts) &&
      item.qty === o.qty &&
      item.unitPrice === o.unitPrice
    );
  });
}

/**
 * A plain deal line put back with other parts (another drink picked): merged
 * into an identical plain line at the same price (qty added, notes joined),
 * else changed in place.
 */
function placePlainLine(list: OrderItem[], index: number, next: OrderItem): OrderItem[] {
  const twinAt = list.findIndex(
    (l, i) =>
      i !== index &&
      !l.changed &&
      l.productId === next.productId &&
      (l.variationId ?? "") === (next.variationId ?? "") &&
      l.unitPrice === next.unitPrice &&
      partsSignature(l.parts) === partsSignature(next.parts),
  );
  if (twinAt < 0) return list.map((l, i) => (i === index ? next : l));
  const twin = list[twinAt]!;
  const note =
    twin.note && next.note && twin.note !== next.note ? `${twin.note}; ${next.note}` : twin.note || next.note;
  const qty = twin.qty + next.qty;
  const merged: OrderItem = { ...twin, qty, lineTotal: lineTotal(twin.unitPrice, qty), ...(note ? { note } : {}) };
  return list.flatMap((l, i) => (i === index ? [] : i === twinAt ? [merged] : [l]));
}

/** Small photo for a picker row: ImageKit resizes it; anything else loads unchanged (never Vercel's optimizer). */
function pickerThumb(src: string): string {
  return isServedByImageKit(src) ? cdnImageLoader({ src, width: 128, quality: 75 }) : src;
}

function norm(s: string | undefined): string {
  return (s || "").trim();
}

/** Delivery charges controls for a saved order: its own fee is kept (Manual) unless it is the shop's fee (Auto). */
function dlvDraftFromOrder(order: Order, shopFee: number): { manual: boolean; amount: number } {
  if ((order.orderType ?? "dine-in") !== "delivery") return { manual: false, amount: 0 };
  const saved = money(order.deliveryCharges ?? 0);
  return saved === shopFee ? { manual: false, amount: 0 } : { manual: true, amount: saved };
}

/** Restore editable discount controls from a saved order (incl. legacy amount-only). */
function discountDraftFromOrder(order: Order): {
  type: DiscountType;
  value: number;
} {
  if (order.discountType && (order.discountValue ?? 0) > 0) {
    return { type: order.discountType, value: money(order.discountValue!) };
  }
  if ((order.discountAmount ?? 0) > 0) {
    return { type: "fixed", value: money(order.discountAmount!) };
  }
  return { type: "percent", value: 0 };
}

/** DealChoiceSheet with the order branch's stock (listener only while open). */
function OrderDealChoice({
  branchId,
  ...props
}: { branchId: string } & Omit<Parameters<typeof DealChoiceSheet>[0], "stock">) {
  const stock = useStockLookup(branchId);
  return <DealChoiceSheet {...props} stock={stock} />;
}

export function OrderDetailSheet({
  order: orderProp,
  user,
  settings,
  branchName,
  catalogProducts,
  catalogCategories,
  customers,
  onClose,
  onSaved,
  onDeleted,
}: {
  order: Order;
  user: AppUser;
  settings?: ShopSettings | null;
  /** Fallback when older orders have no stored branchName */
  branchName?: string;
  /**
   * When set (POS one-shot catalog), use these products instead of live fetch.
   * Admin pages omit this and still fetch once when opening the item picker.
   */
  catalogProducts?: Product[];
  /** Menu categories for the deal editor's tabs (optional — without them it shows "All"). */
  catalogCategories?: Category[];
  /**
   * Saved customers for the name field's picker (as at checkout). Screens that already
   * hold the list pass it; elsewhere the sheet loads it the first time the picker opens.
   */
  customers?: readonly Customer[];
  onClose: () => void;
  onSaved: (order: Order) => void;
  onDeleted: (orderId: string) => void;
}) {
  const { t, locale, dir } = useLocale();
  // A restore / refund undo keeps the sheet open on the result (to edit it
  // right away) until the parent hands in a copy that is at least as new.
  const [restoredOrder, setRestoredOrder] = useState<Order | null>(null);
  const order =
    restoredOrder &&
    restoredOrder.id === orderProp.id &&
    (orderProp.updatedAt ?? "") < (restoredOrder.updatedAt ?? "")
      ? restoredOrder
      : orderProp;
  const [draft, setDraft] = useState<OrderItem[]>(() => cloneItems(order.items));
  const [draftOrderType, setDraftOrderType] = useState<OrderType>(
    () => order.orderType ?? "dine-in",
  );
  const [draftPayment, setDraftPayment] = useState<PaymentMethod>(
    () => order.paymentMethod,
  );
  const [draftCustomerName, setDraftCustomerName] = useState(
    () => order.customerName ?? "",
  );
  const [draftCustomerPhone, setDraftCustomerPhone] = useState(
    () => order.customerPhone ?? "",
  );
  const [draftDeliveryAddress, setDraftDeliveryAddress] = useState(
    () => order.deliveryAddress ?? "",
  );
  const [draftTableNumber, setDraftTableNumber] = useState(
    () => order.tableNumber ?? "",
  );
  // No list handed in (admin screens): read it only once someone opens the picker.
  const [wantCustomers, setWantCustomers] = useState(false);
  const [loadedCustomers, setLoadedCustomers] = useState<Customer[] | null>(null);
  useEffect(() => {
    if (customers || !wantCustomers) return;
    return onCustomersSnapshot(setLoadedCustomers, () => setLoadedCustomers([]));
  }, [customers, wantCustomers]);
  const pickerCustomers = customers ?? loadedCustomers ?? [];
  const draftPhoneKey = phoneKey(draftCustomerPhone);
  const pickedCustomerId = useMemo(
    () =>
      draftPhoneKey
        ? pickerCustomers.find((c) => c.id === draftPhoneKey || c.altPhones?.includes(draftPhoneKey))?.id ?? null
        : null,
    [pickerCustomers, draftPhoneKey],
  );
  // A number typed here that belongs to a saved customer: this order joins them (by number).
  const numberChanged = Boolean(draftPhoneKey) && draftPhoneKey !== phoneKey(order.customerPhone ?? "");
  useEffect(() => {
    if (numberChanged) setWantCustomers(true);
  }, [numberChanged]);
  const linkedCustomer = numberChanged && pickedCustomerId
    ? pickerCustomers.find((c) => c.id === pickedCustomerId) ?? null
    : null;
  /** Same as checkout: a picked customer fills name, number and address. */
  function pickCustomer(c: Customer) {
    setDraftCustomerName(c.name);
    setDraftCustomerPhone(formatPhone(c.id));
    setDraftDeliveryAddress(c.addresses[0] ?? "");
  }
  const initialDiscount = discountDraftFromOrder(order);
  const [draftDiscountType, setDraftDiscountType] = useState<DiscountType>(
    () => initialDiscount.type,
  );
  const [draftDiscountValue, setDraftDiscountValue] = useState(
    () => initialDiscount.value,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [confirmUnrefund, setConfirmUnrefund] = useState(false);
  const [confirmSave, setConfirmSave] = useState(false);
  const [confirmRefund, setConfirmRefund] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [products, setProducts] = useState<Product[]>(() =>
    catalogProducts?.filter((p) => p.isActive) ?? [],
  );
  const [menuCategories, setMenuCategories] = useState<Category[]>(() => catalogCategories ?? []);
  const [productsLoading, setProductsLoading] = useState(false);
  const [refundFormOpen, setRefundFormOpen] = useState(false);
  const [refundAmt, setRefundAmt] = useState(0);
  const [refundReason, setRefundReason] = useState("");
  // Payment status is its own saved action — never part of the edit draft, so a
  // reprint can't print an unsaved status.
  const [payFormOpen, setPayFormOpen] = useState(false);
  const payMethodRef = useRef<HTMLDivElement>(null);
  const [payMethod, setPayMethod] = useState<PaymentMethod>(() => order.paymentMethod);
  const [confirmPaid, setConfirmPaid] = useState(false);
  const [confirmUnpaid, setConfirmUnpaid] = useState(false);
  const [successNotice, setSuccessNotice] = useState<{
    title: string;
    message: string;
    /** OK keeps the sheet open (restore: edit it next). */
    stay?: boolean;
  } | null>(null);
  const [printPreviewOpen, setPrintPreviewOpen] = useState(false);
  const [printCopies, setPrintCopies] = useState<Set<ReceiptCopy>>(() => {
    try {
      const saved = localStorage.getItem("pos:printCopies");
      if (saved) return new Set(JSON.parse(saved) as ReceiptCopy[]);
    } catch {}
    return new Set(["customer", "branch", "kitchen"]);
  });
  useEffect(() => {
    try { localStorage.setItem("pos:printCopies", JSON.stringify([...printCopies])); } catch {}
  }, [printCopies]);
  const [printPaymentStatus, setPrintPaymentStatus] = usePrintPaymentStatus();

  const resolvedBranch =
    (order.branchName || branchName || "").trim() || null;

  function showSuccess(title: string, message: string, stay = false) {
    setSuccessNotice({ title, message, stay });
  }

  function dismissSuccess() {
    const stay = successNotice?.stay;
    setSuccessNotice(null);
    if (!stay) onClose();
  }

  useEffect(() => {
    setDraft(cloneItems(order.items));
    setDraftOrderType(order.orderType ?? "dine-in");
    setDraftPayment(order.paymentMethod);
    setDraftCustomerName(order.customerName ?? "");
    setDraftCustomerPhone(order.customerPhone ?? "");
    setDraftDeliveryAddress(order.deliveryAddress ?? "");
    setDraftTableNumber(order.tableNumber ?? "");
    const d = discountDraftFromOrder(order);
    setDraftDiscountType(d.type);
    setDraftDiscountValue(d.value);
    setError(null);
    setPayMethod(isPaymentMethod(order.paymentMethod) ? order.paymentMethod : "cash");
    const fee = money(settings?.deliveryCharges ?? 0);
    const dlv = dlvDraftFromOrder(order, fee);
    setDlvManual(dlv.manual);
    setDlvAmount(dlv.amount);
    setDlvAutoFee(fee);
    // Settings arriving later must not reset a fee being typed: order only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order]);

  const shopDeliveryFee = money(settings?.deliveryCharges ?? 0);
  // Delivery charges, as at checkout: Auto = the shop's fee (Settings),
  // Manual = typed. Opened on the fee the order was sold with: Manual when it
  // differs from today's shop fee (a fee of 0 isn't stored — missing is 0).
  const [dlvManual, setDlvManual] = useState(() => dlvDraftFromOrder(order, shopDeliveryFee).manual);
  const [dlvAmount, setDlvAmount] = useState(() => dlvDraftFromOrder(order, shopDeliveryFee).amount);
  // Auto's fee is locked when chosen (as checkout locks it): a Settings change
  // arriving while the sheet is open never changes an untouched order.
  const [dlvAutoFee, setDlvAutoFee] = useState(() => shopDeliveryFee);
  const draftDeliveryCharges = useMemo(() => {
    if (draftOrderType !== "delivery") return 0;
    return dlvManual ? money(dlvAmount) : dlvAutoFee;
  }, [draftOrderType, dlvManual, dlvAmount, dlvAutoFee]);

  const itemsDirty = useMemo(
    () => !itemsEqual(sanitizeOrderItems(draft), sanitizeOrderItems(order.items)),
    [draft, order.items],
  );
  const metaDirty = useMemo(() => {
    const nextTable =
      draftOrderType === "dine-in" ? norm(draftTableNumber) : "";
    const nextAddress =
      draftOrderType === "delivery" ? norm(draftDeliveryAddress) : "";
    const savedDiscount = discountDraftFromOrder(order);
    return (
      (order.orderType ?? "dine-in") !== draftOrderType ||
      order.paymentMethod !== draftPayment ||
      norm(order.customerName) !== norm(draftCustomerName) ||
      norm(order.customerPhone) !== norm(draftCustomerPhone) ||
      norm(order.deliveryAddress) !== nextAddress ||
      norm(order.tableNumber) !== nextTable ||
      money(order.deliveryCharges ?? 0) !== draftDeliveryCharges ||
      savedDiscount.type !== draftDiscountType ||
      savedDiscount.value !== money(draftDiscountValue)
    );
  }, [
    order,
    draftOrderType,
    draftPayment,
    draftCustomerName,
    draftCustomerPhone,
    draftDeliveryAddress,
    draftTableNumber,
    draftDeliveryCharges,
    draftDiscountType,
    draftDiscountValue,
  ]);
  const dirty = itemsDirty || metaDirty;

  // Same math as the server-side amend, so the sheet can't preview a total
  // that differs from what gets saved.
  const draftTotals = useMemo(() => {
    const hasDiscount = draftDiscountValue > 0;
    return amendOrderTotals(
      {
        ...order,
        deliveryCharges: draftDeliveryCharges,
        discountType: hasDiscount ? draftDiscountType : null,
        discountValue: hasDiscount ? draftDiscountValue : 0,
        discountAmount: hasDiscount ? order.discountAmount : 0,
      },
      orderItemsTotal(draft),
    );
  }, [
    order,
    draft,
    draftDeliveryCharges,
    draftDiscountType,
    draftDiscountValue,
  ]);
  const draftSubtotal = draftTotals.subtotal;
  const taxAmount = draftTotals.taxAmount;
  const deliveryCharges = draftTotals.deliveryCharges;
  const discountAmount = draftTotals.discountAmount;
  const draftTotal = draftTotals.total;
  const isCancelled = order.status === "cancelled";
  const refundedSoFar = orderRefundedAmount(order);
  const refundableAmount = orderRefundableAmount(order);
  // A refunded order is locked: an edit would subtract the refunded items twice.
  const hasRefund = refundedSoFar > 0;
  const dayHours = businessDayHoursFromSettings(settings ?? null);
  // Staff: own order until its business day ends. They wait for the shop hours
  // (settings) to know that day, and for a sane PC clock — set back while
  // offline it could reopen a closed day. Checked again when confirming.
  const staffClockBlocked = user.role !== "owner" && pcClockBlocksSales();
  const staffWaitsForHours = user.role !== "owner" && !settings;
  const mayEditNow = () =>
    !staffWaitsForHours &&
    !(user.role !== "owner" && pcClockBlocksSales()) &&
    canEditOrder(user, order, shopNow().getTime(), dayHours);
  const mayCancelNow = () =>
    !staffWaitsForHours &&
    !(user.role !== "owner" && pcClockBlocksSales()) &&
    canCancelOrder(user, order, shopNow().getTime(), dayHours);
  const allowEdit = !isCancelled && !hasRefund && mayEditNow();
  const canEditDiscount =
    user.role === "owner" || user.permissions?.canApplyDiscount !== false;
  // Freeze discount when staff lack permission; otherwise same gate as POS.
  const discountAllowed =
    !canEditDiscount ||
    canApplyDiscount(
      user.role,
      draftDiscountType,
      draftDiscountValue,
      user.permissions,
    );
  const allowCancel = !isCancelled && mayCancelNow();
  const mayRestoreNow = () =>
    !staffWaitsForHours &&
    !(user.role !== "owner" && pcClockBlocksSales()) &&
    canRestoreOrder(user, order, shopNow().getTime(), dayHours);
  const allowRestore = isCancelled && mayRestoreNow();
  // Owner only: take a refund back (the order is a full sale again, editable).
  const allowUnrefund = canUndoRefund(user, order);
  const allowDelete = canDeleteOrder(user);
  const mayRefundNow = () =>
    !staffWaitsForHours &&
    !(user.role !== "owner" && pcClockBlocksSales()) &&
    canRefundOrder(user, order, shopNow().getTime(), dayHours);
  // Payment pending: no money came in, so nothing to refund (edit or cancel instead).
  const isUnpaid = isOrderUnpaid(order);
  const refundBlockedUnpaid = isUnpaid && refundableAmount > 0 && mayRefundNow();
  const allowRefund = !isCancelled && !isUnpaid && refundableAmount > 0 && mayRefundNow();
  // Any active staff of the branch may collect, on any day's order and anyone's.
  const allowMarkPaid = canMarkOrderPaid(user, order);
  const allowMarkUnpaid = canMarkOrderUnpaid(user, order);
  const amountDue = money(Math.max(0, order.total - refundedSoFar));
  const isAmended = Boolean(order.updatedAt) || dirty;

  const loadProducts = useCallback(async () => {
    if (products.length > 0) return;
    if (catalogProducts && catalogProducts.length > 0) {
      setProducts(catalogProducts.filter((p) => p.isActive));
      return;
    }
    setProductsLoading(true);
    try {
      // Menu is shared across branches (SHARED_MENU_ID) — do not filter by order.branchId.
      const [all, cats] = await Promise.all([
        fetchProducts(),
        catalogCategories?.length ? Promise.resolve(catalogCategories) : fetchCategories().catch(() => []),
      ]);
      setProducts(all.filter((p) => p.isActive));
      setMenuCategories(cats.filter((c) => c.isActive !== false));
    } catch {
      // silent — picker just shows empty
    } finally {
      setProductsLoading(false);
    }
  }, [products.length, catalogProducts, catalogCategories]);

  useEffect(() => {
    if (!catalogProducts) return;
    setProducts(catalogProducts.filter((p) => p.isActive));
  }, [catalogProducts]);
  useEffect(() => {
    if (catalogCategories?.length) setMenuCategories(catalogCategories);
  }, [catalogCategories]);

  function openPicker() {
    setPickerOpen(true);
    void loadProducts();
  }

  function addProduct(
    product: Product,
    variationId?: string,
    variationLabel?: string,
    price?: number,
    picked?: readonly DealPick[],
  ) {
    // A deal with a choice ("Chilled Drink"): ask which one, unless only one can be sold.
    const choosing = product.type === "bundle" && dealNeedsChoice(product);
    let picks: DealPick[] = [];
    if (choosing) {
      const raw = picked ?? autoPicks(product, products);
      if (!raw) {
        setDealChoice({ productId: product.id });
        return;
      }
      const checked = checkDealPicks(product, raw, { allowMissing: true });
      if (!checked.ok) return;
      picks = checked.picks;
    }
    const sig = picksSignature(picks);
    const unitPrice = price ?? product.basePrice;
    // A deal changed at the counter is its own line — a plain one is never merged into it.
    // The same deal with another drink is its own line too (receipt, kitchen, stock).
    const existing = draft.findIndex(
      (d) =>
        d.productId === product.id &&
        (d.variationId ?? "") === (variationId ?? "") &&
        !d.changed &&
        (!choosing || picksSignature(picksFromParts(product, d.parts)) === sig),
    );
    // Show the cashier which bill line it went to.
    setFlash((f) => ({ index: existing >= 0 ? existing : draft.length, n: (f?.n ?? 0) + 1 }));
    if (existing >= 0) {
      setQty(existing, draft[existing].qty + 1);
    } else {
      const parts = choosing ? dealPartsWithPicks(product, picks) : dealParts(product);
      setDraft((prev) => [
        ...prev,
        {
          productId: product.id,
          productName: product.name,
          variationId,
          variationLabel,
          unitPrice,
          qty: 1,
          lineTotal: unitPrice,
          ...(parts ? { parts, changed: false } : {}),
        },
      ]);
    }
  }

  /** The bill line the last menu tap went to (highlight + scrolled into view). */
  const [flash, setFlash] = useState<{ index: number; n: number } | null>(null);
  useEffect(() => {
    if (!flash) return;
    const el = document.querySelector<HTMLElement>(`[data-testid="order-detail-sheet"] [data-line="${flash.index}"]`);
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    // Once played, forget it: a later remove / split shifts the indexes.
    const timer = setTimeout(() => setFlash(null), 1300);
    return () => clearTimeout(timer);
  }, [flash]);

  /* ── Change a deal on a saved order (same editor as the POS cart) ── */
  const [dealEditIndex, setDealEditIndex] = useState<number | null>(null);
  /** "Custom deal": a new deal made from menu items at the counter's price (e.g. a web customer's call). */
  const [customDealOpen, setCustomDealOpen] = useState(false);
  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const categoryNameById = useMemo(() => new Map(menuCategories.map((c) => [c.id, c.name])), [menuCategories]);
  /** The editor's photos: ImageKit-resized (never full photos, never Vercel's optimizer). */
  function dealEditorImage(productId: string | undefined, name: string): string {
    const p = productId ? productById.get(productId) : undefined;
    return cdnThumb(resolveProductImage(p?.imageUrl, p?.name ?? name, p ? categoryNameById.get(p.categoryId) : undefined), 320);
  }

  function openCustomDeal() {
    setDealEditIndex(null);
    setCustomDealOpen(true);
    void loadProducts();
  }

  function addCustomDeal(result: DealEditResult) {
    setCustomDealOpen(false);
    const next = appendCustomDealItem(draft, result);
    if (next === draft) return;
    setDraft(next);
    // Show the cashier where it went.
    setFlash((f) => ({ index: next.length - 1, n: (f?.n ?? 0) + 1 }));
  }

  /** A deal line the editor can open: a custom deal, or a menu deal still on the menu. */
  function canCustomizeItem(item: OrderItem): boolean {
    if (item.productId === CUSTOM_DEAL_ID) return true;
    return productById.get(item.productId)?.type === "bundle";
  }

  // Wide screens (lg) show the menu beside the bill while editing; smaller
  // ones open it over the bill with "Add item".
  const [isWide, setIsWide] = useState(
    () => typeof window !== "undefined" && Boolean(window.matchMedia?.(WIDE_QUERY).matches),
  );
  useEffect(() => {
    const mq = window.matchMedia?.(WIDE_QUERY);
    if (!mq) return;
    const on = () => setIsWide(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  useEffect(() => {
    if (allowEdit && isWide) void loadProducts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowEdit, isWide]);

  // Deal lines need the menu to show a Customize button (POS has it already; admin loads it once).
  useEffect(() => {
    if (!allowEdit) return;
    if (order.items.some((i) => i.parts?.length || i.productId === CUSTOM_DEAL_ID)) void loadProducts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowEdit]);

  function applyOrderDealEdit(result: DealEditResult) {
    setFlash(null);
    const index = dealEditIndex;
    setDealEditIndex(null);
    if (index == null) return;
    setDraft((list) => {
      const target = list[index];
      if (!target) return list;
      const fields = (qty: number): OrderItem => ({
        productId: result.productId,
        productName: result.productName,
        unitPrice: result.unitPrice,
        qty,
        lineTotal: lineTotal(result.unitPrice, qty),
        parts: result.parts,
        changed: result.changed,
        ...(target.note ? { note: target.note } : {}),
      });
      // Back to the menu deal (or still it): only the drink may have been switched in the editor.
      if (!result.changed) {
        // A plain deal keeps the price it sold at; an undone changed deal takes the deal's price.
        const unitPrice = target.changed ? result.unitPrice : target.unitPrice;
        if (!target.changed && partsSignature(result.parts) === partsSignature(target.parts)) return list;
        const size = target.variationId ? { variationId: target.variationId, variationLabel: target.variationLabel } : {};
        // Plain deal ×3, drink switched: like any change in the editor, it is for one of them.
        if (!target.changed && target.qty > 1) {
          const one: OrderItem = { ...fields(1), ...size, unitPrice, lineTotal: lineTotal(unitPrice, 1), changed: false };
          const next = list.map((l, i) =>
            i === index ? { ...l, qty: l.qty - 1, lineTotal: lineTotal(l.unitPrice, l.qty - 1) } : l,
          );
          next.splice(index + 1, 0, one);
          return placePlainLine(next, index + 1, one);
        }
        const whole: OrderItem = {
          ...fields(target.qty),
          ...size,
          unitPrice,
          lineTotal: lineTotal(unitPrice, target.qty),
          changed: false,
        };
        return placePlainLine(list, index, whole);
      }
      // Plain deal ×3 → the change is for one of them: split it off.
      if (result.changed && !target.changed && target.qty > 1) {
        const next = list.map((l, i) =>
          i === index ? { ...l, qty: l.qty - 1, lineTotal: lineTotal(l.unitPrice, l.qty - 1) } : l,
        );
        next.splice(index + 1, 0, fields(1));
        return next;
      }
      return list.map((l, i) => (i === index ? fields(target.qty) : l));
    });
  }

  /* ── Deal choices ("Chilled Drink": Cola / Fizzup / Water) ── */
  /** The "which drink?" sheet: for a deal being added (no index) or a bill line (index). */
  const [dealChoice, setDealChoice] = useState<{ productId: string; index?: number } | null>(null);

  /** A plain menu deal line with a choice: what it still has to pick (empty = all picked). */
  function lineChoiceNeeded(item: OrderItem): string[] | null {
    if (item.changed || item.productId === CUSTOM_DEAL_ID) return null;
    const p = productById.get(item.productId);
    if (!p || p.type !== "bundle" || !dealNeedsChoice(p)) return null;
    return missingChoices(p, item.parts, products).map((g) => g.label);
  }

  // Units on the order as it was saved: a line sold before choices existed is not blocked.
  const savedQtyByKey = useMemo(() => {
    const m = new Map<string, number>();
    for (const i of order.items) m.set(orderItemKey(i), (m.get(orderItemKey(i)) ?? 0) + i.qty);
    return m;
  }, [order.items]);

  /** First bill line that adds deals still missing their pick — Save waits for it. */
  function lineMissingChoice(list: OrderItem[]): number {
    return list.findIndex(
      (item) =>
        (lineChoiceNeeded(item)?.length ?? 0) > 0 && item.qty > (savedQtyByKey.get(orderItemKey(item)) ?? 0),
    );
  }

  function openSave() {
    const missing = lineMissingChoice(draft);
    if (missing >= 0) {
      setError(t("dealChooseFirst"));
      setDealChoice({ productId: draft[missing]!.productId, index: missing });
      return;
    }
    setConfirmSave(true);
  }

  function applyDealChoice(picks: DealPick[]) {
    const open = dealChoice;
    setDealChoice(null);
    if (!open) return;
    const product = productById.get(open.productId);
    if (!product) return;
    setError(null);
    if (open.index == null) {
      addProduct(product, undefined, undefined, undefined, picks);
      return;
    }
    const index = open.index;
    setFlash(null);
    // Another drink for the whole line (as on the POS cart); a twin line takes it in.
    setDraft((list) => {
      const target = list[index];
      if (!target || target.productId !== product.id || target.changed) return list;
      // Only the drink (…) changes: the rest of the line stays as it was sold,
      // even if the menu deal changed since — stock moves just the swap.
      const parts = target.parts?.length ? swapPicksInParts(product, target.parts, picks) : dealPartsWithPicks(product, picks);
      if (!parts || partsSignature(parts) === partsSignature(target.parts)) return list;
      return placePlainLine(list, index, { ...target, parts, changed: false });
    });
  }

  /** Units of each product on the draft (badge on the menu cards). */
  const countByProduct = useMemo(() => {
    const m = new Map<string, number>();
    for (const i of draft) m.set(i.productId, (m.get(i.productId) ?? 0) + i.qty);
    return m;
  }, [draft]);

  function setQty(index: number, qty: number) {
    // A line removed: the flash index would point at the next one.
    if (Math.floor(qty) <= 0) setFlash(null);
    // A web sale's order note rides on a line: a line removed passes it on (slips keep it).
    setDraft((list) =>
      carryWebNote(
        list,
        list
          .map((item, i) => {
            if (i !== index) return item;
            const nextQty = Math.max(0, Math.floor(qty));
            return {
              ...item,
              qty: nextQty,
              lineTotal: lineTotal(money(item.unitPrice), nextQty),
            };
          })
          .filter((item) => item.qty > 0),
      ),
    );
  }

  function removeLine(index: number) {
    setFlash(null);
    setDraft((list) => carryWebNote(list, list.filter((_, i) => i !== index)));
  }

  async function onSave() {
    setError(null);
    // The day may have ended while the confirm dialog was open.
    if (!mayEditNow()) {
      setError(t("editWindowExpired"));
      setConfirmSave(false);
      return;
    }
    if (lineMissingChoice(draft) >= 0) {
      setError(t("dealChooseFirst"));
      setConfirmSave(false);
      return;
    }
    const nextItems = sanitizeOrderItems(draft);
    if (nextItems.length === 0) {
      setError(t("orderMustHaveItem"));
      setConfirmSave(false);
      return;
    }
    if (!discountAllowed) {
      setError(t("staffDiscountLimit"));
      setConfirmSave(false);
      return;
    }
    setBusy(true);
    try {
      const saved = await enqueueOrderEdit({
        order,
        items: nextItems,
        user,
        orderType: draftOrderType,
        paymentMethod: draftPayment,
        customerName: draftCustomerName,
        customerPhone: draftCustomerPhone,
        deliveryAddress:
          draftOrderType === "delivery" ? draftDeliveryAddress : "",
        tableNumber: draftOrderType === "dine-in" ? draftTableNumber : "",
        deliveryFee: draftDeliveryCharges,
        ...(canEditDiscount
          ? {
              discountType:
                draftDiscountValue > 0 ? draftDiscountType : null,
              discountValue: draftDiscountValue > 0 ? draftDiscountValue : 0,
            }
          : {}),
      });
      setConfirmSave(false);
      onSaved(saved);
      void kickSync();
      showSuccess(
        t("orderSavedSuccessTitle"),
        t("orderSavedSuccessBody").replace(
          "{n}",
          formatOrderNumber(saved.orderNumber),
        ),
      );
    } catch (e) {
      setError(mapFirebaseError(e, locale));
      setConfirmSave(false);
    } finally {
      setBusy(false);
    }
  }

  async function onDelete() {
    setBusy(true);
    setError(null);
    try {
      await enqueueOrderDelete({ order, user });
      setConfirmDelete(false);
      onDeleted(order.id);
      void kickSync();
      showSuccess(
        t("orderDeletedSuccessTitle"),
        t("orderDeletedSuccessBody").replace(
          "{n}",
          formatOrderNumber(order.orderNumber),
        ),
      );
    } catch (e) {
      setError(mapFirebaseError(e, locale));
      setConfirmDelete(false);
    } finally {
      setBusy(false);
    }
  }

  async function onCancel() {
    if (!mayCancelNow()) {
      setError(t("editWindowExpired"));
      setConfirmCancel(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const cancelled = await enqueueOrderCancel({ order, user });
      setConfirmCancel(false);
      onSaved(cancelled);
      void kickSync();
      showSuccess(
        t("orderCancelledSuccessTitle"),
        t("orderCancelledSuccessBody").replace(
          "{n}",
          formatOrderNumber(cancelled.orderNumber),
        ),
      );
    } catch (e) {
      setError(mapFirebaseError(e, locale));
      setConfirmCancel(false);
    } finally {
      setBusy(false);
    }
  }

  async function onRestore() {
    if (!mayRestoreNow()) {
      setError(t("editWindowExpired"));
      setConfirmRestore(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const restored = await enqueueOrderRestore({ order, user, hours: dayHours });
      setConfirmRestore(false);
      setRestoredOrder(restored);
      onSaved(restored);
      void kickSync();
      showSuccess(
        t("orderRestoredSuccessTitle"),
        t("orderRestoredSuccessBody").replace("{n}", formatOrderNumber(restored.orderNumber)),
        true,
      );
    } catch (e) {
      setError(e instanceof PcClockWrongError ? t("pcClockBlocked") : mapFirebaseError(e, locale));
      setConfirmRestore(false);
    } finally {
      setBusy(false);
    }
  }

  async function onUnrefund() {
    setBusy(true);
    setError(null);
    try {
      const after = await enqueueOrderUnrefund({ order, user });
      setConfirmUnrefund(false);
      setRestoredOrder(after);
      onSaved(after);
      void kickSync();
      showSuccess(
        t("refundUndoneSuccessTitle"),
        t("refundUndoneSuccessBody").replace("{n}", formatOrderNumber(after.orderNumber)),
        true,
      );
    } catch (e) {
      setError(e instanceof PcClockWrongError ? t("pcClockBlocked") : mapFirebaseError(e, locale));
      setConfirmUnrefund(false);
    } finally {
      setBusy(false);
    }
  }

  async function onRefund() {
    const amount = Math.min(money(refundAmt), refundableAmount);
    if (amount <= 0 || !refundReason.trim()) {
      setConfirmRefund(false);
      return;
    }
    // The day may have ended while the confirm dialog was open.
    if (!mayRefundNow()) {
      setError(t("editWindowExpired"));
      setConfirmRefund(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await enqueueOrderRefund({
        order,
        user,
        refundAmount: amount,
        refundReason: refundReason.trim(),
      });
      setConfirmRefund(false);
      setRefundFormOpen(false);
      onSaved(saved);
      void kickSync();
      showSuccess(
        t("refundSuccessTitle"),
        t("refundSuccessBody")
          .replace("{amount}", formatPkr(amount))
          .replace("{n}", formatOrderNumber(order.orderNumber)),
      );
    } catch (e) {
      setError(mapFirebaseError(e, locale));
      setConfirmRefund(false);
    } finally {
      setBusy(false);
    }
  }

  async function onPayment(to: "paid" | "pending") {
    setError(null);
    if (dirty) {
      setError(t("markPaidSaveFirst"));
      setConfirmPaid(false);
      setConfirmUnpaid(false);
      return;
    }
    setBusy(true);
    try {
      const saved = await enqueueOrderPayment({
        order,
        user,
        to,
        ...(to === "paid" ? { method: payMethod } : {}),
      });
      setConfirmPaid(false);
      setConfirmUnpaid(false);
      setPayFormOpen(false);
      onSaved(saved);
      void kickSync();
      // Same as the other actions: OK closes the sheet (parents don't all
      // swap in the saved order), reopening shows the new status.
      const parts = [`#${formatOrderNumber(saved.orderNumber)}`, formatPkr(amountDue)];
      if (to === "paid") parts.push(payLabelOf(payMethod));
      showSuccess(
        to === "paid" ? t("activityPaymentReceived") : t("activityPaymentSetPending"),
        parts.join(" · "),
      );
    } catch (e) {
      setError(e instanceof PcClockWrongError ? t("pcClockBlocked") : mapFirebaseError(e, locale));
      setConfirmPaid(false);
      setConfirmUnpaid(false);
    } finally {
      setBusy(false);
    }
  }

  function printSnapshot(): Order {
    const nextTable =
      draftOrderType === "dine-in" ? norm(draftTableNumber) : "";
    const nextAddress =
      draftOrderType === "delivery" ? norm(draftDeliveryAddress) : "";
    return dirty
      ? {
          ...order,
          items: sanitizeOrderItems(draft),
          orderType: draftOrderType,
          paymentMethod: draftPayment,
          ...(norm(draftCustomerName)
            ? { customerName: norm(draftCustomerName) }
            : { customerName: undefined }),
          ...(norm(draftCustomerPhone)
            ? { customerPhone: norm(draftCustomerPhone) }
            : { customerPhone: undefined }),
          ...(nextAddress
            ? { deliveryAddress: nextAddress }
            : { deliveryAddress: undefined }),
          ...(nextTable ? { tableNumber: nextTable } : { tableNumber: undefined }),
          subtotal: draftSubtotal,
          ...(taxAmount > 0 ? { taxAmount } : {}),
          ...(deliveryCharges > 0
            ? { deliveryCharges }
            : { deliveryCharges: undefined }),
          ...(discountAmount > 0
            ? {
                discountType: draftDiscountType,
                discountValue: draftDiscountValue,
                discountAmount,
              }
            : {
                discountType: undefined,
                discountValue: undefined,
                discountAmount: undefined,
              }),
          total: draftTotal,
        }
      : order;
  }

  function onPrint() {
    setPrintPreviewOpen(true);
  }

  function doPrint() {
    if (printCopies.size === 0) return;
    const snapshot = printSnapshot();
    printReceipt({
      order: snapshot,
      shopName: settings?.shopName ?? "Brovo Bites",
      branchName: resolvedBranch || undefined,
      softwareCompanyName:
        settings?.softwareCompanyName ?? DEFAULT_SETTINGS.softwareCompanyName,
      softwareCompanyPhone:
        settings?.softwareCompanyPhone ?? DEFAULT_SETTINGS.softwareCompanyPhone,
      labels: receiptLabels(t),
      reviewUrl: reviewUrlOf(settings),
      showReprint: Boolean(order.updatedAt) || dirty,
      dir,
      paper: settings?.receiptPaper,
      paperWidthMm: settings?.receiptPrintWidthMm,
      showPaymentStatus: printPaymentStatus,
      copies: [...printCopies] as ReceiptCopy[],
    });
    setPrintPreviewOpen(false);
  }

  const printPreviewHtml = useMemo(() => {
    if (!printPreviewOpen) return "";
    const snapshot = printSnapshot();
    return buildReceiptHtml({
      order: snapshot,
      shopName: settings?.shopName ?? "Brovo Bites",
      branchName: resolvedBranch || undefined,
      softwareCompanyName:
        settings?.softwareCompanyName ?? DEFAULT_SETTINGS.softwareCompanyName,
      softwareCompanyPhone:
        settings?.softwareCompanyPhone ?? DEFAULT_SETTINGS.softwareCompanyPhone,
      labels: receiptLabels(t),
      reviewUrl: reviewUrlOf(settings),
      showReprint: Boolean(order.updatedAt) || dirty,
      dir,
      paper: settings?.receiptPaper,
      paperWidthMm: settings?.receiptPrintWidthMm,
      showPaymentStatus: printPaymentStatus,
      copies: [...printCopies] as ReceiptCopy[],
    });
    // `order`: a payment change (no updatedAt) must refresh an open preview.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [printPreviewOpen, printCopies, printPaymentStatus, order, settings, dirty, draft, draftOrderType, draftPayment, draftCustomerName, draftCustomerPhone, draftDeliveryAddress, draftTableNumber, draftDiscountType, draftDiscountValue]);

  const typeOptions: { id: OrderType; label: string }[] = [
    { id: "dine-in", label: t("dineIn") },
    { id: "takeaway", label: t("takeaway") },
    { id: "pickup", label: t("pickup") },
    { id: "delivery", label: t("delivery") },
  ];
  const payOptions: { id: PaymentMethod; label: string }[] = [
    { id: "cash", label: t("cash") },
    { id: "card", label: t("card") },
    { id: "digital", label: t("digital") },
  ];

  const sectionTitle =
    "text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--gold-deep)]";
  const fieldLabel = "mb-1 flex items-baseline gap-1 text-[11px] font-semibold text-stone-600";
  const fieldInput =
    "min-h-11 w-full rounded-xl border border-stone-200 bg-white px-3 text-sm text-stone-900 outline-none transition placeholder:text-stone-400 focus:border-[var(--gold)] focus:ring-2 focus:ring-[var(--gold)]/25 disabled:opacity-60 pointer-coarse:text-base sm:pointer-fine:min-h-9";
  const segWrap = "flex gap-1 rounded-xl bg-stone-100 p-0.5 ring-1 ring-stone-200/80";
  const segBtn = (on: boolean) =>
    `min-h-8 flex-1 whitespace-nowrap rounded-lg px-2 text-[13px] font-semibold transition disabled:opacity-50 pointer-coarse:min-h-11 ${
      on
        ? "pos-seg-on"
        : "text-stone-600 hover:bg-white hover:text-stone-900"
    }`;
  const itemCount = draft.reduce((n, i) => n + i.qty, 0);
  const payLabelOf = (m: PaymentMethod) =>
    m === "card" ? t("card") : m === "digital" ? t("digital") : t("cash");
  // Cancelled: only a paid-later order still has something worth showing.
  const showPaymentRow = !isCancelled || Boolean(order.paidAt);

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-end justify-center bg-stone-950/60 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
        role="dialog"
        aria-modal="true"
      >
        <button
          type="button"
          className="absolute inset-0"
          aria-label={t("close")}
          onClick={() => {
            if (!busy) onClose();
          }}
        />
        <div
          className={`relative z-10 flex max-h-[min(96dvh,52rem)] w-full max-w-2xl flex-col overflow-hidden rounded-t-[1.25rem] bg-[#fff4e8] shadow-[0_24px_80px_rgba(0,0,0,0.4)] sm:max-h-[min(92dvh,52rem)] sm:rounded-[1.25rem] ${
            // Editing: a tall sheet; from lg the menu sits beside the bill (like the POS).
            allowEdit
              ? "h-[96dvh] sm:h-[min(92dvh,52rem)] lg:h-[min(94dvh,58rem)] lg:max-h-[min(94dvh,58rem)] lg:max-w-[min(96vw,86rem)]"
              : ""
          }`}
          data-testid="order-detail-sheet"
        >
          {/* Header — espresso rail: order #, status, who / when */}
          {/* Compact: one meta line, so the bill gets the height. */}
          <header className="modal-dark-head shrink-0 px-4 pb-2.5 pt-3 sm:px-5">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <span className="text-xs font-bold uppercase tracking-[0.2em] text-[#f0b028]">
                    {t("order")}
                  </span>
                  <h3
                    className="font-mono text-[1.35rem] font-bold leading-none tracking-tight text-[#fff4e8] sm:text-[1.5rem]"
                    dir="ltr"
                  >
                    #{formatOrderNumber(order.orderNumber)}
                  </h3>
                  {order.printedOrderNumber != null ? (
                    <span
                      className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#f0b028] ring-1 ring-[#f0b028]/40"
                      dir="ltr"
                      title={t("receiptNumber").replace("{n}", formatOrderNumber(order.printedOrderNumber))}
                    >
                      {t("receiptNumber").replace("{n}", formatOrderNumber(order.printedOrderNumber))}
                    </span>
                  ) : null}
                  {isCancelled ? (
                    <span className="rounded-full bg-red-500/20 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-red-200 ring-1 ring-red-400/40">
                      {t("cancelled")}
                    </span>
                  ) : order.updatedAt ? (
                    <span className="rounded-full bg-[rgba(240,176,40,0.14)] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#f6c95a] ring-1 ring-[rgba(240,176,40,0.35)]">
                      {t("amended")}
                    </span>
                  ) : null}
                  {isWebSale(order) ? (
                    <span
                      className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#f0b028] ring-1 ring-[#f0b028]/40"
                      title={t("woSaleBadgeTitle")}
                      data-testid="order-detail-web-badge"
                    >
                      {t("woSaleBadge")}
                    </span>
                  ) : null}
                  {isUnpaid ? (
                    <span className="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white ring-1 ring-red-300/50">
                      {t("paymentUnpaid")}
                    </span>
                  ) : null}
                  {(order.refundAmount ?? 0) > 0 ? (
                    <span
                      className="rounded-full bg-amber-400/15 px-2 py-0.5 text-[10px] font-bold tracking-wide text-amber-200 ring-1 ring-amber-300/35"
                      dir="ltr"
                    >
                      {t("refunded")}: {formatPkr(order.refundAmount!)}
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-xs leading-snug text-[#cbb3a0]">
                  <span dir="ltr" className="text-[#e9d5c1]">{formatOrderDateTime(order.createdAt)}</span>
                  {resolvedBranch ? (
                    <>
                      <span className="mx-1.5 text-[#8f7563]">·</span>
                      <span className="text-[#e9d5c1]">{resolvedBranch}</span>
                    </>
                  ) : null}
                  <span className="mx-1.5 text-[#8f7563]">·</span>
                  {t("orderByPrefix")}{" "}
                  <span className="font-semibold capitalize text-[#fff4e8]">
                    {order.createdByName || "—"}
                  </span>
                  {order.updatedByName && order.updatedAt ? (
                    <>
                      <span className="mx-1.5 text-[#8f7563]">·</span>
                      {isCancelled ? t("cancelledBy") : t("editedBy")}{" "}
                      <span className="font-semibold capitalize text-[#fff4e8]">
                        {order.updatedByName}
                      </span>
                    </>
                  ) : null}
                </p>
              </div>
              <button
                type="button"
                className="inline-flex size-9 shrink-0 items-center justify-center rounded-full pointer-coarse:size-11 border border-[rgba(240,176,40,0.28)] bg-white/10 text-[#fff4e8] transition hover:bg-[rgba(240,176,40,0.18)] hover:text-white disabled:opacity-50"
                disabled={busy}
                onClick={onClose}
                aria-label={t("close")}
              >
                <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden>
                  <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </header>

          <div className="flex min-h-0 flex-1">
          {/* Wide screens: the menu beside the bill — tap to add, like the POS. */}
          {allowEdit && isWide ? (
            <aside className="flex min-h-0 min-w-0 flex-1 flex-col border-e border-stone-200" aria-label={t("menu")}>
              <OrderMenuPicker
                products={products}
                categories={menuCategories}
                loading={productsLoading}
                countByProduct={countByProduct}
                disabled={busy}
                onAdd={addProduct}
              />
            </aside>
          ) : null}
          <div
            className={`flex min-h-0 min-w-0 flex-1 flex-col ${
              allowEdit && isWide ? "w-[26rem] flex-none xl:w-[29rem] 2xl:w-[32rem]" : ""
            }`}
          >
          {/* Bill — one scroll region: payment → items → order details */}
          <div className="min-h-0 flex-auto space-y-3 overflow-y-auto overscroll-contain px-3 py-3 sm:px-5">
            {error ? <div className="toast-error">{error}</div> : null}

            {showPaymentRow ? (
              <section
                className={`space-y-2 rounded-2xl border p-3 shadow-[0_1px_3px_rgba(42,20,14,0.05)] sm:px-4 ${
                  isUnpaid ? "border-red-200 bg-red-50/70" : "border-stone-200/80 bg-white"
                }`}
                data-testid="order-payment-row"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={sectionTitle}>{t("paymentStatusLabel")}</span>
                    {isUnpaid ? (
                      <span className="rounded-full bg-red-600 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-white">
                        {t("paymentUnpaid")}
                      </span>
                    ) : (
                      <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-emerald-700 ring-1 ring-emerald-200">
                        {t("paymentPaid")}
                      </span>
                    )}
                    {isUnpaid ? (
                      <span className="text-sm font-bold tabular-nums text-red-700" dir="ltr">
                        {formatPkr(amountDue)}
                      </span>
                    ) : null}
                    <span className="text-sm font-semibold text-stone-700" data-testid="order-pay-method">
                      {payLabelOf(draftPayment)}
                    </span>
                    {/* The choice itself is down in Order details: go there (any day's order the user may edit). */}
                    {allowEdit && !payFormOpen ? (
                      <button
                        type="button"
                        className="min-h-9 px-1 text-xs font-bold text-[var(--gold-deep)] underline underline-offset-2 disabled:opacity-50 pointer-coarse:min-h-11"
                        disabled={busy}
                        aria-label={t("changePaymentMethod")}
                        data-testid="order-pay-change"
                        onClick={() => {
                          const el = payMethodRef.current;
                          el?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
                          el?.scrollIntoView({ block: "center" });
                        }}
                      >
                        {t("woContactChange")}
                      </button>
                    ) : null}
                  </div>
                  {!payFormOpen && (allowMarkPaid || allowMarkUnpaid) ? (
                    <div className="flex flex-wrap gap-2">
                      {allowMarkPaid ? (
                        <button
                          type="button"
                          className="btn btn-sm gap-1.5"
                          style={{ minHeight: 36 }}
                          disabled={busy || dirty}
                          title={dirty ? t("markPaidSaveFirst") : undefined}
                          onClick={() => {
                            setError(null);
                            setPayMethod(isPaymentMethod(order.paymentMethod) ? order.paymentMethod : "cash");
                            setPayFormOpen(true);
                          }}
                        >
                          {t("markPaid")}
                        </button>
                      ) : null}
                      {allowMarkUnpaid ? (
                        <button
                          type="button"
                          className="inline-flex min-h-9 items-center justify-center rounded-xl border border-red-200 bg-white px-2.5 text-xs font-semibold text-red-600 transition hover:border-red-300 hover:bg-red-50 disabled:opacity-50 pointer-coarse:min-h-11"
                          disabled={busy || dirty}
                          title={dirty ? t("markPaidSaveFirst") : undefined}
                          onClick={() => {
                            setError(null);
                            setConfirmUnpaid(true);
                          }}
                        >
                          {t("markUnpaid")}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                {!isUnpaid && order.paidAt ? (
                  <p className="text-xs leading-snug text-stone-600">
                    {t("paidOnBy")
                      .replace("{date}", formatOrderDateTime(order.paidAt))
                      .replace("{method}", payLabelOf(order.paymentMethod))
                      .replace("{name}", order.paidByName || "—")}
                  </p>
                ) : null}
                {dirty && (allowMarkPaid || allowMarkUnpaid) ? (
                  <p className="text-[11px] leading-snug text-stone-500">{t("markPaidSaveFirst")}</p>
                ) : null}
                {payFormOpen && allowMarkPaid ? (
                  <div className="space-y-2">
                    <p className={fieldLabel}>{t("markPaidHow")}</p>
                    <div className={segWrap}>
                      {payOptions.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={busy}
                          aria-pressed={payMethod === opt.id}
                          onClick={() => setPayMethod(opt.id)}
                          className={segBtn(payMethod === opt.id)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm flex-1"
                        style={{ minHeight: 40 }}
                        disabled={busy}
                        onClick={() => setPayFormOpen(false)}
                      >
                        {t("cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm flex-[1.4]"
                        style={{ minHeight: 40 }}
                        disabled={busy || dirty}
                        onClick={() => setConfirmPaid(true)}
                      >
                        {busy ? t("saving") : t("markPaid")}
                      </button>
                    </div>
                  </div>
                ) : null}
              </section>
            ) : null}

            {!allowEdit ? (
              <section className="flex flex-wrap gap-1.5 rounded-2xl border border-stone-200/80 bg-white p-3 shadow-[0_1px_3px_rgba(42,20,14,0.05)]">
                <span className="pos-seg-on rounded-lg px-2.5 py-1 text-xs font-bold">
                  {draftOrderType === "takeaway"
                    ? t("takeaway")
                    : draftOrderType === "pickup"
                      ? t("pickup")
                      : draftOrderType === "delivery"
                        ? t("delivery")
                        : t("dineIn")}
                </span>
                <span className="pos-seg-on rounded-lg px-2.5 py-1 text-xs font-bold">
                  {draftPayment === "card"
                    ? t("card")
                    : draftPayment === "digital"
                      ? t("digital")
                      : t("cash")}
                </span>
                {norm(order.tableNumber) ? (
                  <span className="rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-xs font-semibold text-stone-800" dir="ltr">
                    T{norm(order.tableNumber)}
                  </span>
                ) : null}
                {norm(order.customerName) ? (
                  <span className="rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-xs font-semibold capitalize text-stone-800">
                    {norm(order.customerName)}
                  </span>
                ) : null}
                {norm(order.customerPhone) ? (
                  <span className="rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-xs font-semibold text-stone-800" dir="ltr">
                    {norm(order.customerPhone)}
                  </span>
                ) : null}
                {norm(order.deliveryAddress) ? (
                  <span className="flex max-w-full items-start gap-1.5 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-[13px] font-semibold leading-snug text-stone-800">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="mt-0.5 shrink-0" aria-hidden><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z" /><circle cx="12" cy="9.5" r="2.5" /></svg>
                    <span className="sr-only">{t("deliveryAddressLabel")}: </span>
                    <bdi className="min-w-0 break-words">{norm(order.deliveryAddress)}</bdi>
                  </span>
                ) : null}
              </section>
            ) : null}

            {/* Line items */}
            <section>
              <div className="mb-2 flex items-baseline justify-between px-1">
                <p className={sectionTitle}>{t("orderItemsTitle")}</p>
                <p className="text-xs font-medium text-stone-500" dir="ltr">
                  {itemCount} {t("itemsCount")}
                </p>
              </div>
              {draft.length === 0 ? (
                <p className="rounded-2xl border border-dashed border-stone-300 bg-white py-8 text-center text-sm text-stone-500">
                  {t("orderMustHaveItem")}
                </p>
              ) : (
                <ul className="divide-y divide-stone-100 overflow-hidden rounded-2xl border border-stone-200/80 bg-white shadow-[0_1px_3px_rgba(42,20,14,0.05)]">
                  {draft.map((item, index) => (
                    <li
                      key={`${item.productId}-${item.variationId ?? ""}-${index}`}
                      data-line={index}
                      className={`px-3 py-2.5 sm:px-4 ${
                        flash?.index === index ? (flash.n % 2 ? "order-line-flash" : "order-line-flash-b") : ""
                      }`}
                    >
                      {/* Name gets the full width; amount at the end (like the POS cart). */}
                      <div className="flex items-start gap-3">
                        <p className="line-clamp-2 min-w-0 flex-1 text-sm font-semibold leading-snug text-stone-900">
                          {item.productName}
                        </p>
                        <p className="shrink-0 text-sm font-bold tabular-nums text-stone-900" dir="ltr">
                          {formatPkr(lineTotal(item.unitPrice, item.qty))}
                        </p>
                      </div>
                      <div className="mt-0.5 flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          {item.variationLabel ? (
                            <span className="pos-variant-chip inline-flex max-w-full truncate">
                              {item.variationLabel}
                            </span>
                          ) : null}
                          <span className="text-[11px] tabular-nums text-stone-500" dir="ltr">
                            {item.qty} × {formatPkr(item.unitPrice)}
                          </span>
                        </div>
                        {item.parts?.length ? (
                          <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-stone-600">
                            {item.changed && item.productId !== CUSTOM_DEAL_ID ? (
                              <span className="pos-variant-chip me-1.5">{t("dealCustomized")}</span>
                            ) : null}
                            {item.parts.map(partText).join(" · ")}
                          </p>
                        ) : null}
                        {item.note ? (
                          <p className="mt-0.5 truncate text-[11px] italic text-stone-500">
                            ↳ {item.note}
                          </p>
                        ) : null}
                          {allowEdit ? (
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden">
                              {(() => {
                                // Menu deal with a choice ("Chilled Drink"): pick it, or switch the pick.
                                const needed = isCancelled ? null : lineChoiceNeeded(item);
                                if (!needed) return null;
                                return (
                                  <button
                                    type="button"
                                    className={`pos-cart-choose-btn${needed.length ? "" : " is-change"}`}
                                    disabled={busy}
                                    data-testid="order-line-choose"
                                    onClick={() => setDealChoice({ productId: item.productId, index })}
                                  >
                                    {needed.length ? (
                                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 8v5M12 16.5v.01" /><circle cx="12" cy="12" r="9" /></svg>
                                    ) : null}
                                    {needed.length
                                      ? t("dealChooseNeeded").replace("{label}", needed.join(", "))
                                      : t("dealChooseChange")}
                                  </button>
                                );
                              })()}
                              {!isCancelled && canCustomizeItem(item) ? (
                                <button
                                  type="button"
                                  className="pos-cart-customize-btn"
                                  disabled={busy}
                                  onClick={() => setDealEditIndex(index)}
                                >
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
                                  {t("customizeDeal")}
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                        {allowEdit ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <div className="inline-flex shrink-0 items-center rounded-full bg-stone-100 p-0.5 ring-1 ring-stone-200">
                              <button
                                type="button"
                                className="inline-flex size-8 items-center justify-center rounded-full text-lg font-semibold text-stone-700 transition hover:bg-white hover:shadow-sm disabled:opacity-40 pointer-coarse:size-10"
                                disabled={busy}
                                onClick={() => setQty(index, item.qty - 1)}
                                aria-label="−"
                              >
                                −
                              </button>
                              <span className="min-w-7 text-center text-sm font-bold tabular-nums text-stone-900">
                                {item.qty}
                              </span>
                              <button
                                type="button"
                                className="inline-flex size-8 items-center justify-center rounded-full text-lg font-semibold text-stone-700 transition hover:bg-white hover:shadow-sm disabled:opacity-40 pointer-coarse:size-10"
                                disabled={busy}
                                onClick={() => setQty(index, item.qty + 1)}
                                aria-label="+"
                              >
                                +
                              </button>
                            </div>
                            <button
                              type="button"
                              className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-stone-400 transition hover:bg-red-50 hover:text-red-600 disabled:opacity-40 pointer-coarse:size-10"
                              disabled={busy}
                              onClick={() => removeLine(index)}
                              aria-label={t("remove")}
                              title={t("remove")}
                            >
                              <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                                <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" strokeLinecap="round" strokeLinejoin="round" />
                              </svg>
                            </button>
                          </div>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {allowEdit && !isCancelled ? (
                <div className="mt-2 flex gap-2">
                  {!isWide ? (
                    <button
                      type="button"
                      data-testid="order-add-items"
                      className="inline-flex min-h-11 flex-[3] items-center justify-center gap-1.5 rounded-2xl border border-dashed border-[var(--gold)]/50 bg-white/60 text-sm font-semibold text-[var(--gold-deep)] transition hover:border-[var(--gold)] hover:bg-white disabled:opacity-50"
                      onClick={openPicker}
                      disabled={busy}
                    >
                      <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
                        <path d="M12 5v14M5 12h14" strokeLinecap="round" />
                      </svg>
                      {t("addItems")}
                    </button>
                  ) : null}
                  {/* A deal made at the counter (e.g. a web customer called: "add a burger and fries for Rs X"). */}
                  <button
                    type="button"
                    data-testid="order-add-custom-deal"
                    className="inline-flex min-h-11 flex-[2] items-center justify-center gap-1.5 rounded-2xl border border-dashed border-[var(--gold)]/50 bg-white/60 px-3 text-sm font-semibold text-[var(--gold-deep)] transition hover:border-[var(--gold)] hover:bg-white disabled:opacity-50"
                    onClick={openCustomDeal}
                    disabled={busy}
                  >
                    <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
                      <path d="M12 20h9" strokeLinecap="round" />
                      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {t("customDeal")}
                  </button>
                </div>
              ) : null}

            </section>

            {allowEdit ? (
              <section className="space-y-2.5 rounded-2xl border border-stone-200/80 bg-white p-3 shadow-[0_1px_3px_rgba(42,20,14,0.05)] sm:px-4">
                <p className={sectionTitle}>{t("orderDetailsTitle")}</p>
                {/* Beside the menu (lg) the bill column is narrow: one segment per row. */}
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-1">
                  <div>
                    <p className={fieldLabel}>{t("orderType")}</p>
                    <div className={segWrap}>
                      {typeOptions.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={busy}
                          aria-pressed={draftOrderType === opt.id}
                          onClick={() => {
                            setDraftOrderType(opt.id);
                            if (opt.id !== "delivery") setDraftDeliveryAddress("");
                            // Becoming a delivery now: Auto takes today's shop fee.
                            if (opt.id === "delivery" && draftOrderType !== "delivery") setDlvAutoFee(shopDeliveryFee);
                            if (opt.id !== "dine-in") setDraftTableNumber("");
                          }}
                          className={segBtn(draftOrderType === opt.id)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div ref={payMethodRef} data-testid="order-pay-options">
                    <p className={fieldLabel}>{t("paymentMethod")}</p>
                    <div className={segWrap}>
                      {payOptions.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={busy}
                          aria-pressed={draftPayment === opt.id}
                          onClick={() => setDraftPayment(opt.id)}
                          className={segBtn(draftPayment === opt.id)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="min-w-0">
                    <label htmlFor="order-edit-customer-name" className={fieldLabel}>
                      {t("customerNameLabel")}
                      <span className="font-normal text-stone-400">({t("fieldOptional")})</span>
                    </label>
                    <div className="order-sheet-cust relative">
                      <input
                        id="order-edit-customer-name"
                        className={`${fieldInput} pe-12`}
                        value={draftCustomerName}
                        disabled={busy}
                        autoComplete="off"
                        placeholder={t("customerNamePlaceholder")}
                        onChange={(e) => setDraftCustomerName(e.target.value)}
                      />
                      {/* Saved customers, as at checkout: search by name or number, pick to fill. */}
                      {!busy ? (
                        <CustomerPicker
                          className="pointer-events-none absolute inset-0"
                          customers={pickerCustomers}
                          onPick={pickCustomer}
                          selectedId={pickedCustomerId}
                          onOpen={() => setWantCustomers(true)}
                          loading={!customers && loadedCustomers === null}
                        />
                      ) : null}
                    </div>
                  </div>
                  <label className="block min-w-0">
                    <span className={fieldLabel}>
                      {t("customerPhoneLabel")}
                      <span className="font-normal text-stone-400">({t("fieldOptional")})</span>
                    </span>
                    <input
                      className={`${fieldInput} tabular-nums`}
                      value={draftCustomerPhone}
                      disabled={busy}
                      inputMode="tel"
                      autoComplete="tel"
                      dir="ltr"
                      placeholder={t("customerPhonePlaceholder")}
                      onChange={(e) => setDraftCustomerPhone(e.target.value)}
                    />
                    {linkedCustomer ? (
                      <span className="mt-1 block text-xs text-emerald-800" data-testid="order-edit-linked-customer">
                        <span className="font-semibold">
                          {t("customerLinked").replace("{name}", linkedCustomer.name || t("customerNoName"))}
                        </span>{" "}
                        · {t("customerLinkedHint")}
                        {linkedCustomer.name &&
                        linkedCustomer.name.trim().toLowerCase() !== draftCustomerName.trim().toLowerCase() ? (
                          <>
                            {" "}
                            <button
                              type="button"
                              className="font-semibold text-[var(--gold-deep)] underline"
                              disabled={busy}
                              onClick={() => setDraftCustomerName(linkedCustomer.name)}
                            >
                              {t("customerUseTheirName")}
                            </button>
                          </>
                        ) : null}
                      </span>
                    ) : null}
                  </label>
                  {draftOrderType === "dine-in" ? (
                    <label className="block min-w-0">
                      <span className={fieldLabel}>
                        {t("tableNumberLabel")}
                        <span className="font-normal text-stone-400">({t("fieldOptional")})</span>
                      </span>
                      <input
                        className={`${fieldInput} tabular-nums`}
                        value={draftTableNumber}
                        disabled={busy}
                        inputMode="numeric"
                        dir="ltr"
                        placeholder="T#"
                        onChange={(e) => setDraftTableNumber(e.target.value)}
                      />
                    </label>
                  ) : null}
                  {draftOrderType === "delivery" ? (
                    <label className="block min-w-0 sm:col-span-2">
                      <span className={fieldLabel}>
                        {t("deliveryAddressLabel")}
                        <span className="font-normal text-stone-400">({t("fieldOptional")})</span>
                      </span>
                      <input
                        className={fieldInput}
                        value={draftDeliveryAddress}
                        disabled={busy}
                        autoComplete="street-address"
                        maxLength={160}
                        placeholder={t("deliveryAddressPlaceholder")}
                        onChange={(e) => setDraftDeliveryAddress(e.target.value)}
                      />
                    </label>
                  ) : null}
                  {draftOrderType === "delivery" ? (
                    <div className="min-w-0 sm:col-span-2" data-testid="order-dlv">
                      <p className={fieldLabel}>{t("deliveryCharges")}</p>
                      {/* Same shape as checkout: Auto | Manual, then the amount. */}
                      <div className="flex gap-2">
                        <div
                          className="grid shrink-0 grid-cols-2 gap-0.5 rounded-xl bg-stone-100 p-1 ring-1 ring-stone-200/80"
                          role="radiogroup"
                          aria-label={t("deliveryCharges")}
                        >
                          {([false, true] as const).map((manual) => (
                            <button
                              key={manual ? "manual" : "auto"}
                              type="button"
                              role="radio"
                              disabled={busy}
                              aria-checked={dlvManual === manual}
                              title={manual ? t("manualDeliveryCharges") : t("autoDeliveryCharges")}
                              data-testid={manual ? "order-dlv-manual" : "order-dlv-auto"}
                              className={`h-9 min-w-10 rounded-lg px-2.5 text-xs font-extrabold transition pointer-coarse:h-11 pointer-coarse:min-w-11 ${
                                dlvManual === manual ? "pos-seg-on" : "text-stone-600 hover:bg-white hover:text-stone-900"
                              }`}
                              onClick={() => {
                                if (dlvManual === manual) return;
                                setDlvManual(manual);
                                // Auto chosen now: today's shop fee.
                                if (!manual) setDlvAutoFee(shopDeliveryFee);
                                // Manual starts from the fee shown now, ready to change.
                                if (manual) setDlvAmount(draftDeliveryCharges);
                              }}
                            >
                              {manual ? t("dlvManual") : t("dlvAuto")}
                            </button>
                          ))}
                        </div>
                        <div className="relative min-w-0 flex-1">
                          {dlvManual ? (
                            <>
                              <input
                                type="text"
                                inputMode="decimal"
                                disabled={busy}
                                value={dlvAmount || ""}
                                placeholder="0"
                                onChange={(e) => {
                                  const raw = e.target.value.replace(/[^\d.]/g, "");
                                  setDlvAmount(Math.max(0, Number(raw) || 0));
                                }}
                                className={`${fieldInput} pe-9 tabular-nums`}
                                dir="ltr"
                                aria-label={t("manualDeliveryCharges")}
                                data-testid="order-dlv-amount"
                              />
                              {dlvAmount ? (
                                <button
                                  type="button"
                                  disabled={busy}
                                  className="absolute end-1 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-full text-stone-500 hover:bg-stone-100 hover:text-stone-900 disabled:opacity-50 pointer-coarse:end-0 pointer-coarse:size-11"
                                  aria-label={t("clear")}
                                  onClick={() => setDlvAmount(0)}
                                >
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
                                    <path d="M18 6 6 18M6 6l12 12" />
                                  </svg>
                                </button>
                              ) : null}
                            </>
                          ) : (
                            // Auto: the shop's delivery fee (Settings), read-only.
                            <p
                              className={`${fieldInput} flex items-center justify-between gap-2 bg-stone-50 text-stone-700`}
                              data-testid="order-dlv-auto-amount"
                            >
                              <span className="font-semibold tabular-nums" dir="ltr">{formatPkr(dlvAutoFee)}</span>
                              <span className="truncate text-[11px] font-medium text-stone-500">{t("autoDeliveryCharges")}</span>
                            </p>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : null}
                  {canEditDiscount ? (
                    // Full row: the segment + amount need the width (narrow bill column).
                    <div className={`min-w-0 ${draftOrderType === "delivery" ? "sm:col-span-2" : ""}`}>
                      <p className={fieldLabel}>{t("discount")}</p>
                      <div className="flex gap-2">
                        <div className="grid shrink-0 grid-cols-2 gap-0.5 rounded-xl bg-stone-100 p-1 ring-1 ring-stone-200/80">
                          {(["percent", "fixed"] as const).map((dt) => (
                            <button
                              key={dt}
                              type="button"
                              disabled={busy}
                              aria-pressed={draftDiscountType === dt}
                              className={`h-9 min-w-10 rounded-lg px-2 text-sm font-bold transition pointer-coarse:h-11 pointer-coarse:min-w-11 ${
                                draftDiscountType === dt
                                  ? "pos-seg-on"
                                  : "text-stone-600 hover:bg-white hover:text-stone-900"
                              }`}
                              onClick={() => {
                                setDraftDiscountType(dt);
                                setDraftDiscountValue(0);
                              }}
                            >
                              {dt === "percent" ? "%" : "Rs"}
                            </button>
                          ))}
                        </div>
                        <div className="relative min-w-0 flex-1">
                          <input
                            type="text"
                            inputMode="decimal"
                            disabled={busy}
                            value={draftDiscountValue || ""}
                            placeholder="0"
                            onChange={(e) => {
                              const raw = e.target.value.replace(/[^\d.]/g, "");
                              const n = Math.max(0, Number(raw) || 0);
                              const capped =
                                draftDiscountType === "percent"
                                  ? Math.min(100, n)
                                  : Math.min(draftSubtotal, n);
                              setDraftDiscountValue(capped);
                            }}
                            className={`${fieldInput} pe-9 tabular-nums`}
                            dir="ltr"
                            aria-label={t("discount")}
                          />
                          {draftDiscountValue ? (
                            <button
                              type="button"
                              disabled={busy}
                              className="absolute end-1 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-full text-stone-500 hover:bg-stone-100 hover:text-stone-900 disabled:opacity-50 pointer-coarse:end-0 pointer-coarse:size-11"
                              aria-label={t("clear")}
                              onClick={() => setDraftDiscountValue(0)}
                            >
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
                                <path d="M18 6 6 18M6 6l12 12" />
                              </svg>
                            </button>
                          ) : null}
                        </div>
                      </div>
                      {!discountAllowed ? (
                        <p className="mt-1 text-[11px] leading-snug text-red-600">
                          {t("staffDiscountLimit")}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </section>
            ) : null}
          </div>

          {/* Footer — totals, primary actions, then secondary (refund / cancel / delete) */}
          <footer
            className={`border-t border-stone-200 bg-white px-4 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] pt-3 sm:px-6 ${
              refundFormOpen
                ? "min-h-0 max-h-[min(58dvh,26rem)] shrink overflow-y-auto overscroll-contain"
                : "shrink-0"
            }`}
          >
            {!refundFormOpen &&
            (taxAmount > 0 || deliveryCharges > 0 || discountAmount > 0) ? (
              <div className="mb-1.5 space-y-0.5 text-xs text-stone-500">
                <div className="flex justify-between gap-3">
                  <span>{t("subtotal")}</span>
                  <span className="font-medium tabular-nums text-stone-700" dir="ltr">
                    {formatPkr(draftSubtotal)}
                  </span>
                </div>
                {taxAmount > 0 ? (
                  <div className="flex justify-between gap-3">
                    <span>{t("tax")}</span>
                    <span className="font-medium tabular-nums text-stone-700" dir="ltr">
                      {formatPkr(taxAmount)}
                    </span>
                  </div>
                ) : null}
                {deliveryCharges > 0 ? (
                  <div className="flex justify-between gap-3">
                    <span>{t("deliveryCharges")}</span>
                    <span className="font-medium tabular-nums text-stone-700" dir="ltr">
                      {formatPkr(deliveryCharges)}
                    </span>
                  </div>
                ) : null}
                {discountAmount > 0 ? (
                  <div className="flex justify-between gap-3 text-red-600">
                    <span>
                      {t("discount")}
                      {draftDiscountType === "percent" && draftDiscountValue > 0
                        ? ` (${draftDiscountValue}%)`
                        : ""}
                    </span>
                    <span className="font-medium tabular-nums" dir="ltr">
                      {"−"}
                      {formatPkr(discountAmount)}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className="mb-2.5 flex items-center justify-between gap-3 border-t border-dashed border-stone-200 pt-1.5">
              <p className="text-sm font-bold text-stone-900">{t("total")}</p>
              <p className="text-xl font-extrabold tabular-nums tracking-tight text-stone-900" dir="ltr">
                {formatPkr(draftTotal)}
              </p>
            </div>

            {!refundFormOpen ? (
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm flex-1 gap-2"
                  style={{ minHeight: 40 }}
                  disabled={busy}
                  onClick={onPrint}
                >
                  <svg className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                    <path d="M6 9V2h12v7M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M6 14h12v8H6z" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  {isAmended ? t("reprint") : t("printBill")}
                </button>
                {!isCancelled && allowEdit ? (
                  <button
                    type="button"
                    className="btn btn-sm flex-[1.6] gap-2"
                    style={{ minHeight: 40 }}
                    disabled={busy || !dirty || draft.length === 0 || !discountAllowed}
                    onClick={openSave}
                  >
                    <svg className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                      <path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z" strokeLinecap="round" strokeLinejoin="round" />
                      <path d="M17 21v-8H7v8M7 3v5h8" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {busy ? t("saving") : t("saveOrder")}
                  </button>
                ) : null}
              </div>
            ) : null}

            {!refundFormOpen && allowUnrefund ? (
              <div
                className="mt-2 flex flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50/80 p-3 sm:flex-row sm:items-center sm:justify-between dark:border-amber-400/30 dark:bg-amber-950/40"
                data-testid="order-refunded-panel"
              >
                <p className="text-xs font-medium leading-snug text-amber-900 dark:text-amber-100">
                  {t("refundedOrderHint").replace("{amount}", formatPkr(refundedSoFar))}
                </p>
                <button
                  type="button"
                  className="inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-amber-600 px-4 text-sm font-bold text-white shadow-sm transition hover:bg-amber-700 disabled:opacity-50 pointer-coarse:min-h-11"
                  disabled={busy}
                  onClick={() => {
                    setError(null);
                    setConfirmUnrefund(true);
                  }}
                  data-testid="order-undo-refund"
                >
                  <svg className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M3 12a9 9 0 1 0 3-6.7" />
                    <path d="M3 4v5h5" />
                  </svg>
                  {t("undoRefund")}
                </button>
              </div>
            ) : !refundFormOpen && !isCancelled && !allowEdit && !staffWaitsForHours ? (
              <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-center text-xs font-medium text-amber-800">
                {hasRefund
                  ? t("orderRefundedNoEdit")
                  : order.createdBy !== user.uid ||
                      user.permissions?.canEditOrders === false
                    ? t("staffNoEditOrder")
                    : staffClockBlocked
                      ? t("pcClockBlocked")
                      : t("editWindowExpired")}
              </p>
            ) : null}

            {!refundFormOpen && !isCancelled && refundBlockedUnpaid ? (
              <p className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-center text-xs font-medium text-red-700">
                {t("unpaidRefundBlocked")}
              </p>
            ) : null}

            {!refundFormOpen && isCancelled ? (
              <div
                className="mt-2 flex flex-col gap-2 rounded-xl border border-teal-200 bg-teal-50/70 p-3 sm:flex-row sm:items-center sm:justify-between dark:border-teal-400/30 dark:bg-teal-950/40"
                data-testid="order-cancelled-panel"
              >
                <p className="text-xs font-medium leading-snug text-teal-900 dark:text-teal-100">
                  {allowRestore
                    ? t("cancelledOrderHint")
                    : staffClockBlocked
                      ? t("pcClockBlocked")
                      : t("orderCancelledSuccessTitle")}
                </p>
                {allowRestore ? (
                  <button
                    type="button"
                    className="inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-teal-700 px-4 text-sm font-bold text-white shadow-sm transition hover:bg-teal-800 disabled:opacity-50 pointer-coarse:min-h-11"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setConfirmRestore(true);
                    }}
                    data-testid="order-restore"
                  >
                    <svg className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M3 12a9 9 0 1 0 3-6.7" />
                      <path d="M3 4v5h5" />
                    </svg>
                    {t("restoreOrder")}
                  </button>
                ) : null}
              </div>
            ) : null}

            {!refundFormOpen && (allowRefund || allowCancel || allowDelete) ? (
              <div className="mt-2.5 border-t border-stone-100 pt-2.5">
                {/* Labelled so "Cancel" reads as cancelling the ORDER, not closing this popup (✕ does that). */}
                <p className="mb-1.5 text-[10px] font-bold uppercase tracking-[0.16em] text-stone-400">
                  {t("orderActions")}
                </p>
                {/* One row: short visible words, full names for screen readers. */}
                <div className="grid auto-cols-fr grid-flow-col gap-2">
                  {allowRefund ? (
                    <button
                      type="button"
                      className="inline-flex min-h-9 items-center justify-center gap-1 rounded-xl pointer-coarse:min-h-11 border border-amber-200 bg-amber-50/60 whitespace-nowrap px-1.5 text-xs font-semibold text-amber-800 transition hover:border-amber-300 hover:bg-amber-50 disabled:opacity-50 sm:text-[13px]"
                      disabled={busy}
                      aria-label={t("refundOrder")}
                      onClick={() => {
                        setRefundAmt(refundableAmount);
                        setRefundReason("");
                        setRefundFormOpen(true);
                      }}
                    >
                      <svg className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M9 14 4 9l5-5" />
                        <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
                      </svg>
                      {t("refundShort")}
                    </button>
                  ) : null}
                  {allowCancel ? (
                    <button
                      type="button"
                      className="inline-flex min-h-9 items-center justify-center gap-1 rounded-xl pointer-coarse:min-h-11 border border-orange-300 bg-orange-50 whitespace-nowrap px-1.5 text-xs font-semibold text-orange-700 transition hover:border-orange-400 hover:bg-orange-100 disabled:opacity-50 sm:text-[13px]"
                      disabled={busy}
                      onClick={() => setConfirmCancel(true)}
                    >
                      <svg className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                        <circle cx="12" cy="12" r="9" />
                        <path d="m5.7 5.7 12.6 12.6" />
                      </svg>
                      {t("cancelOrderShort")}
                    </button>
                  ) : null}
                  {allowDelete ? (
                    <button
                      type="button"
                      className="inline-flex min-h-9 items-center justify-center gap-1 rounded-xl pointer-coarse:min-h-11 border border-red-200 whitespace-nowrap bg-white px-1.5 text-xs font-semibold text-red-600 transition hover:border-red-300 hover:bg-red-50 disabled:opacity-50 sm:text-[13px]"
                      disabled={busy}
                      aria-label={t("deleteOrder")}
                      onClick={() => setConfirmDelete(true)}
                    >
                      <svg className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
                      </svg>
                      {t("deleteShort")}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {refundFormOpen ? (
              <div className="space-y-3 rounded-2xl border border-amber-200 bg-amber-50/50 p-3 sm:p-4">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-amber-800">
                    {t("refund")}
                  </p>
                  {refundedSoFar > 0 ? (
                    <p className="text-[11px] font-medium text-stone-500" dir="ltr">
                      {t("alreadyRefunded")}: {formatPkr(refundedSoFar)}
                    </p>
                  ) : null}
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block">
                    <span className={fieldLabel}>
                      {t("refundAmount")}
                      <span className="font-normal text-stone-400" dir="ltr">
                        (max {formatPkr(refundableAmount)})
                      </span>
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={refundableAmount}
                      value={refundAmt || ""}
                      onChange={(e) =>
                        setRefundAmt(
                          Math.min(
                            refundableAmount,
                            Math.max(0, Number(e.target.value) || 0),
                          ),
                        )
                      }
                      className={`${fieldInput} font-semibold tabular-nums`}
                      dir="ltr"
                    />
                  </label>
                  <label className="block">
                    <span className={fieldLabel}>{t("refundReason")}</span>
                    <input
                      type="text"
                      value={refundReason}
                      onChange={(e) => setRefundReason(e.target.value)}
                      placeholder={t("refundReasonPlaceholder")}
                      className={fieldInput}
                    />
                  </label>
                </div>

                <p className="rounded-lg bg-white px-3 py-2 text-xs leading-snug text-stone-600 ring-1 ring-amber-200/70">
                  {money(refundAmt) > 0 && money(refundAmt) >= refundableAmount
                    ? t("refundFullStockHint")
                    : t("refundPartialStockHint")}
                </p>

                <div className="flex gap-2">
                  <button
                    type="button"
                    className="btn btn-ghost min-h-11 flex-1"
                    disabled={busy}
                    onClick={() => setRefundFormOpen(false)}
                  >
                    {t("cancel")}
                  </button>
                  <button
                    type="button"
                    className="btn min-h-11 flex-[1.4]"
                    disabled={
                      busy ||
                      refundAmt <= 0 ||
                      refundAmt > refundableAmount ||
                      !refundReason.trim()
                    }
                    onClick={() => setConfirmRefund(true)}
                  >
                    {busy ? t("saving") : t("confirmRefund")}
                  </button>
                </div>
              </div>
            ) : null}
          </footer>
          </div>
          </div>

          {/* Smaller screens: the menu covers the sheet; Done goes back to the bill. */}
          {allowEdit && pickerOpen && !isWide ? (
            <div className="absolute inset-0 z-20 flex flex-col">
              <OrderMenuPicker
                products={products}
                categories={menuCategories}
                loading={productsLoading}
                countByProduct={countByProduct}
                disabled={busy}
                onAdd={addProduct}
                onDone={() => setPickerOpen(false)}
                addedCount={itemCount}
              />
            </div>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={confirmUnrefund}
        title={t("undoRefundTitle")}
        message={[
          t("confirmUndoRefund"),
          order.paymentMethod === "cash" ? t("undoRefundCashNote").replace("{amount}", formatPkr(refundedSoFar)) : "",
          refundableAmount <= 0 ? t("undoRefundStockNote") : "",
        ]
          .filter(Boolean)
          .join(" ")}
        confirmLabel={t("undoRefund")}
        cancelLabel={t("no")}
        busy={busy}
        focusConfirm
        onCancel={() => {
          if (!busy) setConfirmUnrefund(false);
        }}
        onConfirm={() => void onUnrefund()}
      />

      <ConfirmDialog
        open={confirmRestore}
        title={t("restoreOrderTitle")}
        message={
          // isUnpaid is always false on a cancelled order: test the field (a
          // restored credit sale adds no cash to the drawer).
          order.paymentMethod === "cash" && order.paymentStatus !== "pending"
            ? `${t("confirmRestoreOrder")} ${t("restoreOrderCashNote")}`
            : t("confirmRestoreOrder")
        }
        confirmLabel={t("restoreOrder")}
        cancelLabel={t("no")}
        busy={busy}
        focusConfirm
        onCancel={() => {
          if (!busy) setConfirmRestore(false);
        }}
        onConfirm={() => void onRestore()}
      />

      <ConfirmDialog
        open={confirmSave}
        title={t("saveOrderTitle")}
        message={t("confirmSaveOrder")}
        confirmLabel={t("yes")}
        cancelLabel={t("no")}
        busy={busy}
        focusConfirm
        onCancel={() => {
          if (!busy) setConfirmSave(false);
        }}
        onConfirm={() => void onSave()}
      />

      <ConfirmDialog
        open={confirmRefund}
        title={t("confirmRefundTitle")}
        message={t("confirmRefundBody").replace(
          "{amount}",
          formatPkr(Math.min(money(refundAmt), refundableAmount)),
        )}
        confirmLabel={t("yes")}
        cancelLabel={t("no")}
        busy={busy}
        danger
        focusConfirm
        onCancel={() => {
          if (!busy) setConfirmRefund(false);
        }}
        onConfirm={() => void onRefund()}
      />

      <ConfirmDialog
        open={confirmCancel}
        title={t("cancelOrderTitle")}
        message={
          isUnpaid
            ? `${t("confirmCancelOrder")} ${t("unpaidCancelNoCash")}`
            : t("confirmCancelOrder")
        }
        confirmLabel={t("yes")}
        cancelLabel={t("no")}
        busy={busy}
        danger
        onCancel={() => {
          if (!busy) setConfirmCancel(false);
        }}
        onConfirm={() => void onCancel()}
      />

      <ConfirmDialog
        open={confirmPaid}
        title={t("markPaid")}
        message={t("markPaidConfirm")
          .replace("{amount}", formatPkr(amountDue))
          .replace("{method}", payLabelOf(payMethod))}
        confirmLabel={t("yes")}
        cancelLabel={t("no")}
        busy={busy}
        focusConfirm
        onCancel={() => {
          if (!busy) setConfirmPaid(false);
        }}
        onConfirm={() => void onPayment("paid")}
      />

      <ConfirmDialog
        open={confirmUnpaid}
        title={t("markUnpaid")}
        message={t("markUnpaidConfirm")}
        confirmLabel={t("yes")}
        cancelLabel={t("no")}
        busy={busy}
        danger
        onCancel={() => {
          if (!busy) setConfirmUnpaid(false);
        }}
        onConfirm={() => void onPayment("pending")}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={t("deleteOrderTitle")}
        message={t("confirmDeleteOrder")}
        confirmLabel={t("yes")}
        cancelLabel={t("no")}
        busy={busy}
        danger
        onCancel={() => {
          if (!busy) setConfirmDelete(false);
        }}
        onConfirm={() => void onDelete()}
      />

      <ConfirmDialog
        open={Boolean(successNotice)}
        success
        hideCancel
        focusConfirm
        title={successNotice?.title ?? ""}
        message={successNotice?.message ?? ""}
        confirmLabel={t("ok")}
        cancelLabel={t("ok")}
        onConfirm={dismissSuccess}
        onCancel={dismissSuccess}
        onDismiss={dismissSuccess}
      />

      {/* Print preview modal */}
      {printPreviewOpen && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <button
            type="button"
            className="absolute inset-0 bg-stone-950/65 backdrop-blur-[3px]"
            aria-label={t("close")}
            onClick={() => setPrintPreviewOpen(false)}
          />
          <div className="relative z-10 flex max-h-[min(90dvh,38rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-[0_25px_80px_rgba(0,0,0,0.45)]">
            <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
              <h3 className="text-base font-bold text-stone-800">{t("printBill")}</h3>
              <div className="flex items-center gap-3">
                {(["customer", "branch", "kitchen"] as const).map((copy) => (
                  <label key={copy} className="flex cursor-pointer items-center gap-1.5 select-none">
                    <input
                      type="checkbox"
                      checked={printCopies.has(copy)}
                      onChange={() => {
                        setPrintCopies((prev) => {
                          const next = new Set(prev);
                          if (next.has(copy)) next.delete(copy);
                          else next.add(copy);
                          return next;
                        });
                      }}
                      className="size-4 rounded accent-amber-600"
                    />
                    <span className="text-xs font-medium text-stone-600 capitalize">{copy}</span>
                  </label>
                ))}
                <label
                  className="flex cursor-pointer items-center gap-1.5 border-s border-stone-200 ps-3 select-none"
                  title={t("receiptPaymentStatusHint")}
                >
                  <input
                    type="checkbox"
                    checked={printPaymentStatus}
                    onChange={(e) => setPrintPaymentStatus(e.target.checked)}
                    data-testid="print-payment-status"
                    className="size-4 rounded accent-amber-600"
                  />
                  <span className="text-xs font-medium text-stone-600">{t("receiptPaymentStatusToggle")}</span>
                </label>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto bg-[#efe2d3] px-3 py-3">
              {printCopies.size > 0 ? (
                <ReceiptPreview html={printPreviewHtml} title={t("printBill")} />
              ) : (
                <p className="py-8 text-center text-sm text-stone-500">No copies selected</p>
              )}
            </div>
            <div className="flex gap-2 border-t px-4 py-3">
              <button
                type="button"
                className="btn btn-ghost btn-sm flex-1"
                onClick={() => setPrintPreviewOpen(false)}
              >
                {t("cancel")}
              </button>
              <button
                type="button"
                className="btn btn-sm flex-1 gap-2"
                disabled={printCopies.size === 0}
                onClick={doPrint}
              >
                <svg className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                  <path d="M6 9V2h12v7M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M6 14h12v8H6z" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {t("printBill")}
              </button>
            </div>
          </div>
        </div>
      )}

      {dealChoice ? (() => {
        const product = productById.get(dealChoice.productId);
        if (!product || product.type !== "bundle") return null;
        const line = dealChoice.index != null ? draft[dealChoice.index] : undefined;
        if (dealChoice.index != null && (!line || line.productId !== product.id)) return null;
        const catName = new Map(menuCategories.map((c) => [c.id, c.name]));
        return (
          <OrderDealChoice
            key={dealChoice.index != null ? `line:${dealChoice.index}` : `new:${product.id}`}
            branchId={order.branchId}
            product={product}
            menu={products}
            imageOf={(productId, name) => {
              const p = productById.get(productId);
              return pickerThumb(resolveProductImage(p?.imageUrl, p?.name ?? name, p ? catName.get(p.categoryId) : undefined));
            }}
            {...(line ? { initialPicks: picksFromParts(product, line.parts), confirmLabel: t("dealChooseSave") } : {})}
            onConfirm={applyDealChoice}
            onClose={() => setDealChoice(null)}
          />
        );
      })() : null}

      {dealEditIndex != null && draft[dealEditIndex] ? (() => {
        const item = draft[dealEditIndex]!;
        const custom = item.productId === CUSTOM_DEAL_ID;
        const product = custom ? undefined : productById.get(item.productId);
        if (!custom && !product) return null;
        return (
          <DealEditorSheet
            key={`${dealEditIndex}-${item.productId}`}
            mode={custom ? "custom" : "deal"}
            product={product}
            line={item}
            menu={products}
            categories={menuCategories}
            imageOf={dealEditorImage}
            canLowerPrices={canApplyDiscount(user.role, "fixed", 1, user.permissions)}
            onSave={applyOrderDealEdit}
            onClose={() => setDealEditIndex(null)}
          />
        );
      })() : null}

      {customDealOpen && allowEdit && !isCancelled ? (
        <DealEditorSheet
          key="custom-new"
          mode="custom"
          menu={products}
          categories={menuCategories}
          imageOf={dealEditorImage}
          canLowerPrices={canApplyDiscount(user.role, "fixed", 1, user.permissions)}
          onSave={addCustomDeal}
          onClose={() => setCustomDealOpen(false)}
        />
      ) : null}
    </>
  );
}
