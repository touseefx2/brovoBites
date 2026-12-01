"use client";

/**
 * "Choose for your deal": the customer picks what goes in a deal's choice
 * parts ("Chilled Drink": Cola Next / Fizzup / Water) before it goes in the
 * basket — or, from the basket's "Change", picks again. One section per
 * choice: one to pick → big radio rows (a tap selects); "Pick 2" → − n + per
 * option. The button stays off (and says what is missing) until every choice
 * is picked in full. Only options on the loaded menu are offered; a choice
 * left with one option is picked already (see dealChoicePlan).
 * The pick goes in the order linked to the item: it prints on the kitchen slip
 * and that bottle comes off stock.
 */
import { useMemo, useState } from "react";
import { formatPkr, WEB_ORDER_LIMITS, type DealChoiceGroup, type DealChoiceOption, type DealPick, type Product } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { resolveProductImage } from "@/lib/menu-images";
import {
  dealChoicePlan,
  firstMissing,
  groupPicked,
  pickedQty,
  selectOnly,
  setPickQty,
  startPicks,
  type MenuById,
} from "@/lib/web-orders/deal-choices";
import { BottomSheet } from "./BottomSheet";
import type { AddGuard } from "./ClosedNotice";
import { LineThumb } from "./LineThumb";
import { MinusIcon, PlusIcon } from "./MenuControls";

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

export function DealChoiceSheet({
  product,
  byId,
  categoryName,
  current,
  mode,
  guard,
  onConfirm,
  onClose,
}: {
  /** The deal (type "bundle"). */
  product: Product;
  /** The loaded menu: which options can be offered, their photos. */
  byId: MenuById;
  /** Category name by id (photo placeholders). */
  categoryName?: (categoryId: string) => string | undefined;
  /** "Change": the line's picks now (kept where they still fit). */
  current?: readonly DealPick[];
  /** "add": the button adds to the basket; "change": it saves the line's picks. */
  mode: "add" | "change";
  /** Adding from the menu: the closed-hours guard (closed: nothing added, see ClosedNotice). */
  guard?: AddGuard;
  onConfirm: (picks: DealPick[]) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const plan = useMemo(() => dealChoicePlan(product, byId), [product, byId]);
  const [picks, setPicks] = useState<DealPick[]>(() => startPicks(plan, current));
  const missing = firstMissing(plan, picks);

  const photoOf = (o: DealChoiceOption) => {
    const p = byId.get(o.productId);
    return p ? resolveProductImage(p.imageUrl, p.name, categoryName?.(p.categoryId)) : "";
  };

  const groupHead = (g: DealChoiceGroup) => {
    const got = groupPicked(picks, g.part);
    const done = got === g.qty;
    return (
      <div className="wo-choice-head">
        <h3 id={`wo-choice-${g.part}`} className="wo-choice-label">
          <bdi>{g.label}</bdi>
        </h3>
        <span className={`wo-choice-need${done ? " is-done" : ""}`}>
          {done ? <CheckIcon /> : null}
          {g.qty > 1 ? (
            <>
              {t("woChoosePickN").replace("{n}", String(g.qty))}
              <span className="wo-choice-count" dir="ltr">
                {got}/{g.qty}
              </span>
            </>
          ) : (
            t("woChoosePickN").replace("{n}", "1")
          )}
        </span>
      </div>
    );
  };

  const single = (g: DealChoiceGroup) => (
    <div className="wo-choice-list" role="radiogroup" aria-labelledby={`wo-choice-${g.part}`}>
      {g.options.map((o) => {
        const on = pickedQty(picks, g.part, o) > 0;
        return (
          <button
            key={`${o.productId}:${o.variationId ?? ""}`}
            type="button"
            role="radio"
            aria-checked={on}
            className={`wo-choice-opt${on ? " is-on" : ""}`}
            onClick={() => setPicks((cur) => selectOnly(cur, g, o))}
          >
            <LineThumb src={photoOf(o)} />
            <span className="wo-choice-name">
              <bdi>{o.label}</bdi>
            </span>
            <span className="wo-choice-radio" aria-hidden>
              {on ? <CheckIcon /> : null}
            </span>
          </button>
        );
      })}
    </div>
  );

  const multi = (g: DealChoiceGroup) => {
    const full = groupPicked(picks, g.part) >= g.qty;
    return (
      <ul className="wo-choice-list" aria-labelledby={`wo-choice-${g.part}`}>
        {g.options.map((o) => {
          const n = pickedQty(picks, g.part, o);
          return (
            <li key={`${o.productId}:${o.variationId ?? ""}`} className={`wo-choice-opt is-count${n > 0 ? " is-on" : ""}`}>
              <LineThumb src={photoOf(o)} />
              <span className="wo-choice-name">
                <bdi>{o.label}</bdi>
              </span>
              <span className="wo-stepper" role="group" aria-label={o.label} dir="ltr">
                <button
                  type="button"
                  className="wo-stepper-btn"
                  onClick={() => setPicks((cur) => setPickQty(cur, g.part, o, pickedQty(cur, g.part, o) - 1))}
                  disabled={n <= 0}
                  aria-label={t("woOneLess")}
                >
                  <MinusIcon />
                </button>
                <span className="wo-stepper-qty" aria-live="polite">
                  {n}
                </span>
                <button
                  type="button"
                  className="wo-stepper-btn"
                  onClick={() =>
                    setPicks((cur) =>
                      groupPicked(cur, g.part) >= g.qty ? cur : setPickQty(cur, g.part, o, pickedQty(cur, g.part, o) + 1),
                    )
                  }
                  disabled={full || n >= WEB_ORDER_LIMITS.maxQty}
                  aria-label={t("woOneMore")}
                >
                  <PlusIcon />
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    );
  };

  const buttonText = missing
    ? t("woChooseNeeded").replace("{label}", missing.label)
    : mode === "add"
      ? t("woChooseAdd")
      : t("dealChooseSave");

  return (
    <BottomSheet
      title={
        <>
          <span className="wo-sheet-kicker">{t("woChooseTitle")}</span>
          <bdi>{product.name}</bdi>
        </>
      }
      closeLabel={t("woClose")}
      onClose={onClose}
      className="wo-choice-sheet"
      footer={
        <button
          type="button"
          className="wo-primary"
          disabled={missing !== null}
          onClick={(e) => {
            if (firstMissing(plan, picks)) return;
            const add = () => onConfirm(picks);
            if (guard) guard(e.currentTarget, add);
            else add();
          }}
          data-wo-fly={mode === "add" ? product.id : undefined}
          data-testid="wo-choice-confirm"
        >
          <span>{buttonText}</span>
          {mode === "add" && !missing ? (
            <span className="wo-choice-price" dir="ltr">
              · {formatPkr(product.basePrice)}
            </span>
          ) : null}
        </button>
      }
    >
      <div className="wo-choice-groups">
        {plan.ask.map((g) => (
          <section key={g.part} className="wo-choice-group" aria-labelledby={`wo-choice-${g.part}`}>
            {groupHead(g)}
            {g.qty > 1 ? multi(g) : single(g)}
          </section>
        ))}
      </div>
    </BottomSheet>
  );
}
