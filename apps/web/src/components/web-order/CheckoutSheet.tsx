"use client";

/**
 * Cart + checkout sheet (lazy chunk: the landing loads it only when the cart
 * is opened). Two steps, like the food apps: 1 "Your basket" (lines, deal
 * choices, the bill, Continue) → 2 "Your details" (Pickup / Delivery, name,
 * mobile, note, Place order). Prices shown here come from the current menu
 * through the same priceWebOrder the server uses; the server re-prices anyway
 * and answers price_changed when the total it gets differs.
 *
 * Order hours: closed, "+" adds nothing and Place order explains (Call /
 * WhatsApp) — the basket stays for later; once it opens again Place order
 * sends and the server re-prices (price_changed if the menu moved meanwhile).
 * The last half hour shows "Orders close at 3 AM · 15 min left"; in the few
 * grace minutes after closing (WEB_ORDER_CLOSE_GRACE_MIN) a basket with items
 * can still be placed ("Orders closing now") — the server accepts it too.
 */
import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  branchMapsUrl,
  deliveryDistance,
  formatPkr,
  hasArabicScript,
  validateWebOrderCustomer,
  WEB_ORDER_LIMITS,
  type WebOrderCustomerError,
  type WebOrderLocation,
  type WebOrderType,
} from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import type { MessageKey } from "@/i18n/dictionaries";
import { usePublicMenu } from "@/lib/menu-context";
import { resolveProductImage } from "@/lib/menu-images";
import type { PublicBranch } from "@/lib/branches-data";
import {
  WEB_ORDER_API,
  type PlaceWebOrderBody,
  type PlaceWebOrderResponse,
} from "@/lib/web-orders/api-types";
import {
  attemptFor,
  clearAttempt,
  clearCart,
  forgetCustomer,
  priceCart,
  rememberOrder,
  removeCartProduct,
  saveCustomer,
  setCartNote,
  setCartQty,
  useWebCart,
  type PricedCart,
} from "@/lib/web-orders/cart";
import { BrandLogo } from "@/components/Brand";
import { BottomSheet } from "./BottomSheet";
import { BucketArt } from "./FloatingBasket";
import { LineThumb } from "./LineThumb";
import { MinusIcon, PlusIcon } from "./MenuControls";
import { CallIcon, ChatIcon, ClockIcon, ContactChips, closingSoonText, withTime } from "./ClosedNotice";
import { buildWhatsAppUrl, formatTime12h, telHref } from "./links";
import { PickupPlace } from "./PickupPlace";
import { askPushOnPlace, pushAfterPlace, willAskOnPlace } from "./push-client";

type Field = "name" | "phone" | "address" | "note";
type LocStatus = "idle" | "locating" | "denied" | "failed";
type Step = "basket" | "details";
/** `closed`: outside the order hours — Call / WhatsApp too, next to "Send this order on WhatsApp". */
type SubmitError = {
  message: string;
  whatsapp: boolean;
  closed?: boolean;
  /** Closed by this phone's clock: the reason goes once the hours open again. */
  untilOpen?: boolean;
};

const FIELD_ERROR: Record<WebOrderCustomerError, MessageKey> = {
  name: "woErrName",
  phone: "woErrPhone",
  address: "woErrAddress",
  urdu: "woErrUrdu",
  type: "woErrType",
};

/* Small line icons (aria-hidden; 24-grid, stroke = currentColor). */
function Icon({ d, size = 18, children }: { d?: string; size?: number; children?: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      {d ? <path d={d} /> : children}
    </svg>
  );
}

const BagIcon = () => (
  <Icon>
    <path d="M5 8h14l-1.1 11.2a2 2 0 0 1-2 1.8H8.1a2 2 0 0 1-2-1.8L5 8Z" />
    <path d="M9 10V7a3 3 0 0 1 6 0v3" />
  </Icon>
);
const ScooterIcon = () => (
  <Icon>
    <circle cx="6" cy="17" r="2.5" />
    <circle cx="18" cy="17" r="2.5" />
    <path d="M8.5 17h6.5l2-6h-4M13 5h2.5l1.5 6M3.5 13h6l1 4" />
  </Icon>
);
const TrashIcon = () => (
  <Icon size={16}>
    <path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5a1.5 1.5 0 0 0 1.5 1.4h6a1.5 1.5 0 0 0 1.5-1.4l1-12.5M10 11v6M14 11v6" />
  </Icon>
);
const ArrowIcon = () => (
  <span className="wo-arrow-icon">
    <Icon size={18}>
      <path d="M5 12h14M13 6l6 6-6 6" />
    </Icon>
  </span>
);
const BackIcon = () => (
  <span className="wo-arrow-icon">
    <Icon size={20}>
      <path d="M19 12H5M11 6l-6 6 6 6" />
    </Icon>
  </span>
);
const LocateIcon = () => (
  <Icon size={16}>
    <circle cx="12" cy="12" r="3" />
    <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
  </Icon>
);

