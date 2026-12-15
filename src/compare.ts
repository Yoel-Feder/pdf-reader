// Compare two PDFs side by side: the open file on the left, the other on the
// right. Words that were removed or changed are marked red on the left, words
// that were added or changed green on the right, and a list of every change
// lets you jump between them.

import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { compareWords, describe, wordsOfPage, type Change, type Word } from "./compare-diff";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

interface Side {
  doc: PDFDocumentProxy;
  pane: HTMLElement;
  pages: HTMLElement[];
  /** Points to CSS pixels. */
  scale: number;
  sizes: { width: number; height: number }[];
}

async function allWords(doc: PDFDocumentProxy, progress: (n: number) => void): Promise<Word[]> {
  const words: Word[] = [];
  let line = 0;
  for (let n = 1; n <= doc.numPages; n++) {
    progress(n);
    const page = await doc.getPage(n);
    const tc = await page.getTextContent();
    const r = wordsOfPage(tc.items.filter((i): i is TextItem => "str" in i), n, line);
    words.push(...r.words);
    line += r.lines + 1;
  }
  return words;
}

/** Lay out a pane with an empty box per page; pages are drawn as they scroll into view. */
async function layout(side: Omit<Side, "pages" | "scale" | "sizes">): Promise<Side> {
  const sizes: { width: number; height: number }[] = [];
  for (let n = 1; n <= side.doc.numPages; n++) {
    const vp = (await side.doc.getPage(n)).getViewport({ scale: 1 });
    sizes.push({ width: vp.width, height: vp.height });
  }
  const widest = Math.max(...sizes.map((s) => s.width), 1);
  const scale = Math.max(0.3, (side.pane.clientWidth - 32) / widest);
  side.pane.replaceChildren();
  const pages = sizes.map((s, i) => {
    const div = document.createElement("div");
    div.className = "cmp-page";
    div.style.width = `${s.width * scale}px`;
    div.style.height = `${s.height * scale}px`;
    div.dataset.page = String(i + 1);
    const label = document.createElement("span");
    label.className = "cmp-page-no";
    label.textContent = String(i + 1);
    div.append(label);
    side.pane.append(div);
    return div;
  });
  return { ...side, pages, scale, sizes };
}

function watch(side: Side, live: Set<PDFPageProxy>) {
  const drawn = new Map<HTMLElement, HTMLCanvasElement>();
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const div = e.target as HTMLElement;
      const n = Number(div.dataset.page);
      if (e.isIntersecting && !drawn.has(div)) {
        const canvas = document.createElement("canvas");
        drawn.set(div, canvas);
        div.prepend(canvas);
        void (async () => {
          const page = await side.doc.getPage(n);
          live.add(page);
          const vp = page.getViewport({ scale: side.scale * Math.min(2, window.devicePixelRatio || 1) });
          canvas.width = Math.floor(vp.width);
          canvas.height = Math.floor(vp.height);
          await page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport: vp }).promise.catch(() => {});
        })();
      } else if (!e.isIntersecting && drawn.has(div)) {
        // Free far-away pages so long documents stay light.
        const c = drawn.get(div)!;
        c.width = c.height = 0;
        c.remove();
        drawn.delete(div);
      }
    }
  }, { root: side.pane, rootMargin: "600px 0px" });
  side.pages.forEach((p) => io.observe(p));
  return () => io.disconnect();
}

