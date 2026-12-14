import type { PageViewport } from "pdfjs-dist";

/**
 * Annotations drawn on top of the pages: highlight, underline, sticky notes
 * and freehand drawing. They live in memory (one Edits per tab) as long as the
 * document is open, so they can be changed or deleted, and are written into
 * the PDF as standard annotations only when it is saved (see save-pdf.ts).
 *
 * All positions are kept in PDF user space (points, origin bottom-left, page
 * rotation not applied), so they do not depend on the zoom.
 */

export type Pt = [number, number];
export type Rgb = [number, number, number];
export type Tool = "select" | "highlight" | "underline" | "note" | "ink";

export interface Annot {
  id: number;
  page: number; // 1-based
  kind: "highlight" | "underline" | "note" | "ink";
  color: Rgb;
  /** highlight/underline: one quad per line, corners as seen on screen: upper-left, upper-right, lower-left, lower-right. */
  quads?: Pt[][];
  /** note: the icon's top-left corner as seen on screen. */
  at?: Pt;
  /** ink: one list of points per stroke. */
  strokes?: Pt[][];
  /** ink: line width in points. */
  width?: number;
  /** The note text, or a comment on a highlight / drawing. */
  text?: string;
}

/** The unsaved annotations of one document, with undo and redo. */
export class Edits {
  annots: Annot[] = [];
  private nextId = 1;
  private past: string[] = [];
  private future: string[] = [];

  /** Call before every change, so it can be undone. */
  checkpoint() {
    this.past.push(JSON.stringify(this.annots));
    if (this.past.length > 200) this.past.shift();
    this.future = [];
  }
  add(a: Omit<Annot, "id">): Annot {
    this.checkpoint();
    const annot = { ...a, id: this.nextId++ };
    this.annots.push(annot);
    return annot;
  }
  remove(id: number) {
    this.checkpoint();
    this.annots = this.annots.filter((a) => a.id !== id);
  }
  undo(): boolean {
    const prev = this.past.pop();
    if (prev === undefined) return false;
    this.future.push(JSON.stringify(this.annots));
    this.annots = JSON.parse(prev);
    return true;
  }
  redo(): boolean {
    const next = this.future.pop();
    if (next === undefined) return false;
    this.past.push(JSON.stringify(this.annots));
    this.annots = JSON.parse(next);
    return true;
  }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
}

interface Host {
  pagesEl: HTMLElement;
  setStatus(text: string): void;
  /** Called after every change to the annotations. */
  changed(): void;
}

export const PALETTE: { name: string; rgb: Rgb }[] = [
  { name: "Yellow", rgb: [1, 0.85, 0.2] },
  { name: "Green", rgb: [0.42, 0.85, 0.38] },
  { name: "Blue", rgb: [0.38, 0.68, 1] },
  { name: "Pink", rgb: [1, 0.5, 0.75] },
  { name: "Red", rgb: [0.9, 0.18, 0.15] },
  { name: "Black", rgb: [0.1, 0.1, 0.12] },
];
const DEFAULT_COLOR: Record<Exclude<Tool, "select">, number> = { highlight: 0, underline: 4, note: 0, ink: 4 };
const NOTE_SIZE = 20; // points
const INK_WIDTH = 2; // points

const HINTS: Record<Tool, string> = {
  select: "Click a highlight, note or drawing to change or delete it.",
  highlight: "Select text to highlight it.",
  underline: "Select text to underline it.",
  note: "Click on the page to add a sticky note.",
  ink: "Draw on the page with the mouse or a pen.",
};

const SVG = "http://www.w3.org/2000/svg";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let host: Host;
let edits: Edits | null = null;
let tool: Tool = "select";
let editing = false;
const colorIndex = { ...DEFAULT_COLOR };
const viewports = new Map<number, PageViewport>();
let selectedId: number | null = null;
let pop: HTMLDivElement | null = null;
/** The pointer press that closed a popover; it should do nothing else. */
let closingPress: PointerEvent | null = null;

