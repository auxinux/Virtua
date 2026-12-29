/** Deep equality of JSON-like values. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => sameValue(value, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key in left) if (!sameValue(left[key], right[key])) return false;
  for (const key in right) if (right[key] !== undefined && left[key] === undefined) return false;
  return true;
}

export function shareValue<T>(previous: T, next: T): T {
  return sameValue(previous, next) ? previous : next;
}

/**
 * A poll mostly returns what is already on screen: the items that did not
 * change keep their identity (memoized rows skip rendering), and the list
 * itself does when nothing changed at all.
 */
export function shareList<T extends { id: string }>(previous: T[], next: T[]): T[] {
  const known = new Map(previous.map((item) => [item.id, item]));
  let same = previous.length === next.length;
  const shared = next.map((item, index) => {
    const before = known.get(item.id);
    const kept = before && sameValue(before, item) ? before : item;
    if (kept !== previous[index]) same = false;
    return kept;
  });
  return same ? previous : shared;
}
