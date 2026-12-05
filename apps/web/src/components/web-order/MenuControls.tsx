"use client";

/**
 * The small, always-loaded web-ordering bits of the landing page: Add / qty
 * steppers on the menu cards, the "Choose size" sheet and the closed banner.
 * Every Add / "+" (and a sized item's Add, which opens the size sheet) goes
 * through the `guard` (ClosedNotice): open, it adds; outside the order hours it
 * adds nothing — the item bounces off the basket and the closed strip / alert
 * says why. "−" and remove always work.
 * The floating basket is FloatingBasket; the checkout sheet is a separate lazy
 * chunk (CheckoutSheet). Buttons that add to the basket carry
 * `data-wo-fly={productId}`: FloatingBasket flies the item's photo from them.
 */
import { formatPkr, WEB_ORDER_LIMITS, type Product } from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { BottomSheet } from "./BottomSheet";
import {
  CLOSED_STRIP_ID,
  ClockIcon,
  ContactChips,
  closedHeadText,
  closingSoonText,
  withHours,
  type AddGuard,
} from "./ClosedNotice";

export function PlusIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" aria-hidden>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function MinusIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" aria-hidden>
      <path d="M5 12h14" />
    </svg>
  );
}

/** − qty + (the minus at 1 removes the line). */
export function QtyStepper({
  qty,
  name,
  onChange,
  canAdd = true,
  size = "md",
  flyId,
  guard,
}: {
  qty: number;
  name: string;
  onChange: (qty: number) => void;
  canAdd?: boolean;
  size?: "md" | "lg";
  /** On the menu / size sheet: the product id, so "+" flies the photo into the basket. */
  flyId?: string;
  /** On the menu: "+" goes through the closed-hours guard (closed: nothing added, see ClosedNotice). */
  guard?: AddGuard;
}) {
  const { t } = useLocale();
  return (
    <div className={`wo-stepper${size === "lg" ? " wo-stepper-lg" : ""}`} role="group" aria-label={name} dir="ltr">
      {/* "One less Zinger Burger": the group's name alone isn't read with each button. */}
      <button
        type="button"
        className="wo-stepper-btn"
        onClick={() => onChange(qty - 1)}
        aria-label={t("woOneLessOf").replace("{name}", name)}
      >
        <MinusIcon />
      </button>
      <span className="wo-stepper-qty" aria-live="polite">
        {qty}
      </span>
      <button
        type="button"
        className="wo-stepper-btn"
        onClick={(e) => {
          const add = () => onChange(qty + 1);
          if (guard) guard(e.currentTarget, add);
          else add();
        }}
        disabled={!canAdd || qty >= WEB_ORDER_LIMITS.maxQty}
        aria-label={t("woOneMoreOf").replace("{name}", name)}
        data-wo-fly={flyId}
      >
        <PlusIcon />
      </button>
    </div>
  );
}

/** Simple items and deals: "Add", then − qty +. Closed: `guard` adds nothing (the item bounces off the basket). */
export function AddControl({
  product,
  qty,
  canAdd,
  guard,
  onChange,
  wide = false,
}: {
  product: Product;
  qty: number;
  /** False only while the menu is still loading. */
  canAdd: boolean;
  guard: AddGuard;
  onChange: (qty: number) => void;
  wide?: boolean;
}) {
  const { t } = useLocale();
  if (qty > 0) {
    return (
      <div className={wide ? "wo-add-slot wo-add-slot-wide" : "wo-add-slot"}>
        <QtyStepper
          qty={qty}
          name={product.name}
          onChange={onChange}
          canAdd={canAdd}
          size={wide ? "lg" : "md"}
          flyId={product.id}
          guard={guard}
        />
      </div>
    );
  }
  return (
    <button
      type="button"
      className={`wo-add${wide ? " wo-add-wide" : ""}`}
      disabled={!canAdd}
      onClick={(e) => guard(e.currentTarget, () => onChange(1))}
      aria-label={t("woAddItem").replace("{name}", product.name)}
      data-wo-fly={product.id}
    >
      <PlusIcon />
      {t("woAdd")}
    </button>
  );
}

/** Sized items: Add opens the size sheet (closed: it doesn't — `guard`); the card shows how many are in the cart. */
export function SizedAddButton({
  product,
  canAdd,
  guard,
  onChoose,
}: {
  product: Product;
  canAdd: boolean;
  guard: AddGuard;
  onChoose: (p: Product) => void;
}) {
  const { t } = useLocale();
  return (
    <button
      type="button"
      className="wo-add"
      disabled={!canAdd}
      onClick={(e) => guard(e.currentTarget, () => onChoose(product))}
      aria-haspopup="dialog"
      aria-label={`${t("woAddItem").replace("{name}", product.name)} · ${t("woChooseSize")}`}
    >
      <PlusIcon />
      {t("woAdd")}
    </button>
  );
}

