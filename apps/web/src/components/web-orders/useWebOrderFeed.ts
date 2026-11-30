"use client";

import { useEffect, useMemo, useState } from "react";
import { isWebOrderMissed, type WebOrder } from "@bravobites/domain";
import { getQueuedOrder } from "@/lib/pos-queue/db";
import { onNewWebOrders, webOrdersNeedingFinish } from "@/lib/web-orders/pos";

/**
 * The POS's always-on web-order listener: every "new" order of the active
 * branch (newest first). `unhandledOrders` / `unhandledCount` = new and not
 * Missed — what rings.
 * A cache-only start (offline reload) never starts the alert; orders that
 * came in before the POS opened still do once the server answers.
 * `failed`: the listener stopped with an error (rules / access) — the POS
 * must say so, or orders would go Missed without a sound.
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
        .then((orders) => {
          if (alive) setState({ key, orders });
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
