"use client";

/**
 * Web-order alerts on the admin dashboard (owner's wish: the owner hears a new
 * web order even when the POS isn't open): the same ringtone, "(N)" title,
 * Mac notification and "1 new web order · Open in POS" line as the POS, plus
 * the customer's cancels. "Open in POS" goes to /pos?web=new (the POS opens
 * its new web orders). With the POS open in the same browser, an order rings
 * once (claimRing in useWebOrderAlert).
 */
import { useEffect, useState } from "react";
import type { Branch, ShopSettings } from "@bravobites/domain";
import { useAuth } from "@/lib/auth-context";
import { useLocale } from "@/i18n/locale-context";
import { fetchBranches, onSettingsSnapshot } from "@/lib/firestore";
import { useWebOrderAlert } from "@/lib/web-orders/alert";
import { useWebOrderFeed } from "./useWebOrderFeed";
import { WebOrdersBanner } from "./WebOrdersBanner";
import { WebOrderAlertsOnboard } from "./WebOrderAlertsOnboard";

const openPos = () => window.location.assign("/pos?web=new");

/** The branch whose orders ring here: a counter's own; the owner's first active branch. */
function useAlertBranch(): string {
  const { profile, activeBranchId } = useAuth();
  const [branches, setBranches] = useState<Branch[]>([]);
  useEffect(() => {
    if (!profile) return;
    let alive = true;
    fetchBranches()
      .then((all) => {
        if (alive) setBranches(all.filter((b) => b.isActive));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [profile]);
  if (!profile) return "";
  const allowed = profile.role === "owner" ? branches : branches.filter((b) => profile.branchIds.includes(b.id));
  if (profile.role !== "owner" && activeBranchId && allowed.some((b) => b.id === activeBranchId)) return activeBranchId;
  return allowed[0]?.id ?? "";
}

export function AdminWebOrderAlerts() {
  const { profile } = useAuth();
  const { t } = useLocale();
  const branchId = useAlertBranch();
  const [settings, setSettings] = useState<ShopSettings | null>(null);
  useEffect(() => onSettingsSnapshot(setSettings, () => {}), []);
  const on = Boolean(settings?.onlineOrderingEnabled && branchId && profile);

  const feed = useWebOrderFeed(on ? profile?.uid : undefined, branchId);
  const alert = useWebOrderAlert(feed.unhandledCount, {
    orders: feed.unhandledOrders,
    cancels: feed.customerCancels,
    onOpenOrders: openPos,
  });
  if (!on) return null;
  return (
    <div className="admin-web-alerts shrink-0" data-testid="admin-web-alerts">
      <WebOrdersBanner
        count={feed.unhandledCount}
        feedFailed={feed.failed}
        soundReady={alert.soundReady}
        soundOff={alert.soundLocked}
        desktopAsk={alert.desktop === "default"}
        onOpen={openPos}
        openLabel={t("woOpenPos")}
        onEnableSound={alert.enableSound}
        onEnableDesktop={alert.enableDesktop}
        cancels={feed.customerCancels}
        onDismissCancel={feed.dismissCancel}
      />
      <WebOrderAlertsOnboard enabled={on} onTurnOn={alert.turnOnAlerts} />
    </div>
  );
}
