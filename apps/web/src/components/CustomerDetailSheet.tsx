"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  CUSTOMER_NOTE_MAX,
  formatPhone,
  formatPkr,
  isWebSale,
  phoneKey,
  searchCustomers,
  type AppUser,
  type Customer,
  type CustomerHistorySource,
  type Order,
  type ShopSettings,
} from "@bravobites/domain";
import { useLocale } from "@/i18n/locale-context";
import { mapFirebaseError } from "@/lib/errors";
import {
  type CustomerChange,
  CustomerExistsError,
  customerWithPhone,
  fetchCustomerOrders,
  manageCustomer,
  saveCustomerNote,
} from "@/lib/customers";
import { OrderListCard } from "@/components/OrderListCard";
import { OrderDetailSheet } from "@/components/OrderDetailSheet";
import { ConfirmDialog } from "@/components/ConfirmDialog";

/** "25 Nov 2026" in shop time. */
export function shopDate(iso: string, locale: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(locale === "ur" ? "ur-PK" : "en-PK", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Karachi",
  });
}

/** "25 Nov 2026, 3:40 pm" in shop time (the change history). */
function shopDateTime(iso: string, locale: string): string {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(locale === "ur" ? "ur-PK" : "en-PK", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Karachi",
  });
}

/** A name / address row: who wrote it (unknown on records from before this was kept) and when. */
type HistoryRow = { value: string; at: string; by?: CustomerHistorySource };

const SOURCE_LABEL = {
  owner: "customerByOwner",
  web: "customerByWeb",
  counter: "customerByCounter",
} as const;

/** Under a name / address, small and grey: "Written by the customer on the website · 2 Dec 2026". */
function SourceLine({ row }: { row?: HistoryRow }) {
  const { t, locale } = useLocale();
  if (!row || (!row.by && !row.at)) return null;
  const parts = [row.by ? t(SOURCE_LABEL[row.by]) : "", row.at ? shopDate(row.at, locale) : ""].filter(Boolean);
  return (
    <span className="flex items-center gap-1.5 text-xs text-stone-500" data-testid="customer-source" data-by={row.by ?? ""}>
      {row.by ? <SourceDot by={row.by} /> : null}
      <span>{parts.join(" · ")}</span>
    </span>
  );
}

/**
 * Two colours (owner's wish): yellow = our team wrote it (Admin / staff — at checkout,
 * or changed in Customers; before the website every name was typed at the counter),
 * blue = the customer wrote it on the website.
 */
