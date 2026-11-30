/** Shop business timezone — Pakistan (no DST). */
export const SHOP_TIMEZONE = "Asia/Karachi";

/**
 * Shop operating window in Pakistan local time (`HH:mm`).
 * If `end` is on/before `start` (e.g. 12:00 → 04:00), the day spans midnight.
 */
export type BusinessDayHours = {
  start: string;
  end: string;
};

/** Midnight–midnight Karachi calendar day (legacy / unset shops). */
export const DEFAULT_BUSINESS_DAY_HOURS: BusinessDayHours = {
  start: "00:00",
  end: "23:59",
};

const HM_PREFIX = /^([01]?\d|2[0-3]):([0-5]\d)/;

/** Accept `HH:mm`, `HH:mm:ss`, 12h `h:mm AM/PM`, or hour number 0–23. */
export function coerceBusinessTime(
  value: string | number | null | undefined,
): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const h = Math.floor(value);
    if (h < 0 || h > 23) return null;
    return `${String(h).padStart(2, "0")}:00`;
  }
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;

  const ampm = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)$/i);
  if (ampm) {
    let h = Number(ampm[1]);
    const mins = ampm[2]!;
    const ap = ampm[3]!.toUpperCase();
    if (!Number.isFinite(h) || h < 1 || h > 12) return null;
    if (ap === "AM") {
      if (h === 12) h = 0;
    } else if (h !== 12) {
      h += 12;
    }
    return `${String(h).padStart(2, "0")}:${mins}`;
  }

  const m = raw.match(HM_PREFIX);
  if (!m) return null;
  return `${m[1]!.padStart(2, "0")}:${m[2]}`;
}

export function isValidBusinessTime(value: string | null | undefined): value is string {
  return coerceBusinessTime(value) != null;
}

export function normalizeBusinessDayHours(
  start?: string | null,
  end?: string | null,
): BusinessDayHours {
  return {
    start: coerceBusinessTime(start) ?? DEFAULT_BUSINESS_DAY_HOURS.start,
    end: coerceBusinessTime(end) ?? DEFAULT_BUSINESS_DAY_HOURS.end,
  };
}

export function businessDayHoursFromSettings(
  settings?: { businessDayStart?: string; businessDayEnd?: string } | null,
): BusinessDayHours {
  return normalizeBusinessDayHours(settings?.businessDayStart, settings?.businessDayEnd);
}

/** Pure Karachi calendar YYYY-MM-DD (ignores shop open/close). */
let karachiDateFormat: Intl.DateTimeFormat | null = null;

function calendarDateKey(d: Date): string {
  // Same output as d.toLocaleDateString("en-CA", { timeZone }), built once (fast).
  karachiDateFormat ??= new Intl.DateTimeFormat("en-CA", {
    timeZone: SHOP_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return karachiDateFormat.format(d);
}

function minutesFromHm(hm: string): number {
  const [h, m] = hm.split(":").map(Number);
  return h * 60 + m;
}

/** Built once: a new Intl.DateTimeFormat per call is slow (tens of µs each). */
let karachiHmFormat: Intl.DateTimeFormat | null = null;

function karachiMinutes(d: Date): number {
  karachiHmFormat ??= new Intl.DateTimeFormat("en-GB", {
    timeZone: SHOP_TIMEZONE,
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  });
  const parts = karachiHmFormat.formatToParts(d);
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "hour") hour = Number(p.value);
    if (p.type === "minute") minute = Number(p.value);
  }
  // en-GB hour12:false can yield "24" for midnight in some engines
  if (hour === 24) hour = 0;
  return hour * 60 + minute;
}

/**
 * Is `d` inside the daily window `[from, to)` in Pakistan time?
 * `to` on/before `from` = the window runs past midnight (15:00 → 03:00).
 * `from === to` = open all day.
 */
export function isWithinDailyWindow(d: Date, from: string, to: string): boolean {
  const f = coerceBusinessTime(from);
  const t = coerceBusinessTime(to);
  if (!f || !t) return true;
  const startM = minutesFromHm(f);
  const endM = minutesFromHm(t);
  if (startM === endM) return true;
  const mins = karachiMinutes(d);
  if (endM > startM) return mins >= startM && mins < endM;
  return mins >= startM || mins < endM;
}

/**
 * Minutes after closing during which a web order may still be PLACED (the
 * menu already takes no new Adds): a Place order pressed right at closing,
 * or a slow connection, must not fail.
 */
export const WEB_ORDER_CLOSE_GRACE_MIN = 3;

/**
 * May a web order be placed at `d`? Inside `[from, to)` (isWithinDailyWindow)
 * or up to `graceMin` minutes after `to` (`[to, to + grace)`), Pakistan time.
 * Midnight-crossing windows work the same way (15:00 → 03:00 + 3 → 03:03).
 */
export function isWithinOrderPlacementWindow(
  d: Date,
  from: string,
  to: string,
  graceMin: number = WEB_ORDER_CLOSE_GRACE_MIN,
): boolean {
  if (isWithinDailyWindow(d, from, to)) return true;
  const t = coerceBusinessTime(to);
  if (!t || !(graceMin > 0)) return false;
  const sinceClose = (karachiMinutes(d) - minutesFromHm(t) + DAY_MIN) % DAY_MIN;
  return sinceClose < graceMin;
}

const DAY_MIN = 24 * 60;
const DAY_MS = DAY_MIN * 60_000;

/** Milliseconds since Pakistan midnight (the offset is whole hours, so seconds are UTC's). */
function karachiMsOfDay(d: Date): number {
  return karachiMinutes(d) * 60_000 + d.getUTCSeconds() * 1000 + d.getUTCMilliseconds();
}

