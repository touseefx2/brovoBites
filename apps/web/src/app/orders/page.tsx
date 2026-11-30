"use client";

/**
 * "My orders": the web orders placed on this device (ids + secrets in
 * localStorage), their status from one lookup call, each linking to its page.
 * "Forget me on this phone" clears the saved details and this list (there is no
 * login: the phone only remembers), so the next person on this phone sees nothing.
 */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { formatPkr } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import type { PublicWebOrderView } from "@/lib/web-orders/api-types";
import { forgetThisPhone, useWebCart } from "@/lib/web-orders/cart";
import { lookupWebOrders } from "@/components/web-order/lookup";
import { onOrderEvents, reportStatuses } from "@/components/web-order/order-alerts";
import { OrderPageShell, StatusChip } from "@/components/web-order/OrderPageShell";
import { shopDateTime } from "@/components/web-order/links";

export default function MyWebOrdersPage() {
  const { t } = useLocale();
  const { myOrders, customer } = useWebCart();
  const [mounted, setMounted] = useState(false);
  const [views, setViews] = useState<Map<string, PublicWebOrderView> | null>(null);
  const [failed, setFailed] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [askForget, setAskForget] = useState(false);
  const [forgotten, setForgotten] = useState(false);
  const tRef = useRef(t);

  useEffect(() => {
    tRef.current = t;
  }, [t]);

  // The background watcher's newer answers keep this list fresh too.
  useEffect(
    () =>
      onOrderEvents((e) => {
        if (e.type !== "views") return;
        setViews((prev) => {
          if (!prev) return prev;
          const next = new Map(prev);
          e.views.forEach((v) => next.set(v.id, v));
          return next;
        });
      }),
    [],
  );

  function forget() {
    forgetThisPhone();
    setViews(null);
    setFailed(false);
    setAskForget(false);
    setForgotten(true);
  }

  const canForget = myOrders.length > 0 || customer != null;
  const forgetBox =
    mounted && canForget ? (
      <div className="wo-forget">
        {askForget ? (
          <div className="wo-forget-ask" role="group" aria-labelledby="wo-forget-q">
            <p id="wo-forget-q">{t("woForgetAsk")}</p>
            <div className="wo-forget-actions">
              <button type="button" className="wo-danger-btn" onClick={forget} data-testid="wo-forget-confirm">
                {t("woForgetYes")}
              </button>
              <button type="button" className="wo-chip-link" onClick={() => setAskForget(false)} data-testid="wo-forget-cancel">
                {t("woForgetNo")}
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="wo-forget-lead">{t("woForgetLead")}</p>
            <button type="button" className="wo-chip-link" onClick={() => setAskForget(true)} data-testid="wo-forget-me">
              {t("woForgetMe")}
            </button>
          </>
        )}
      </div>
    ) : null;

  useEffect(() => setMounted(true), []);

  // One call for all of them (the ids only change when an order is added on this device).
  const idsKey = myOrders.map((o) => o.id).join(",");
  useEffect(() => {
    if (!idsKey) return;
    let alive = true;
    setFailed(false);
    void lookupWebOrders(myOrders.map((o) => ({ id: o.id, secret: o.secret }))).then((r) => {
      if (!alive) return;
      if (r.ok) {
        setViews(new Map(r.orders.map((o) => [o.id, o])));
        reportStatuses(r.orders, myOrders.map((o) => o.id), tRef.current);
      } else setFailed(true);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the ids
  }, [idsKey, retryKey]);

  return (
    <OrderPageShell title={t("woMyOrdersTitle")}>
      {!mounted ? (
        <p className="wo-page-note">{t("woLoading")}</p>
      ) : myOrders.length === 0 ? (
        <>
          {forgotten ? (
            <p className="wo-page-note wo-forgotten" role="status" data-testid="wo-forgotten">
              {t("woForgotten")}
            </p>
          ) : null}
          <div className="wo-card">
            <p>{t("woNoOrders")}</p>
            <Link href="/" className="wo-primary wo-primary-inline">
              {t("woBackToMenu")}
            </Link>
          </div>
          {forgetBox}
        </>
      ) : (
        <>
          {failed ? (
            <div className="wo-card wo-card-warn" role="alert">
              <p>{t("woLoadFailed")}</p>
              <button type="button" className="wo-chip-link" onClick={() => setRetryKey((k) => k + 1)}>
                {t("retry")}
              </button>
            </div>
          ) : null}
          <ul className="wo-order-list">
            {myOrders.map((o) => {
              const v = views?.get(o.id);
              const total = v ? (v.confirmedTotal ?? v.total) : o.total;
              const count = v ? v.lines.reduce((n, l) => n + l.qty, 0) : 0;
              return (
                <li key={o.id}>
                  <Link href={`/orders/${encodeURIComponent(o.id)}`} className="wo-order-row">
                    <span className="wo-order-row-main">
                      <span className="wo-order-row-when" dir="ltr">
                        {shopDateTime(v?.createdAt ?? o.createdAt)}
                      </span>
                      <span className="wo-order-row-sub">
                        {v ? (
                          <>
                            {v.orderType === "delivery" ? t("woDelivery") : t("woPickup")}
                            {count ? ` · ${count === 1 ? t("woItemsOne") : t("woItems").replace("{n}", String(count))}` : ""}
                            {v.orderNumber ? ` · ${t("woOrderNumber").replace("{n}", String(v.orderNumber))}` : ""}
                          </>
                        ) : views && !failed ? (
                          t("woNotFound")
                        ) : (
                          t("woViewOrder")
                        )}
                      </span>
                    </span>
                    <span className="wo-order-row-side">
                      {v ? <StatusChip status={v.status} /> : null}
                      <span className="wo-order-row-total" dir="ltr">
                        {formatPkr(total)}
                      </span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
          {forgetBox}
        </>
      )}
    </OrderPageShell>
  );
}