const editBtn = $<HTMLButtonElement>("edit-btn");
const editBar = $<HTMLElement>("edit-bar");
const hintEl = $<HTMLElement>("edit-hint");
const swatchesEl = $<HTMLElement>("swatches");
const undoBtn = $<HTMLButtonElement>("undo-btn");
const redoBtn = $<HTMLButtonElement>("redo-btn");
const toolButtons = [...editBar.querySelectorAll<HTMLButtonElement>("[data-tool]")];

export function initAnnotate(h: Host) {
  host = h;
  editBtn.addEventListener("click", () => setEditing(!editing));
  $("edit-close").addEventListener("click", () => setEditing(false));
  for (const b of toolButtons) b.addEventListener("click", () => setTool(b.dataset.tool as Tool));
  undoBtn.addEventListener("click", () => undo());
  redoBtn.addEventListener("click", () => redo());
  for (const [i, c] of PALETTE.entries()) {
    const b = document.createElement("button");
    b.className = "swatch";
    b.title = c.name;
    b.setAttribute("aria-label", c.name);
    b.style.setProperty("--c", css(c.rgb));
    b.addEventListener("click", () => {
      if (tool !== "select") colorIndex[tool] = i;
      updateBar();
    });
    swatchesEl.append(b);
  }
  // Text selection ends: turn it into a highlight or underline.
  h.pagesEl.addEventListener("mouseup", () => {
    if (editing && (tool === "highlight" || tool === "underline")) setTimeout(markSelection, 0);
  });
  h.pagesEl.addEventListener("pointerdown", onPagePointerDown);
  document.addEventListener("pointerdown", (e) => {
    if (pop && !pop.contains(e.target as Node) && !(e.target as Element).closest?.("[data-annot]")) {
      closePopover();
      closingPress = e;
    }
  }, true); // before the page handler, which may open a new popover
  window.addEventListener("keydown", onKey);
  updateBar();
}

/** Show the annotations of another document (or none). */
export function setAnnotDocument(next: Edits | null) {
  closePopover();
  edits = next;
  viewports.clear();
  editBtn.disabled = !next;
  if (!next) setEditing(false);
  updateBar();
}

export function isEditing() { return editing; }

function setEditing(on: boolean) {
  editing = on && !!edits;
  editBar.hidden = !editing;
  editBtn.setAttribute("aria-pressed", String(editing));
  document.body.classList.toggle("editing", editing);
  if (!editing) closePopover();
  setTool(editing ? (tool === "select" ? "highlight" : tool) : "select");
  window.dispatchEvent(new Event("resize")); // the page area changed height
}

function setTool(t: Tool) {
  tool = t;
  closePopover();
  for (const b of toolButtons) b.setAttribute("aria-pressed", String(b.dataset.tool === t));
  host.pagesEl.dataset.tool = editing ? t : "";
  updateBar();
}

function updateBar() {
  hintEl.textContent = HINTS[tool];
  const current = tool === "select" ? -1 : colorIndex[tool];
  swatchesEl.hidden = tool === "select";
  [...swatchesEl.children].forEach((b, i) => b.setAttribute("aria-pressed", String(i === current)));
  undoBtn.disabled = !edits?.canUndo;
  redoBtn.disabled = !edits?.canRedo;
}

function currentColor(): Rgb {
  return PALETTE[tool === "select" ? 0 : colorIndex[tool]].rgb;
}

function changed(pages: Iterable<number>) {
  for (const n of new Set(pages)) drawPage(n);
  updateBar();
  host.changed();
}

function undo() {
  if (!edits) return;
  const before = pagesOf(edits.annots);
  if (!edits.undo()) return;
  closePopover();
  changed([...before, ...pagesOf(edits.annots)]);
}

function redo() {
  if (!edits) return;
  const before = pagesOf(edits.annots);
  if (!edits.redo()) return;
  closePopover();
  changed([...before, ...pagesOf(edits.annots)]);
}

const pagesOf = (list: Annot[]) => list.map((a) => a.page);

// --- drawing the layer -----------------------------------------------------

/** Called by the viewer each time a page has been (re)drawn at some zoom. */
export function renderAnnotLayer(n: number, div: HTMLElement, viewport: PageViewport) {
  viewports.set(n, viewport);
  if (pop?.parentElement === div) closePopover();
  drawPage(n, div);
}

function pageDiv(n: number) {
  return host.pagesEl.querySelector<HTMLElement>(`.page[data-page="${n}"]`);
}

