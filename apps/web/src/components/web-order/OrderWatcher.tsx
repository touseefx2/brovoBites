"use client";

/**
 * Background watch of this device's active web orders (under 6 h old, not
 * final), on the menu and the order pages: one lookup every 30 s while the
 * page is visible (at once when it comes back), every minute while hidden
 * only if a system notification can be shown. A change → a toast at the top
 * (inside an open sheet, under its header, while one is open)
 * (plus chime / vibrate / notification, in order-alerts.ts). No active orders
 * → nothing runs, nothing is fetched. localStorage is read only after mount.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useLocale } from "@/i18n/locale-context";
import { readMyOrders, readSeenStatuses, useWebCart } from "@/lib/web-orders/cart";
import { useSheetToastSlot } from "./BottomSheet";
import { lookupWebOrders } from "./lookup";
import {
  activeOrders,
  lastCheckedAt,
  notificationsGranted,
  onOrderEvents,
  reportStatuses,
  unlockAudio,
  WATCH_EVERY_MS,
  WATCH_HIDDEN_EVERY_MS,
  type OrderAlert,
} from "./order-alerts";

/** Let the page paint first. */
const FIRST_CHECK_MS = 1500;
const TOAST_MS = 12_000;

export function OrderWatcher() {
  const { t } = useLocale();
  const tRef = useRef(t);
  const pathname = usePathname();
  // Before hydration this is the (empty) server snapshot: nothing is read or fetched.
  const { myOrders } = useWebCart();
  const [seenTick, setSeenTick] = useState(0);
  const [alerts, setAlerts] = useState<OrderAlert[]>([]);
  const timers = useRef(new Map<number, number>());
  const sheetSlot = useSheetToastSlot();

  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    const all = timers.current;
    const off = onOrderEvents((e) => {
      if (e.type === "seen") setSeenTick((n) => n + 1);
      if (e.type !== "alert") return;
      const a = e.alert;
      setAlerts((list) => [a, ...list.filter((x) => x.id !== a.id)].slice(0, 3));
      all.set(
        a.key,
        window.setTimeout(() => {
          all.delete(a.key);
          setAlerts((list) => list.filter((x) => x.key !== a.key));
        }, TOAST_MS),
      );
    });
    return () => {
      off();
      all.forEach((tm) => window.clearTimeout(tm));
      all.clear();
    };
  }, []);

  const activeKey = useMemo(() => {
    if (!myOrders.length) return "";
    return activeOrders(myOrders, readSeenStatuses())
      .map((o) => o.id)
      .join(",");
    // seenTick: an order turned final → re-read the seen statuses
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myOrders, seenTick]);

  useEffect(() => {
    if (!activeKey) return;
    let alive = true;
    let timer = 0;
    let inflight = false;

    const due = () => {
      const now = Date.now();
      return activeOrders(readMyOrders(), readSeenStatuses(), now).filter(
        // The status page checks its own order more often: no double asking.
        (o) => now - lastCheckedAt(o.id) >= WATCH_EVERY_MS - 2000,
      );
    };
    const schedule = (ms: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(tick, ms);
    };
    const tick = async () => {
      if (!alive || inflight) return;
      if (document.hidden && !notificationsGranted()) return; // resumes on visibilitychange
      const list = due();
      if (list.length) {
        inflight = true;
        const r = await lookupWebOrders(list.map((o) => ({ id: o.id, secret: o.secret })));
        inflight = false;
        if (!alive) return;
        if (r.ok) reportStatuses(r.orders, list.map((o) => o.id), tRef.current);
      }
      schedule(document.hidden ? WATCH_HIDDEN_EVERY_MS : WATCH_EVERY_MS);
    };
    const onVisible = () => {
      if (document.hidden) return;
      window.clearTimeout(timer);
      void tick();
    };
    // Every tap until the sound is on: iPhone refuses it on pointerdown (only touchend / click).
    const GESTURES = ["pointerdown", "touchend", "click", "keydown"] as const;
    const stopGestures = () => {
      for (const ev of GESTURES) window.removeEventListener(ev, onGesture, true);
    };
    function onGesture() {
      void unlockAudio().then((on) => {
        if (on) stopGestures();
      });
    }

    schedule(FIRST_CHECK_MS);
    document.addEventListener("visibilitychange", onVisible);
    for (const ev of GESTURES) window.addEventListener(ev, onGesture, { capture: true, passive: true });

    // Alerts already allowed on this phone: new orders get push too, without asking again.
    if (notificationsGranted()) {
      const orders = activeOrders(readMyOrders(), readSeenStatuses()).map((o) => ({ id: o.id, secret: o.secret }));
      void import("./push-client").then((m) => (alive ? m.autoSubscribe(orders) : undefined)).catch(() => {});
    }

    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      stopGestures();
    };
  }, [activeKey]);

  const dismiss = (key: number) => {
    const tm = timers.current.get(key);
    if (tm) window.clearTimeout(tm);
    timers.current.delete(key);
    setAlerts((list) => list.filter((x) => x.key !== key));
  };

  const toasts = (
    <div
      className={sheetSlot ? "wo-toasts wo-toasts-in-sheet" : "wo-toasts"}
      role="status"
      aria-live="polite"
      data-testid="wo-toasts"
    >
      {alerts.map((a) => {
        const href = `/orders/${encodeURIComponent(a.id)}`;
        const here = pathname === href;
        return (
          <div
            key={a.key}
            className="wo-toast"
            data-status={a.status}
            {...(a.kind ? { "data-kind": a.kind } : {})}
            data-testid="wo-toast"
          >
            <span className="wo-toast-icon" aria-hidden>
              <ToastIcon status={a.status} />
            </span>
            {here ? (
              <p className="wo-toast-text">{a.text}</p>
            ) : (
              <Link href={href} className="wo-toast-text wo-toast-link" onClick={() => dismiss(a.key)}>
                <span>{a.text}</span>
                <span className="wo-toast-view">{t("woSiteAlertView")}</span>
              </Link>
            )}
            <button type="button" className="wo-toast-close" aria-label={t("woClose")} onClick={() => dismiss(a.key)}>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
        );
      })}
    </div>
  );
  // A sheet is open: show the toasts under its header, not over it.
  return sheetSlot ? createPortal(toasts, sheetSlot) : toasts;
}

function ToastIcon({ status }: { status: OrderAlert["status"] }) {
  const common = {
    viewBox: "0 0 24 24",
    width: 18,
    height: 18,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2.6,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  if (status === "cancelled") {
    return (
      <svg {...common}>
        <path d="M6 6l12 12M18 6L6 18" />
      </svg>
    );
  }
  if (status === "out") {
    return (
      <svg {...common}>
        <path d="M3 16V7h11v9M14 10h4l3 3v3h-7" />
        <circle cx="7" cy="17" r="1.8" />
        <circle cx="17.5" cy="17" r="1.8" />
      </svg>
    );
  }
  if (status === "ready") {
    return (
      <svg {...common}>
        <path d="M5 9h14l-1.2 10.5a1.5 1.5 0 0 1-1.5 1.5H7.7a1.5 1.5 0 0 1-1.5-1.5L5 9zM9 9V7a3 3 0 0 1 6 0v2" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}
