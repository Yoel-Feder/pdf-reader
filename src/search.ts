import type { PDFDocumentProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { ocrLines } from "./ocr";

/**
 * Find in document (Ctrl+F). Every match is highlighted on the pages that are
 * drawn, the current one in a stronger colour, and Enter / Shift+Enter (or F3 /
 * Shift+F3) step through them across the whole document.
 *
 * Highlights use the CSS Custom Highlight API: ranges over the text layer's
 * spans, styled with ::highlight() in styles.css. The text layer itself is not
 * changed, so selecting and copying text keeps working while searching.
 */

/** One page's searchable text, plus where each character came from. */
interface PageText {
  /** Lowercased, NFKC-normalized text with whitespace runs collapsed to one space. */
  text: string;
  /** For each char of `text`: [text item index, offset in item.str], or null for an added space. */
  map: ([number, number] | null)[];
}

interface Match {
  page: number;
  start: number; // index into PageText.text
  end: number; // exclusive
}

interface SearchHost {
  viewer: HTMLElement;
  goTo(page: number): void;
}

const bar = document.getElementById("find-bar") as HTMLDivElement;
const input = document.getElementById("find-input") as HTMLInputElement;
const countEl = document.getElementById("find-count") as HTMLSpanElement;

let host: SearchHost;
let doc: PDFDocumentProxy | null = null;
let pageTexts: Promise<PageText>[] = [];
let matches: Match[] = [];
let current = -1;
let query = "";
/** Stop after this many hits so a one-letter search of a long book stays bounded. */
const MAX_MATCHES = 2000;
let searchRun = 0;
let searching = false;
let capped = false;
let debounce = 0;
/** Text-layer spans of each drawn page, by page number. */
const textDivs = new Map<number, HTMLElement[]>();

const allHighlight = new Highlight();
const currentHighlight = new Highlight();
currentHighlight.priority = 1;
CSS.highlights.set("search-match", allHighlight);
CSS.highlights.set("search-current", currentHighlight);

function normalizeChar(c: string): string {
  return c.normalize("NFKC").toLowerCase();
}

function normalizeQuery(q: string): string {
  return [...q.trim()].map(normalizeChar).join("").replace(/\s+/g, " ");
}

function buildPageText(items: Pick<TextItem, "str" | "hasEOL">[]): PageText {
  let text = "";
  const map: PageText["map"] = [];
  const push = (s: string, from: [number, number] | null) => {
    for (const ch of s) {
      if (/\s/.test(ch)) {
        if (text.endsWith(" ") || text === "") continue;
        text += " ";
        map.push(from);
      } else {
        text += ch;
        map.push(from);
      }
    }
  };
  items.forEach((item, i) => {
    let offset = 0;
    for (const ch of item.str) {
      push(normalizeChar(ch), [i, offset]);
      offset += ch.length;
    }
    if (item.hasEOL) push(" ", null);
  });
  return { text, map };
}

function getPageText(n: number): Promise<PageText> {
  if (!doc) return Promise.resolve({ text: "", map: [] });
  const d = doc;
  // Scanned pages that went through OCR: one item per recognized word.
  const ocr = ocrLines(d, n);
  if (ocr && !pageTexts[n]) pageTexts[n] = Promise.resolve(buildPageText(ocr.map((w) => ({ str: w.text, hasEOL: w.eol }))));
  pageTexts[n] ??= d
    .getPage(n)
    .then((page) => page.getTextContent({ disableNormalization: true }))
    .then((tc) => buildPageText(tc.items.filter((it): it is TextItem => "str" in it)))
    .catch(() => ({ text: "", map: [] }));
  return pageTexts[n];
}

/** Call whenever a different document becomes the visible one. */
export function setSearchDocument(next: PDFDocumentProxy | null) {
  if (next === doc) return;
  doc = next;
  pageTexts = [];
  textDivs.clear();
  clearResults();
  if (!bar.hidden && input.value) scheduleSearch(0);
}

/** Call when OCR has produced text for a page, so search includes it. */
export function onOcrText(page: number) {
  delete pageTexts[page];
  if (!bar.hidden && query) scheduleSearch(300);
}

/** Call when a page's text layer is in place, so its matches can be highlighted. */
export function onTextLayerRendered(page: number, divs: HTMLElement[]) {
  textDivs.set(page, divs);
  if (matches.length) paintHighlights();
}

/** The page scrolled away and its text nodes are gone, so highlights must drop them. */
export function forgetDrawnPage(page: number) {
  if (!textDivs.delete(page)) return;
  if (matches.length) void paintHighlights();
}

function clearResults() {
  searchRun++;
  searching = false;
  capped = false;
  matches = [];
  current = -1;
  query = "";
  paintHighlights();
  updateCount();
}

function updateCount() {
  const extra = capped ? "+" : "";
  if (!query) countEl.textContent = "";
  else if (!matches.length) countEl.textContent = searching ? "Searching…" : "No matches";
  else if (current < 0) countEl.textContent = `${matches.length}${extra} match${matches.length === 1 ? "" : "es"}${searching ? "…" : ""}`;
  else countEl.textContent = `${current + 1} of ${matches.length}${extra}${searching ? "…" : ""}`;
  input.classList.toggle("not-found", !!query && !searching && !matches.length);
}

/** Build a DOM Range over a match on a drawn page, or null if the page isn't drawn. */
function matchRange(m: Match, pt: PageText): Range | null {
  const divs = textDivs.get(m.page);
  if (!divs) return null;
  // Skip added spaces at either end (can't happen with a trimmed query, but be safe).
  let s = m.start;
  let e = m.end - 1;
  while (s <= e && !pt.map[s]) s++;
  while (e >= s && !pt.map[e]) e--;
  if (s > e) return null;
  const [si, so] = pt.map[s]!;
  const [ei, eo] = pt.map[e]!;
  const startNode = divs[si]?.firstChild;
  const endNode = divs[ei]?.firstChild;
  if (!startNode?.isConnected || !endNode?.isConnected) return null;
  const range = document.createRange();
  try {
    range.setStart(startNode, so);
    range.setEnd(endNode, Math.min(eo + 1, endNode.textContent?.length ?? 0));
  } catch {
    return null;
  }
  return range;
}

let paintRun = 0;
async function paintHighlights() {
  const run = ++paintRun;
  const all: Range[] = [];
  let cur: Range | null = null;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (!textDivs.has(m.page)) continue;
    const pt = await getPageText(m.page);
    if (run !== paintRun) return;
    const r = matchRange(m, pt);
    if (!r) continue;
    all.push(r);
    if (i === current) cur = r;
  }
  allHighlight.clear();
  currentHighlight.clear();
  for (const r of all) allHighlight.add(r);
  if (cur) currentHighlight.add(cur);
}

