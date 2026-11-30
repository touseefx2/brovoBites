"use client";

import { useLocale } from "@/i18n/locale-context";

/**
 * Under the POS header: "2 new web orders · Open" while anything waits (+ "Enable
 * sound" / "Enable desktop alerts" until done), "1 web order not saved · Finish" for a claim whose sale never got
 * queued, and a warning when the web-order list can't be loaded at all.
 */
export function WebOrdersBanner({
  count,
  finishCount = 0,
  feedFailed = false,
  soundReady,
  desktopAsk = false,
  onOpen,
  onEnableSound,
  onEnableDesktop,
}: {
  count: number;
  /** Confirmed on this PC, sale not saved (any day). */
  finishCount?: number;
  /** The live list failed (rules / network) while online ordering is on. */
  feedFailed?: boolean;
  soundReady: boolean;
  /** Desktop notifications not asked yet: show "Enable desktop alerts". */
  desktopAsk?: boolean;
  onOpen: () => void;
  onEnableSound: () => void;
  onEnableDesktop?: () => void;
}) {
  const { t } = useLocale();
  if (count <= 0 && finishCount <= 0 && !feedFailed) return null;
  return (
    <>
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
            <span className="wo-banner-open">{t("woOpen")}</span>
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
    </>
  );
}
