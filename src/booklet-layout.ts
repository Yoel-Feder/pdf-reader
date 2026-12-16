/**
 * Booklet printing: pages are placed two to a landscape sheet, in the order
 * that makes a booklet when the printed stack is folded in half.
 *
 * For 8 pages bound on the left, the sheets are 8|1 on the front, 2|7 on the
 * back, then 6|3 and 4|5. Bound on the right (Hebrew), each side is mirrored.
 * The page count is padded to a multiple of 4 with blank pages.
 *
 * This file has no PDF library in it, so the dialog can use it without loading one.
 */

export type Paper = "a4" | "letter";

export interface BookletOptions {
  /** Bound on the right (Hebrew, Arabic): pages run right to left. */
  rtl: boolean;
  paper: Paper;
  /** The pages to use (1-based), in reading order. */
  pages: number[];
  /** Put the added blank pages before the last page, so it stays the back cover. */
  backCoverLast: boolean;
  /** Split into booklets of this many sheets each (0: one booklet). */
  sheetsPerBooklet: number;
  /** Small marks at the top and bottom edges where to fold. */
  foldMarks: boolean;
  /** Extra space at the fold between the two pages, in points. */
  gutter: number;
}

/** A page number, or null for a blank. Left and right as seen when looking at that side. */
export type Slot = number | null;
export interface Sheet { front: [Slot, Slot]; back: [Slot, Slot] }

export const PAPER: Record<Paper, [number, number]> = {
  a4: [841.89, 595.28], // landscape
  letter: [792, 612],
};

/** Reading order padded with blanks to a multiple of 4. */
export function padPages(pages: number[], backCoverLast: boolean): Slot[] {
  const blanks = (4 - (pages.length % 4)) % 4;
  const fill: Slot[] = Array(blanks).fill(null);
  if (backCoverLast && blanks && pages.length >= 2) {
    return [...pages.slice(0, -1), ...fill, pages[pages.length - 1]];
  }
  return [...pages, ...fill];
}

/** The sheets in print order: each sheet's front, then its back. */
export function bookletSheets(pages: number[], o: Pick<BookletOptions, "rtl" | "backCoverLast" | "sheetsPerBooklet">): Sheet[] {
  const all = padPages(pages, o.backCoverLast);
  const per = o.sheetsPerBooklet > 0 ? o.sheetsPerBooklet * 4 : all.length;
  const sheets: Sheet[] = [];
  for (let start = 0; start < all.length; start += per) {
    const c = all.slice(start, start + per);
    const m = c.length;
    for (let i = 0; i < m / 4; i++) {
      const outer = c[m - 1 - 2 * i], first = c[2 * i], second = c[2 * i + 1], inner = c[m - 2 - 2 * i];
      sheets.push(o.rtl
        ? { front: [first, outer], back: [inner, second] }
        : { front: [outer, first], back: [second, inner] });
    }
  }
  return sheets;
}

/** Whether a document's text is mostly Hebrew or Arabic, so its booklet binds on the right. */
export function looksRtl(text: string): boolean {
  const rtl = (text.match(/[֐-׿؀-ۿ]/g) ?? []).length;
  const ltr = (text.match(/[A-Za-z]/g) ?? []).length;
  return rtl > ltr;
}

/** "1-4, 7, 9-" style page ranges, for a document of `count` pages. Empty means all. */
export function parsePageRange(input: string, count: number): number[] | null {
  const text = input.trim();
  if (!text) return Array.from({ length: count }, (_, i) => i + 1);
  const out: number[] = [];
  for (const part of text.split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d*)\s*[-–]\s*(\d*)$/.exec(part) ?? /^(\d+)$/.exec(part);
    if (!m) return null;
    const a = m[1] ? Number(m[1]) : 1;
    const b = m.length > 2 ? (m[2] ? Number(m[2]) : count) : a;
    if (a < 1 || b > count || a > b) return null;
    for (let n = a; n <= b; n++) out.push(n);
  }
  return out.length ? out : null;
}
