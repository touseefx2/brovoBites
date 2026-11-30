"use client";

/**
 * "Cancel order" while the restaurant hasn't confirmed yet: a confirm step,
 * then POST /api/public/web-order/cancel (the order's secret proves it is
 * theirs). Once the counter has confirmed, the server says too_late and the
 * page asks the customer to call instead.
 */
import { useState } from "react";
import { useLocale } from "@/i18n/locale-context";
import { WEB_ORDER_CANCEL_API } from "@/lib/web-orders/api-types";
import { markSeen } from "./order-alerts";

export type CancelOutcome = "ok" | "too_late" | "not_found";
type CancelReply = { ok?: boolean; code?: string } | null;

export function CustomerCancel({
  id,
  secret,
  onDone,
}: {
  id: string;
  secret: string;
  onDone: (outcome: CancelOutcome) => void;
}) {
  const { t } = useLocale();
  const [step, setStep] = useState<"idle" | "ask" | "busy">("idle");
  const [failed, setFailed] = useState(false);

  async function cancel() {
    setStep("busy");
    setFailed(false);
    let status = 0;
    let data: CancelReply = null;
    try {
      const res = await fetch(WEB_ORDER_CANCEL_API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, secret }),
        cache: "no-store",
      });
      status = res.status;
      data = (await res.json().catch(() => null)) as CancelReply;
    } catch {
      status = 0;
    }
    if (status === 200 && data?.ok) {
      // Their own doing: remembered, so it is not announced back to them.
      markSeen(id, "cancelled");
      onDone("ok");
      return;
    }
    if (status === 409 || data?.code === "too_late") {
      setStep("idle");
      onDone("too_late");
      return;
    }
    if (status === 404 || data?.code === "not_found") {
      setStep("idle");
      onDone("not_found");
      return;
    }
    setStep("ask");
    setFailed(true);
  }

  if (step === "idle") {
    return (
      <div className="wo-cancel" data-testid="wo-cancel">
        <p className="wo-cancel-lead">{t("woSiteCancelLead")}</p>
        <button type="button" className="wo-chip-link wo-cancel-btn" onClick={() => setStep("ask")} data-testid="wo-cancel-btn">
          {t("woSiteCancelBtn")}
        </button>
      </div>
    );
  }

  return (
    <div className="wo-cancel" data-testid="wo-cancel">
      <div className="wo-forget-ask" role="group" aria-labelledby="wo-cancel-q">
        <p id="wo-cancel-q">{t("woSiteCancelAsk")}</p>
        {failed ? (
          <p className="wo-cancel-err" role="alert">
            {t("woSiteCancelFailed")}
          </p>
        ) : null}
        <div className="wo-forget-actions">
          <button
            type="button"
            className="wo-danger-btn"
            onClick={() => void cancel()}
            disabled={step === "busy"}
            data-testid="wo-cancel-confirm"
          >
            {step === "busy" ? t("woSiteCancelling") : t("woSiteCancelYes")}
          </button>
          <button
            type="button"
            className="wo-chip-link"
            onClick={() => {
              setStep("idle");
              setFailed(false);
            }}
            disabled={step === "busy"}
            data-testid="wo-cancel-keep"
          >
            {t("woSiteCancelKeep")}
          </button>
        </div>
      </div>
    </div>
  );
}
