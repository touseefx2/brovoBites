"use client";

/**
 * POS "Web orders": New (orders still ringing first, oldest first; then Missed,
 * greyed; on top any confirmed-but-not-saved order to Finish), Today
 * (confirmed / cancelled since the business day began) and Yesterday (the
 * business day before — for a customer who calls the next day). Styled like
 * Recent orders. Tapping a card opens WebOrderConfirmDialog (Confirm / Cancel,
 * or read-only once handled). A handled order moves Ready / On the way →
 * Picked up / Delivered; "Cancel order" on a confirmed, not-yet-done one opens
 * its sale (OrderDetailSheet, with its permissions) through `onOpenSale`. A done
 * order (Picked up / Delivered) shows no Cancel — Recent orders still can.
 */
import { useEffect, useMemo, useState } from "react";
import {
  businessDateKey,
  businessDayHoursFromSettings,
  formatPhone,
  formatPkr,
  isWebOrderMissed,
  shiftBusinessDateKey,
  startOfBusinessDay,
  webOrderClientId,
  type AppUser,
  type Customer,
  type Order,
  type Category,
  type Product,
  type ShopSettings,
  type WebOrder,
  type WebOrderFulfilment,
  webOrderRef,
} from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { mapFirebaseError } from "@/lib/errors";
import type { ReceiptCopy } from "@/lib/print-receipt";
import type { DesktopAlertState } from "@/lib/web-orders/desktop-notify";
import { shopNow } from "@/lib/shop-clock";
import { getQueuedOrder } from "@/lib/pos-queue/db";
import {
  getPosDeviceId,
  loadWebSale,
  markWebOrderFulfilled,
  onHandledWebOrders,
  webOrderAsSold,
  webSaleOnServer,
  webSalesCancelledLocally,
  webSalesLocally,
} from "@/lib/web-orders/pos";
import {
  WebOrderConfirmDialog,
  WO_REASON_KEY,
  woNextSteps,
  woStateKey,
  woStepKey,
  woTime,
} from "./WebOrderConfirmDialog";

export type WebOrdersTab = "new" | "today" | "yesterday";

type Props = {
  /** Live "new" orders of the branch (newest first) — from useWebOrderFeed. */
  newOrders: WebOrder[];
  /** Confirmed on this PC, sale never queued (any day) — from useWebOrderFinish. */
  finishOrders?: WebOrder[];
  branchId: string;
  branchName?: string;
  profile: AppUser;
  settings: ShopSettings | null;
  products: Product[];
  /** The POS's active categories (menu order + the deal editor's tabs). */
  categories?: Category[];
  customers: Customer[];
  counterReady: boolean;
  notReadyReason?: string | null;
  printCopies: Set<ReceiptCopy>;
  onPrintCopiesChange: (next: Set<ReceiptCopy>) => void;
  /** Tab to open on (e.g. back from a sale opened here). */
  initialTab?: WebOrdersTab;
  /**
   * A confirmed web order's sale, loaded — open it in OrderDetailSheet (its
   * Cancel, with the usual permissions). `tab` = where to come back to.
   */
  onOpenSale?: (sale: Order, tab: WebOrdersTab) => void;
  /** Counter alert controls ("Test sound", "Enable desktop alerts") — from useWebOrderAlert. */
  alert?: {
    desktop: DesktopAlertState;
    onTestSound: () => void;
    onEnableDesktop: () => void;
  };
  onClose: () => void;
};

