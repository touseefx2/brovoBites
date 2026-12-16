"use client";

/**
 * One web order's status, for the customer who placed it on this device (the
 * secret lives in localStorage). Polls the lookup API: every 10 s while the
 * restaurant hasn't confirmed, every 30 s after, every minute for a few hours
 * once expired (the counter can still confirm it), never once it's over, and
 * not while the tab is hidden (unless a system notification can be shown).
 * Every answer goes through the same change detection as the background
 * watcher (toast, chime, notification). While the order still waits, the
 * customer can cancel it or correct the delivery address; after that, a call /
 * WhatsApp does it.
 */
import { Fragment, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { formatPkr, WEB_ORDER_LIMITS, type WebOrderPublicStatus, webOrderRef } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import type { MessageKey } from "@/i18n/dictionaries";
import type { PublicWebOrderView } from "@/lib/web-orders/api-types";
import { saveCustomer, useWebCart } from "@/lib/web-orders/cart";
import { EXPIRED_POLL_FOR_MS, FINAL_STATUSES, lookupWebOrders } from "@/components/web-order/lookup";
import { notificationsGranted, reportStatuses, WATCH_HIDDEN_EVERY_MS } from "@/components/web-order/order-alerts";
import { NotifyMe } from "@/components/web-order/NotifyMe";
import { CustomerCancel, type CancelOutcome } from "@/components/web-order/CustomerCancel";
import { OrderPageShell, StatusChip } from "@/components/web-order/OrderPageShell";
import { buildWhatsAppUrl, shopDateTime, telHref } from "@/components/web-order/links";
import { CashDue, EasyPaisaDue, PaidLine } from "@/components/web-order/PayOnline";
import { CallIcon, ChatIcon, ClockIcon } from "@/components/web-order/ClosedNotice";
import { OrderTrack, type TrackStep } from "@/components/web-order/OrderTrack";
import { DeliveryPlace } from "@/components/web-order/DeliveryPlace";
import { PickupPlace } from "@/components/web-order/PickupPlace";
import { ChefCooking } from "@/components/web-order/ChefCooking";
import { RiderOnTheWay } from "@/components/web-order/RiderOnTheWay";
import { formatReadyIn, minutesUntil, readyClock } from "@/lib/web-orders/ready-time";

type Load = "loading" | "ok" | "notfound" | "error";

const STEP_INDEX: Record<WebOrderPublicStatus, number> = {
  waiting: 0,
  confirmed: 1,
  ready: 2,
  out: 2,
  completed: 3,
  cancelled: -1,
  expired: -1,
};

const CANCEL_TEXT: Record<string, MessageKey> = {
  busy: "woCancelBusy",
  unavailable: "woCancelUnavailable",
};

export default function WebOrderStatusPage() {
  const { t, locale } = useLocale();
  const params = useParams<{ id: string }>();
  const id = decodeURIComponent(String(params?.id ?? ""));
  const { myOrders, customer } = useWebCart();
  const mine = myOrders.find((o) => o.id === id) ?? null;
  // localStorage is read after hydration: until then "not on this phone" would be a lie.
  const [mounted, setMounted] = useState(false);
  const [view, setView] = useState<PublicWebOrderView | null>(null);
  const [load, setLoad] = useState<Load>("loading");
  const [now, setNow] = useState(() => Date.now());
  const [retryKey, setRetryKey] = useState(0);
  const statusRef = useRef<WebOrderPublicStatus | null>(null);
  const createdAtRef = useRef("");
  const tRef = useRef(t);
  // Arrived straight from Place order (?placed=1): offer alerts up front.
  const [justPlaced, setJustPlaced] = useState(false);
  const [cancelNote, setCancelNote] = useState<CancelOutcome | null>(null);
  /** They were changing the address when the restaurant confirmed. */
  const [addressTooLate, setAddressTooLate] = useState(false);

  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    setMounted(true);
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get("placed") === "1") {
        setJustPlaced(true);
        url.searchParams.delete("placed");
        window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
      }
    } catch {
      // no prompt, the regular "Notify me" card still shows
    }
  }, []);

  const secret = mine?.secret ?? "";
  useEffect(() => {
    if (!secret) return;
    let alive = true;
    let timer = 0;
    let inflight = false;
    const schedule = () => {
      window.clearTimeout(timer);
      const s = statusRef.current;
      if (s && FINAL_STATUSES.has(s)) return;
      if (s === "expired") {
        // The counter may still confirm it (after a call): check every minute, for a while.
        if (Date.now() - Date.parse(createdAtRef.current) > EXPIRED_POLL_FOR_MS) return;
        timer = window.setTimeout(tick, 60_000);
        return;
      }
      const ms = !s || s === "waiting" ? 10_000 : 30_000;
      timer = window.setTimeout(tick, document.hidden ? Math.max(ms, WATCH_HIDDEN_EVERY_MS) : ms);
    };
    const tick = async () => {
      // Hidden: resumes on visibilitychange — unless a system notification can tell them.
      if (inflight || (document.hidden && !notificationsGranted())) return;
      inflight = true;
      const r = await lookupWebOrders([{ id, secret }]);
      inflight = false;
      if (!alive) return;
      setNow(Date.now());
      if (r.ok) {
        reportStatuses(r.orders, [id], tRef.current);
        const v = r.orders.find((o) => o.id === id) ?? null;
        setView(v);
        statusRef.current = v?.status ?? null;
        createdAtRef.current = v?.createdAt ?? "";
        setLoad(v ? "ok" : "notfound");
        if (!v) return; // gone (or never saved): nothing to poll
      } else {
        setLoad((prev) => (prev === "ok" ? prev : "error"));
      }
      schedule();
    };
    const onVisible = () => {
      if (document.hidden) return;
      const s = statusRef.current;
      if (s && FINAL_STATUSES.has(s)) return;
      window.clearTimeout(timer);
      void tick();
    };
    void tick();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [id, secret, retryKey]);

  // The "please call" hint appears by itself, between polls too.
  useEffect(() => {
    if (view?.status !== "waiting") return;
    const tm = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(tm);
  }, [view?.status]);

  if (!mounted) {
    return (
      <OrderPageShell title={t("woOrderTitle")}>
        <p className="wo-page-note">{t("woLoading")}</p>
      </OrderPageShell>
    );
  }

  if (!mine) {
    return (
      <OrderPageShell title={t("woOrderTitle")}>
        <div className="wo-card">
          <p>{t("woNotOnDevice")}</p>
          <Link href="/" className="wo-primary wo-primary-inline">
            {t("woBackToMenu")}
          </Link>
        </div>
      </OrderPageShell>
    );
  }

  if (!view) {
    return (
      <OrderPageShell title={t("woOrderTitle")}>
        {load === "loading" ? (
          <p className="wo-page-note">{t("woLoading")}</p>
        ) : (
          <div className="wo-card" role="alert">
            <p>{load === "notfound" ? t("woNotFound") : t("woLoadFailed")}</p>
            {load === "error" ? (
              <button type="button" className="wo-primary wo-primary-inline" onClick={() => setRetryKey((k) => k + 1)}>
                {t("retry")}
              </button>
            ) : null}
          </div>
        )}
      </OrderPageShell>
    );
  }

  const isDelivery = view.orderType === "delivery";
  const phone = view.branchPhone;
  // WhatsApp goes to the shop's WhatsApp number, as everywhere else on the site.
  const waitedMin = (now - Date.parse(view.createdAt)) / 60000;
  const showCallHint = view.status === "waiting" && waitedMin >= WEB_ORDER_LIMITS.callHintMinutes;
  const step = STEP_INDEX[view.status];
  const readyLeft = minutesUntil(view.readyAt, now);
  const steps: TrackStep[] = [
    { key: "placed", label: t("woStepPlaced"), icon: "placed" },
    { key: "confirmed", label: t("woStepConfirmed"), icon: "confirmed" },
    isDelivery
      ? { key: "third", label: t("woStepOut"), icon: "rider" }
      : { key: "third", label: t("woStepReady"), icon: "bag" },
    { key: "completed", label: t("woStepCompleted"), icon: "done" },
  ];
  /** Where it is now, in words. Confirmed: the ready time's own box says it. */
  const nowText: { title?: string; detail?: string } =
    view.status === "waiting"
      ? { title: t("woStepWaiting"), detail: showCallHint ? undefined : t("woWaitingHint") }
      : view.status === "ready" || view.status === "out"
        ? {
            title: view.status === "ready" ? t("woStepReady") : t("woRiderOnWay"),
            detail: view.readyAt ? t("woReadyAround").replace("{time}", readyClock(view.readyAt, now)) : undefined,
          }
        : view.status === "completed"
          ? { title: isDelivery ? t("woSiteDelivered") : t("woSitePickedUp") }
          : {};

  // Before Confirm there is no order number: the 4-digit ref the counter sees.
  const orderLabel = view.orderNumber ? `#${view.orderNumber}` : t("woOrderRef").replace("{n}", webOrderRef(id));
  const waHelpUrl = buildWhatsAppUrl(
    view.whatsappNumber || phone,
    locale,
    t("woSiteWaHelp")
      .replace("{time}", shopDateTime(view.createdAt))
      .replace("{ref}", ` (${orderLabel})`),
  );
  const contact =
    phone || waHelpUrl ? (
      <div className="wo-closed-actions">
        {phone ? (
          <a href={telHref(phone)} className="wo-chip-link">
            <CallIcon size={16} />
            {t("woCall")} <span dir="ltr" className="wo-call-no">{phone}</span>
          </a>
        ) : null}
        {waHelpUrl ? (
          <a href={waHelpUrl} target="_blank" rel="noopener noreferrer" className="wo-chip-link wo-chip-wa">
            <ChatIcon size={16} />
            {t("woWhatsApp")}
          </a>
        ) : null}
      </div>
    ) : null;

  const afterConfirm = view.status === "confirmed" || view.status === "ready" || view.status === "out";
  // The one place with the call / WhatsApp buttons: always there, its line fits the moment.
  const helpLead: MessageKey = showCallHint
    ? "woCallHint"
    : afterConfirm || cancelNote === "too_late"
      ? "woSiteCallToChange"
      : "woSiteHelpLead";
  const canCancel = (view.status === "waiting" || view.status === "expired") && cancelNote !== "too_late";
  const canChangeAddress = canCancel && isDelivery && !addressTooLate;
  const live = !FINAL_STATUSES.has(view.status);

  /** Still to pay: not once it is paid, over, or was never confirmed. */
  const payDue = live && view.status !== "expired" && !view.paid;

  const deliveryCell = (() => {
    if (view.deliveryPay === "rider") return { text: t("woPayRider"), cls: "wo-muted" };
    if (view.deliveryCharges != null && view.deliveryCharges > 0) {
      return { text: formatPkr(view.deliveryCharges), cls: "", ltr: true };
    }
    if (view.freeDelivery || view.deliveryCharges === 0) return { text: t("woFree"), cls: "wo-free" };
    return { text: t("woByRestaurant"), cls: "wo-muted" };
  })();

  return (
    <OrderPageShell title={t("woOrderTitle")} wide>
      {/* First: they chose EasyPaisa, so this is what they came for. */}
      {payDue && view.payBy === "easypaisa" ? (
        <EasyPaisaDue
          amount={view.confirmedTotal ?? view.total}
          deliveryOpen={isDelivery && view.status === "waiting"}
          orderLabel={orderLabel}
        />
      ) : null}
      <div className="wo-card wo-status-head">
        {view.updatedByRestaurant ? (
          <p className="wo-updated-note" role="note" data-testid="wo-updated-note">
            {t("woSiteUpdatedByRestaurant")}
          </p>
        ) : null}
        <div className="wo-status-top">
          <StatusChip status={view.status} />
          {view.orderNumber ? (
            <span className="wo-order-no">{t("woOrderNumber").replace("{n}", String(view.orderNumber))}</span>
          ) : (
            // No order number before Confirm: the 4-digit ref the counter sees too.
            <span className="wo-order-no" data-testid="wo-order-ref" dir="ltr">
              {t("woOrderRef").replace("{n}", webOrderRef(id))}
            </span>
          )}
        </div>
        <p className="wo-status-meta">
          <span>{(isDelivery ? t("woDeliveryFrom") : t("woPickupAt")).replace("{branch}", view.branchName)}</span>{" "}
          <span dir="ltr">{t("woPlacedAt").replace("{time}", shopDateTime(view.createdAt))}</span>
        </p>

        {/* The one thing they came back to look at. */}
        {view.status === "confirmed" && view.readyAt ? (
          <p className="wo-status-eta" data-testid="wo-status-eta">
            <ClockIcon size={22} />
            <span>
              {t("woReadyAround").replace("{time}", readyClock(view.readyAt, now))}
              {readyLeft >= 1 ? (
                <span className="wo-status-eta-in">
                  {t("woReadyInAbout").replace("{d}", formatReadyIn(readyLeft >= 60 ? Math.ceil(readyLeft / 5) * 5 : Math.ceil(readyLeft), t))}
                </span>
              ) : null}
            </span>
          </p>
        ) : null}

        {view.status === "confirmed" ? <ChefCooking label={t("woChefCooking")} /> : null}
        {isDelivery && view.status === "out" ? <RiderOnTheWay label={t("woRiderOnWay")} /> : null}

        {step >= 0 ? (
          <OrderTrack steps={steps} current={step} finished={view.status === "completed"} {...nowText} />
        ) : (
          <div className="wo-status-end" data-status={view.status}>
            <p>
              {view.status === "cancelled"
                ? view.cancelReason === "customer"
                  ? t("woSiteCancelledByYou")
                  : `${t("woCancelledHint")} ${t(CANCEL_TEXT[view.cancelReason ?? ""] ?? "woCancelOther")}`
                : t("woExpiredHint")}
            </p>
          </div>
        )}

        {view.status === "completed" ? (
          <p className="wo-status-thanks" data-testid="wo-status-thanks">
            {t("woSiteThanks")}
          </p>
        ) : null}

        {!isDelivery && view.status !== "cancelled" && (view.branchAddress || view.branchMapsUrl) ? (
          <PickupPlace
            name={view.branchName}
            address={view.branchAddress}
            mapsUrl={view.branchMapsUrl}
            testId="wo-status-place"
          />
        ) : null}

        {isDelivery && view.status !== "cancelled" && view.deliveryAddress ? (
          <DeliveryPlace
            id={id}
            secret={secret}
            address={view.deliveryAddress}
            canChange={canChangeAddress}
            onSaved={(address) => {
              setView((v) => (v ? { ...v, deliveryAddress: address } : v));
              // The next order starts from it too, like an address typed at checkout.
              if (customer) saveCustomer({ ...customer, address });
              setRetryKey((k) => k + 1);
            }}
            onTooLate={() => {
              setAddressTooLate(true);
              setRetryKey((k) => k + 1); // fresh status at once
            }}
          />
        ) : null}

        {addressTooLate && afterConfirm ? (
          <p className="wo-cancel-note" role="alert" data-testid="wo-address-too-late">
            {t("woAddrTooLate")}
          </p>
        ) : null}

        {cancelNote === "too_late" && afterConfirm ? (
          <p className="wo-cancel-note" role="alert" data-testid="wo-cancel-too-late">
            {t("woSiteCancelTooLate")}
          </p>
        ) : cancelNote === "not_found" ? (
          <p className="wo-cancel-note" role="alert">
            {t("woNotFound")}
          </p>
        ) : null}

        {contact ? (
          <div className={showCallHint ? "wo-help wo-call-hint" : "wo-help"} role={showCallHint ? "status" : undefined} data-testid="wo-help">
            <p className="wo-help-lead">{t(helpLead)}</p>
            {contact}
          </div>
        ) : null}

        {canCancel ? (
          <CustomerCancel
            id={id}
            secret={secret}
            onDone={(outcome) => {
              setCancelNote(outcome === "ok" ? null : outcome);
              setRetryKey((k) => k + 1); // fresh status at once
            }}
          />
        ) : null}

        {live && view.status !== "expired" ? <p className="wo-page-note">{t("woAutoUpdate")}</p> : null}
      </div>

      {live ? <NotifyMe id={id} secret={secret} prominent={justPlaced} /> : null}

      <section className="wo-card wo-bill-card" aria-labelledby="wo-bill-title">
        <h2 id="wo-bill-title" className="wo-card-title">
          {t("woBill")}
        </h2>
        <ul className="wo-bill-lines">
          {view.lines.map((l, i) => (
            <li key={i}>
              <span className="wo-bill-name">
                <span dir="ltr">{l.qty}×</span> <bdi>{l.name}</bdi>
                {l.size ? (
                  <>
                    {" · "}
                    <bdi>{l.size}</bdi>
                  </>
                ) : null}
                {l.custom ? (
                  <span className="wo-bill-tag" data-testid="wo-bill-custom">
                    {t("woBillCustom")}
                  </span>
                ) : null}
                {/* What is inside a deal, as made (picks, "No …", extras). Each part
                    isolated: English item names keep their order on the Urdu page. */}
                {l.parts?.length ? (
                  <span className="wo-bill-parts" data-testid="wo-bill-parts">
                    {l.parts.map((p, j) => (
                      <Fragment key={j}>
                        {j > 0 ? " · " : null}
                        <bdi>{p}</bdi>
                      </Fragment>
                    ))}
                  </span>
                ) : null}
                {l.note ? (
                  <span className="wo-bill-note">
                    <bdi>{l.note}</bdi>
                  </span>
                ) : null}
              </span>
              <span dir="ltr">{formatPkr(l.lineTotal)}</span>
            </li>
          ))}
        </ul>
        <dl className="wo-totals">
          <div>
            <dt>{t("woSubtotal")}</dt>
            <dd dir="ltr">{formatPkr(view.subtotal)}</dd>
          </div>
          {view.taxAmount > 0 ? (
            <div>
              <dt>{t("woTaxRow")}</dt>
              <dd dir="ltr">{formatPkr(view.taxAmount)}</dd>
            </div>
          ) : null}
          {isDelivery ? (
            <div>
              <dt>{t("woDeliveryRow")}</dt>
              <dd className={deliveryCell.cls} dir={deliveryCell.ltr ? "ltr" : undefined}>
                {deliveryCell.text}
              </dd>
            </div>
          ) : null}
          {view.discountAmount ? (
            <div>
              <dt>{t("woDiscountRow")}</dt>
              <dd dir="ltr">−{formatPkr(view.discountAmount)}</dd>
            </div>
          ) : null}
          <div className="wo-total-row">
            <dt>{t("woTotal")}</dt>
            <dd dir="ltr">{formatPkr(view.confirmedTotal ?? view.total)}</dd>
          </div>
        </dl>
        {view.paid ? (
          <PaidLine />
        ) : payDue && view.payBy !== "easypaisa" ? (
          <CashDue isDelivery={isDelivery} orderLabel={orderLabel} />
        ) : null}
      </section>

      <p className="wo-page-links">
        <Link href="/orders" className="wo-text-link">
          {t("woMyOrdersTitle")}
        </Link>
      </p>
    </OrderPageShell>
  );
}
