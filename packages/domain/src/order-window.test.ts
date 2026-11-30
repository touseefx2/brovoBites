import { describe, expect, it } from "vitest";
import {
  WEB_ORDER_CLOSE_GRACE_MIN,
  isWithinDailyWindow,
  isWithinOrderPlacementWindow,
  orderWindowStatus,
  wholeMinutesLeft,
} from "./time";

/** A Pakistan wall-clock instant (UTC+5, no DST). */
const pk = (hms: string, day = "2026-11-30") => new Date(`${day}T${hms}+05:00`);
const MIN = 60_000;

describe("isWithinDailyWindow edges", () => {
  it("opens at the exact minute and closes at the exact minute", () => {
    expect(isWithinDailyWindow(pk("14:59:59.999"), "15:00", "23:00")).toBe(false);
    expect(isWithinDailyWindow(pk("15:00:00"), "15:00", "23:00")).toBe(true);
    expect(isWithinDailyWindow(pk("22:59:59.999"), "15:00", "23:00")).toBe(true);
    expect(isWithinDailyWindow(pk("23:00:00"), "15:00", "23:00")).toBe(false);
  });

  it("midnight-crossing window 15:00 → 03:00", () => {
    expect(isWithinDailyWindow(pk("23:59:59"), "15:00", "03:00")).toBe(true);
    expect(isWithinDailyWindow(pk("00:00:00"), "15:00", "03:00")).toBe(true);
    expect(isWithinDailyWindow(pk("02:59:59"), "15:00", "03:00")).toBe(true);
    expect(isWithinDailyWindow(pk("03:00:00"), "15:00", "03:00")).toBe(false);
    expect(isWithinDailyWindow(pk("14:59:59"), "15:00", "03:00")).toBe(false);
  });
});

describe("isWithinOrderPlacementWindow (close + grace)", () => {
  it("default grace is 3 minutes", () => {
    expect(WEB_ORDER_CLOSE_GRACE_MIN).toBe(3);
  });

  it("same-day window: open hours, then [to, to + 3 min), then closed", () => {
    expect(isWithinOrderPlacementWindow(pk("14:59:59"), "15:00", "23:00")).toBe(false);
    expect(isWithinOrderPlacementWindow(pk("15:00:00"), "15:00", "23:00")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("23:00:00"), "15:00", "23:00")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("23:02:59.999"), "15:00", "23:00")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("23:03:00"), "15:00", "23:00")).toBe(false);
    expect(isWithinOrderPlacementWindow(pk("08:00:00"), "15:00", "23:00")).toBe(false);
  });

  it("midnight-crossing window 15:00 → 03:00: grace until 03:03", () => {
    expect(isWithinOrderPlacementWindow(pk("23:30:00"), "15:00", "03:00")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("03:00:00"), "15:00", "03:00")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("03:02:59"), "15:00", "03:00")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("03:03:00"), "15:00", "03:00")).toBe(false);
    expect(isWithinOrderPlacementWindow(pk("14:59:00"), "15:00", "03:00")).toBe(false);
  });

  it("grace that itself crosses midnight (closes 23:59 → until 00:02)", () => {
    expect(isWithinOrderPlacementWindow(pk("23:59:30"), "12:00", "23:59")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("00:01:59"), "12:00", "23:59")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("00:02:00"), "12:00", "23:59")).toBe(false);
  });

  it("closing at midnight (to 00:00): grace 00:00–00:03", () => {
    expect(isWithinOrderPlacementWindow(pk("00:00:00"), "18:00", "00:00")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("00:02:59"), "18:00", "00:00")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("00:03:00"), "18:00", "00:00")).toBe(false);
  });

  it("grace 0 = the plain window; all-day and unreadable hours stay open", () => {
    expect(isWithinOrderPlacementWindow(pk("23:00:00"), "15:00", "23:00", 0)).toBe(false);
    expect(isWithinOrderPlacementWindow(pk("04:00:00"), "00:00", "00:00")).toBe(true);
    expect(isWithinOrderPlacementWindow(pk("04:00:00"), "nope", "23:00")).toBe(true);
  });
});

describe("orderWindowStatus", () => {
  it("closed before opening: ms to open, not placeable", () => {
    const s = orderWindowStatus(pk("14:48:00"), "15:00", "03:00");
    expect(s).toMatchObject({ allDay: false, open: false, placeable: false, msToClose: null });
    expect(s.msToOpen).toBe(12 * MIN);
    expect(wholeMinutesLeft(s.msToOpen!)).toBe(12);
  });

  it("open: ms to close, across midnight", () => {
    const s = orderWindowStatus(pk("02:45:00"), "15:00", "03:00");
    expect(s).toMatchObject({ open: true, placeable: true, msToOpen: null });
    expect(s.msToClose).toBe(15 * MIN);
    const late = orderWindowStatus(pk("23:50:00"), "15:00", "03:00");
    expect(late.msToClose).toBe(3 * 60 * MIN + 10 * MIN);
  });

  it("opening minute: open, a full window to close", () => {
    const s = orderWindowStatus(pk("15:00:00"), "15:00", "03:00");
    expect(s.open).toBe(true);
    expect(s.msToClose).toBe(12 * 60 * MIN);
  });

  it("grace: not open (no new Adds) but placeable; then closed", () => {
    const g = orderWindowStatus(pk("03:01:00"), "15:00", "03:00");
    expect(g).toMatchObject({ open: false, placeable: true, msToClose: null });
    expect(g.msToOpen).toBe(12 * 60 * MIN - MIN);
    expect(orderWindowStatus(pk("03:03:00"), "15:00", "03:00").placeable).toBe(false);
  });

  it("opening countdown crosses midnight (closed 23:55, opens 00:05)", () => {
    const s = orderWindowStatus(pk("23:55:00"), "00:05", "03:00");
    expect(s.open).toBe(false);
    expect(s.msToOpen).toBe(10 * MIN);
  });

  it("all day (from === to)", () => {
    expect(orderWindowStatus(pk("10:00:00"), "00:00", "00:00")).toEqual({
      allDay: true,
      open: true,
      placeable: true,
      msToOpen: null,
      msToClose: null,
    });
  });
});

describe("wholeMinutesLeft", () => {
  it("counts as a clock does; under a minute is 0", () => {
    expect(wholeMinutesLeft(12 * MIN)).toBe(12);
    expect(wholeMinutesLeft(11 * MIN + 59_995)).toBe(12);
    expect(wholeMinutesLeft(2 * MIN - 5)).toBe(2);
    expect(wholeMinutesLeft(60_000)).toBe(1);
    expect(wholeMinutesLeft(59_999)).toBe(0);
    expect(wholeMinutesLeft(0)).toBe(0);
  });
});
