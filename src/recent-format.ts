/** Pure helpers for the start screen's recent files table (kept apart so tests need no DOM). */

export const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;
export const dirName = (p: string) => p.slice(0, Math.max(0, p.length - baseName(p).length - 1));

const DAY = 24 * 60 * 60 * 1000;

function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * When a file was last opened, the way Windows Explorer and Office show it:
 * "Today, 2:14 PM", "Yesterday, 9:03 AM", "Monday", then a date.
 * Empty when the time is unknown.
 */
export function formatOpened(at: number | undefined, now = Date.now(), locale?: string): string {
  if (!at || !Number.isFinite(at)) return "";
  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY);
  const time = new Date(at).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  if (days <= 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  if (days < 7) return new Date(at).toLocaleDateString(locale, { weekday: "long" });
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Date(at).toLocaleDateString(locale, sameYear
    ? { day: "numeric", month: "short" }
    : { day: "numeric", month: "short", year: "numeric" });
}

/** Case-insensitive match on the file name or its folder. */
export function matchesFilter(path: string, filter: string): boolean {
  const f = filter.trim().toLowerCase();
  return !f || path.toLowerCase().includes(f);
}
