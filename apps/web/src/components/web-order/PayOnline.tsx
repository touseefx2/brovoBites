"use client";

/**
 * Paying a web order. The customer only chooses (cash, or EasyPaisa): nothing is
 * charged or checked by the site and no order waits for the money. EasyPaisa
 * shows the shop's account and where to send the payment screenshot (WhatsApp);
 * the counter checks it and marks the order paid, which the order page then says.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatPkr } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { ChatIcon, withSlot } from "./ClosedNotice";
import { buildWhatsAppUrl } from "./links";

/** The shop's EasyPaisa account. */
const EASYPAISA = { number: "0320 3600842", name: "Adeel Amjad" };
/** Brovo Bites WhatsApp that receives the payment screenshots. */
const PAYMENT_WHATSAPP = "0314 9930219";

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      {children}
    </svg>
  );
}

export const CashIcon = () => (
  <Icon>
    <rect x="2.5" y="6" width="19" height="12" rx="2" />
    <circle cx="12" cy="12" r="2.6" />
    <path d="M6 12h.01M18 12h.01" />
  </Icon>
);

export const PhonePayIcon = () => (
  <Icon>
    <rect x="6.5" y="2.5" width="11" height="19" rx="2.5" />
    <path d="M11 18.2h2" />
  </Icon>
);

/** The account (Copy) and the WhatsApp that takes the screenshot. */
export function EasyPaisaAccount({
  orderLabel,
}: {
  /** "#12" / "Ref 4821" for the WhatsApp message (none before the order is placed). */
  orderLabel?: string;
}) {
  const { t, locale } = useLocale();
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(EASYPAISA.number.replace(/\s/g, ""));
    } catch {
      return; // blocked clipboard: the number is there to select by hand
    }
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 2000);
  }

  const waUrl = buildWhatsAppUrl(
    PAYMENT_WHATSAPP,
    locale,
    t("woPayWaText").replace("{ref}", orderLabel ? ` (${orderLabel})` : ""),
  );

  return (
    <div className="wo-pay-card" data-testid="wo-pay-account">
      <div className="wo-pay-row">
        <span className="wo-pay-icon" aria-hidden>
          <PhonePayIcon />
        </span>
        <span className="wo-pay-text">
          <span className="wo-pay-sub">
            {t("woPayEasyPaisa")} · <bdi>{EASYPAISA.name}</bdi>
          </span>
          <bdi dir="ltr" className="wo-pay-number">
            {EASYPAISA.number}
          </bdi>
        </span>
        <button type="button" className="wo-pay-btn" onClick={copy} aria-label={t("woPayCopyLabel")}>
          {copied ? t("woPayCopied") : t("woPayCopy")}
        </button>
        <span className="sr-only" aria-live="polite">
          {copied ? t("woPayCopied") : ""}
        </span>
      </div>
      <div className="wo-pay-row">
        <span className="wo-pay-icon is-wa" aria-hidden>
          <ChatIcon size={18} />
        </span>
        <span className="wo-pay-text">
          <span className="wo-pay-sub">{t("woPayShot")}</span>
          <bdi dir="ltr" className="wo-pay-number">
            {PAYMENT_WHATSAPP}
          </bdi>
        </span>
        <a
          href={waUrl ?? undefined}
          target="_blank"
          rel="noopener noreferrer"
          className="wo-pay-btn is-wa"
          aria-label={t("woPayShotLabel")}
        >
          {t("woWhatsApp")}
        </a>
      </div>
    </div>
  );
}

/** Order page, EasyPaisa chosen and not marked paid yet: how much, where, and that cash is still fine. */
export function EasyPaisaDue({
  amount,
  deliveryOpen,
  orderLabel,
}: {
  amount: number;
  /** A delivery whose charge the restaurant hasn't set yet. */
  deliveryOpen: boolean;
  orderLabel: string;
}) {
  const { t } = useLocale();
  return (
    <section className="wo-card wo-pay-due" aria-labelledby="wo-pay-due-title" data-testid="wo-pay-due">
      <h2 id="wo-pay-due-title" className="wo-card-title">
        {withSlot(t("woPaySend"), "amount", formatPkr(amount))}
      </h2>
      {deliveryOpen ? <p className="wo-pay-hint is-lead">{t("woPayDeliveryOpen")}</p> : null}
      <EasyPaisaAccount orderLabel={orderLabel} />
      <p className="wo-pay-hint">{t("woPayAfterHint")}</p>
    </section>
  );
}

/** Order page, under the bill: "Cash on delivery", and EasyPaisa for who changed their mind. */
export function CashDue({ isDelivery, orderLabel }: { isDelivery: boolean; orderLabel: string }) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  return (
    <div className="wo-pay-foot" data-testid="wo-pay-cash">
      <div className="wo-pay-line">
        <span className="wo-pay-icon" aria-hidden>
          <CashIcon />
        </span>
        <span className="wo-pay-way">{t(isDelivery ? "woPayCashDelivery" : "woPayCashPickup")}</span>
        <button type="button" className="wo-pay-change" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {t("woPayInstead")}
        </button>
      </div>
      {open ? <EasyPaisaAccount orderLabel={orderLabel} /> : null}
    </div>
  );
}

/** Order page, under the bill: the counter marked it paid. */
export function PaidLine() {
  const { t } = useLocale();
  return (
    <p className="wo-pay-foot wo-pay-line is-paid" data-testid="wo-pay-paid">
      <Icon>
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </Icon>
      {t("woPayDone")}
    </p>
  );
}
