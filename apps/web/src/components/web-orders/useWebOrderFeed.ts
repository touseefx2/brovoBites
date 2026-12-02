"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isWebOrderMissed, type WebOrder } from "@bravobites/domain";
import { getQueuedOrder } from "@/lib/pos-queue/db";
import { keepUnknownFinish } from "@/lib/web-orders/finish-list";
import { fetchWebOrderNow, onNewWebOrders, webOrdersNeedingFinish } from "@/lib/web-orders/pos";

/**
 * The POS's always-on web-order listener: every "new" order of the active
 * branch (newest first). `unhandledOrders` / `unhandledCount` = new and not
 * Missed — what rings.
 * A cache-only start (offline reload) never starts the alert; orders that
 * came in before the POS opened still do once the server answers.
 * `failed`: the listener stopped with an error (rules / access) — the POS
 * must say so, or orders would go Missed without a sound.
 * `customerCancels`: orders that left the list because the CUSTOMER cancelled
 * them (seen while this screen was open) — the counter hears and sees it until
 * `dismissCancel`.
 */
export function useWebOrderFeed(uid: string | undefined, branchId: string) {
  const [feed, setFeed] = useState<{ key: string; list: WebOrder[]; live: boolean; failed: boolean }>({
    key: "",
    list: [],
    live: false,
    failed: false,
  });
  const key = uid && branchId ? `${uid}|${branchId}` : "";

  useEffect(() => {
    if (!key) return;
    return onNewWebOrders(
      branchId,
      (list, { fromCache }) =>
        setFeed((prev) => ({
          key,
          list,
          live: (prev.key === key && prev.live) || !fromCache,
          failed: false,
        })),
      () =>
        // A missing index is handled in onNewWebOrders (falls back); anything else lands here.
        setFeed((prev) => ({ ...(prev.key === key ? prev : { list: [], live: false }), key, failed: true })),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // An order turns "Missed" with time alone — re-check every 30 s.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const list = useMemo(() => (feed.key === key ? feed.list : []), [feed, key]);
  const live = feed.key === key && feed.live;

  // An order that leaves the live list: confirmed / staff-cancelled here or elsewhere,
  // or cancelled by the customer — read it once to know which.
  const [cancels, setCancels] = useState<{ key: string; list: WebOrder[] }>({ key: "", list: [] });
  const prevIds = useRef<{ key: string; ids: Set<string> } | null>(null);
  const keyNow = useRef(key);
  keyNow.current = key;
  useEffect(() => {
    if (!live) return;
    const ids = new Set(list.map((o) => o.id));
    const before = prevIds.current?.key === key ? prevIds.current.ids : null;
    prevIds.current = { key, ids };
    if (!before) return;
    const gone = [...before].filter((id) => !ids.has(id));
    if (!gone.length) return;
    // Not dropped by the next snapshot (metadata changes re-run this): only a branch / user switch.
    void Promise.all(gone.map(fetchWebOrderNow)).then((orders) => {
      if (keyNow.current !== key) return;
      const byCustomer = orders.filter(
        (o): o is WebOrder => Boolean(o && o.status === "cancelled" && o.cancelReason === "customer"),
      );
      if (!byCustomer.length) return;
      setCancels((prev) => {
        const kept = prev.key === key ? prev.list : [];
        const fresh = byCustomer.filter((o) => !kept.some((k) => k.id === o.id));
        return { key, list: [...fresh, ...kept].slice(0, 10) };
      });
    });
  }, [list, live, key]);
  const dismissCancel = useCallback((id: string) => {
    setCancels((prev) => ({ ...prev, list: prev.list.filter((o) => o.id !== id) }));
  }, []);
  const customerCancels = useMemo(() => (cancels.key === key ? cancels.list : []), [cancels, key]);
  /** What rings (new, not Missed) — only once the server answered. */
  const unhandledOrders = useMemo(() => {
    if (!live) return [];
    const at = new Date(now);
    return list.filter((o) => !isWebOrderMissed(o, at));
  }, [list, live, now]);
  return {
    newOrders: list,
    unhandledOrders,
    unhandledCount: unhandledOrders.length,
    failed: feed.key === key && feed.failed,
    customerCancels,
    dismissCancel,
  };
}

const isQueued = async (clientId: string) => Boolean(await getQueuedOrder(clientId).catch(() => undefined));

/**
 * Web orders this PC confirmed whose sale was never queued (reload / crash /
 * error between the claim and the sale): they need Finish. Checked at start,
 * every minute, when the net comes back and when `trigger` changes (pass the
 * queue's pending count). No reads unless such a claim is remembered.
 */
export function useWebOrderFinish(uid: string | undefined, branchId: string, trigger: unknown) {
  const [state, setState] = useState<{ key: string; orders: WebOrder[] }>({ key: "", orders: [] });
  const key = uid && branchId ? `${uid}|${branchId}` : "";

  useEffect(() => {
    if (!key) return;
    let alive = true;
    let running = false;
    const run = () => {
      if (running) return;
      running = true;
      void webOrdersNeedingFinish(branchId, isQueued)
        .then(({ orders, unknown }) => {
          if (!alive) return;
          // A check that failed (net blip) keeps the order: dropping it would hide
          // Finish while offline and ring again when the net comes back.
          setState((prev) => ({ key, orders: keepUnknownFinish(prev.key === key ? prev.orders : [], orders, unknown) }));
        })
        .catch(() => {})
        .finally(() => {
          running = false;
        });
    };
    run();
    const id = window.setInterval(run, 60_000);
    window.addEventListener("online", run);
    return () => {
      alive = false;
      window.clearInterval(id);
      window.removeEventListener("online", run);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, trigger]);

  return state.key === key ? state.orders : [];
}