/** The order as WhatsApp text — the fallback when the website can't take it. */
function whatsappOrderText(
  greeting: string,
  priced: PricedCart,
  d: { name: string; phone: string; orderType: WebOrderType; address: string; note: string },
  labels: { pickup: string; delivery: string; total: string },
): string {
  const rows = priced.lines.map((l) => {
    const name = l.variationLabel ? `${l.productName} (${l.variationLabel})` : l.productName;
    const note = l.note ? `\n   ${l.note}` : "";
    return `${l.qty}x ${name} - ${formatPkr(l.unitPrice * l.qty)}${note}`;
  });
  const who = [
    d.orderType === "delivery" ? `${labels.delivery}: ${d.address}` : labels.pickup,
    d.name ? `Name: ${d.name}` : null,
    d.phone ? `Phone: ${d.phone}` : null,
    d.note ? `Note: ${d.note}` : null,
  ].filter((s): s is string => s !== null);
  return [greeting, ...rows, `${labels.total}: ${formatPkr(priced.total)}`, "", ...who].join("\n");
}

export default function CheckoutSheet({
  branches,
  open,
  placeable = open,
  closesIn = null,
  checkWindow,
  onClose,
  onBrowseMenu,
}: {
  /** Public (active) branches; empty until loaded → the menu's branch. */
  branches: PublicBranch[];
  /**
   * Ordering ON and inside the hours. Closed: "+" adds nothing (the closed line
   * shakes); "−", remove and Clear all still work; Place order explains instead of
   * sending — except in the grace minutes after closing (`placeable`), when it still sends.
   */
  open: boolean;
  /** Open, or the grace minutes after closing: Place order still sends (a basket with items). */
  placeable?: boolean;
  /** Open, the last half hour: minutes left (0 = under a minute), else null. */
  closesIn?: number | null;
  /** The clock at tap time ({ open, placeable }): "+" and Place order go by it, not the last render. */
  checkWindow?: () => { open: boolean; placeable: boolean };
  onClose: () => void;
  /** Empty basket → "See the menu" (closes the sheet and scrolls to the menu). */
  onBrowseMenu?: () => void;
}) {
  const { t, locale } = useLocale();
  const router = useRouter();
  const { settings, products, categories, branchId: menuBranchId, invalidate } = usePublicMenu();
  const { items, customer } = useWebCart();
  const priced = useMemo(
    () => priceCart(items, products, settings.taxPercent),
    [items, products, settings.taxPercent],
  );
  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const categoryName = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);

  const [step, setStep] = useState<Step>("basket");
  /** Which way the last step change went (the slide comes from that side). */
  const [stepDir, setStepDir] = useState<"fwd" | "back" | null>(null);
  // Last order's details on this phone (only ever this phone's own entry — never looked up by number).
  const [orderType, setOrderType] = useState<WebOrderType>(customer?.orderType ?? "pickup");
  const [name, setName] = useState(customer?.name ?? "");
  const [phone, setPhone] = useState(customer?.phone ?? "");
  const [address, setAddress] = useState(customer?.address ?? "");
  const [note, setNote] = useState("");
  const [location, setLocation] = useState<WebOrderLocation | null>(customer?.location ?? null);
  const [locStatus, setLocStatus] = useState<LocStatus>("idle");
  // Last order's pin belongs to last order's address: a new address drops it.
  const [locFromLastOrder, setLocFromLastOrder] = useState(Boolean(customer?.location));
  const [branchPick, setBranchPick] = useState<string>("");
  const [fieldErr, setFieldErr] = useState<WebOrderCustomerError | null>(null);
  const [submitError, setSubmitError] = useState<SubmitError | null>(null);
  const [busy, setBusy] = useState(false);
  /** Place order will ask for notifications (once per browser): a one-line heads-up under it. */
  const [asksAlerts, setAsksAlerts] = useState(false);
  /** Deal lines whose "+ Add choices" was tapped (the field shows while open or filled). */
  const [choicesOpen, setChoicesOpen] = useState<ReadonlySet<string>>(() => new Set());
  /** Deal lines showing their full contents (tap the line). */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const honeypotRef = useRef<HTMLInputElement>(null);
  /** "Clear all" asked: the inline "Remove all items?" confirm is showing. */
  const [askClear, setAskClear] = useState(false);
  const clearKeepRef = useRef<HTMLButtonElement>(null);
  const clearAllRef = useRef<HTMLButtonElement>(null);
  const closedLineRef = useRef<HTMLDivElement>(null);
  const seeMenuRef = useRef<HTMLButtonElement>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const choiceRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const fieldRefs = useRef<Partial<Record<Field, HTMLInputElement | HTMLTextAreaElement | null>>>({});

  const branchId =
    (branchPick && branches.some((b) => b.id === branchPick) && branchPick) ||
    branches.find((b) => b.id === menuBranchId)?.id ||
    branches[0]?.id ||
    menuBranchId ||
    "";
  const branch = branches.find((b) => b.id === branchId) ?? null;
  const branchName = branch?.name || settings.shopName || "Brovo Bites";
  const freeKm = settings.freeDeliveryKm;
  const distance = deliveryDistance(branch ?? {}, location, freeKm);
  const isDelivery = orderType === "delivery";
  const freeDelivery = isDelivery && distance.free;
  const waNumber = settings.whatsappNumber || branch?.phone || "";
  const callNumber = branch?.phone || settings.phone || "";
  const plainWaUrl = buildWhatsAppUrl(waNumber, locale);
  const opensAt = formatTime12h(settings.onlineOrderFrom);
  const closesAt = formatTime12h(settings.onlineOrderTo);
  /** The window at tap time (falls back to the last render). */
  const windowNow = () => (checkWindow ? checkWindow() : { open, placeable });
  /** Closed: why Place order didn't send, with Call / WhatsApp. */
  const closedError = (from: string, untilOpen = false): SubmitError => ({
    message: t("woClosedReason").replace("{from}", from),
    whatsapp: true,
    closed: true,
    untilOpen,
  });

  const details = { name, phone, orderType, address, note };
  const waUrl = buildWhatsAppUrl(
    waNumber,
    locale,
    whatsappOrderText(t("woWaGreeting"), priced, details, {
      pickup: t("woPickup"),
      delivery: t("woDelivery"),
      total: t("woTotal"),
    }),
  );

  const urduIn = (s: string) => hasArabicScript(s);

  const empty = priced.lines.length === 0;
  /** An empty basket always shows step 1 (its empty state). */
  const onDetails = step === "details" && !empty;

  /** Move between the steps: the new step starts at its top, focus lands on its first control. */
  function goTo(next: Step) {
    setStep(next);
    setStepDir(next === "details" ? "fwd" : "back");
    if (next === "details") setAsksAlerts(willAskOnPlace());
    setAskClear(false);
    requestAnimationFrame(() => {
      bodyRef.current?.scrollTo({ top: 0 });
      (next === "details" ? backRef.current : continueRef.current)?.focus({ preventScroll: true });
    });
  }

  function continueToDetails() {
    // Deal choices print on the kitchen slip (the printer has no Urdu): fix them here, where they are.
    const bad = priced.lines.find((l) => l.note && urduIn(l.note));
    if (bad) {
      const el = choiceRefs.current[bad.key];
      el?.focus();
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    goTo("details");
  }

  /** "Not you?": blank details for someone else on this phone, and forget the saved ones. */
  function clearDetails() {
    forgetCustomer();
    setName("");
    setPhone("");
    setAddress("");
    setLocation(null);
    setLocFromLastOrder(false);
    setLocStatus("idle");
    setFieldErr(null);
    setSubmitError(null);
    fieldRefs.current.name?.focus();
  }

  function locateMe() {
    if (!("geolocation" in navigator)) {
      setLocStatus("failed");
      return;
    }
    setLocStatus("locating");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocation({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: Math.round(pos.coords.accuracy),
        });
        setLocFromLastOrder(false);
        setLocStatus("idle");
      },
      (err) => setLocStatus(err.code === err.PERMISSION_DENIED ? "denied" : "failed"),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
    );
  }

  function fieldOf(err: WebOrderCustomerError): Field | null {
    if (err === "name" || err === "phone" || err === "address") return err;
    if (err === "urdu") {
      if (urduIn(name)) return "name";
      if (isDelivery && urduIn(address)) return "address";
      if (urduIn(note)) return "note";
    }
    return null;
  }

  function showFieldError(err: WebOrderCustomerError) {
    setFieldErr(err);
    const f = fieldOf(err);
    const el = f ? fieldRefs.current[f] : null;
    el?.focus();
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  async function placeOrder(e?: FormEvent) {
    e?.preventDefault();
    if (busy || !priced.items.length) return;
    setSubmitError(null);
    // The clock now: a Place order pressed at closing still goes in the grace
    // minutes (the server allows them too); after that, closed.
    if (!windowNow().placeable) {
      // Outside the hours: nothing is sent; say why, with the ways to order now.
      setSubmitError(closedError(opensAt, true));
      return;
    }
    const v = validateWebOrderCustomer({ name, phone, orderType, address, note });
    if (!v.ok) {
      showFieldError(v.field);
      setSubmitError({ message: t(FIELD_ERROR[v.field]), whatsapp: false });
      return;
    }
    // Deal choices print on the kitchen slip too (the printer has no Urdu).
    if (priced.items.some((i) => i.note && urduIn(i.note))) {
      setSubmitError({ message: t("woErrUrdu"), whatsapp: false });
      return;
    }
    setFieldErr(null);
    // Order alerts: asked on this tap (a prompt needs the gesture), so before any
    // await; the order is sent at the same time, not after the answer.
    askPushOnPlace();
    setAsksAlerts(false);
    const c = v.value;
    const loc = c.orderType === "delivery" && location ? location : undefined;
    const base = {
      branchId,
      orderType: c.orderType,
      name: c.name,
      phone: c.phone,
      ...(c.orderType === "delivery" ? { address: c.address } : {}),
      ...(loc ? { location: loc } : {}),
      ...(c.note ? { note: c.note } : {}),
      lines: priced.items,
      expectedTotal: priced.total,
    };
    // Same order as the last failed (network / 5xx) try → same id: the server never makes two.
    const attempt = attemptFor(JSON.stringify(base));
    const body: PlaceWebOrderBody = {
      ...base,
      requestId: attempt.requestId,
      secret: attempt.secret,
      website: honeypotRef.current?.value ?? "",
    };

    setBusy(true);
    let res: Response;
    try {
      res = await fetch(WEB_ORDER_API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
      });
    } catch {
      setBusy(false);
      setSubmitError({ message: t("woErrNetwork"), whatsapp: true });
      return;
    }
    let data: PlaceWebOrderResponse | null = null;
    try {
      data = (await res.json()) as PlaceWebOrderResponse;
    } catch {
      data = null;
    }

    if (res.ok && data?.ok) {
      rememberOrder({ id: data.id, secret: attempt.secret, createdAt: new Date().toISOString(), total: data.total });
      saveCustomer({
        name: c.name,
        phone: c.phone,
        orderType: c.orderType,
        address: c.orderType === "delivery" ? c.address : address.trim(),
        ...(location ? { location } : {}),
      });
      clearAttempt();
      clearCart();
      // Allowed (now or when they answer): alerts for this order, no second ask.
      pushAfterPlace(data.id, attempt.secret);
      // ?placed=1: the status page offers order alerts up front (then drops the flag).
      router.push(`/orders/${encodeURIComponent(data.id)}?placed=1`);
      return; // stays "busy" until the status page opens
    }

    setBusy(false);
    if (res.status >= 500 || !data || data.ok) {
      // Maybe saved, maybe not: keep the attempt so a retry can't make a second order.
      setSubmitError({ message: t("woErrServer"), whatsapp: true });
      return;
    }

    // A definite "no": the next try is a new order id.
    clearAttempt();
    switch (data.code) {
      case "price_changed":
        invalidate();
        setSubmitError({ message: t("woErrPriceChanged"), whatsapp: false });
        break;
      case "unavailable": {
        const pid = data.productId ?? "";
        const gone = productById.get(pid)?.name || priced.lines.find((l) => l.productId === pid)?.productName;
        if (pid) removeCartProduct(pid);
        invalidate();
        setSubmitError({
          message: t("woErrUnavailable").replace("{name}", gone || t("woErrUnavailableItem")),
          whatsapp: false,
        });
        break;
      }
      case "invalid":
      case "urdu": {
        const f = data.code === "urdu" ? "urdu" : data.field;
        if (f === "name" || f === "phone" || f === "address" || f === "urdu" || f === "type") {
          showFieldError(f);
          setSubmitError({ message: t(FIELD_ERROR[f]), whatsapp: false });
        } else {
          setSubmitError({ message: t("woErrLines"), whatsapp: true });
        }
        break;
      }
      case "closed":
        // The hours ended while the sheet was open (the server checks too).
        setSubmitError(closedError(formatTime12h(data.openFrom || settings.onlineOrderFrom)));
        break;
      case "off":
        setSubmitError({ message: t("woErrOff"), whatsapp: true });
        break;
      case "busy":
        setSubmitError({ message: t("woErrBusy"), whatsapp: true });
        break;
      case "rate":
        setSubmitError({ message: t("woErrRate"), whatsapp: true });
        break;
      case "conflict":
        setSubmitError({ message: t("woErrConflict"), whatsapp: false });
        break;
      default:
        setSubmitError({ message: t("woErrServer"), whatsapp: true });
    }
  }

  const errFor = (f: Field): string | null => {
    const value = f === "name" ? name : f === "phone" ? phone : f === "address" ? address : note;
    if (f !== "phone" && urduIn(value)) return t("woErrUrdu");
    if (fieldErr && fieldErr !== "urdu" && fieldErr === f) return t(FIELD_ERROR[fieldErr]);
    return null;
  };

  const clearErr = (f: Field) => {
    if (fieldErr === f || fieldErr === "urdu") setFieldErr(null);
    setSubmitError(null);
  };

  const deliveryHint = (() => {
    if (distance.distanceKm != null) {
      return {
        text: t("woDistance").replace("{km}", String(distance.distanceKm)).replace("{branch}", branchName),
        sub: distance.free ? t("woFreeDelivery") : t("woDeliveryConfirmed"),
        free: distance.free,
      };
    }
    return {
      text:
        location && locStatus === "idle"
          ? t("woLocationRough")
          : t("woFreeWithin").replace("{km}", String(freeKm)).replace("{branch}", branchName),
      sub: location && locStatus === "idle" ? t("woDeliveryConfirmed") : "",
      free: false,
    };
  })();

  const itemsLabel = priced.count === 1 ? t("woItemsOne") : t("woItems").replace("{n}", String(priced.count));

  /** The bill: Subtotal only when something sits between it and Total; Delivery once the type is Delivery and (on step 1) the distance is known. */
  function bill(withDelivery: boolean) {
    const taxRow = priced.taxAmount > 0;
    if (!taxRow && !withDelivery && !onDetails) {
      return (
        <dl className="wo-totals">
          <div className="wo-total-row">
            <dt>{t("woTotal")}</dt>
            <dd dir="ltr">{formatPkr(priced.total)}</dd>
          </div>
        </dl>
      );
    }
    return (
      <dl className="wo-totals">
        <div>
          <dt>{t("woSubtotal")}</dt>
          <dd dir="ltr">{formatPkr(priced.subtotal)}</dd>
        </div>
        {taxRow ? (
          <div>
            <dt>{t("woTax").replace("{p}", String(priced.taxPercent))}</dt>
            <dd dir="ltr">{formatPkr(priced.taxAmount)}</dd>
          </div>
        ) : null}
        {withDelivery ? (
          <div>
            <dt>{t("woDeliveryRow")}</dt>
            <dd className={freeDelivery ? "wo-free" : "wo-muted"}>{freeDelivery ? t("woFree") : t("woByRestaurant")}</dd>
          </div>
        ) : null}
        <div className="wo-total-row">
          <dt>{t("woTotal")}</dt>
          <dd dir="ltr">{formatPkr(priced.total)}</dd>
        </div>
      </dl>
    );
  }

  // This phone's "closed" reason goes once the hours open again (Place order sends then).
  const shownError = submitError?.untilOpen && placeable ? null : submitError;
  const errorBox = shownError ? (
    <div
      className={`wo-submit-error${shownError.closed ? " is-closed" : ""}`}
      role="alert"
      data-testid="wo-submit-error"
    >
      <p>{shownError.message}</p>
      {shownError.closed ? (
        <ContactChips phone={callNumber} waUrl={plainWaUrl} className="wo-submit-contact" />
      ) : null}
      {shownError.whatsapp && waUrl ? (
        <a href={waUrl} target="_blank" rel="noopener noreferrer" className="wo-wa-btn">
          <ChatIcon />
          {t("woSendWhatsApp")}
        </a>
      ) : null}
    </div>
  ) : null;

  const footer = empty ? null : onDetails ? (
    <>
      {errorBox}
      {asksAlerts && !shownError ? (
        <p className="wo-cta-note" data-testid="wo-alerts-note">
          {t("woAlertsAskNote")}
        </p>
      ) : null}
      <button type="submit" form="wo-checkout-form" className="wo-primary wo-cta-btn" disabled={busy}>
        {busy ? (
          t("woPlacing")
        ) : (
          <>
            <span className="wo-cta-label">{t("woPlaceOrder")}</span>{" "}
            <span className="wo-cta-total" dir="ltr">
              {formatPkr(priced.total)}
            </span>
            <span className="wo-cta-arrow">
              <ArrowIcon />
            </span>
          </>
        )}
      </button>
    </>
  ) : (
    <button
      ref={continueRef}
      type="button"
      className="wo-primary wo-cta-btn"
      onClick={continueToDetails}
      data-testid="wo-continue"
    >
      <span className="wo-cta-label">{t("woCkContinue")}</span>{" "}
      <span className="wo-cta-total" dir="ltr">
        {formatPkr(priced.total)}
      </span>
      <span className="wo-cta-arrow">
        <ArrowIcon />
      </span>
    </button>
  );

  function askClearAll() {
    setAskClear(true);
    // The safe choice gets focus; Yes is one Tab away.
    requestAnimationFrame(() => clearKeepRef.current?.focus());
  }

  function keepItems() {
    setAskClear(false);
    requestAnimationFrame(() => clearAllRef.current?.focus());
  }

  function clearAll() {
    clearCart();
    setAskClear(false);
    setSubmitError(null);
    setChoicesOpen(new Set());
    setExpanded(new Set());
    setStep("basket");
    // The empty state replaces the list: land focus on its button.
    requestAnimationFrame(() => seeMenuRef.current?.focus({ preventScroll: true }));
  }

  const toggle = (set: ReadonlySet<string>, key: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(key);
    else next.delete(key);
    return next;
  };

  function openChoices(key: string) {
    setChoicesOpen((s) => toggle(s, key, true));
    requestAnimationFrame(() => choiceRefs.current[key]?.focus());
  }

  /** Closed: a "+" adds nothing — the closed line and that "+" give a short "no" shake. */
  function nudgeClosed(btn: HTMLElement) {
    for (const el of [closedLineRef.current, btn]) {
      if (!el) continue;
      el.removeAttribute("data-nudge");
      void el.offsetWidth; // restart the CSS animation
      el.setAttribute("data-nudge", "on");
    }
  }

  /*
   * Under the header (both steps):
   * - the last half hour: a calm "Orders close at 3 AM · 15 min left";
   * - the grace minutes after closing, with items: "Orders closing now · place
   *   your order now" (Place order still sends; "+" adds nothing and nudges it);
   * - closed: the slim closed line with small Call / WhatsApp icon links.
   */
  const inGrace = !open && placeable && !empty;
  const closingLine =
    (open && closesIn != null) || inGrace ? (
      <div
        ref={closedLineRef}
        className="wo-closed-line is-closing"
        data-testid="wo-closing-cart"
      >
        <span className="wo-closed-line-icon" aria-hidden>
          <ClockIcon size={16} />
        </span>
        <p className="wo-closed-line-text">
          {inGrace ? t("woClosingNow") : closingSoonText(t, closesAt, closesIn ?? 0)}
        </p>
      </div>
    ) : null;
  const closedLine = open || inGrace ? closingLine : (
    <div ref={closedLineRef} className="wo-closed-line" role="status" data-testid="wo-closed-alert">
      <span className="wo-closed-line-icon" aria-hidden>
        <ClockIcon size={16} />
      </span>
      <p className="wo-closed-line-text">{withTime(t("woClosedAlert"), opensAt)}</p>
      {callNumber ? (
        <a href={telHref(callNumber)} className="wo-mini-link" aria-label={t("woCall")} title={t("woCall")}>
          <CallIcon size={16} />
        </a>
      ) : null}
      {plainWaUrl ? (
        <a
          href={plainWaUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="wo-mini-link is-wa"
          aria-label={t("woWhatsApp")}
          title={t("woWhatsApp")}
        >
          <ChatIcon size={16} />
        </a>
      ) : null}
    </div>
  );

  const title = onDetails ? (
    <span className="wo-sheet-title-main">{t("woYourDetails")}</span>
  ) : (
    <>
      <span className="wo-sheet-title-main">{t("woBasketTitle")}</span>
      {!empty ? <span className="wo-sheet-count">{itemsLabel}</span> : null}
      {!empty ? (
        <button
          ref={clearAllRef}
          type="button"
          className="wo-clear-all"
          onClick={askClearAll}
          aria-expanded={askClear}
          data-testid="wo-clear-all"
        >
          {t("woClearAll")}
        </button>
      ) : null}
    </>
  );

  const backButton = onDetails ? (
    <button
      ref={backRef}
      type="button"
      className="wo-icon-btn wo-back-btn"
      onClick={() => goTo("basket")}
      aria-label={t("woCkBack")}
      data-testid="wo-back"
    >
      <BackIcon />
    </button>
  ) : null;

  /* ── Step 1: the basket ── */
  const basketStep = (
    <>
      {askClear ? (
        <div className="wo-clear-confirm" role="group" aria-labelledby="wo-clear-ask" data-testid="wo-clear-confirm">
          <p id="wo-clear-ask" className="wo-clear-ask">
            {t("woClearAsk")}
          </p>
          <div className="wo-clear-actions">
            <button type="button" className="wo-clear-yes" onClick={clearAll} data-testid="wo-clear-yes">
              {t("woClearYes")}
            </button>
            <button ref={clearKeepRef} type="button" className="wo-clear-no" onClick={keepItems} data-testid="wo-clear-no">
              {t("woClearKeep")}
            </button>
          </div>
        </div>
      ) : null}

      <ul className="wo-lines" aria-label={t("woBasketTitle")}>
        {priced.lines.map((l) => {
          const product = productById.get(l.productId);
          const isDeal = product?.type === "bundle";
          const raw = items.find((i) => i.productId === l.productId && (i.variationId ?? "") === (l.variationId ?? ""));
          const contents =
            isDeal && product
              ? product.dealItems.map((d) => (d.qty > 1 ? `${d.qty}× ${d.label}` : d.label)).join(" · ")
              : "";
          const sub = [l.variationLabel, contents].filter(Boolean).join(" · ");
          const photo = product
            ? resolveProductImage(product.imageUrl, product.name, categoryName.get(product.categoryId))
            : "";
          const lineName = l.variationLabel ? `${l.productName} ${l.variationLabel}` : l.productName;
          const noteValue = raw?.note ?? "";
          const showChoices = choicesOpen.has(l.key) || noteValue !== "";
          const isOpen = expanded.has(l.key);
          const atMax = l.qty >= WEB_ORDER_LIMITS.maxQty;
          return (
            <li key={l.key} className="wo-line">
              <LineThumb src={photo} />
              <div className="wo-line-main">
                <div className="wo-line-top">
                  <span className="wo-line-name">
                    <bdi>{l.productName}</bdi>
                  </span>
                  <span className="wo-line-price" dir="ltr">
                    {formatPkr(l.unitPrice * l.qty)}
                  </span>
                </div>
                <div className="wo-line-bottom">
                  <div className="wo-line-meta">
                    {contents ? (
                      // Tap to see everything in the deal (one line until then).
                      <button
                        type="button"
                        className={`wo-line-sub is-toggle${isOpen ? " is-open" : ""}`}
                        aria-expanded={isOpen}
                        onClick={() => setExpanded((s) => toggle(s, l.key, !isOpen))}
                        dir="auto"
                      >
                        {sub}
                      </button>
                    ) : sub ? (
                      <span className="wo-line-sub" dir="auto">
                        {sub}
                      </span>
                    ) : null}
                    {l.qty > 1 ? (
                      <span className="wo-line-each">{t("woEach").replace("{price}", formatPkr(l.unitPrice))}</span>
                    ) : null}
                  </div>
                  {/* − qty + ; at 1 the minus is a bin (removes the line). */}
                  <div className="wo-pill" role="group" aria-label={l.productName} dir="ltr">
                    {l.qty <= 1 ? (
                      <button
                        type="button"
                        className="wo-pill-btn is-remove"
                        onClick={() => setCartQty(l.productId, l.variationId, 0)}
                        aria-label={t("woRemoveItem").replace("{name}", lineName)}
                        title={t("woRemove")}
                      >
                        <TrashIcon />
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="wo-pill-btn"
                        onClick={() => setCartQty(l.productId, l.variationId, l.qty - 1)}
                        aria-label={t("woOneLess")}
                      >
                        <MinusIcon size={14} />
                      </button>
                    )}
                    <span className="wo-pill-qty" aria-live="polite">
                      {l.qty}
                    </span>
                    <button
                      type="button"
                      className="wo-pill-btn"
                      onClick={(e) => {
                        if (windowNow().open) setCartQty(l.productId, l.variationId, l.qty + 1);
                        else nudgeClosed(e.currentTarget);
                      }}
                      disabled={atMax}
                      aria-label={t("woOneMore")}
                    >
                      <PlusIcon size={14} />
                    </button>
                  </div>
                </div>
                {isDeal ? (
                  showChoices ? (
                    <label className="wo-choices">
                      <span className="wo-choices-label">{t("woDealChoices")}</span>
                      <input
                        ref={(el) => {
                          choiceRefs.current[l.key] = el;
                        }}
                        type="text"
                        className="wo-choices-input"
                        value={noteValue}
                        maxLength={WEB_ORDER_LIMITS.lineNoteMax}
                        placeholder={t("woDealChoicesHint")}
                        onBlur={(e) => {
                          if (!e.currentTarget.value.trim()) setChoicesOpen((s) => toggle(s, l.key, false));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") e.currentTarget.blur();
                        }}
                        onChange={(e) => {
                          setCartNote(l.productId, l.variationId, e.target.value);
                          setSubmitError(null);
                        }}
                        aria-invalid={urduIn(noteValue) ? true : undefined}
                        autoComplete="off"
                        enterKeyHint="done"
                        dir="auto"
                      />
                      {noteValue && urduIn(noteValue) ? <span className="wo-field-error">{t("woErrUrdu")}</span> : null}
                    </label>
                  ) : (
                    <button
                      type="button"
                      className="wo-add-choices"
                      onClick={() => openChoices(l.key)}
                      data-testid="wo-add-choices"
                    >
                      <PlusIcon size={12} />
                      {t("woAddChoices")}
                    </button>
                  )
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>

      <div className="wo-bill">{bill(isDelivery && distance.distanceKm != null)}</div>
    </>
  );

  /* ── Step 2: how + who ── */
  const detailsStep = (
    <form id="wo-checkout-form" className="wo-form" onSubmit={placeOrder} noValidate>
      <div className="wo-review">
        <span className="wo-review-thumbs" aria-hidden>
          {priced.lines.slice(0, 3).map((l) => {
            const product = productById.get(l.productId);
            const photo = product
              ? resolveProductImage(product.imageUrl, product.name, categoryName.get(product.categoryId))
              : "";
            return <LineThumb key={l.key} src={photo} />;
          })}
        </span>
        <span className="wo-review-text">
          <span>{itemsLabel}</span>
          <span aria-hidden> · </span>
          <strong dir="ltr">{formatPkr(priced.total)}</strong>
        </span>
        <button type="button" className="wo-review-edit" onClick={() => goTo("basket")}>
          {t("woCkEdit")}
        </button>
      </div>

      <fieldset className="wo-group">
        <legend className="wo-legend">{t("woOrderType")}</legend>
        <div className="wo-segment" role="radiogroup" aria-label={t("woOrderType")}>
          {(["pickup", "delivery"] as const).map((type) => (
            <button
              key={type}
              type="button"
              role="radio"
              aria-checked={orderType === type}
              className={`wo-segment-btn${orderType === type ? " is-on" : ""}`}
              onClick={() => {
                setOrderType(type);
                setSubmitError(null);
                if (fieldErr === "address" || fieldErr === "type") setFieldErr(null);
              }}
            >
              {type === "pickup" ? <BagIcon /> : <ScooterIcon />}
              <span>{type === "pickup" ? t("woPickup") : t("woDelivery")}</span>
            </button>
          ))}
        </div>
        {branches.length > 1 ? (
          <label className="wo-field">
            <span className="wo-label">{t("woBranch")}</span>
            <select className="wo-input" value={branchId} onChange={(e) => setBranchPick(e.target.value)}>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {!isDelivery ? (
          <PickupPlace
            name={branchName}
            address={branch?.address}
            mapsUrl={branch ? branchMapsUrl(branch) : null}
            testId="wo-pickup-place"
          />
        ) : (
          <>
            <label className="wo-field">
              <span className="wo-label">{t("woAddress")}</span>
              <textarea
                ref={(el) => {
                  fieldRefs.current.address = el;
                }}
                className="wo-input wo-textarea"
                value={address}
                onChange={(e) => {
                  setAddress(e.target.value);
                  clearErr("address");
                  if (locFromLastOrder) {
                    setLocation(null);
                    setLocFromLastOrder(false);
                  }
                }}
                placeholder={t("woAddressHint")}
                maxLength={WEB_ORDER_LIMITS.addressMax}
                rows={2}
                autoComplete="street-address"
                required
                aria-invalid={errFor("address") ? true : undefined}
                dir="auto"
              />
              {errFor("address") ? <span className="wo-field-error">{errFor("address")}</span> : null}
            </label>
            <div className="wo-location">
              <button type="button" className="wo-locate-btn" onClick={locateMe} disabled={locStatus === "locating"}>
                <LocateIcon />
                {locStatus === "locating" ? t("woLocating") : t("woUseLocation")}
              </button>
              <p className={`wo-location-text${deliveryHint.free ? " wo-free" : ""}`} aria-live="polite">
                {locStatus === "denied"
                  ? t("woLocationDenied")
                  : locStatus === "failed"
                    ? t("woLocationFailed")
                    : deliveryHint.text}
                {deliveryHint.sub && locStatus !== "denied" && locStatus !== "failed" ? (
                  <>
                    {" · "}
                    <strong>{deliveryHint.sub}</strong>
                  </>
                ) : null}
              </p>
            </div>
          </>
        )}
      </fieldset>

      <fieldset className="wo-group">
        <legend className="wo-legend wo-legend-row">
          <span>{t("woCkContact")}</span>
        </legend>
        {customer ? (
          <button type="button" className="wo-text-btn wo-not-you" onClick={clearDetails} data-testid="wo-not-you">
            {t("woNotYou")}
          </button>
        ) : null}
        <label className="wo-field">
          <span id="wo-name-label" className="wo-label">
            {t("woName")}
          </span>
          <input
            ref={(el) => {
              fieldRefs.current.name = el;
            }}
            // The helper / error line sits inside this <label>: name the field by its label only
            // (the helper stays its description).
            aria-labelledby="wo-name-label"
            type="text"
            className="wo-input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              clearErr("name");
            }}
            maxLength={WEB_ORDER_LIMITS.nameMax}
            autoComplete="name"
            autoCapitalize="words"
            enterKeyHint="next"
            required
            aria-invalid={errFor("name") ? true : undefined}
            aria-describedby="wo-english-hint"
            dir="auto"
          />
          {errFor("name") ? (
            <span className="wo-field-error">{errFor("name")}</span>
          ) : (
            <span id="wo-english-hint" className="wo-field-help">
              {t("woEnglishHint")}
            </span>
          )}
        </label>
        <label className="wo-field">
          <span className="wo-label">{t("woPhone")}</span>
          <input
            ref={(el) => {
              fieldRefs.current.phone = el;
            }}
            type="tel"
            inputMode="tel"
            className="wo-input wo-input-ltr"
            value={phone}
            onChange={(e) => {
              setPhone(e.target.value);
              clearErr("phone");
            }}
            placeholder="03XXXXXXXXX"
            maxLength={20}
            autoComplete="tel"
            enterKeyHint="next"
            required
            aria-invalid={errFor("phone") ? true : undefined}
            dir="ltr"
          />
          {errFor("phone") ? <span className="wo-field-error">{errFor("phone")}</span> : null}
        </label>
        <label className="wo-field">
          <span className="wo-label">{t("woNote")}</span>
          <input
            ref={(el) => {
              fieldRefs.current.note = el;
            }}
            type="text"
            className="wo-input"
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
              clearErr("note");
            }}
            maxLength={WEB_ORDER_LIMITS.noteMax}
            autoComplete="off"
            enterKeyHint="done"
            dir="auto"
          />
          {errFor("note") ? <span className="wo-field-error">{errFor("note")}</span> : null}
        </label>
        {/* Honeypot: people never see or fill it; form-filling bots do. */}
        <input ref={honeypotRef} type="text" tabIndex={-1} autoComplete="off" className="wo-hp" aria-hidden defaultValue="" />
      </fieldset>

      {isDelivery ? <div className="wo-bill">{bill(true)}</div> : null}
    </form>
  );

  return (
    <BottomSheet
      title={title}
      headStart={backButton}
      subhead={closedLine}
      bodyRef={bodyRef}
      label={t("woCartTitle")}
      closeLabel={t("woClose")}
      onClose={onClose}
      className={`wo-checkout${onDetails ? " is-details" : ""}`}
      footer={footer}
    >
      {empty ? (
        <>
          {errorBox}
          <div className="wo-empty" data-testid="wo-basket-empty">
            <span className="wo-empty-art" aria-hidden>
              <BucketArt className="wo-empty-bucket" />
              <span className="wo-empty-logo">
                <BrandLogo size="sm" />
              </span>
            </span>
            <p className="wo-empty-title">{t("woCartEmpty")}</p>
            <p className="wo-empty-hint">{t("woCartEmptyHint")}</p>
            <button
              ref={seeMenuRef}
              type="button"
              className="wo-primary wo-primary-inline"
              onClick={onBrowseMenu ?? onClose}
            >
              {t("woSeeMenu")}
              <ArrowIcon />
            </button>
          </div>
        </>
      ) : (
        <div key={onDetails ? "details" : "basket"} className="wo-step" data-dir={stepDir ?? undefined}>
          {onDetails ? detailsStep : basketStep}
        </div>
      )}
    </BottomSheet>
  );
}