/** Mark words on a side; returns the marks of each change. */
async function mark(side: Side, changes: Change[], which: "old" | "new", cls: string): Promise<Map<Change, HTMLElement[]>> {
  const out = new Map<Change, HTMLElement[]>();
  const viewports = new Map<number, ReturnType<PDFPageProxy["getViewport"]>>();
  for (const c of changes) {
    const words = c[which];
    const marks: HTMLElement[] = [];
    // One mark per run of words on the same line.
    let run: Word[] = [];
    const flush = async () => {
      if (!run.length) return;
      const n = run[0].page;
      let vp = viewports.get(n);
      if (!vp) { vp = (await side.doc.getPage(n)).getViewport({ scale: side.scale }); viewports.set(n, vp); }
      const x0 = Math.min(...run.map((w) => w.box[0])), y0 = Math.min(...run.map((w) => w.box[1]));
      const x1 = Math.max(...run.map((w) => w.box[2])), y1 = Math.max(...run.map((w) => w.box[3]));
      const [a, b] = vp.convertToViewportPoint(x0, y0), [cx, d] = vp.convertToViewportPoint(x1, y1);
      const m = document.createElement("div");
      m.className = `cmp-mark ${cls} ${c.kind}`;
      Object.assign(m.style, { left: `${Math.min(a, cx) - 1}px`, top: `${Math.min(b, d) - 1}px`, width: `${Math.abs(cx - a) + 2}px`, height: `${Math.abs(d - b) + 2}px` });
      side.pages[n - 1].append(m);
      marks.push(m);
      run = [];
    };
    for (const w of words) {
      if (run.length && (run[0].line !== w.line || run[0].page !== w.page)) await flush();
      run.push(w);
    }
    await flush();
    out.set(c, marks);
  }
  return out;
}

/** Where to scroll a pane for a change: its first mark, or near where it would be. */
function placeOf(side: Side, words: Word[], fallbackPage: number): number {
  const page = words[0]?.page ?? fallbackPage;
  const div = side.pages[Math.min(side.pages.length, Math.max(1, page)) - 1];
  if (!div) return 0;
  let y = 0;
  if (words[0]) {
    const h = side.sizes[page - 1].height;
    y = (h - words[0].box[3]) * side.scale;
  }
  return div.offsetTop + y - side.pane.clientHeight / 3;
}

let open = false;

/**
 * Show the comparison. `left` is the open file, `right` the one picked to
 * compare with. Resolves when the view is closed.
 */
