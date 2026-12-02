/**
 * The POS's "needs Finish" list across checks: a claim whose check couldn't
 * run this time (offline / error) keeps its last known state, so a net blip
 * neither hides Finish nor rings again when the net comes back.
 */

/** The new Finish list + the ones known before whose check couldn't run this time. */
export function keepUnknownFinish<T extends { id: string }>(
  prev: readonly T[],
  checked: readonly T[],
  unknown: readonly string[],
): T[] {
  if (!unknown.length) return [...checked];
  const have = new Set(checked.map((o) => o.id));
  const left = new Set(unknown);
  return [...checked, ...prev.filter((o) => left.has(o.id) && !have.has(o.id))];
}
