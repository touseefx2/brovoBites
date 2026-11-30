"use client";

/**
 * "Notify me" on an order's status page: browser alerts (Web Push) for this
 * order, so the customer hears about Confirmed / Ready / On the way even with
 * the browser closed. Hidden where push can't work; on iPhone outside the
 * Home Screen app, a one-line hint instead. Right after placing an order it
 * shows as a prompt ("prominent") that can be put away. Place order itself
 * asks for permission (once per browser): while that prompt is open the card
 * says so, and once allowed this order is on without another tap.
 */
import { useEffect, useState } from "react";
import { useLocale } from "@/i18n/locale-context";
import type { MessageKey } from "@/i18n/dictionaries";
import {
  enableOrderPush,
  isPushOn,
  pendingPlacePush,
  pushSupport,
  subscribeOrderPush,
  type PushResult,
  type PushSupport,
} from "./push-client";

/** `asking`: the browser's prompt from the Place order tap is still open. */
type State = "idle" | "busy" | "asking" | PushResult;

const NOTE: Partial<Record<State, MessageKey>> = {
  asking: "woSiteNotifyAsking",
  on: "woSiteNotifyOn",
  local: "woSiteNotifyLocal",
  denied: "woSiteNotifyDenied",
  failed: "woSiteNotifyFailed",
};

export function NotifyMe({ id, secret, prominent }: { id: string; secret: string; prominent: boolean }) {
  const { t } = useLocale();
  const [support, setSupport] = useState<PushSupport | null>(null);
  const [state, setState] = useState<State>("idle");
  const [putAway, setPutAway] = useState(false);

  useEffect(() => {
    let alive = true;
    const s = pushSupport();
    setSupport(s);
    if (s !== "ok") return;
    if (isPushOn(id)) {
      setState("on");
      return;
    }
    const placed = pendingPlacePush(id);
    if (placed) {
      // Asked on the Place order tap: its answer (then the subscription) decides.
      setState(Notification.permission === "granted" ? "busy" : "asking");
      void placed.then((r) => {
        if (alive) setState(r === "dismissed" ? "idle" : r);
      });
      return () => {
        alive = false;
      };
    }
    if (Notification.permission === "denied") {
      setState("denied");
      return;
    }
    if (Notification.permission === "granted") {
      // Allowed before (another order): this one is subscribed without asking again.
      setState("busy");
      void subscribeOrderPush(id, secret).then((r) => {
        if (alive) setState(r === "dismissed" ? "idle" : r);
      });
    }
    return () => {
      alive = false;
    };
  }, [id, secret]);

  if (support === null || support === "none" || state === "unsupported") return null;

  if (support === "ios-home") {
    if (putAway) return null;
    return (
      <div className="wo-card wo-notify" data-prominent={prominent ? "1" : undefined} data-testid="wo-notify">
        <BellIcon />
        <p className="wo-notify-text">{t("woSiteNotifyIos")}</p>
      </div>
    );
  }

  const ask = async () => {
    setState("busy");
    const r = await enableOrderPush(id, secret);
    setState(r === "dismissed" ? "idle" : r);
  };

  const note = NOTE[state];
  const done = state === "on" || state === "local";
  if (putAway && !done) return null;
  const showPrompt = prominent && !done && state !== "denied";

  return (
    <div
      className="wo-card wo-notify"
      data-prominent={showPrompt ? "1" : undefined}
      data-state={state}
      data-testid="wo-notify"
    >
      <BellIcon on={done} />
      <div className="wo-notify-body">
        <p className="wo-notify-text" role={note ? "status" : undefined}>
          {note ? t(note) : showPrompt ? t("woSiteNotifyPrompt") : t("woSiteNotifyTitle")}
        </p>
        {!done && state !== "denied" ? (
          <div className="wo-notify-actions">
            <button
              type="button"
              className="wo-primary wo-primary-inline wo-notify-btn"
              onClick={() => void ask()}
              disabled={state === "busy"}
              data-testid="wo-notify-btn"
            >
              {state === "busy" ? t("woSiteNotifyBusy") : t("woSiteNotifyBtn")}
            </button>
            {showPrompt ? (
              <button type="button" className="wo-chip-link" onClick={() => setPutAway(true)}>
                {t("woSiteNotNow")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function BellIcon({ on }: { on?: boolean }) {
  return (
    <span className="wo-notify-icon" data-on={on ? "1" : undefined} aria-hidden>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9zM10 20a2 2 0 0 0 4 0" />
      </svg>
    </span>
  );
}
