"use client";

/**
 * "Choose for your deal": the customer picks what goes in a deal's choice
 * parts ("Chilled Drink": Cola Next / Fizzup / Water) before it goes in the
 * basket — or, from the basket's "Change", picks again. One section per
 * choice, its options as photo tiles (a tap selects). "2× Chilled Drinks" asks
 * twice: "Choice 1 of 2", "Choice 2 of 2". A picked one folds into one line
 * ("Choice 1 of 2 · Cola Next ✓ · Change") so a big deal stays short, and the
 * next open one comes into view. More than MAX_SLOTS pieces → − n + per option. Until every choice is picked in full the button says what is missing
 * and adds nothing; a tap on it scrolls to that choice, flashes its "Pick N"
 * and says "Choose … first" (aria-disabled, not disabled: a disabled button
 * gives no answer to the tap, and keyboard / screen-reader users skip it).
 * Only options on the loaded menu are offered; a choice
 * left with one option is picked already (see dealChoicePlan).
 * The pick goes in the order linked to the item: it prints on the kitchen slip
 * and that bottle comes off stock.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { formatPkr, WEB_ORDER_LIMITS, type DealChoiceGroup, type DealChoiceOption, type DealPick, type Product } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { resolveProductImage } from "@/lib/menu-images";
import {
  dealChoicePlan,
  firstMissing,
  groupPicked,
  isSlotGroup,
  isSlotOption,
  pickedQty,
  setPickQty,
  slotsOf,
  startPicks,
  withSlots,
  type MenuById,
  type PickSlots,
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
  /** Which option each piece has ("2× drinks": two), per choice part. `picks` only counts them. */
  const [slots, setSlots] = useState<Record<number, PickSlots>>(() =>
    Object.fromEntries(plan.ask.filter(isSlotGroup).map((g) => [g.part, slotsOf(picks, g)])),
  );
  /** Picked pieces opened again with "Change" ("part:index"); every other picked one is folded. */
  const [editing, setEditing] = useState<ReadonlySet<string>>(() => new Set());
  const missing = firstMissing(plan, picks);
  /** A tap on the button while a choice is missing: which group to flash (n restarts the flash). */
  const [nudge, setNudge] = useState<{ part: number; n: number } | null>(null);
  const groupsRef = useRef<HTMLDivElement>(null);
  const nudgeOn = nudge !== null && missing !== null && missing.part === nudge.part;

  useEffect(() => {
    if (!nudge) return;
    const id = window.setTimeout(() => setNudge(null), 2600);
    return () => window.clearTimeout(id);
  }, [nudge]);

  /** Bring the missing choice into view (it can be below the fold on a big deal) and flash it. */
  const showMissing = (g: DealChoiceGroup) => {
    setNudge((cur) => ({ part: g.part, n: (cur?.n ?? 0) + 1 }));
    const section = groupsRef.current?.querySelector<HTMLElement>(`[data-choice-part="${g.part}"]`);
    show(section?.querySelector<HTMLElement>("[data-slot-open]") ?? section);
  };

  const show = (el: HTMLElement | null | undefined) => {
    const still = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el?.scrollIntoView({ block: "nearest", behavior: still ? "auto" : "smooth" });
  };

  const pickSlot = (g: DealChoiceGroup, i: number, o: DealChoiceOption) => {
    const mine = slots[g.part] ?? slotsOf(picks, g);
    const wasOpen = !mine[i];
    const next = mine.map((s, n) => (n === i ? o : s));
    setSlots((cur) => ({ ...cur, [g.part]: next }));
    setPicks((cur) => withSlots(cur, g, next));
    setEditing((cur) => {
      const left = new Set(cur);
      left.delete(`${g.part}:${i}`);
      return left;
    });
    // The question folds away: on to the next open one, else to the button.
    requestAnimationFrame(() => {
      const root = groupsRef.current;
      const open = root?.querySelector<HTMLElement>("[data-slot-open]");
      if (open && wasOpen) {
        open.querySelector<HTMLElement>('[role="radio"]')?.focus({ preventScroll: true });
        show(open);
      } else if (!open) {
        root?.closest(".wo-choice-sheet")?.querySelector<HTMLElement>('[data-testid="wo-choice-confirm"]')?.focus({ preventScroll: true });
      }
    });
  };

  const reopen = (g: DealChoiceGroup, i: number) => {
    const key = `${g.part}:${i}`;
    setEditing((cur) => new Set(cur).add(key));
    requestAnimationFrame(() =>
      groupsRef.current?.querySelector<HTMLElement>(`[data-slot-key="${key}"] [aria-checked="true"]`)?.focus(),
    );
  };

  const photoOf = (o: DealChoiceOption) => {
    const p = byId.get(o.productId);
    return p ? resolveProductImage(p.imageUrl, p.name, categoryName?.(p.categoryId)) : "";
  };

  const groupHead = (g: DealChoiceGroup) => {
    const got = groupPicked(picks, g.part);
    const done = got === g.qty;
    const flash = nudgeOn && nudge?.part === g.part;
    return (
      <div className="wo-choice-head">
        <h3 id={`wo-choice-${g.part}`} className="wo-choice-label">
          <bdi>{g.label}</bdi>
        </h3>
        <span
          // A new key per tap restarts the flash.
          key={flash ? `nudge-${nudge?.n}` : "need"}
          className={`wo-choice-need${done ? " is-done" : ""}${flash ? " is-nudge" : ""}`}
        >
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

  /** One question: the options as photo tiles. */
  const tiles = (g: DealChoiceGroup, i: number, slot: PickSlots[number]) => {
    const nth = g.qty > 1 ? t("woChooseNth").replace("{n}", String(i + 1)).replace("{total}", String(g.qty)) : "";
    const nthId = `wo-choice-${g.part}-${i}`;
    const key = `${g.part}:${i}`;
    if (slot && !editing.has(key)) {
      // Picked: one line, "Change" opens the tiles again.
      return (
        <div key={i} className="wo-slot is-folded" data-slot-key={key} data-picked={slot.productId} data-testid="wo-choice-slot">
          <LineThumb src={photoOf(slot)} />
          <span className="wo-slot-fold-text">
            <span className="wo-slot-fold-nth">{nth || g.label}</span>
            <bdi className="wo-slot-fold-name">{slot.label}</bdi>
          </span>
          <span className="wo-slot-fold-tick" aria-hidden>
            <CheckIcon />
          </span>
          <button
            type="button"
            className="wo-slot-change"
            aria-label={`${t("woChooseChange")}: ${nth || g.label}, ${slot.label}`}
            onClick={() => reopen(g, i)}
          >
            {t("woChooseChange")}
          </button>
        </div>
      );
    }
    return (
      <div key={i} className="wo-slot" data-slot-key={key} data-slot-open={slot ? undefined : "1"} data-testid="wo-choice-slot">
        {nth ? (
          <p id={nthId} className={`wo-slot-nth${slot ? " is-done" : ""}`}>
            {nth}
            {slot ? (
              <bdi className="wo-slot-picked">{slot.label}</bdi>
            ) : null}
          </p>
        ) : null}
        <div
          className="wo-tiles"
          data-cols={g.options.length === 2 || g.options.length === 4 ? 2 : 3}
          role="radiogroup"
          aria-labelledby={nth ? `wo-choice-${g.part} ${nthId}` : `wo-choice-${g.part}`}
        >
          {g.options.map((o) => {
            const on = isSlotOption(slot, o);
            return (
              <button
                key={`${o.productId}:${o.variationId ?? ""}`}
                type="button"
                role="radio"
                aria-checked={on}
                className={`wo-tile${on ? " is-on" : ""}`}
                onClick={() => pickSlot(g, i, o)}
              >
                <LineThumb src={photoOf(o)} />
                <span className="wo-tile-name">
                  <bdi>{o.label}</bdi>
                </span>
                <span className="wo-tile-tick" aria-hidden>
                  {on ? <CheckIcon /> : null}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  };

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
                  aria-label={t("woOneLessOf").replace("{name}", o.label)}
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
                  aria-label={t("woOneMoreOf").replace("{name}", o.label)}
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
  // "Choose Dips 1/2": how far a pick-several choice is.
  const missingGot = missing && missing.qty > 1 ? groupPicked(picks, missing.part) : null;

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
        <div className="wo-choice-foot">
          {/* Always there (empty until needed), so a screen reader hears the message when it appears. */}
          <p className="wo-choice-hint" role="status" data-testid="wo-choice-hint">
            {nudgeOn && missing ? t("woChooseMissing").replace("{label}", missing.label) : ""}
          </p>
          <button
            type="button"
            className="wo-primary"
            aria-disabled={missing !== null ? true : undefined}
            onClick={(e) => {
              const gap = firstMissing(plan, picks);
              if (gap) {
                showMissing(gap);
                return;
              }
              const add = () => onConfirm(picks);
              if (guard) guard(e.currentTarget, add);
              else add();
            }}
            // Only a tap that adds flies to the basket.
            data-wo-fly={mode === "add" && !missing ? product.id : undefined}
            data-testid="wo-choice-confirm"
          >
            <span>{buttonText}</span>
            {missingGot !== null && missing ? (
              <span className="wo-choice-count" dir="ltr">
                {missingGot}/{missing.qty}
              </span>
            ) : null}
            {mode === "add" && !missing ? (
              <>
                {/* The dot outside the LTR price: in Urdu it sat at the far edge ("· Rs 1,399 …"). */}
                <span aria-hidden="true">·</span>
                <span className="wo-choice-price" dir="ltr">
                  {formatPkr(product.basePrice)}
                </span>
              </>
            ) : null}
          </button>
        </div>
      }
    >
      <div className="wo-choice-groups" ref={groupsRef}>
        {plan.ask.map((g) => (
          <section
            key={g.part}
            className={`wo-choice-group${nudgeOn && nudge?.part === g.part ? " is-nudge" : ""}`}
            aria-labelledby={`wo-choice-${g.part}`}
            data-choice-part={g.part}
          >
            {groupHead(g)}
            {isSlotGroup(g) ? (slots[g.part] ?? slotsOf(picks, g)).map((slot, i) => tiles(g, i, slot)) : multi(g)}
          </section>
        ))}
      </div>
    </BottomSheet>
  );
}
