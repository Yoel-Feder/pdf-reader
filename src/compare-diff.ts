// Finding the differences in wording between two PDFs (no DOM here, so it
// can be tested on its own; compare.ts shows the result).

import type { TextItem } from "pdfjs-dist/types/src/display/api";

export interface Word {
  text: string;
  /** 1-based page number. */
  page: number;
  /** Box in PDF points (x0, y0, x1, y1). */
  box: [number, number, number, number];
  /** Index of the line it is on, counted over the whole document. */
  line: number;
}

/** Split a page's text into words with their boxes. */
export function wordsOfPage(items: TextItem[], page: number, firstLine: number): { words: Word[]; lines: number } {
  const words: Word[] = [];
  let line = firstLine;
  let lineY: number | null = null;
  let any = false;
  for (const it of items) {
    if (!("str" in it)) continue;
    const [a, b, , d, e, f] = it.transform;
    const size = Math.hypot(a, b) || Math.abs(d) || 10;
    if (lineY !== null && any && Math.abs(f - lineY) > size * 0.5) { line++; any = false; }
    lineY = f;
    const str = it.str;
    if (str.trim()) {
      const per = str.length ? it.width / str.length : 0;
      for (const m of str.matchAll(/\S+/g)) {
        const start = m.index ?? 0;
        const x0 = e + start * per, x1 = e + (start + m[0].length) * per;
        words.push({ text: m[0].normalize("NFC"), page, line, box: [x0, f - 0.22 * size, x1, f + 0.85 * size] });
        any = true;
      }
    }
    if (it.hasEOL && any) { line++; any = false; lineY = null; }
  }
  if (any) line++;
  return { words, lines: line - firstLine };
}

// --- Myers diff -------------------------------------------------------------------

export type Op = { op: "=", a: number, b: number } | { op: "-", a: number } | { op: "+", b: number };

/**
 * The shortest edit script from `a` to `b` (Myers' algorithm), or null if
 * more than `maxD` edits are needed.
 */
export function diff<T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean = (x, y) => x === y, maxD = 4000): Op[] | null {
  // Common start and end need no search.
  let start = 0;
  while (start < a.length && start < b.length && eq(a[start], b[start])) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && eq(a[endA - 1], b[endB - 1])) { endA--; endB--; }
  const head: Op[] = [];
  for (let i = 0; i < start; i++) head.push({ op: "=", a: i, b: i });
  const tail: Op[] = [];
  for (let i = 0; i < a.length - endA; i++) tail.push({ op: "=", a: endA + i, b: endB + i });

  const n = endA - start, m = endB - start;
  const A = (i: number) => a[start + i], B = (j: number) => b[start + j];
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(n + m, maxD); d++) {
    const v = new Int32Array(2 * d + 1);
    const prev = trace[d - 1];
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (d === 0) x = 0;
      else if (k === -d || (k !== d && prev[k - 1 + d - 1] < prev[k + 1 + d - 1])) x = prev[k + 1 + d - 1];
      else x = prev[k - 1 + d - 1] + 1;
      let y = x - k;
      while (x < n && y < m && eq(A(x), B(y))) { x++; y++; }
      v[k + d] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
    trace.push(v);
    if (found >= 0) break;
  }
  if (found < 0) return null;

  const mid: Op[] = [];
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1];
    const k = x - y;
    const down = k === -d || (k !== d && prev[k - 1 + d - 1] < prev[k + 1 + d - 1]);
    const pk = down ? k + 1 : k - 1;
    const px = prev[pk + d - 1], py = px - pk;
    while (x > (down ? px : px + 1) && y > (down ? py + 1 : py)) { x--; y--; mid.push({ op: "=", a: start + x, b: start + y }); }
    if (down) { y--; mid.push({ op: "+", b: start + y }); }
    else { x--; mid.push({ op: "-", a: start + x }); }
  }
  while (x > 0 && y > 0) { x--; y--; mid.push({ op: "=", a: start + x, b: start + y }); }
  mid.reverse();
  return [...head, ...mid, ...tail];
}

// --- changes between two documents -----------------------------------------------------

export interface Change {
  kind: "changed" | "added" | "removed";
  old: Word[];
  new: Word[];
}

/** Group an edit script into changes (runs of removed and added words). */
function group(ops: Op[], a: Word[], b: Word[], out: Change[]) {
  let cur: Change | null = null;
  for (const o of ops) {
    if (o.op === "=") { cur = null; continue; }
    if (!cur) { cur = { kind: "changed", old: [], new: [] }; out.push(cur); }
    if (o.op === "-") cur.old.push(a[o.a]); else cur.new.push(b[o.b]);
  }
}

const key = (w: Word) => w.text;

/**
 * The wording differences between two documents. Lines are compared first
 * (fast, even for long documents), then the words of the lines that differ.
 */
export function compareWords(a: Word[], b: Word[]): { changes: Change[]; tooDifferent: boolean } {
  const linesOf = (ws: Word[]) => {
    const lines: Word[][] = [];
    for (const w of ws) {
      const last = lines[lines.length - 1];
      if (last && last[0].line === w.line) last.push(w); else lines.push([w]);
    }
    return lines;
  };
  const la = linesOf(a), lb = linesOf(b);
  const text = (l: Word[]) => l.map(key).join(" ");
  const ta = la.map(text), tb = lb.map(text);
  const changes: Change[] = [];
  const lineOps = diff(ta, tb, undefined, 3000);
  if (!lineOps) {
    // Very different files: compare all words directly, within a limit.
    const ops = diff(a.map(key), b.map(key), undefined, 6000);
    if (!ops) return { changes: [], tooDifferent: true };
    group(ops, a, b, changes);
  } else {
    // Each run of differing lines is compared word by word.
    let oldRun: Word[] = [], newRun: Word[] = [];
    const flush = () => {
      if (!oldRun.length && !newRun.length) return;
      const ops = diff(oldRun.map(key), newRun.map(key), undefined, 2000);
      if (ops) group(ops, oldRun, newRun, changes);
      else changes.push({ kind: "changed", old: oldRun, new: newRun });
      oldRun = []; newRun = [];
    };
    for (const o of lineOps) {
      if (o.op === "=") flush();
      else if (o.op === "-") oldRun.push(...la[o.a]);
      else newRun.push(...lb[o.b]);
    }
    flush();
  }
  for (const c of changes) c.kind = !c.old.length ? "added" : !c.new.length ? "removed" : "changed";
  return { changes, tooDifferent: false };
}

const quote = (ws: Word[], max = 60) => {
  const s = ws.map((w) => w.text).join(" ");
  return `“${s.length > max ? s.slice(0, max - 1) + "…" : s}”`;
};

/** A one-line description of a change, for the list. */
export function describe(c: Change): string {
  if (c.kind === "added") return `Added ${quote(c.new)}`;
  if (c.kind === "removed") return `Removed ${quote(c.old)}`;
  return `${quote(c.old, 40)} changed to ${quote(c.new, 40)}`;
}