async function runSearch() {
  const run = ++searchRun;
  query = normalizeQuery(input.value);
  searching = false;
  capped = false;
  matches = [];
  current = -1;
  paintHighlights();
  if (!query || !doc) return updateCount();
  searching = true;
  updateCount();
  const d = doc;
  const startPage = currentPageHint();
  let jumped = false;
  for (let n = 1; n <= d.numPages; n++) {
    const pt = await getPageText(n);
    if (run !== searchRun) return;
    for (let i = pt.text.indexOf(query); i >= 0; i = pt.text.indexOf(query, i + 1)) {
      matches.push({ page: n, start: i, end: i + query.length });
      if (matches.length >= MAX_MATCHES) {
        capped = true;
        break;
      }
    }
    // Jump to the first match at or after the page being read, as soon as it's found.
    if (!jumped && n >= startPage && matches.length) {
      jumped = true;
      const first = matches.findIndex((m) => m.page >= startPage);
      await select(first >= 0 ? first : 0);
    }
    if (capped) break;
    if (n % 10 === 0) updateCount();
  }
  searching = false;
  if (!jumped && matches.length) await select(0);
  updateCount();
  paintHighlights();
}

function currentPageHint(): number {
  const input = document.getElementById("page-input") as HTMLInputElement | null;
  return Math.max(1, Number(input?.value) || 1);
}

async function select(i: number) {
  if (!matches.length) return;
  current = (i + matches.length) % matches.length;
  updateCount();
  const m = matches[current];
  const pt = await getPageText(m.page);
  let range = matchRange(m, pt);
  if (!range) {
    // Page not drawn yet: bring it into view, then wait for its text layer.
    host.goTo(m.page);
    for (let t = 0; t < 40 && !range; t++) {
      await new Promise((r) => setTimeout(r, 50));
      if (matches[current] !== m) return;
      range = matchRange(m, pt);
    }
  }
  await paintHighlights();
  if (range) scrollRangeIntoView(range);
  else host.goTo(m.page);
}

function scrollRangeIntoView(range: Range) {
  const r = range.getBoundingClientRect();
  const v = host.viewer.getBoundingClientRect();
  if (r.top < v.top + 40 || r.bottom > v.bottom - 40) {
    host.viewer.scrollTop += r.top - v.top - v.height / 3;
  }
  if (r.left < v.left || r.right > v.right) {
    host.viewer.scrollLeft += r.left - v.left - v.width / 3;
  }
}

function scheduleSearch(delay = 200) {
  clearTimeout(debounce);
  debounce = window.setTimeout(() => void runSearch(), delay);
}

function step(dir: 1 | -1) {
  if (normalizeQuery(input.value) !== query) return void runSearch();
  if (matches.length) void select(current + dir);
}

export function openFind() {
  bar.hidden = false;
  // Start from the selected text, like browsers do.
  const sel = getSelection()?.toString().trim();
  if (sel && sel.length < 200 && !sel.includes("\n")) input.value = sel;
  input.focus();
  input.select();
  if (input.value && normalizeQuery(input.value) !== query) scheduleSearch(0);
}

export function closeFind() {
  bar.hidden = true;
  clearResults();
}

export function initSearch(h: SearchHost) {
  host = h;
  input.addEventListener("input", () => scheduleSearch());
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeFind();
    }
  });
  document.getElementById("find-prev")!.addEventListener("click", () => step(-1));
  document.getElementById("find-next")!.addEventListener("click", () => step(1));
  document.getElementById("find-close")!.addEventListener("click", () => closeFind());
  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      if (doc) openFind();
    } else if (e.key === "F3") {
      e.preventDefault();
      if (bar.hidden) openFind();
      else step(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape" && !bar.hidden) {
      e.preventDefault(); // Esc closes only the find bar, not full screen as well
      closeFind();
    }
  });
}
