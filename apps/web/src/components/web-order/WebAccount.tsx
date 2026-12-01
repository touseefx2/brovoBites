"use client";

/**
 * The customer's account entry in the site header (menu + order pages). No
 * login exists: when this phone remembers a customer or has orders, a compact
 * button (person icon + first name, else "My account") opens a small sheet —
 * the saved name + number, My orders (with count) and Log out. Nothing shows
 * for a phone that remembers nothing. Log out shows a "Logged out" toast.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useLocale } from "@/i18n/locale-context";
import { useWebCart } from "@/lib/web-orders/cart";
import { BottomSheet, useSheetToastSlot } from "./BottomSheet";
import { displayPhone, firstName, logOutThisPhone, onLoggedOut } from "./account";

const TOAST_MS = 3_500;

export function PersonIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </svg>
  );
}

function ReceiptIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6 2h12v20l-3-2-3 2-3-2-3 2V2Z" />
      <path d="M9 7h6M9 11h6M9 15h4" />
    </svg>
  );
}

function LogOutIcon({ size = 18 }: { size?: number }) {
  return (
    <svg className="wo-logout-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="M16 17l5-5-5-5M21 12H9" />
    </svg>
  );
}

/**
 * "Log out" → "Log out on this phone? Your orders stay with the restaurant."
 * → Log out / Cancel. The same box in the account sheet, on My orders and in
 * the checkout ("Not you? Log out": its own `trigger` text + `triggerClassName`).
 */
export function LogOutBox({
  testId,
  onDone,
  trigger,
  triggerClassName,
}: {
  testId: string;
  onDone?: () => void;
  /** The button's content instead of the icon + "Log out". */
  trigger?: ReactNode;
  triggerClassName?: string;
}) {
  const { t } = useLocale();
  const [ask, setAsk] = useState(false);
  const qid = useId();
  if (!ask) {
    return (
      <button
        type="button"
        className={triggerClassName ?? "wo-logout-btn"}
        onClick={() => setAsk(true)}
        data-testid={testId}
      >
        {trigger ?? (
          <>
            <LogOutIcon />
            {t("woLogout")}
          </>
        )}
      </button>
    );
  }
  return (
    <div className="wo-forget-ask" role="group" aria-labelledby={qid}>
      <p id={qid}>{t("woLogoutAsk")}</p>
      <p className="wo-logout-hint">{t("woLogoutHint")}</p>
      <div className="wo-forget-actions">
        <button
          type="button"
          className="wo-danger-btn"
          onClick={() => {
            logOutThisPhone();
            onDone?.();
          }}
          data-testid={`${testId}-confirm`}
        >
          {t("woLogoutYes")}
        </button>
        <button type="button" className="wo-chip-link" onClick={() => setAsk(false)} data-testid={`${testId}-cancel`}>
          {t("woLogoutCancel")}
        </button>
      </div>
    </div>
  );
}

export function WebAccount() {
  const { t } = useLocale();
  const { customer, myOrders } = useWebCart();
  const [open, setOpen] = useState(false);
  const [toastKey, setToastKey] = useState(0);
  const anchorRef = useRef<HTMLSpanElement>(null);
  // The sheet + toast go to the page root (.landing): the fixed header would
  // otherwise be their containing block, and .landing scopes the styles.
  const [host, setHost] = useState<HTMLElement | null>(null);
  // A sheet is open (e.g. Log out from the checkout's "Not you?"): the toast goes under its header.
  const sheetSlot = useSheetToastSlot();

  useEffect(() => {
    setHost((anchorRef.current?.closest(".landing") as HTMLElement | null) ?? document.body);
  }, []);

  useEffect(() => onLoggedOut(() => setToastKey((k) => k + 1)), []);

  useEffect(() => {
    if (!toastKey) return;
    const tm = window.setTimeout(() => setToastKey(0), TOAST_MS);
    return () => window.clearTimeout(tm);
  }, [toastKey]);

  const show = customer != null || myOrders.length > 0;
  // The last order on this phone was logged out from the sheet: close it.
  useEffect(() => {
    if (!show) setOpen(false);
  }, [show]);

  const name = firstName(customer?.name);
  const label = name ? t("woAccountFor").replace("{name}", customer?.name.trim() ?? name) : t("woAccount");
  const count = myOrders.length;

  return (
    <>
      <span ref={anchorRef} hidden />
      {show ? (
        <button
          type="button"
          className="wo-account-btn"
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={label}
          data-testid="wo-account"
        >
          <PersonIcon />
          <span className="wo-account-btn-name">{name || t("woAccount")}</span>
        </button>
      ) : null}
      {host && open && show
        ? createPortal(
            <BottomSheet
              title={t("woAccount")}
              closeLabel={t("woClose")}
              onClose={() => setOpen(false)}
              className="wo-account-sheet"
            >
              <div data-testid="wo-account-sheet" className="wo-account-body">
                {customer ? (
                  <div className="wo-account-who">
                    <span className="wo-account-avatar" aria-hidden>
                      <PersonIcon size={22} />
                    </span>
                    <span className="wo-account-who-text">
                      <span className="wo-account-name" data-testid="wo-account-name">
                        {customer.name || t("woAccount")}
                      </span>
                      {customer.phone ? (
                        <span className="wo-account-phone" dir="ltr" data-testid="wo-account-phone">
                          {displayPhone(customer.phone)}
                        </span>
                      ) : null}
                      <span className="wo-account-saved">{t("woAccountSaved")}</span>
                    </span>
                  </div>
                ) : (
                  <p className="wo-account-saved">{t("woAccountNoDetails")}</p>
                )}
                <Link
                  href="/orders"
                  className="wo-account-orders"
                  onClick={() => setOpen(false)}
                  data-testid="wo-account-orders"
                >
                  <ReceiptIcon />
                  <span className="wo-account-orders-text">{t("woMyOrders")}</span>
                  <span className="wo-account-count" data-testid="wo-account-count">
                    {count}
                  </span>
                  <svg className="wo-account-chev" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M9 6l6 6-6 6" />
                  </svg>
                </Link>
                <div className="wo-account-logout">
                  <LogOutBox testId="wo-account-logout" onDone={() => setOpen(false)} />
                </div>
              </div>
            </BottomSheet>,
            host,
          )
        : null}
      {host
        ? createPortal(
            <div
              className={sheetSlot ? "wo-toasts wo-account-toasts wo-toasts-in-sheet" : "wo-toasts wo-account-toasts"}
              role="status"
              aria-live="polite"
            >
              {toastKey ? (
                <div key={toastKey} className="wo-toast" data-testid="wo-logged-out">
                  <span className="wo-toast-icon" aria-hidden>
                    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M5 12.5l4.5 4.5L19 7.5" />
                    </svg>
                  </span>
                  <p className="wo-toast-text">{t("woLoggedOut")}</p>
                  <button
                    type="button"
                    className="wo-toast-close"
                    aria-label={t("woClose")}
                    onClick={() => setToastKey(0)}
                  >
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
                      <path d="M6 6l12 12M18 6L6 18" />
                    </svg>
                  </button>
                </div>
              ) : null}
            </div>,
            sheetSlot ?? host,
          )
        : null}
    </>
  );
}