const DOT_CLASS: Record<CustomerHistorySource, string> = {
  owner: "bg-amber-400",
  counter: "bg-amber-400",
  web: "bg-sky-500",
};
function SourceDot({ by }: { by: CustomerHistorySource }) {
  return <span className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${DOT_CLASS[by]}`} aria-hidden />;
}

/** The colours' meaning, under the customer's name in the header. */
function SourceLegend() {
  const { t } = useLocale();
  return (
    <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#e8d5c0]" data-testid="customer-source-legend">
      <span className="inline-flex items-center gap-1.5">
        <SourceDot by="counter" />
        {t("customerLegendTeam")}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <SourceDot by="web" />
        {t("customerLegendWeb")}
      </span>
    </p>
  );
}

/** ▾ on a fold's summary; turns when it is open (the <details> has `group`). */
function Chevron() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0 text-stone-500 transition-transform group-open:rotate-180">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/** One row of a history: the value (+ Current / Latest), who wrote it and when under it. */
function HistoryItem({ row, tag, testId }: { row: HistoryRow; tag?: string; testId: string }) {
  return (
    <li className="flex items-start justify-between gap-2 px-3 py-2" data-testid={testId}>
      <span className="min-w-0">
        <bdi className="block text-sm font-medium text-stone-900">{row.value}</bdi>
        <SourceLine row={row} />
      </span>
      {tag ? (
        <span className="mt-0.5 shrink-0 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
          {tag}
        </span>
      ) : null}
    </li>
  );
}

/**
 * One customer: numbers, note (anyone), the name and the delivery address with
 * their history (who wrote each — Admin, the customer on the website, or the
 * counter — and when), their orders; the owner also renames and merges.
 * Numbers come from the orders (server).
 */
export function CustomerDetailSheet({
  customer,
  all,
  user,
  settings,
  onClose,
  onOpenCustomer,
  message,
}: {
  customer: Customer;
  /** Every customer (to pick the one to merge into). */
  all: Customer[];
  user: AppUser;
  settings: ShopSettings | null;
  onClose: () => void;
  /** Show another customer (their number changed, or the one a typed number belongs to). */
  onOpenCustomer?: (key: string, message?: string) => void;
  /** Shown at the top on open (what was just saved, when the sheet followed the customer here). */
  message?: string;
}) {
  const { t, locale } = useLocale();
  const isOwner = user.role === "owner";
  const [note, setNote] = useState(customer.note);
  const [noteState, setNoteState] = useState<"idle" | "saving" | "saved">("idle");
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [openOrder, setOpenOrder] = useState<Order | null>(null);
  const [name, setName] = useState(customer.name);
  const [phone, setPhone] = useState(formatPhone(customer.id));
  const [applyToOrders, setApplyToOrders] = useState(false);
  const [editMsg, setEditMsg] = useState<string | null>(message ?? null);
  const [taken, setTaken] = useState<{ key: string; name: string } | null>(null);
  // The owner's change history for this customer (with undo).
  const [history, setHistory] = useState<CustomerChange[] | null>(null);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [undoTarget, setUndoTarget] = useState<CustomerChange | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mergeQuery, setMergeQuery] = useState("");
  const [mergeInto, setMergeInto] = useState<Customer | null>(null);

  // A newer note from someone else shows — only when the stored note itself changed, and
  // never over what is being typed here.
  const remoteNote = useRef(customer.note);
  const [noteDirty, setNoteDirty] = useState(false);
  useEffect(() => {
    if (customer.note === remoteNote.current) return;
    remoteNote.current = customer.note;
    if (!noteDirty) setNote(customer.note);
  }, [customer.note, noteDirty]);

  // Their orders: fetched again only when their numbers or their counted orders change
  // (an edit / cancel / new sale), not on every change elsewhere in the customers list.
  const phoneKeys = [customer.id, ...(customer.altPhones ?? [])].join(",");
  const ordersVersion = `${customer.orderCount}|${customer.totalSpent}|${customer.lastOrderAt}`;
  const branchKeys = user.branchIds.join(",");
  useEffect(() => {
    let alive = true;
    setOrdersError(null);
    fetchCustomerOrders(phoneKeys.split(","), { role: user.role, branchIds: branchKeys ? branchKeys.split(",") : [] })
      .then((list) => alive && setOrders(list))
      .catch((e) => alive && setOrdersError(mapFirebaseError(e)));
    return () => {
      alive = false;
    };
  }, [phoneKeys, ordersVersion, user.role, branchKeys]);

  useEffect(() => {
    if (!isOwner) return;
    let alive = true;
    manageCustomer({ action: "history", key: customer.id })
      .then((list) => alive && setHistory(Array.isArray(list) ? (list as CustomerChange[]) : []))
      .catch(() => alive && setHistory([]));
    return () => {
      alive = false;
    };
  }, [isOwner, customer.id, historyVersion]);
  /** Only the newest change can be undone (the server checks it too). */
  const undoableId = history?.find((h) => h.kind !== "undo" && h.status !== "undone")?.id ?? null;

  async function undo(change: CustomerChange) {
    setBusy(true);
    setError(null);
    setEditMsg(null);
    try {
      const res = (await manageCustomer({ action: "undo", id: change.id })) as { restored?: number } | undefined;
      setUndoTarget(null);
      if (change.kind === "edit") {
        setName(change.before.name);
        setPhone(formatPhone(change.before.phone));
      }
      const msg = t("customerUndoDone").replace("{n}", String(res?.restored ?? 0));
      setEditMsg(msg);
      setHistoryVersion((v) => v + 1);
      // Back under the number it had (a number change), or gone (a customer added by hand).
      if (change.kind === "add") onClose();
      else if (change.before.phone && change.before.phone !== customer.id) onOpenCustomer?.(change.before.phone, msg);
    } catch (e) {
      setUndoTarget(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !openOrder && !mergeInto && !undoTarget) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, openOrder, mergeInto, undoTarget]);

  async function saveNote() {
    setNoteState("saving");
    setError(null);
    try {
      // Offline it waits in Firestore's queue: shown as saved, it goes up with the net.
      void saveCustomerNote(customer.id, note, user).catch((e) => setError(mapFirebaseError(e)));
      setNoteState("saved");
      setNoteDirty(false);
    } catch (e) {
      setError(mapFirebaseError(e));
      setNoteState("idle");
    }
  }

  async function run(body: Parameters<typeof manageCustomer>[0], after?: () => void) {
    setBusy(true);
    setError(null);
    try {
      await manageCustomer(body);
      after?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  // The owner's edit: what changed, and whether the typed number is someone else's.
  const typedKey = phoneKey(phone);
  const phoneChanged = phone.trim() !== "" && typedKey !== customer.id;
  const nameChanged = name.trim() !== "" && name.trim() !== customer.name;
  const phoneOwner = phoneChanged ? customerWithPhone(all, phone) : null;
  const numberTaken = phoneOwner && phoneOwner.id !== customer.id ? phoneOwner : null;
  const orderCountAll = orders?.length ?? customer.orderCount;

  async function saveEdit() {
    if (phoneChanged && !typedKey) {
      setError(t("customerInvalidPhone"));
      return;
    }
    setBusy(true);
    setError(null);
    setEditMsg(null);
    setTaken(null);
    try {
      const res = (await manageCustomer({
        action: "edit",
        key: customer.id,
        ...(phoneChanged ? { phone: typedKey } : {}),
        name: name.trim(),
        nameChanged,
        applyToOrders,
      })) as { key?: string; orders?: number } | undefined;
      const n = res?.orders ?? 0;
      const msg = n > 0 ? t("customerEditSavedOrders").replace("{n}", String(n)) : t("customerEditSaved");
      setEditMsg(msg);
      setApplyToOrders(false);
      setHistoryVersion((v) => v + 1);
      if (res?.key && res.key !== customer.id) onOpenCustomer?.(res.key, msg);
    } catch (e) {
      if (e instanceof CustomerExistsError) setTaken(e.existing);
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const mergeChoices = useMemo(
    () => (mergeQuery.trim() ? searchCustomers(all, mergeQuery, 6).filter((c) => c.id !== customer.id) : []),
    [all, mergeQuery, customer.id],
  );

  // History rows: the saved history (who / when); older records: names / addresses only.
  // History rows: the saved history (who / when). Records from before it was kept: the names
  // / addresses, with who / when found in their orders (loaded below anyway).
  const nameRows: HistoryRow[] = useMemo(() => {
    const rows: HistoryRow[] = customer.nameHistory?.length
      ? customer.nameHistory
      : [customer.name, ...customer.otherNames].filter(Boolean).map((value) => ({ value, at: "" }));
    return rows.map((r) => {
      if (r.by) return r;
      const o = orders?.find((x) => (x.customerName ?? "").trim().toLowerCase() === r.value.trim().toLowerCase());
      if (o) return { ...r, at: o.createdAt, by: isWebSale(o) ? "web" : "counter" };
      // The current name, in no order: the owner set it.
      return r.value === customer.name && customer.nameLocked ? { ...r, by: "owner" } : r;
    });
  }, [customer.nameHistory, customer.name, customer.otherNames, customer.nameLocked, orders]);
  const addressRows: HistoryRow[] = useMemo(() => {
    const rows: HistoryRow[] = customer.addressHistory?.length
      ? customer.addressHistory
      : customer.addresses.map((value) => ({ value, at: "" }));
    return rows.map((r) => {
      if (r.by) return r;
      const o = orders?.find((x) => (x.deliveryAddress ?? "").trim().toLowerCase() === r.value.trim().toLowerCase());
      return o ? { ...r, at: o.createdAt, by: isWebSale(o) ? "web" : "counter" } : r;
    });
  }, [customer.addressHistory, customer.addresses, orders]);

  const stat = (label: string, value: React.ReactNode) => (
    <div className="rounded-xl bg-stone-50 px-3 py-2.5 ring-1 ring-stone-200">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-stone-500">{label}</p>
      <p className="mt-0.5 text-base font-bold text-stone-900">{value}</p>
    </div>
  );

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-end justify-center bg-stone-950/60 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="customer-sheet-title"
        onClick={(e) => e.target === e.currentTarget && onClose()}
      >
        <div className="flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl bg-[#fffaf3] shadow-2xl sm:rounded-2xl">
          <header className="modal-dark-head flex shrink-0 items-start justify-between gap-3 px-4 py-4 sm:px-5">
            <div className="min-w-0">
              <h2 id="customer-sheet-title" className="truncate text-xl font-bold text-[#fff4e8]">
                <bdi>{customer.name || t("customerNoName")}</bdi>
              </h2>
              <a href={`tel:${customer.id}`} className="mt-0.5 inline-block text-sm font-semibold tabular-nums text-[#f0b028]" dir="ltr">
                {formatPhone(customer.id)}
              </a>
              <SourceLegend />
              {customer.nameLocked ? (
                <p className="text-xs text-[#d9bfa6]" data-testid="customer-name-locked">
                  {t("customerNameLocked")}
                </p>
              ) : null}
              {customer.altPhones?.length ? (
                <p className="text-xs text-[#d9bfa6]" dir="ltr">
                  + {customer.altPhones.map(formatPhone).join(", ")}
                </p>
              ) : null}
            </div>
            <button type="button" className="btn btn-ghost btn-sm shrink-0" onClick={onClose}>
              {t("close")}
            </button>
          </header>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
            {error ? <p className="toast-error">{error}</p> : null}

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {stat(t("customerOrderHistory"), <span style={{ fontVariantNumeric: "tabular-nums" }}>{customer.orderCount}</span>)}
              {stat(t("customerSpent"), <bdi dir="ltr">{formatPkr(customer.totalSpent)}</bdi>)}
              {stat(t("customerFirstOrder"), shopDate(customer.firstOrderAt, locale))}
              {stat(t("customerLastOrder"), shopDate(customer.lastOrderAt, locale))}
            </div>

            {/* Note — anyone signed in */}
            <section>
              <label htmlFor="customer-note" className="mb-1 block text-sm font-bold text-stone-800">
                {t("customerNoteLabel")}
              </label>
              <textarea
                id="customer-note"
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                  setNoteDirty(true);
                  setNoteState("idle");
                }}
                maxLength={CUSTOMER_NOTE_MAX}
                rows={2}
                placeholder={t("customerNotePlaceholder")}
                className="input w-full text-sm"
              />
              <div className="mt-1.5 flex items-center justify-between gap-2">
                <p className="text-xs text-stone-500">
                  {noteState === "saved"
                    ? t("customerNoteSaved")
                    : customer.noteUpdatedByName && customer.note
                      ? t("customerNoteBy").replace("{name}", customer.noteUpdatedByName)
                      : ""}
                </p>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={note.trim() === customer.note.trim() || noteState === "saving"}
                  onClick={() => void saveNote()}
                >
                  {t("customerSave")}
                </button>
              </div>
            </section>

            {/* Name: the current one, who / when; history below; the owner changes it here. */}
            <section className="rounded-2xl bg-white p-3 ring-1 ring-stone-200" data-testid="customer-name-card">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-stone-500">{t("customerNameCard")}</p>
              <div className="mt-0.5">
                <bdi className="block text-base font-bold text-stone-900">{customer.name || t("customerNoName")}</bdi>
                <SourceLine row={nameRows[0]} />
              </div>
              {isOwner ? (
                <div className="mt-3 space-y-2" data-testid="customer-edit">
                  <p className="text-sm font-bold text-stone-800">{t("customerEdit")}</p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <label className="block min-w-0">
                      <span className="mb-1 block text-xs font-semibold text-stone-600">{t("customerNameCard")}</span>
                      <input
                        id="customer-name"
                        value={name}
                        onChange={(e) => {
                          setName(e.target.value);
                          setEditMsg(null);
                        }}
                        maxLength={80}
                        className="input w-full text-sm"
                      />
                    </label>
                    <label className="block min-w-0">
                      <span className="mb-1 block text-xs font-semibold text-stone-600">{t("customerPhoneEdit")}</span>
                      <input
                        id="customer-phone"
                        value={phone}
                        onChange={(e) => {
                          setPhone(e.target.value);
                          setEditMsg(null);
                          setTaken(null);
                        }}
                        inputMode="tel"
                        autoComplete="off"
                        dir="ltr"
                        maxLength={24}
                        className="input w-full text-sm tabular-nums"
                      />
                    </label>
                  </div>
                  {numberTaken || taken ? (
                    <p className="flex flex-wrap items-center gap-2 text-xs font-semibold text-red-700" data-testid="customer-number-taken">
                      <span>
                        {t("customerNumberTaken").replace(
                          "{name}",
                          `${numberTaken?.name || taken?.name || t("customerNoName")} · ${formatPhone(numberTaken?.id ?? taken!.key)}`,
                        )}
                      </span>
                      {onOpenCustomer ? (
                        <button
                          type="button"
                          className="font-semibold text-[var(--gold-deep)] underline"
                          onClick={() => onOpenCustomer(numberTaken?.id ?? taken!.key)}
                        >
                          {t("customerOpenExisting")}
                        </button>
                      ) : null}
                    </p>
                  ) : null}
                  {orderCountAll > 0 ? (
                    <label className="flex cursor-pointer items-start gap-2 rounded-xl bg-stone-50 px-3 py-2 ring-1 ring-stone-200">
                      <input
                        type="checkbox"
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--gold-deep)]"
                        checked={applyToOrders}
                        onChange={(e) => setApplyToOrders(e.target.checked)}
                        data-testid="customer-apply-orders"
                      />
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-stone-800">
                          {t("customerApplyToOrders").replace("{n}", String(orderCountAll))}
                        </span>
                        <span className="block text-xs text-stone-500">
                          {applyToOrders ? t("customerApplyToOrdersHint") : t("customerKeepOrdersHint")}
                        </span>
                      </span>
                    </label>
                  ) : null}
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-emerald-700">{editMsg ?? ""}</p>
                    <button
                      type="button"
                      className="btn btn-sm shrink-0"
                      data-testid="customer-edit-save"
                      disabled={
                        busy ||
                        !name.trim() ||
                        Boolean(numberTaken) ||
                        (!phoneChanged && !nameChanged && !(applyToOrders && name.trim()))
                      }
                      onClick={() => void saveEdit()}
                    >
                      {t("customerSave")}
                    </button>
                  </div>
                  {customer.nameLocked ? (
                    <p className="mt-1 text-xs text-stone-500">
                      {t("customerNameLockedHint")}{" "}
                      <button
                        type="button"
                        className="font-semibold text-[var(--gold-deep)] underline"
                        disabled={busy}
                        onClick={() => void run({ action: "rename", key: customer.id, name: null })}
                      >
                        {t("customerUseOrderName")}
                      </button>
                    </p>
                  ) : (
                    <p className="mt-1 text-xs text-stone-500">{t("customerNameFromLatest")}</p>
                  )}
                </div>
              ) : null}
              {nameRows.length > 1 ? (
                <details className="group mt-3 overflow-hidden rounded-xl ring-1 ring-stone-200" data-testid="customer-name-history">
                  <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 bg-stone-50 px-3 text-sm font-bold text-stone-800">
                    <span>{t("customerNameHistory").replace("{n}", String(nameRows.length))}</span>
                      <Chevron />
                  </summary>
                  <ul className="divide-y divide-stone-100">
                    {nameRows.map((r, i) => (
                      <HistoryItem key={r.value} row={r} tag={i === 0 ? t("customerCurrent") : undefined} testId="customer-name-row" />
                    ))}
                  </ul>
                </details>
              ) : null}
              {/* Kept for search / older screens: the earlier names in one line (hidden). */}
              {customer.otherNames.length > 0 ? (
                <bdi className="sr-only" data-testid="customer-other-names">
                  {customer.otherNames.join(", ")}
                </bdi>
              ) : null}
            </section>

            {/* Delivery address: the latest, who / when; history below. */}
            <section className="rounded-2xl bg-white p-3 ring-1 ring-stone-200" data-testid="customer-address-card">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-stone-500">{t("customerAddressCard")}</p>
              {addressRows.length === 0 ? (
                <p className="mt-1 text-sm text-stone-500">{t("customerNoAddress")}</p>
              ) : (
                <>
                  <div className="mt-0.5" data-testid="customer-address-current">
                    <bdi className="block text-sm font-bold text-stone-900">{addressRows[0]!.value}</bdi>
                    <SourceLine row={addressRows[0]} />
                  </div>
                  {addressRows.length > 1 ? (
                    <details className="group mt-3 overflow-hidden rounded-xl ring-1 ring-stone-200" data-testid="customer-address-history">
                      <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 bg-stone-50 px-3 text-sm font-bold text-stone-800">
                        <span>{t("customerAddressHistory").replace("{n}", String(addressRows.length))}</span>
                      <Chevron />
                      </summary>
                      <ul className="divide-y divide-stone-100" data-testid="customer-addresses">
                        {addressRows.map((r, i) => (
                          <HistoryItem key={r.value} row={r} tag={i === 0 ? t("customerLatest") : undefined} testId="customer-address" />
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </>
              )}
            </section>

            {/* Owner: merge (rarely needed — folded away) */}
            {isOwner ? (
              <details className="group overflow-hidden rounded-2xl bg-white ring-1 ring-stone-200">
                <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 px-3 text-sm font-bold text-stone-800">
                  <span>{t("customerMerge")}</span>
                  <Chevron />
                </summary>
                <div className="px-3 pb-3">
                  <p className="mb-1.5 text-xs text-stone-500">{t("customerMergeHint")}</p>
                  <input
                    type="search"
                    value={mergeQuery}
                    onChange={(e) => setMergeQuery(e.target.value)}
                    placeholder={t("customersSearch")}
                    className="input w-full text-sm"
                    autoComplete="off"
                  />
                  {mergeChoices.length > 0 ? (
                    <ul className="mt-1.5 divide-y divide-stone-100 rounded-xl ring-1 ring-stone-200">
                      {mergeChoices.map((c) => (
                        <li key={c.id}>
                          <button
                            type="button"
                            className="flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-start text-sm hover:bg-stone-50"
                            onClick={() => setMergeInto(c)}
                          >
                            <bdi className="truncate font-semibold">{c.name || t("customerNoName")}</bdi>
                            <span className="shrink-0 tabular-nums text-stone-600" dir="ltr">
                              {formatPhone(c.id)}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </details>
            ) : null}

            {/* Owner: what was changed here, by whom, when — and undo */}
            {isOwner && history && history.length > 0 ? (
              <details className="group overflow-hidden rounded-2xl bg-white ring-1 ring-stone-200" data-testid="customer-history">
                <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 px-3 text-sm font-bold text-stone-800">
                  <span>{t("customerHistory").replace("{n}", String(history.length))}</span>
                  <Chevron />
                </summary>
                <ul className="divide-y divide-stone-100 border-t border-stone-100">
                  {history.map((h) => (
                    <li key={h.id} className="flex items-start justify-between gap-3 px-3 py-2.5" data-testid="customer-history-row">
                      <div className="min-w-0 space-y-0.5 text-sm text-stone-800">
                        {h.kind === "add" ? (
                          <p className="font-semibold">
                            {t("customerHistoryAdded")}: <bdi>{h.after.name}</bdi> ·{" "}
                            <span dir="ltr">{formatPhone(h.after.phone)}</span>
                          </p>
                        ) : h.kind === "undo" ? (
                          <p className="font-semibold">
                            {t("customerHistoryUndo")}
                            {h.orders > 0 ? ` · ${t("customerHistoryUndoOrders").replace("{n}", String(h.orders))}` : ""}
                          </p>
                        ) : null}
                        {h.kind !== "add" && h.before.name !== h.after.name ? (
                          <p>
                            {t("customerHistoryName")}: <bdi>{h.before.name || "—"}</bdi> → <bdi className="font-semibold">{h.after.name || "—"}</bdi>
                          </p>
                        ) : null}
                        {h.kind !== "add" && h.before.phone !== h.after.phone ? (
                          <p>
                            {t("customerHistoryPhone")}: <span dir="ltr">{formatPhone(h.before.phone)}</span> →{" "}
                            <span dir="ltr" className="font-semibold">{formatPhone(h.after.phone)}</span>
                          </p>
                        ) : null}
                        {h.kind === "edit" && h.applyToOrders ? (
                          <p className="text-xs text-stone-600">{t("customerHistoryOrders").replace("{n}", String(h.orders))}</p>
                        ) : null}
                        {h.skipped ? (
                          <p className="text-xs text-amber-700">{t("customerHistorySkipped").replace("{n}", String(h.skipped))}</p>
                        ) : null}
                        <p className="text-xs text-stone-500">
                          {[h.byName, shopDateTime(h.at, locale)].filter(Boolean).join(" · ")}
                        </p>
                        {h.status === "undone" ? (
                          <p className="text-xs text-stone-500">
                            {t("customerHistoryUndone")}
                            {h.undoneAt ? ` · ${[h.undoneByName, shopDateTime(h.undoneAt, locale)].filter(Boolean).join(" · ")}` : ""}
                          </p>
                        ) : h.status === "failed" ? (
                          <p className="text-xs font-semibold text-red-700">{t("customerHistoryFailed")}</p>
                        ) : h.status === "pending" ? (
                          <p className="text-xs text-stone-500">{t("customerHistoryPending")}</p>
                        ) : null}
                      </div>
                      {h.id === undoableId ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm shrink-0"
                          disabled={busy}
                          onClick={() => setUndoTarget(h)}
                          data-testid="customer-undo"
                        >
                          {t("customerUndo")}
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}

            {/* Their orders */}
            <section>
              <p className="mb-2 text-sm font-bold text-stone-800">{t("customerOrderHistory")}</p>
              {ordersError ? (
                <p className="toast-error">{ordersError}</p>
              ) : orders === null ? (
                <p className="py-4 text-center text-sm text-stone-500">{t("loading")}</p>
              ) : orders.length === 0 ? (
                <p className="py-4 text-center text-sm text-stone-500">{t("noOrders")}</p>
              ) : (
                <div className="space-y-2" data-testid="customer-orders">
                  {orders.map((o) => (
                    <OrderListCard key={o.id} order={o} dense showBranch={isOwner} onClick={() => setOpenOrder(o)} />
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>

      {openOrder ? (
        <OrderDetailSheet
          order={openOrder}
          user={user}
          settings={settings}
          customers={all}
          onClose={() => setOpenOrder(null)}
          onSaved={(o) => {
            setOrders((list) => list?.map((x) => (x.id === o.id ? o : x)) ?? list);
            setOpenOrder(o);
          }}
          onDeleted={(id) => {
            setOrders((list) => list?.filter((x) => x.id !== id) ?? list);
            setOpenOrder(null);
          }}
        />
      ) : null}

      <ConfirmDialog
        open={Boolean(undoTarget)}
        title={t("customerUndo")}
        message={t("customerUndoConfirm")}
        confirmLabel={t("yes")}
        cancelLabel={t("no")}
        busy={busy}
        onCancel={() => setUndoTarget(null)}
        onConfirm={() => undoTarget && void undo(undoTarget)}
      />

      <ConfirmDialog
        open={Boolean(mergeInto)}
        title={t("customerMerge")}
        message={t("customerMergeConfirm")
          .replace("{from}", `${customer.name || ""} ${formatPhone(customer.id)}`.trim())
          .replace("{into}", `${mergeInto?.name || ""} ${mergeInto ? formatPhone(mergeInto.id) : ""}`.trim())}
        confirmLabel={t("yes")}
        cancelLabel={t("no")}
        busy={busy}
        onCancel={() => setMergeInto(null)}
        onConfirm={() =>
          void run({ action: "merge", from: customer.id, into: mergeInto!.id }, () => {
            setMergeInto(null);
            onClose();
          })
        }
      />
    </>
  );
}