export function InCartBadge({ n }: { n: number }) {
  const { t } = useLocale();
  if (n <= 0) return null;
  return <span className="wo-incart">{t("woInCart").replace("{n}", String(n))}</span>;
}

/** "Choose size": one row per size with its price and − qty +. */
export function SizeSheet({
  product,
  qtyOf,
  canAdd,
  guard,
  onChange,
  onClose,
}: {
  product: Product;
  qtyOf: (variationId: string) => number;
  canAdd: boolean;
  guard: AddGuard;
  onChange: (variationId: string, qty: number) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  return (
    <BottomSheet
      title={
        <>
          <span className="wo-sheet-kicker">{t("woChooseSize")}</span>
          <bdi>{product.name}</bdi>
        </>
      }
      closeLabel={t("woClose")}
      onClose={onClose}
      className="wo-size-sheet"
      footer={
        <button type="button" className="wo-primary" onClick={onClose}>
          {t("woDone")}
        </button>
      }
    >
      <ul className="wo-size-list">
        {product.variations.map((v) => {
          const qty = qtyOf(v.id);
          return (
            <li key={v.id} className="wo-size-row">
              <span className="wo-size-name">
                <bdi>{v.label}</bdi>
                <span className="wo-size-price" dir="ltr">
                  {formatPkr(v.price)}
                </span>
              </span>
              {qty > 0 ? (
                <QtyStepper
                  qty={qty}
                  name={`${product.name} ${v.label}`}
                  onChange={(q) => onChange(v.id, q)}
                  canAdd={canAdd}
                  flyId={product.id}
                  guard={guard}
                />
              ) : (
                <button
                  type="button"
                  className="wo-add"
                  disabled={!canAdd}
                  onClick={(e) => guard(e.currentTarget, () => onChange(v.id, 1))}
                  aria-label={t("woAddItem").replace("{name}", `${product.name} ${v.label}`)}
                  data-wo-fly={product.id}
                >
                  <PlusIcon />
                  {t("woAdd")}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </BottomSheet>
  );
}

/**
 * ON but outside the order hours: the strip above the menu — a bold "We're
 * closed now" with a pulsing dot, the order hours and "Call or WhatsApp us to
 * order now", and Call / WhatsApp. The first Add tapped this session slides the
 * page here and makes it glow (data-attention="on", set by ClosedNotice). In the
 * half hour before opening the head counts down instead: "Opening in 12 min".
 */
export function ClosedBanner({
  from,
  to,
  opensIn = null,
  phone,
  waUrl,
  testId,
}: {
  from: string;
  to: string;
  /** Minutes to opening in the last half hour before it (0 = under a minute), else null. */
  opensIn?: number | null;
  phone: string;
  waUrl: string | null;
  testId?: string;
}) {
  const { t } = useLocale();
  return (
    <div
      id={CLOSED_STRIP_ID}
      className={`wo-closed${opensIn != null ? " is-soon" : ""}`}
      role="status"
      data-testid={testId}
    >
      <span className="wo-closed-icon" aria-hidden>
        <ClockIcon size={22} />
      </span>
      <div className="wo-closed-body">
        <p className="wo-closed-head">
          <span className={`wo-closed-dot${opensIn != null ? " is-soon" : ""}`} aria-hidden />
          {closedHeadText(t, opensIn)}
        </p>
        {/* The hours stay one left-to-right run inside Urdu text. */}
        <p className="wo-closed-text">{withHours(t("woClosedStripText"), from, to)}</p>
      </div>
      <ContactChips phone={phone} waUrl={waUrl} />
    </div>
  );
}

/**
 * Open, in the last half hour before closing: a slim, calm mustard line where
 * the closed strip goes — "Orders close at 3 AM · 15 min left". Adds work as usual.
 */
export function ClosingSoonBanner({ to, minutes }: { to: string; minutes: number }) {
  const { t } = useLocale();
  return (
    <p className="wo-closing-soon" data-testid="wo-closing-soon">
      <span className="wo-closing-soon-icon" aria-hidden>
        <ClockIcon size={16} />
      </span>
      <span className="wo-closing-soon-text">{closingSoonText(t, to, minutes)}</span>
    </p>
  );
}
