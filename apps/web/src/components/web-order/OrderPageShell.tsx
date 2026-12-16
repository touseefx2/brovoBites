"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import type { WebOrderPublicStatus } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import type { MessageKey } from "@/i18n/dictionaries";
import { BrandLogo } from "@/components/Brand";
import { LanguageToggle } from "@/components/LanguageToggle";
import { OrderWatcher } from "./OrderWatcher";
import { WebAccount } from "./WebAccount";

/** Same dark look as the landing: header with the logo, back to the menu, the account button, language. */
export function OrderPageShell({
  title,
  wide,
  children,
}: {
  title: string;
  /** Two columns on a computer (one order: the status beside the bill). */
  wide?: boolean;
  children: ReactNode;
}) {
  const { t } = useLocale();
  return (
    <div className="landing wo-page">
      <header className="landing-nav landing-nav-solid wo-page-nav">
        <div className="landing-nav-inner">
          <Link href="/" className="landing-brand" aria-label={t("woBackToMenu")}>
            <BrandLogo size="sm" />
          </Link>
          <Link href="/" className="wo-back-link">
            <svg className="wo-back-arrow" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M19 12H5M11 6l-6 6 6 6" />
            </svg>
            {t("woBackToMenu")}
          </Link>
          <div className="landing-nav-actions">
            <WebAccount />
            <LanguageToggle />
          </div>
        </div>
      </header>
      <main className={`wo-page-main${wide ? " is-wide" : ""}`}>
        <h1 className="wo-page-title">{title}</h1>
        {children}
      </main>
      {/* Toasts for status changes (this order's, and this phone's other active orders). */}
      <OrderWatcher />
    </div>
  );
}

const STATUS_LABEL: Record<WebOrderPublicStatus, MessageKey> = {
  waiting: "woStatusWaiting",
  confirmed: "woStepConfirmed",
  ready: "woStepReady",
  out: "woStepOut",
  completed: "woStepCompleted",
  cancelled: "woStatusCancelled",
  expired: "woStatusExpired",
};

export function StatusChip({ status }: { status: WebOrderPublicStatus }) {
  const { t } = useLocale();
  return (
    <span className="wo-status-chip" data-status={status}>
      {t(STATUS_LABEL[status])}
    </span>
  );
}
