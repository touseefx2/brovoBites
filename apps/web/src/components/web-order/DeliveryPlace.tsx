"use client";

/**
 * "Deliver to: {address}" on a delivery's status page. While the restaurant
 * hasn't confirmed, the customer can correct it here (POST
 * /api/public/web-order/address, proven by the order's secret); after that the
 * server says too_late and the page asks them to call.
 */
import { useEffect, useRef, useState } from "react";
import { WEB_ORDER_LIMITS, webOrderAddressIssue } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import type { MessageKey } from "@/i18n/dictionaries";
import { WEB_ORDER_ADDRESS_API, type ChangeWebOrderAddressResponse } from "@/lib/web-orders/api-types";
import { MapPinIcon } from "./PickupPlace";

export function DeliveryPlace({
  id,
  secret,
  address,
  canChange,
  onSaved,
  onTooLate,
}: {
  id: string;
  secret: string;
  address: string;
  /** Still waiting for the restaurant. */
  canChange: boolean;
  onSaved: (address: string) => void;
  onTooLate: () => void;
}) {
  const { t } = useLocale();
  /** What is being typed (null = not changing it). */
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [saved, setSaved] = useState(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const open = text !== null && canChange;

  useEffect(() => {
    if (!open) return;
    const el = fieldRef.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, [open]);

  function close() {
    setText(null);
    setError(null);
    // Back to where they were, not to the top of the page.
    window.setTimeout(() => changeRef.current?.focus(), 0);
  }

  async function save() {
    if (busy || text === null) return;
    const issue = webOrderAddressIssue(text);
    if (issue) {
      setError(issue === "urdu" ? "woErrUrdu" : "woErrAddress");
      fieldRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    let data: ChangeWebOrderAddressResponse | null = null;
    try {
      const res = await fetch(WEB_ORDER_ADDRESS_API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, secret, address: text }),
        cache: "no-store",
      });
      data = (await res.json().catch(() => null)) as ChangeWebOrderAddressResponse | null;
    } catch {
      data = null;
    }
    setBusy(false);
    if (data?.ok) {
      setSaved(true);
      onSaved(data.address);
      close();
      return;
    }
    if (data?.code === "too_late" || data?.code === "not_found") {
      setText(null);
      onTooLate();
      return;
    }
    setError(data?.code === "urdu" ? "woErrUrdu" : data?.code === "invalid" ? "woErrAddress" : "woAddrFailed");
  }

  return (
    <div className="wo-place wo-deliver-to" data-testid="wo-deliver-to">
      <span className="wo-place-icon">
        <MapPinIcon size={18} />
      </span>
      <div className="wo-place-text">
        {open ? (
          <form
            className="wo-addr-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <label className="wo-label" htmlFor="wo-addr-field">
              {t("woAddress")}
            </label>
            <textarea
              id="wo-addr-field"
              ref={fieldRef}
              className="wo-input wo-textarea"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setError(null);
              }}
              placeholder={t("woAddressHint")}
              maxLength={WEB_ORDER_LIMITS.addressMax}
              rows={2}
              autoComplete="street-address"
              dir="auto"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "wo-addr-error" : undefined}
              data-testid="wo-addr-field"
            />
            {error ? (
              <span id="wo-addr-error" className="wo-field-error" role="alert">
                {t(error)}
              </span>
            ) : null}
            <div className="wo-addr-actions">
              <button type="submit" className="wo-primary wo-primary-inline" disabled={busy} data-testid="wo-addr-save">
                {busy ? t("woAddrSaving") : t("woAddrSave")}
              </button>
              <button type="button" className="wo-chip-link" disabled={busy} onClick={close}>
                {t("woAddrKeep")}
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="wo-place-line wo-addr-head">
              <span className="wo-place-label">{t("woAddrTo")}</span>
              {canChange ? (
                <button
                  ref={changeRef}
                  type="button"
                  className="wo-chip-link wo-addr-change"
                  aria-label={t("woAddrEditLabel")}
                  onClick={() => {
                    setSaved(false);
                    setText(address);
                  }}
                  data-testid="wo-addr-change"
                >
                  {t("woAddrEdit")}
                </button>
              ) : null}
            </div>
            <p className="wo-place-addr wo-place-name">
              <bdi>{address}</bdi>
            </p>
            {saved && canChange ? (
              <p className="wo-addr-saved" role="status">
                {t("woAddrSaved")}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