/** Where `d` sits in the daily order window — drives the site's open / closed / soon notices. */
export type OrderWindowStatus = {
  /** `from === to` (or unreadable hours): open all day, no countdowns. */
  allDay: boolean;
  /** Inside `[from, to)`: new Adds are taken. */
  open: boolean;
  /** Open, or within the grace minutes after closing: Place order is still accepted. */
  placeable: boolean;
  /** Closed: ms until the next opening (null while open). */
  msToOpen: number | null;
  /** Open (not all day): ms until closing (null otherwise). */
  msToClose: number | null;
};

export function orderWindowStatus(
  d: Date,
  from: string,
  to: string,
  graceMin: number = WEB_ORDER_CLOSE_GRACE_MIN,
): OrderWindowStatus {
  const f = coerceBusinessTime(from);
  const t = coerceBusinessTime(to);
  if (!f || !t || f === t) {
    return { allDay: true, open: true, placeable: true, msToOpen: null, msToClose: null };
  }
  const now = karachiMsOfDay(d);
  const open = isWithinDailyWindow(d, f, t);
  const until = (hm: string) => {
    const r = (minutesFromHm(hm) * 60_000 - now + DAY_MS) % DAY_MS;
    return r === 0 ? DAY_MS : r;
  };
  return {
    allDay: false,
    open,
    placeable: open || isWithinOrderPlacementWindow(d, f, t, graceMin),
    msToOpen: open ? null : until(f),
    msToClose: open ? until(t) : null,
  };
}

/**
 * Whole minutes left as a clock shows it ("Opening in 12 min" at 14:48 for
 * 15:00): 0 = under a minute.
 */
export function wholeMinutesLeft(ms: number): number {
  return ms < 60_000 ? 0 : Math.ceil(ms / 60_000);
}

/**
 * YYYY-MM-DD business date for an instant (Pakistan + shop hours).
 *
 * One business day = Landing Page window `[start, end]` (may span midnight).
 * - During the open window → that day's open date
 * - After close until the next open → **next** business day (dashboard "Today" is empty/0)
 * - Overnight example 12:00→04:00: 2am still previous open day; 9am (gap) → calendar day opening at noon
 */
export function businessDateKey(
  d: Date = new Date(),
  hours: BusinessDayHours = DEFAULT_BUSINESS_DAY_HOURS,
): string {
  const key = calendarDateKey(d);
  const mins = karachiMinutes(d);
  const startM = minutesFromHm(hours.start);
  const endM = minutesFromHm(hours.end);
  const overnight = endM <= startM;

  if (overnight) {
    // Open: [start, 24:00) on open date, then [00:00, end] next calendar morning
    if (mins >= startM) return key;
    if (mins <= endM) return shiftBusinessDateKey(key, -1);
    // Gap after close → next business day (opens later today at `start`)
    return key;
  }

  // Same calendar-day window
  if (mins >= startM && mins <= endM) return key;
  if (mins > endM) return shiftBusinessDateKey(key, 1); // after close → next day
  return key; // morning before open → upcoming open today
}

/** Opening time of a shop business day (UTC instant) — for chart axes / labels. */
export function openingOfBusinessDay(
  dateKey: string,
  hours: BusinessDayHours = DEFAULT_BUSINESS_DAY_HOURS,
): Date {
  return new Date(`${dateKey}T${hours.start}:00+05:00`);
}

/**
 * First instant of a shop business day: right after the previous day's close.
 * Days touch with no gap, so a sale after close (or before open) is in exactly
 * one day's report — the same day businessDateKey gives it. Default hours
 * 00:00→23:59 → midnight.
 */
export function startOfBusinessDay(
  dateKey: string,
  hours: BusinessDayHours = DEFAULT_BUSINESS_DAY_HOURS,
): Date {
  const prevEnd = endOfBusinessDay(shiftBusinessDateKey(dateKey, -1), hours);
  return new Date(prevEnd.getTime() + 1);
}

/** Inclusive end of a shop business day (UTC instant). */
export function endOfBusinessDay(
  dateKey: string,
  hours: BusinessDayHours = DEFAULT_BUSINESS_DAY_HOURS,
): Date {
  const startM = minutesFromHm(hours.start);
  const endM = minutesFromHm(hours.end);
  // Close == open (24h shop): the day ends just before the next day opens.
  if (endM === startM) {
    const nextOpen = openingOfBusinessDay(shiftBusinessDateKey(dateKey, 1), hours);
    return new Date(nextOpen.getTime() - 1);
  }
  const endKey = endM < startM ? shiftBusinessDateKey(dateKey, 1) : dateKey;
  return new Date(`${endKey}T${hours.end}:59.999+05:00`);
}

/** Hour 0–23 in the shop timezone. */
export function businessHour(d: Date): number {
  const raw = new Intl.DateTimeFormat("en-GB", {
    timeZone: SHOP_TIMEZONE,
    hour: "numeric",
    hour12: false,
  }).format(d);
  const h = Number(raw);
  // en-GB hour12:false can yield "24" for midnight in some engines
  if (h === 24) return 0;
  return Number.isFinite(h) ? h : 0;
}

/** Shift a YYYY-MM-DD key by `deltaDays` in the shop calendar. */
export function shiftBusinessDateKey(dateKey: string, deltaDays: number): string {
  const noon = new Date(`${dateKey}T12:00:00+05:00`);
  return calendarDateKey(new Date(noon.getTime() + deltaDays * 86_400_000));
}

/** First day of the month containing `dateKey` (shop calendar). */
export function startOfBusinessMonthKey(dateKey: string): string {
  return `${dateKey.slice(0, 7)}-01`;
}