export async function showCompare(left: { name: string; doc: PDFDocumentProxy }, right: { name: string; doc: PDFDocumentProxy }, status: (s: string) => void): Promise<void> {
  if (open) return;
  open = true;
  const view = $<HTMLDialogElement>("compare-view");
  const list = $<HTMLOListElement>("compare-list");
  const summary = $("compare-summary");
  $("compare-left-name").textContent = left.name;
  $("compare-right-name").textContent = right.name;
  list.replaceChildren();
  summary.textContent = "Comparing…";
  view.showModal();

  const live = new Set<PDFPageProxy>();
  const cleanups: (() => void)[] = [];
  try {
    const [L, R] = await Promise.all([
      layout({ doc: left.doc, pane: $("compare-left") }),
      layout({ doc: right.doc, pane: $("compare-right") }),
    ]);
    cleanups.push(watch(L, live), watch(R, live));

    const total = left.doc.numPages + right.doc.numPages;
    const a = await allWords(left.doc, (n) => (summary.textContent = `Reading the text… ${Math.round((n / total) * 100)}%`));
    const b = await allWords(right.doc, (n) => (summary.textContent = `Reading the text… ${Math.round(((left.doc.numPages + n) / total) * 100)}%`));
    if (!view.open) return;
    if (!a.length && !b.length) {
      summary.textContent = "Neither file has text to compare (they may be scans). Use Recognize text on each first.";
      return;
    }
    summary.textContent = "Finding differences…";
    await new Promise((r) => setTimeout(r));
    const { changes, tooDifferent } = compareWords(a, b);
    if (tooDifferent) {
      summary.textContent = "These files are too different to compare word by word.";
      return;
    }
    const oldMarks = await mark(L, changes, "old", "cmp-old");
    const newMarks = await mark(R, changes, "new", "cmp-new");
    const counts = { changed: 0, added: 0, removed: 0 };
    for (const c of changes) counts[c.kind]++;
    summary.textContent = changes.length
      ? `${changes.length} difference${changes.length === 1 ? "" : "s"}: ${counts.changed} changed, ${counts.added} added, ${counts.removed} removed`
      : "No differences in the text.";

    let current = -1;
    const items = changes.map((c, i) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.className = `cmp-item ${c.kind}`;
      const where = document.createElement("span");
      where.className = "cmp-where";
      const pa = c.old[0]?.page, pb = c.new[0]?.page;
      where.textContent = pa && pb && pa !== pb ? `Page ${pa} → ${pb}` : `Page ${pa ?? pb}`;
      const what = document.createElement("span");
      what.textContent = describe(c);
      btn.append(where, what);
      btn.addEventListener("click", () => go(i));
      li.append(btn);
      return li;
    });
    list.replaceChildren(...items);

    // Nearest page on the other side, for changes that exist on one side only.
    const nearPage = (i: number, which: "old" | "new") => {
      for (let d = 0; d < changes.length; d++) {
        for (const j of [i - d, i + d]) {
          const w = changes[j]?.[which]?.[0];
          if (w) return w.page;
        }
      }
      return 1;
    };
    function go(i: number) {
      if (i < 0 || i >= changes.length) return;
      for (const m of [...(oldMarks.get(changes[current]) ?? []), ...(newMarks.get(changes[current]) ?? [])]) m.classList.remove("current");
      items[current]?.firstElementChild?.classList.remove("current");
      current = i;
      const c = changes[i];
      for (const m of [...(oldMarks.get(c) ?? []), ...(newMarks.get(c) ?? [])]) m.classList.add("current");
      const btn = items[i].firstElementChild as HTMLElement;
      btn.classList.add("current");
      btn.scrollIntoView({ block: "nearest" });
      syncing = true;
      L.pane.scrollTo({ top: placeOf(L, c.old, nearPage(i, "old")), behavior: "smooth" });
      R.pane.scrollTo({ top: placeOf(R, c.new, nearPage(i, "new")), behavior: "smooth" });
      setTimeout(() => (syncing = false), 600);
      $("compare-pos").textContent = `${i + 1} of ${changes.length}`;
    }
    const next = () => go(Math.min(changes.length - 1, current + 1));
    const prev = () => go(Math.max(0, current - 1));
    const nextBtn = $("compare-next"), prevBtn = $("compare-prev");
    nextBtn.addEventListener("click", next);
    prevBtn.addEventListener("click", prev);
    const keys = (e: KeyboardEvent) => {
      if (e.key === "F8" || (e.key === "ArrowDown" && e.altKey)) { e.preventDefault(); e.shiftKey ? prev() : next(); }
      if (e.key === "ArrowUp" && e.altKey) { e.preventDefault(); prev(); }
    };
    view.addEventListener("keydown", keys);
    cleanups.push(() => { nextBtn.removeEventListener("click", next); prevBtn.removeEventListener("click", prev); view.removeEventListener("keydown", keys); });
    $("compare-pos").textContent = changes.length ? `– of ${changes.length}` : "";

    // Scrolling one side scrolls the other to the same place on the same page.
    let syncing = false;
    const follow = (from: Side, to: Side) => () => {
      if (syncing || !$<HTMLInputElement>("compare-sync").checked) return;
      const top = from.pane.scrollTop + from.pane.clientHeight / 3;
      const i = Math.max(0, from.pages.findIndex((p) => p.offsetTop + p.offsetHeight > top));
      const p = from.pages[i];
      const frac = (top - p.offsetTop) / p.offsetHeight;
      const q = to.pages[Math.min(i, to.pages.length - 1)];
      syncing = true;
      to.pane.scrollTop = q.offsetTop + frac * q.offsetHeight - to.pane.clientHeight / 3;
      requestAnimationFrame(() => (syncing = false));
    };
    const fl = follow(L, R), fr = follow(R, L);
    L.pane.addEventListener("scroll", fl);
    R.pane.addEventListener("scroll", fr);
    cleanups.push(() => { L.pane.removeEventListener("scroll", fl); R.pane.removeEventListener("scroll", fr); });
    if (changes.length) go(0);
  } catch (err) {
    console.error(err);
    summary.textContent = `Couldn't compare: ${err}`;
    status(`Compare failed: ${err}`);
  } finally {
    if (view.open) await new Promise<void>((resolve) => view.addEventListener("close", () => resolve(), { once: true }));
    cleanups.forEach((f) => f());
    live.clear();
    $("compare-left").replaceChildren();
    $("compare-right").replaceChildren();
    list.replaceChildren();
    open = false;
  }
}