export function WebOrdersDialog(props: Props) {
  const { newOrders, branchId, profile, settings, onClose } = props;
  const finishOrders = props.finishOrders ?? [];
  const { t } = useLocale();
  const [tab, setTab] = useState<WebOrdersTab>(props.initialTab ?? "new");
  const [handled, setHandled] = useState<WebOrder[] | null>(null);
  const [yesterday, setYesterday] = useState<WebOrder[] | null>(null);
  /** Confirmed orders whose sale is cancelled (this PC's queue / cache). */
  const [saleCancelledIds, setSaleCancelledIds] = useState<Set<string>>(new Set());
  /** Confirmed orders' sales as this PC knows them: the counter may have changed type / items before Confirm. */
  const [localSales, setLocalSales] = useState<Map<string, Order>>(new Map());
  const [saleBusyId, setSaleBusyId] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [opened, setOpened] = useState<WebOrder | null>(null);
  const openId = opened?.id ?? null;
  const [finishIds, setFinishIds] = useState<Set<string>>(new Set());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const { sinceIso, yesterdayIso } = useMemo(() => {
    const hours = businessDayHoursFromSettings(settings);
    const todayKey = businessDateKey(shopNow(), hours);
    return {
      sinceIso: startOfBusinessDay(todayKey, hours).toISOString(),
      yesterdayIso: startOfBusinessDay(shiftBusinessDateKey(todayKey, -1), hours).toISOString(),
    };
  }, [settings]);

  // Today's handled orders: only while this dialog is open (Firestore reads are counted).
  useEffect(() => {
    if (!branchId) return;
    setHandled(null);
    return onHandledWebOrders(branchId, sinceIso, setHandled, () => setHandled((h) => h ?? []));
  }, [branchId, sinceIso]);

  // Yesterday's: only once that tab is chosen.
  const wantYesterday = tab === "yesterday";
  useEffect(() => {
    if (!branchId || !wantYesterday) return;
    setYesterday(null);
    return onHandledWebOrders(
      branchId,
      yesterdayIso,
      setYesterday,
      () => setYesterday((h) => h ?? []),
      sinceIso,
    );
  }, [branchId, wantYesterday, yesterdayIso, sinceIso]);

  // Confirmed orders whose sale was cancelled (here or in Recent orders): no
  // more Ready / Picked up for them. This PC's queue + cache only — no reads.
  const shownHandled = tab === "yesterday" ? yesterday : handled;
  useEffect(() => {
    if (!shownHandled || openId) return;
    const ids = shownHandled.filter((o) => o.status === "confirmed").map((o) => o.id);
    let alive = true;
    void webSalesCancelledLocally(ids)
      .then((set) => {
        if (alive) setSaleCancelledIds(set);
      })
      .catch(() => {});
    void webSalesLocally(ids)
      .then((map) => {
        if (alive) setLocalSales(map);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [shownHandled, openId]);

  /** "Cancel order" on a confirmed web order = its sale's own cancel (OrderDetailSheet). */
  async function openSale(o: WebOrder) {
    if (saleBusyId || !props.onOpenSale) return;
    setSaleBusyId(o.id);
    setListError(null);
    try {
      const sale = await loadWebSale(o.id);
      if (!sale) {
        setOpened(null);
        setListError(t("woPosSaleNotFound"));
        return;
      }
      setOpened(null);
      props.onOpenSale(sale, tab);
    } catch (e) {
      setOpened(null);
      setListError(mapFirebaseError(e));
    } finally {
      setSaleBusyId(null);
    }
  }

  function step(o: WebOrder, s: WebOrderFulfilment) {
    // Offline: Firestore's own queue sends it later — never wait for the reply.
    void markWebOrderFulfilled(o.id, s, profile).catch(() => {});
  }

  // Finish: confirmed on THIS PC, but its sale is neither in this PC's queue nor
  // on the server (the claim won, the save didn't). Another PC never gets Finish.
  useEffect(() => {
    if (!handled || openId) return;
    const me = getPosDeviceId();
    const mine = handled.filter((o) => o.status === "confirmed" && o.handledDeviceId === me);
    let alive = true;
    void Promise.all(
      mine.map(async (o) => {
        if (await getQueuedOrder(webOrderClientId(o.id)).catch(() => undefined)) return null;
        return (await webSaleOnServer(o.id)) === false ? o.id : null;
      }),
    ).then((ids) => {
      if (alive) setFinishIds(new Set(ids.filter((x): x is string => Boolean(x))));
    });
    return () => {
      alive = false;
    };
  }, [handled, openId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !openId) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openId, onClose]);

  const at = new Date(now);
  // Orders still ringing first (oldest first), Missed ones after them.
  const oldestFirst = (a: WebOrder, b: WebOrder) => a.createdAt.localeCompare(b.createdAt);
  const ringing = newOrders.filter((o) => !isWebOrderMissed(o, at)).sort(oldestFirst);
  const missedOnes = newOrders.filter((o) => isWebOrderMissed(o, at)).sort(oldestFirst);
  const waiting = [...ringing, ...missedOnes];
  const today = handled ?? [];
  const yday = yesterday ?? [];
  const needsFinishIds = new Set([...finishIds, ...finishOrders.map((o) => o.id)]);
  // The open order, kept live (it moves from New to Today once handled); between
  // the two lists' snapshots the copy it was opened with stands in.
  const openLive = opened
    ? newOrders.find((o) => o.id === opened.id) ??
      today.find((o) => o.id === opened.id) ??
      yday.find((o) => o.id === opened.id) ??
      finishOrders.find((o) => o.id === opened.id) ??
      opened
    : null;
  // A handled one opens as it was sold (type / items the counter changed); a "new" one as sent.
  const openOrder = openLive ? webOrderAsSold(openLive, localSales.get(openLive.id)) : null;

  function ago(iso: string): string {
    const min = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
    if (!Number.isFinite(min) || min < 1) return t("woAgoNow");
    if (min < 60) return t("woAgoMin").replace("{n}", String(min));
    return t("woAgoHour").replace("{n}", String(Math.floor(min / 60)));
  }

  function card(sent: WebOrder, extra?: React.ReactNode, muted = false) {
    const o = webOrderAsSold(sent, localSales.get(sent.id));
    const isDelivery = o.orderType === "delivery";
    // As the customer chose; once sold, the sale's method (the counter may have changed it).
    const sale = sent.status === "confirmed" ? localSales.get(sent.id) : undefined;
    const online = sale ? sale.paymentMethod === "digital" : o.payBy === "easypaisa";
    return (
      <div className={`wo-card${muted ? " is-muted" : ""}`}>
        <button type="button" className="wo-card-main" onClick={() => setOpened(o)}>
          <span className="wo-card-top">
            <span className="wo-card-name">
              <bdi>{o.customerName || "—"}</bdi>
            </span>
            <span className="wo-card-total" dir="ltr">
              {formatPkr(o.confirmedTotal ?? o.total)}
            </span>
          </span>
          <span className="wo-card-meta">
            <span className={`wo-type-pill${isDelivery ? " is-delivery" : ""}`}>
              {isDelivery ? t("woDelivery") : t("woPickup")}
            </span>
            <span className={`wo-type-pill ${online ? "is-online" : "is-cash"}`} data-testid="wo-card-payby">
              {online ? t("woPayByOnline") : t(sale?.paymentMethod === "card" ? "card" : "cash")}
            </span>
            <span className="wo-ref" data-testid="wo-ref" dir="ltr">
              {t("woRef").replace("{n}", webOrderRef(o.id))}
            </span>
            <span dir="ltr">{formatPhone(o.customerPhone)}</span>
            <span>
              {woTime(o.createdAt)} · {ago(o.createdAt)}
            </span>
          </span>
          {isDelivery && o.deliveryAddress ? (
            <span className="wo-card-addr">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z" /><circle cx="12" cy="9.5" r="2.5" /></svg>
              <span className="sr-only">{t("woEdAddress")}: </span>
              <bdi>{o.deliveryAddress}</bdi>
              {o.addressChangedAt && o.status === "new" ? (
                <span className="wo-addr-chip" data-testid="wo-card-address-changed">
                  {t("woAddrChangedChip")}
                </span>
              ) : null}
            </span>
          ) : null}
        </button>
        {extra ? <div className="wo-card-extra">{extra}</div> : null}
      </div>
    );
  }

  function handledExtra(o: WebOrder): React.ReactNode {
    if (o.status === "cancelled") {
      const byCustomer = o.cancelReason === "customer";
      return (
        <>
          <span className="wo-status-chip is-cancelled">{t(woStateKey(o))}</span>
          {o.cancelReason && !byCustomer ? (
            <span className="wo-card-note">{t(WO_REASON_KEY[o.cancelReason])}</span>
          ) : null}
          {o.handledByName && !byCustomer ? <span className="wo-card-note">{o.handledByName}</span> : null}
          {o.handledAt ? <span className="wo-card-note">{woTime(o.handledAt)}</span> : null}
        </>
      );
    }
    // Ready vs On the way follow the sale's type (the counter may have changed it before Confirm).
    const sold = webOrderAsSold(o, localSales.get(o.id));
    const isDelivery = sold.orderType === "delivery";
    const needsFinish = needsFinishIds.has(o.id);
    const saleCancelled = saleCancelledIds.has(o.id);
    const f = o.fulfilment;
    const chip = saleCancelled
      ? " is-cancelled"
      : f === "done"
        ? " is-done"
        : f === "out"
          ? " is-out"
          : f === "ready"
            ? " is-ready"
            : "";
    // No sale yet (needs Finish): no Ready / Picked up — Finish first, like the confirm dialog.
    const steps = saleCancelled || needsFinish ? [] : woNextSteps(sold);
    return (
      <>
        <span className={`wo-status-chip${chip}`} data-testid="wo-state-chip">
          {saleCancelled ? t("woPosSaleCancelled") : f === "done" ? t("woPosStatusDone") : t(woStateKey(sold))}
        </span>
        {f === "done" && !saleCancelled ? <span className="wo-card-note">{t(woStateKey(sold))}</span> : null}
        {o.handledByName ? <span className="wo-card-note">{o.handledByName}</span> : null}
        <span className="ms-auto flex flex-wrap items-center justify-end gap-2">
          {needsFinish ? (
            <button type="button" className="btn btn-sm wo-finish-btn" onClick={() => setOpened(o)}>
              {t("woFinish")}
            </button>
          ) : null}
          {steps.map((s, i) => (
            <button
              key={s}
              type="button"
              className={`btn btn-sm wo-fulfil-btn${s === "done" ? " is-done" : ""}${i > 0 ? " is-second" : ""}`}
              data-testid={`wo-step-${s}`}
              onClick={() => step(o, s)}
            >
              {t(woStepKey(s, isDelivery))}
            </button>
          ))}
          {/* Picked up / Delivered = finished: no Cancel here (the owner can still
              cancel / refund the sale from Recent orders). */}
          {!saleCancelled && !needsFinish && f !== "done" && props.onOpenSale ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm wo-sale-cancel-btn"
              title={t("woPosCancelSaleHint")}
              disabled={saleBusyId !== null}
              data-testid="wo-cancel-sale"
              onClick={() => void openSale(o)}
            >
              {saleBusyId === o.id ? t("loading") : t("woCancelOrder")}
            </button>
          ) : null}
        </span>
      </>
    );
  }

  function handledList(list: WebOrder[] | null, empty: string) {
    if (list === null) return <p className="py-8 text-center text-sm text-[var(--muted)]">{t("loading")}</p>;
    if (list.length === 0) return <p className="pos-menu-note">{empty}</p>;
    return (
      <ul className="space-y-2 sm:space-y-2.5">
        {list.map((o) => (
          <li key={o.id}>
            {card(o, handledExtra(o), o.status === "cancelled" || saleCancelledIds.has(o.id))}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex flex-col justify-end sm:items-center sm:justify-center sm:p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-orders-title"
        data-testid="web-orders-dialog"
      >
        <button type="button" className="pos-scrim absolute inset-0" aria-label={t("close")} onClick={onClose} />
        <div className="pos-dialog relative z-10 flex max-h-[min(90dvh,44rem)] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl shadow-2xl sm:rounded-2xl">
          <div className="modal-dark-head shrink-0 px-4 pb-3.5 pt-4 sm:px-5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="modal-dark-gold text-[11px] font-bold uppercase tracking-[0.14em]">{t("woKicker")}</p>
                <h2 id="web-orders-title" className="pos-dialog-title text-xl">
                  {t("woToolbar")}
                </h2>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
                {t("close")}
              </button>
            </div>
            {props.alert ? <AlertTools {...props.alert} /> : null}
            <div className="mt-3 flex flex-wrap gap-2" role="tablist" aria-label={t("woToolbar")}>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "new"}
                className={`admin-filter-chip${tab === "new" ? " is-active" : ""}`}
                onClick={() => setTab("new")}
              >
                {t("woTabNew").replace("{n}", String(ringing.length + finishOrders.length))}
                {missedOnes.length > 0 ? ` · ${t("woTabMissed").replace("{n}", String(missedOnes.length))}` : ""}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "today"}
                className={`admin-filter-chip${tab === "today" ? " is-active" : ""}`}
                onClick={() => setTab("today")}
              >
                {t("woTabToday").replace("{n}", handled === null ? "…" : String(today.length))}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "yesterday"}
                className={`admin-filter-chip${tab === "yesterday" ? " is-active" : ""}`}
                data-testid="wo-tab-yesterday"
                onClick={() => setTab("yesterday")}
              >
                {t("woPosTabYesterday").replace("{n}", yesterday === null ? "…" : String(yday.length))}
              </button>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
            {listError ? (
              <p className="wo-error mb-3" role="alert">
                {listError}
              </p>
            ) : null}
            {tab === "new" ? (
              waiting.length === 0 && finishOrders.length === 0 ? (
                <p className="pos-menu-note">{t("woNoNew")}</p>
              ) : (
                <ul className="space-y-2 sm:space-y-2.5">
                  {finishOrders.map((o) => (
                    <li key={`finish-${o.id}`} title={t("woFinishHint")}>
                      {card(
                        o,
                        <span className="ms-auto flex items-center gap-2">
                          <button type="button" className="btn btn-sm wo-finish-btn" onClick={() => setOpened(o)}>
                            {t("woFinish")}
                          </button>
                        </span>,
                      )}
                    </li>
                  ))}
                  {waiting.map((o) => {
                    const missed = isWebOrderMissed(o, at);
                    return (
                      <li key={o.id} title={missed ? t("woMissedHint") : undefined}>
                        {card(o, missed ? <span className="wo-missed-chip">{t("woMissed")}</span> : undefined, missed)}
                      </li>
                    );
                  })}
                </ul>
              )
            ) : tab === "today" ? (
              handledList(handled, t("woNoToday"))
            ) : (
              handledList(yesterday, t("woPosNoYesterday"))
            )}
          </div>
        </div>
      </div>

      {openOrder ? (
        <WebOrderConfirmDialog
          key={openOrder.id}
          order={openOrder}
          profile={profile}
          posBranchId={branchId}
          posBranchName={props.branchName}
          settings={settings}
          products={props.products}
          categories={props.categories}
          customers={props.customers}
          counterReady={props.counterReady}
          notReadyReason={props.notReadyReason}
          printCopies={props.printCopies}
          onPrintCopiesChange={props.onPrintCopiesChange}
          needsFinish={needsFinishIds.has(openOrder.id)}
          saleCancelled={saleCancelledIds.has(openOrder.id)}
          sale={localSales.get(openOrder.id)}
          onOpenSale={props.onOpenSale ? (o) => void openSale(o) : undefined}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </>
  );
}

const SoundIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
);
const BellIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>
);

/** Under the dialog title: check the ringtone's volume; turn on Mac notifications. */
function AlertTools({
  desktop,
  onTestSound,
  onEnableDesktop,
}: {
  desktop: DesktopAlertState;
  onTestSound: () => void;
  onEnableDesktop: () => void;
}) {
  const { t } = useLocale();
  return (
    <div className="wo-alert-tools" data-testid="web-orders-alert-tools">
      <button
        type="button"
        className="btn btn-ghost btn-sm wo-alert-btn"
        title={t("woTestSoundHint")}
        onClick={onTestSound}
        data-testid="web-orders-test-sound"
      >
        <SoundIcon />
        {t("woTestSound")}
      </button>
      {desktop === "default" ? (
        <button
          type="button"
          className="btn btn-ghost btn-sm wo-alert-btn"
          title={t("woDesktopEnableHint")}
          onClick={onEnableDesktop}
          data-testid="web-orders-enable-desktop"
        >
          <BellIcon />
          {t("woDesktopEnable")}
        </button>
      ) : desktop === "granted" ? (
        <span className="wo-alert-note is-on" title={t("woDesktopEnableHint")}>
          <BellIcon />
          {t("woDesktopOn")}
        </span>
      ) : desktop === "denied" ? (
        <span className="wo-alert-note" role="note">
          {t("woDesktopBlocked")}
        </span>
      ) : null}
    </div>
  );
}
