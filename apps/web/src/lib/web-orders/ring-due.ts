/**
 * One ring per web order — counted only when the sound really plays.
 * Browsers keep audio locked until a click after every page load (Mac
 * restart, Chrome relaunch, the automatic reload after a deploy). An order
 * that arrives then must not be marked as rung: it rings once as soon as
 * sound unlocks, if it is still waiting. No repeating reminders.
 */

/**
 * The ids of `ids` (the orders waiting now) that still owe their ring.
 * `canPlay` false (audio locked): none — nothing is marked, they stay owed.
 * `canPlay` true: all owed ones, in order, and they are remembered in `rung`
 * (the caller plays one ringtone for them, or another tab already did).
 * An order that left the list (handled / Missed) is simply not in `ids`.
 */
export function takeDueRings(ids: readonly string[], rung: Set<string>, canPlay: boolean): string[] {
  if (!canPlay) return [];
  const due: string[] = [];
  for (const id of ids) {
    if (!id || rung.has(id)) continue;
    rung.add(id);
    due.push(id);
  }
  return due;
}
