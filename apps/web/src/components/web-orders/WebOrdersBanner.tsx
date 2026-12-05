"use client";

import { formatOrderDateTime, formatPkr, webOrderRef, type WebOrder } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";

/**
 * Under the POS header: "2 new web orders · Open" while anything waits (+ "Enable
 * sound" / "Enable desktop alerts" until done), "1 web order not saved · Finish" for a claim whose sale never got
 * queued, a warning when the web-order list can't be loaded at all, and one
 * line per order the CUSTOMER cancelled ("Cancelled by the customer: Ali ·
 * Rs 980 · placed …" + OK), and "Sound is off — tap to turn on" while online
 * ordering is on but the browser keeps sound locked (no click since the page
 * loaded, e.g. after a Mac restart or the reload after a deploy) and nothing
 * waits. Also on the admin dashboard (`openLabel`: "Open in POS").
 */
export function WebOrdersBanner({
  count,
  finishCount = 0,
  feedFailed = false,
  soundReady,
  soundOff = false,
  desktopAsk = false,
  onOpen,
  onEnableSound,
  onEnableDesktop,
  cancels = [],
  onDismissCancel,
  openLabel,
}: {
  count: number;
  /** Confirmed on this PC, sale not saved (any day). */
  finishCount?: number;
  /** The live list failed (rules / network) while online ordering is on. */
  feedFailed?: boolean;
  soundReady: boolean;
  /** Online ordering is on and sound is locked: show "Sound is off — tap to turn on". */
  soundOff?: boolean;
  /** Desktop notifications not asked yet: show "Enable desktop alerts". */
  desktopAsk?: boolean;
  onOpen: () => void;
  onEnableSound: () => void;
  onEnableDesktop?: () => void;
  /** Orders the customer cancelled (until OK). */
  cancels?: readonly WebOrder[];
  onDismissCancel?: (id: string) => void;
  /** The Open button's text (default "Open"). */
  openLabel?: string;
}) {
  const { t } = useLocale();
  // With an order waiting, its line has the "Enable sound" chip instead.
  const soundOffRow = soundOff && count <= 0;
  if (count <= 0 && finishCount <= 0 && !feedFailed && cancels.length === 0 && !soundOffRow) return null;
  return (
    <>
      {cancels.map((o) => (
        <div key={o.id} className="wo-banner wo-banner-cancel shrink-0" role="alert" data-testid="web-orders-cancel-banner">
          <span className="wo-banner-x" aria-hidden>
            ✕
          </span>
          <span className="wo-banner-main wo-banner-text">
            {t("woCancelBanner")
              .replace("{ref}", webOrderRef(o.id))
              .replace("{name}", o.customerName || "—")
              .replace("{total}", formatPkr(o.total))
              .replace("{time}", formatOrderDateTime(o.createdAt))}
          </span>
          {onDismissCancel ? (
            <button type="button" className="wo-sound-chip" onClick={() => onDismissCancel(o.id)}>
              {t("woCancelDismiss")}
            </button>
          ) : null}
        </div>
      ))}
      {feedFailed ? (
        <div className="wo-banner shrink-0" role="alert" data-testid="web-orders-feed-failed">
          <span className="wo-banner-main">{t("woFeedFailed")}</span>
        </div>
      ) : null}
      {finishCount > 0 ? (
        <div className="wo-banner shrink-0" role="alert" data-testid="web-orders-finish-banner">
          <span className="wo-banner-dot" aria-hidden />
          <button type="button" className="wo-banner-main" onClick={onOpen}>
            <span>{t("woBannerFinish").replace("{n}", String(finishCount))}</span>
            <span className="wo-banner-open">{t("woFinish")}</span>
          </button>
        </div>
      ) : null}
      {count > 0 ? (
        <div className="wo-banner shrink-0" role="status" aria-live="polite" data-testid="web-orders-banner">
          <span className="wo-banner-dot" aria-hidden />
          <button type="button" className="wo-banner-main" onClick={onOpen}>
            <span>{count === 1 ? t("woBannerOne") : t("woBannerMany").replace("{n}", String(count))}</span>
            <span className="wo-banner-open">{openLabel ?? t("woOpen")}</span>
          </button>
          {!soundReady ? (
            <button
              type="button"
              className="wo-sound-chip"
              title={t("woEnableSoundHint")}
              onClick={onEnableSound}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
              {t("woEnableSound")}
            </button>
          ) : null}
          {desktopAsk && onEnableDesktop ? (
            <button
              type="button"
              className="wo-sound-chip"
              title={t("woDesktopEnableHint")}
              onClick={onEnableDesktop}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>
              {t("woDesktopEnable")}
            </button>
          ) : null}
        </div>
      ) : null}
      {soundOffRow ? (
        <button
          type="button"
          className="wo-sound-off shrink-0"
          title={t("woEnableSoundHint")}
          // On press too: a mouse press already unlocks sound (useWebOrderAlert),
          // which removes this row before the click lands. Click: keyboard and
          // touch (a touch press doesn't unlock). A second call doesn't ring twice.
          onPointerDown={onEnableSound}
          onClick={onEnableSound}
          data-testid="web-orders-sound-off"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/></svg>
          <span>{t("woSoundOff")}</span>
        </button>
      ) : null}
    </>
  );
}
