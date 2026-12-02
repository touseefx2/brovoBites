/**
 * The web customer's order note on a sale: it rides on the first line's note
 * ("…; Web note: …") so the kitchen / branch / customer slips print it. When
 * an edit drops the line that carries it, it moves to the new first line.
 */

const WEB_NOTE_PART_RE = /(?:^|;\s*)(Web note: [\s\S]*)$/;

/** The "Web note: …" part of a line note ("" = none). */
export function webNoteOf(note: string | undefined): string {
  return WEB_NOTE_PART_RE.exec(note || "")?.[1]?.trim() ?? "";
}

/** The line with the web note added after its own note. */
export function withWebNote<T extends { note?: string }>(line: T, webNote: string): T {
  return { ...line, note: line.note ? `${line.note}; ${webNote}` : webNote };
}

/** After an edit: a web note that was on the lines and no longer is goes onto the new first line. */
export function carryWebNote<T extends { note?: string }>(prev: readonly T[], next: T[]): T[] {
  if (next.length === 0 || next.some((l) => webNoteOf(l.note))) return next;
  const webNote = prev.map((l) => webNoteOf(l.note)).find(Boolean);
  if (!webNote) return next;
  const [first, ...rest] = next;
  return [withWebNote(first!, webNote), ...rest];
}