function drawPage(n: number, div = pageDiv(n)) {
  const vp = viewports.get(n);
  if (!div || !vp || !div.querySelector("canvas")) return;
  // Highlights get their own layer, blended onto the page like a marker pen
  // (multiply), so the text under them stays readable.
  const layer = (cls: string) => {
    let svg = div.querySelector<SVGSVGElement>(`:scope > svg.${cls}`);
    if (!svg) {
      svg = document.createElementNS(SVG, "svg");
      svg.classList.add("annot-layer", cls);
      div.append(svg);
    }
    svg.setAttribute("viewBox", `0 0 ${vp.width} ${vp.height}`);
    svg.replaceChildren();
    return svg;
  };
  const marks = layer("marks");
  const svg = layer("shapes");
  for (const a of edits?.annots ?? []) {
    if (a.page !== n) continue;
    const g = document.createElementNS(SVG, "g");
    g.dataset.annot = String(a.id);
    g.classList.add("annot", a.kind);
    if (a.id === selectedId) g.classList.add("selected");
    drawAnnot(g, a, vp);
    (a.kind === "highlight" ? marks : svg).append(g);
  }
}

const toView = (vp: PageViewport, p: Pt) => vp.convertToViewportPoint(p[0], p[1]) as Pt;

function el<K extends keyof SVGElementTagNameMap>(name: K, attrs: Record<string, string | number>) {
  const e = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

function drawAnnot(g: SVGGElement, a: Annot, vp: PageViewport) {
  const color = css(a.color);
  if (a.kind === "highlight" || a.kind === "underline") {
    for (const q of a.quads ?? []) {
      const [ul, ur, ll, lr] = q.map((p) => toView(vp, p));
      // Clickable area: the whole line, also for underlines.
      g.append(el("polygon", { points: pts([ul, ur, lr, ll]), class: a.kind === "highlight" ? "hl" : "hit", fill: a.kind === "highlight" ? color : "transparent" }));
      if (a.kind === "underline") {
        const t = underlineOffset(ul, ll);
        g.append(el("line", { x1: lerp(ll[0], ul[0], t), y1: lerp(ll[1], ul[1], t), x2: lerp(lr[0], ur[0], t), y2: lerp(lr[1], ur[1], t), stroke: color, "stroke-width": Math.max(1, dist(ul, ll) * 0.08) }));
      }
    }
  } else if (a.kind === "ink") {
    for (const s of a.strokes ?? []) {
      g.append(el("polyline", { points: pts(s.map((p) => toView(vp, p))), stroke: color, "stroke-width": (a.width ?? INK_WIDTH) * vp.scale, fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round" }));
    }
  } else if (a.kind === "note" && a.at) {
    const [x, y] = toView(vp, a.at);
    const s = NOTE_SIZE * vp.scale;
    const icon = el("g", { transform: `translate(${x} ${y}) scale(${s / 20})` });
    icon.append(
      el("path", { d: "M2 1h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H8l-4 4v-4H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z", fill: color, stroke: "rgba(0,0,0,.55)", "stroke-width": 1 }),
      el("path", { d: "M5 5.5h10M5 8.5h10M5 11.5h6", stroke: "rgba(0,0,0,.55)", "stroke-width": 1.2, "stroke-linecap": "round" }),
    );
    g.append(icon);
    if (a.text) {
      const tip = el("title", {});
      tip.textContent = a.text;
      g.append(tip);
    }
  }
}

/** How far up from the bottom of a line the underline sits (0..1). */
const underlineOffset = (_ul: Pt, _ll: Pt) => 0.06;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const pts = (list: Pt[]) => list.map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(" ");
export const css = (c: Rgb) => `rgb(${c.map((v) => Math.round(v * 255)).join(" ")})`;

// --- creating annotations ----------------------------------------------------

interface Box { left: number; top: number; right: number; bottom: number }

/** Turn the current text selection into a highlight or underline per page. */
function markSelection() {
  if (!edits || (tool !== "highlight" && tool !== "underline")) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const byPage = new Map<number, Box[]>();
  for (let i = 0; i < sel.rangeCount; i++) {
    for (const r of sel.getRangeAt(i).getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
      const div = document.elementsFromPoint(cx, cy).find((e) => e.classList.contains("page")) as HTMLElement | undefined
        ?? [...host.pagesEl.children].find((d) => inside(d.getBoundingClientRect(), cx, cy)) as HTMLElement | undefined;
      if (!div) continue;
      const n = Number(div.dataset.page);
      const d = div.getBoundingClientRect();
      if (r.height > d.height / 3) continue; // a whole text block, not a line
      const list = byPage.get(n) ?? [];
      list.push({ left: r.left - d.left, top: r.top - d.top, right: r.right - d.left, bottom: r.bottom - d.top });
      byPage.set(n, list);
    }
  }
  if (!byPage.size) return;
  const color = currentColor();
  for (const [n, boxes] of byPage) {
    const vp = viewports.get(n);
    if (!vp) continue;
    const quads = mergeLines(boxes).map((b) => [
      [b.left, b.top], [b.right, b.top], [b.left, b.bottom], [b.right, b.bottom],
    ].map(([x, y]) => vp.convertToPdfPoint(x, y) as Pt));
    edits.add({ page: n, kind: tool, color, quads });
  }
  sel.removeAllRanges();
  changed(byPage.keys());
}

const inside = (r: DOMRect, x: number, y: number) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

/** Join the pieces of each line (one per text span) into one box per line. */
export function mergeLines(boxes: Box[]): Box[] {
  const sorted = [...boxes].sort((a, b) => a.top - b.top || a.left - b.left);
  const out: Box[] = [];
  for (const b of sorted) {
    const h = b.bottom - b.top;
    const line = out.find((o) => {
      const overlap = Math.min(o.bottom, b.bottom) - Math.max(o.top, b.top);
      const gap = Math.max(o.left, b.left) - Math.min(o.right, b.right);
      return overlap > 0.5 * Math.min(h, o.bottom - o.top) && gap < 1.5 * h;
    });
    if (line) {
      line.left = Math.min(line.left, b.left);
      line.right = Math.max(line.right, b.right);
      line.top = Math.min(line.top, b.top);
      line.bottom = Math.max(line.bottom, b.bottom);
    } else out.push({ ...b });
  }
  return out;
}

function onPagePointerDown(e: PointerEvent) {
  if (!editing || !edits || e.button !== 0 || e === closingPress) return;
  const target = e.target as Element;
  const hit = target.closest?.<SVGGElement>("[data-annot]");
  if (hit && tool !== "ink") {
    e.preventDefault();
    select(Number(hit.dataset.annot));
    return;
  }
  const div = target.closest?.<HTMLElement>(".page");
  if (!div || (tool !== "note" && tool !== "ink")) return;
  const n = Number(div.dataset.page);
  const vp = viewports.get(n);
  if (!vp) return;
  e.preventDefault();
  const local = (ev: PointerEvent): Pt => {
    const r = div.getBoundingClientRect();
    return [ev.clientX - r.left, ev.clientY - r.top];
  };
  if (tool === "note") {
    const [x, y] = local(e);
    const a = edits.add({ page: n, kind: "note", color: currentColor(), at: vp.convertToPdfPoint(x, y) as Pt, text: "" });
    changed([n]);
    select(a.id, true);
    return;
  }
  // Freehand drawing: follow the pointer until it is released.
  const svg = div.querySelector<SVGSVGElement>("svg.shapes");
  if (!svg) return;
  const points: Pt[] = [local(e)];
  const line = el("polyline", { points: pts(points), stroke: css(currentColor()), "stroke-width": INK_WIDTH * vp.scale, fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round" });
  svg.append(line);
  svg.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => {
    for (const c of ev.getCoalescedEvents?.() ?? [ev]) {
      const p = local(c);
      if (dist(p, points[points.length - 1]) >= 1.5) points.push(p);
    }
    line.setAttribute("points", pts(points));
  };
  const up = () => {
    svg.removeEventListener("pointermove", move);
    svg.removeEventListener("pointerup", up);
    svg.removeEventListener("pointercancel", up);
    line.remove();
    if (points.length < 2) points.push([points[0][0] + 0.5, points[0][1] + 0.5]); // a dot
    edits?.add({ page: n, kind: "ink", color: currentColor(), width: INK_WIDTH, strokes: [points.map(([x, y]) => vp.convertToPdfPoint(x, y) as Pt)] });
    changed([n]);
  };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerup", up);
  svg.addEventListener("pointercancel", up);
}

// --- selecting, changing and deleting ---------------------------------------

function select(id: number, focusText = false) {
  const a = edits?.annots.find((x) => x.id === id);
  if (!a) return;
  closePopover();
  selectedId = id;
  drawPage(a.page);
  openPopover(a, focusText);
}

function openPopover(a: Annot, focusText: boolean) {
  const div = pageDiv(a.page);
  const g = div?.querySelector<SVGGElement>(`[data-annot="${a.id}"]`);
  if (!div || !g) return;
  const box = g.getBoundingClientRect();
  const d = div.getBoundingClientRect();
  pop = document.createElement("div");
  pop.className = "annot-pop";
  pop.style.left = `${Math.max(0, Math.min(box.left - d.left, d.width - 260))}px`;
  pop.style.top = `${box.bottom - d.top + 6}px`;

  const text = document.createElement("textarea");
  text.placeholder = a.kind === "note" ? "Write a note…" : "Add a comment (optional)";
  text.value = a.text ?? "";
  text.rows = a.kind === "note" ? 4 : 2;
  text.addEventListener("change", () => {
    const cur = edits?.annots.find((x) => x.id === a.id);
    if (!cur || (cur.text ?? "") === text.value) return;
    edits!.checkpoint();
    cur.text = text.value;
    changed([a.page]);
  });

  const row = document.createElement("div");
  row.className = "annot-pop-row";
  for (const c of PALETTE) {
    const b = document.createElement("button");
    b.className = "swatch";
    b.title = c.name;
    b.style.setProperty("--c", css(c.rgb));
    b.setAttribute("aria-pressed", String(c.rgb.every((v, i) => v === a.color[i])));
    b.addEventListener("click", () => {
      const cur = edits?.annots.find((x) => x.id === a.id);
      if (!cur) return;
      edits!.checkpoint();
      cur.color = c.rgb;
      for (const s of row.querySelectorAll(".swatch")) s.setAttribute("aria-pressed", String(s === b));
      changed([a.page]);
    });
    row.append(b);
  }
  const del = document.createElement("button");
  del.className = "annot-delete";
  del.textContent = "Delete";
  del.title = "Delete (Del)";
  del.addEventListener("click", () => deleteSelected());
  row.append(del);
  pop.append(text, row);
  pop.addEventListener("keydown", (e) => {
    e.stopPropagation(); // typing in the note must not trigger shortcuts
    if (e.key === "Escape") closePopover();
  });
  div.append(pop);
  if (focusText) text.focus();
}

function closePopover() {
  if (pop) {
    // Keep text typed in the note even if the box is closed without leaving it.
    pop.querySelector("textarea")?.dispatchEvent(new Event("change"));
    pop.remove();
    pop = null;
  }
  if (selectedId !== null) {
    const page = edits?.annots.find((a) => a.id === selectedId)?.page;
    selectedId = null;
    if (page) drawPage(page);
  }
}

function deleteSelected() {
  const a = edits?.annots.find((x) => x.id === selectedId);
  if (!a || !edits) return;
  pop?.remove();
  pop = null;
  selectedId = null;
  edits.remove(a.id);
  changed([a.page]);
}

function onKey(e: KeyboardEvent) {
  if (!edits) return;
  const typing = (e.target as Element).closest?.("input, textarea, [contenteditable]");
  if (typing) return;
  const key = e.key.toLowerCase();
  if (e.ctrlKey && key === "z" && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (e.ctrlKey && (key === "y" || (key === "z" && e.shiftKey))) { e.preventDefault(); redo(); return; }
  if ((e.key === "Delete" || e.key === "Backspace") && selectedId !== null) { e.preventDefault(); deleteSelected(); return; }
  if (e.key === "Escape" && pop) { closePopover(); return; }
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  if (key === "e") { setEditing(!editing); return; }
  if (!editing) return;
  const t = ({ v: "select", h: "highlight", u: "underline", n: "note", d: "ink" } as const)[key];
  if (t) setTool(t);
}
