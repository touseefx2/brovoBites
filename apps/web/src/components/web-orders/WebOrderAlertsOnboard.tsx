"use client";

import { useEffect, useState } from "react";
import { useLocale } from "@/i18n/locale-context";
import {
  desktopAlertState,
  mergeAlertPermission,
  type DesktopAlertState,
} from "@/lib/web-orders/desktop-notify";

/**
 * A one-tap strip under the POS header: "Turn on web order alerts" while the
 * browser has not been asked for notifications yet ("default"). Browsers only
 * show the permission prompt (and only unlock sound) from a click, so the POS
 * can't ask by itself on load — this is the click. Not a modal: selling goes on.
 *  - Turn on: unlock sound + ask for notifications + ring once, then it hides;
 *    blocked → a short "how to allow" hint until closed.
 *  - Later: hidden for this browser session (sessionStorage); back on the next
 *    session while still not asked.
 * Never shown once allowed / blocked or where notifications are unsupported
 * (the "Enable sound" chip in the banner covers sound then).
 */

const LATER_KEY = "bb.woAlertsOnboard.later";

function readLater(): boolean {
  try {
    return window.sessionStorage.getItem(LATER_KEY) === "1";
  } catch {
    return false;
  }
}

function saveLater() {
  try {
    window.sessionStorage.setItem(LATER_KEY, "1");
  } catch {}
}

/** Notification permission, kept current (site settings can change it any time). */
function useAlertPermission(): DesktopAlertState {
  const [state, setState] = useState<DesktopAlertState>("unsupported");
  useEffect(() => {
    let alive = true;
    let status: PermissionStatus | null = null;
    const sync = () => {
      if (alive) setState(mergeAlertPermission(desktopAlertState(), status?.state ?? null));
    };
    sync();
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    if (desktopAlertState() !== "unsupported") {
      navigator.permissions
        ?.query({ name: "notifications" as PermissionName })
        .then((s) => {
          if (!alive) return;
          status = s;
          s.addEventListener("change", sync);
          sync();
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
      status?.removeEventListener("change", sync);
    };
  }, []);
  return state;
}

type Phase = "ask" | "busy" | "blocked" | "done";

export function WebOrderAlertsOnboard({
  enabled,
  onTurnOn,
}: {
  /** Online ordering is on and the POS has a branch. */
  enabled: boolean;
  onTurnOn: () => Promise<DesktopAlertState>;
}) {
  const { t } = useLocale();
  const permission = useAlertPermission();
  // null until sessionStorage is read (after mount — no SSR mismatch).
  const [later, setLater] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<Phase>("ask");
  useEffect(() => setLater(readLater()), []);

  if (phase === "blocked") {
    return (
      <div className="wo-onboard is-blocked shrink-0" role="status" data-testid="wo-alerts-onboard" data-phase="blocked">
        <span className="wo-onboard-icon" aria-hidden>
          <BellOffIcon />
        </span>
        <div className="wo-onboard-text">
          <p className="wo-onboard-title">{t("woOnboardBlockedTitle")}</p>
          <p className="wo-onboard-sub">{t("woOnboardBlockedHint")}</p>
        </div>
        <div className="wo-onboard-actions">
          <button
            type="button"
            className="wo-onboard-later"
            data-testid="wo-alerts-dismiss"
            onClick={() => {
              saveLater();
              setPhase("done");
            }}
          >
            {t("woOnboardOk")}
          </button>
        </div>
      </div>
    );
  }

  if (!enabled || later !== false || phase === "done") return null;
  if (permission !== "default" && phase !== "busy") return null;

  const turnOn = () => {
    if (phase === "busy") return;
    setPhase("busy");
    void onTurnOn()
      .then((state) => {
        if (state === "denied") {
          setPhase("blocked");
          return;
        }
        // Allowed, or the prompt was closed without an answer: not again this session.
        saveLater();
        setPhase("done");
      })
      .catch(() => setPhase("ask"));
  };

  return (
    <div className="wo-onboard shrink-0" role="region" aria-label={t("woOnboardTitle")} data-testid="wo-alerts-onboard" data-phase={phase}>
      <span className="wo-onboard-icon" aria-hidden>
        <BellIcon />
      </span>
      <div className="wo-onboard-text">
        <p className="wo-onboard-title">{t("woOnboardTitle")}</p>
        <p className="wo-onboard-sub">{t("woOnboardSub")}</p>
      </div>
      <div className="wo-onboard-actions">
        <button
          type="button"
          className="wo-onboard-on"
          data-testid="wo-alerts-on"
          disabled={phase === "busy"}
          onClick={turnOn}
        >
          {t("woOnboardOn")}
        </button>
        <button
          type="button"
          className="wo-onboard-later"
          data-testid="wo-alerts-later"
          disabled={phase === "busy"}
          onClick={() => {
            saveLater();
            setLater(true);
          }}
        >
          {t("woOnboardLater")}
        </button>
      </div>
    </div>
  );
}

function BellIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

function BellOffIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5" />
      <path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      <path d="m2 2 20 20" />
    </svg>
  );
}
