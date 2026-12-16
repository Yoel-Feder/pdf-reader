import type { PageViewport, PDFPageProxy } from "pdfjs-dist";
import { mergeLines, type Box } from "./merge-lines";
import { askSignature, renderText, type InkImage } from "./sign";
import { availableFonts, coverBox, findRun, FONT_FILES, installedFonts, lineBelow, ownFamily, matchFont, pageText, removeBox, runFont, sampleColors } from "./text-edit";
import { boxHeight, boxWidth, cssFamily, lineAlign, startsRtl, wrapLines, LINE_HEIGHT, FIRST_BASELINE, PAD, TEXTBOX_FONTS, type TextBox, type TextBoxStyle, type Align } from "./textbox";

export { mergeLines };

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
export type Tool = "select" | "highlight" | "underline" | "note" | "ink" | "text" | "sign" | "edittext" | "redact";

export interface Annot {
  id: number;
  page: number; // 1-based
  kind: "highlight" | "underline" | "note" | "ink" | "image" | "textedit" | "redact" | "textbox";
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
  /** image: corners as seen on screen (upper-left, upper-right, lower-left), so it can be placed on rotated pages too. */
  box?: Pt[];
  /** image: PNG data URL. */
  src?: string;
  /** image made from typed text: the text and its size in points, to edit it again. */
  typed?: { text: string; size: number };
  /** image: a signature (flattened into the page when saved). */
  signature?: boolean;
  /** redact: the area to black out (x0, y0, x1, y1), and the word it was found by, if any. */
  area?: [number, number, number, number];
  term?: string;
  /** textedit: a line of the PDF's own text, changed. */
  edit?: TextEdit;
  /** textbox: new text anywhere on the page (color is the text colour). */
  tb?: TextBox;
}

/** A changed line of the PDF's text (all in PDF user space). */
export interface TextEdit {
  text: string;
  original: string;
  /** Where the line starts and ends, and its baseline. */
  x: number;
  right: number;
  baseline: number;
  size: number;
  font: { family: string; bold: boolean; italic: boolean };
  rtl: boolean;
  /** Letters whose middle is in here are taken out of the page: x0, y0, x1, y1. */
  remove: [number, number, number, number];
  /** Painted with the background colour while editing, or where letters can't be taken out. */
  cover: [number, number, number, number];
  bg: Rgb;
}

/** A state to go back to: the annotations, and the file itself if pages were changed. */
interface Snapshot {
  annots: string;
  bytes?: Uint8Array;
}

const MAX_UNDO = 200;
/** Whole-file copies are what make undo expensive on a large PDF. */
const MAX_FILE_UNDO = 5;

/** The unsaved annotations of one document, with undo and redo. */
export class Edits {
  annots: Annot[] = [];
  private nextId = 1;
  private past: Snapshot[] = [];
  private future: Snapshot[] = [];
  /** Image bytes, once each. Snapshots store a short key instead of the PNG. */
  private images = new Map<string, string>();
  private imageKeys = new Map<string, string>();
  private nextImage = 0;

  private imageKey(src: string): string {
    let key = this.imageKeys.get(src);
    if (!key) {
      key = String(++this.nextImage);
      this.imageKeys.set(src, key);
      this.images.set(key, src);
    }
    return key;
  }

  /** Snapshot without copying signature and typed-text PNGs into every step. */
  private pack(list: Annot[]): string {
    return JSON.stringify(list.map((a) => {
      if (!a.src) return a;
      const { src, ...rest } = a;
      return { ...rest, srcKey: this.imageKey(src) };
    }));
  }

  private unpack(json: string): Annot[] {
    const list = JSON.parse(json) as (Annot & { srcKey?: string })[];
    for (const a of list) {
      if (!a.srcKey) continue;
      const src = this.images.get(a.srcKey);
      delete a.srcKey;
      if (src) a.src = src;
    }
    return list;
  }

  /**
   * Call before every change, so it can be undone. Page changes (rotate,
   * delete, ...) also pass the file as it was before, to undo them.
   */
  checkpoint(bytes?: Uint8Array) {
    this.past.push({ annots: this.pack(this.annots), bytes });
    while (this.past.length > MAX_UNDO || this.past.filter((s) => s.bytes).length > MAX_FILE_UNDO) {
      const i = this.past.findIndex((s) => s.bytes);
      this.past.splice(this.past.length > MAX_UNDO || i < 0 ? 0 : i, 1);
    }
    this.future = [];
  }
  /** After pages were moved or deleted: renumber (or drop) the annotations on them. */
  remapPages(map: (page: number) => number | null) {
    this.annots = this.annots.flatMap((a) => {
      const page = map(a.page);
      return page === null ? [] : [{ ...a, page }];
    });
  }
  add(a: Omit<Annot, "id">): Annot {
    this.checkpoint();
    const annot = { ...a, id: this.nextId++ };
    this.annots.push(annot);
    return annot;
  }
  /** Add several at once, undone in one step. */
  addAll(list: Omit<Annot, "id">[]): Annot[] {
    this.checkpoint();
    return list.map((a) => {
      const annot = { ...a, id: this.nextId++ };
      this.annots.push(annot);
      return annot;
    });
  }
  remove(id: number) {
    this.checkpoint();
    this.annots = this.annots.filter((a) => a.id !== id);
  }
  /** Go back one step. Returns the step, whose bytes (if any) the document must be reloaded from. */
  undo(currentBytes: Uint8Array): Snapshot | null {
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push({ annots: this.pack(this.annots), bytes: prev.bytes && currentBytes });
    this.annots = this.unpack(prev.annots);
    return prev;
  }
  redo(currentBytes: Uint8Array): Snapshot | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push({ annots: this.pack(this.annots), bytes: next.bytes && currentBytes });
    this.annots = this.unpack(next.annots);
    return next;
  }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
}

interface Host {
  pagesEl: HTMLElement;
  setStatus(text: string): void;
  /** Called after every change to the annotations. */
  changed(): void;
  /** The open file's current bytes, and a way to go back to earlier ones (undoing page changes). */
  docBytes(): Uint8Array;
  restoreDocument(bytes: Uint8Array): Promise<void>;
  /** The open document's page n, for reading its text. */
  getPage(n: number): Promise<PDFPageProxy> | null;
  pageCount(): number;
  /** Black out the marked areas for good, in a new copy. */
  applyRedactions(): void;
}

export const PALETTE: { name: string; rgb: Rgb }[] = [
  { name: "Yellow", rgb: [1, 0.85, 0.2] },
  { name: "Green", rgb: [0.42, 0.85, 0.38] },
  { name: "Blue", rgb: [0.38, 0.68, 1] },
  { name: "Pink", rgb: [1, 0.5, 0.75] },
  { name: "Red", rgb: [0.9, 0.18, 0.15] },
  { name: "Black", rgb: [0.1, 0.1, 0.12] },
];
const DEFAULT_COLOR: Record<Exclude<Tool, "select">, number> = { highlight: 0, underline: 4, note: 0, ink: 4, text: 5, sign: 5, edittext: 5, redact: 5 };
const TEXT_FONT = `"Segoe UI", Arial, sans-serif`;
const TEXT_SIZE = 11; // points
const TEXT_RES = 4; // pixels per point in the saved image of typed text
const SIGN_WIDTH = 150; // points, the size a new signature is placed at
const NOTE_SIZE = 20; // points
const INK_WIDTH = 2; // points

const HINTS: Record<Tool, string> = {
  select: "Click a highlight, note or drawing to change or delete it.",
  highlight: "Select text to highlight it.",
  underline: "Select text to underline it.",
  note: "Click on the page to add a sticky note.",
  ink: "Draw on the page with the mouse or a pen.",
  text: "Click to type (just under a line, it continues that text in its font), or drag to set a width. Alt+click: plain box.",
  sign: "Click on the page where the signature goes.",
  redact: "Drag over anything to hide it for good, or mark every match of a word. Then Apply.",
  edittext: "Click a line of the PDF's text to change it. Enter to finish, Esc to cancel.",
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
/** Closes the open editor (line edit, text box, typed text), keeping what was typed. */
let closeEditor: (() => void) | null = null;
export function commitOpenEditor() {
  const close = closeEditor;
  closeEditor = null;
  close?.();
}
/** The signature waiting to be placed with the Sign tool. */
let pendingSignature: InkImage | null = null;

const editBtn = $<HTMLButtonElement>("edit-btn");
const editBar = $<HTMLElement>("edit-bar");
const hintEl = $<HTMLElement>("edit-hint");
const swatchesEl = $<HTMLElement>("swatches");
const undoBtn = $<HTMLButtonElement>("undo-btn");
const redoBtn = $<HTMLButtonElement>("redo-btn");
const redactTools = $<HTMLElement>("redact-tools");
const redactTerm = $<HTMLInputElement>("redact-term");
const toolButtons = [...editBar.querySelectorAll<HTMLButtonElement>("[data-tool]")];

export function initAnnotate(h: Host) {
  host = h;
  editBtn.addEventListener("click", () => setEditing(!editing));
  $("edit-close").addEventListener("click", () => setEditing(false));
  for (const b of toolButtons) b.addEventListener("click", () => void setTool(b.dataset.tool as Tool));
  undoBtn.addEventListener("click", () => undo());
  $("redact-mark-all").addEventListener("click", () => void markAll());
  redactTerm.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") void markAll(); });
  $("redact-apply").addEventListener("click", () => host.applyRedactions());
  redoBtn.addEventListener("click", () => redo());
  for (const [i, c] of PALETTE.entries()) {
    const b = document.createElement("button");
    b.className = "swatch";
    b.title = c.name;
    b.setAttribute("aria-label", c.name);
    b.style.setProperty("--c", css(c.rgb));
    b.addEventListener("click", () => {
      if (tool !== "select" && tool !== "sign") colorIndex[tool] = i;
      updateBar();
    });
    swatchesEl.append(b);
  }
  // Text selection ends: turn it into a highlight or underline.
  h.pagesEl.addEventListener("mouseup", () => {
    if (editing && (tool === "highlight" || tool === "underline")) setTimeout(markSelection, 0);
  });
  h.pagesEl.addEventListener("pointerdown", onPagePointerDown);
  h.pagesEl.addEventListener("dblclick", (e) => {
    const id = (e.target as Element).closest?.<SVGGElement>("[data-annot]")?.dataset.annot;
    const a = editing ? edits?.annots.find((x) => String(x.id) === id) : undefined;
    if (a?.typed) editTypedText(a);
    else if (a?.kind === "textedit") void editLine(a.page, null, a);
  });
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
  commitOpenEditor();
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
  if (!editing) { commitOpenEditor(); closePopover(); }
  void setTool(editing ? (tool === "select" || tool === "sign" ? "highlight" : tool) : "select");
  window.dispatchEvent(new Event("resize")); // the page area changed height
}

async function setTool(t: Tool) {
  if (t === "sign" && editing) {
    const sig = await askSignature();
    if (!sig) return;
    pendingSignature = sig;
  }
  tool = t;
  commitOpenEditor();
  closePopover();
  for (const b of toolButtons) b.setAttribute("aria-pressed", String(b.dataset.tool === t));
  host.pagesEl.dataset.tool = editing ? t : "";
  redactTools.hidden = !(editing && t === "redact");
  updateBar();
}

function updateBar() {
  hintEl.textContent = HINTS[tool];
  const current = tool === "select" || tool === "sign" || tool === "edittext" || tool === "redact" ? -1 : colorIndex[tool];
  swatchesEl.hidden = current < 0;
  [...swatchesEl.children].forEach((b, i) => b.setAttribute("aria-pressed", String(i === current)));
  undoBtn.disabled = !edits?.canUndo;
  redoBtn.disabled = !edits?.canRedo;
}

function currentColor(): Rgb {
  return PALETTE[tool === "select" || tool === "sign" || tool === "edittext" || tool === "redact" ? 0 : colorIndex[tool]].rgb;
}

function changed(pages: Iterable<number>) {
  for (const n of new Set(pages)) drawPage(n);
  updateBar();
  host.changed();
}

let restoring = false;

async function step(dir: "undo" | "redo") {
  if (!edits || restoring) return;
  const e = edits;
  const before = pagesOf(e.annots);
  const snap = dir === "undo" ? e.undo(host.docBytes()) : e.redo(host.docBytes());
  if (!snap) return;
  closePopover();
  if (snap.bytes) {
    // A page change: reload the file as it was (this redraws every page).
    restoring = true;
    try {
      await host.restoreDocument(snap.bytes);
    } finally {
      restoring = false;
    }
    updateBar();
    host.changed();
  } else changed([...before, ...pagesOf(e.annots)]);
}

const undo = () => void step("undo");
const redo = () => void step("redo");

/** Refresh the Undo/Redo buttons after a change made outside this module. */
export function editsChanged() {
  updateBar();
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
  } else if (a.kind === "image" && a.box && a.src) {
    const r = imageRect(a, vp);
    g.append(el("image", { href: a.src, x: r.x, y: r.y, width: r.w, height: r.h, preserveAspectRatio: "none" }));
    if (a.id === selectedId) {
      g.append(el("rect", { x: r.x, y: r.y, width: r.w, height: r.h, class: "frame" }));
      g.append(el("rect", { x: r.x + r.w - 6, y: r.y + r.h - 6, width: 12, height: 12, class: "handle" }));
    } else {
      g.append(el("rect", { x: r.x, y: r.y, width: r.w, height: r.h, class: "hit", fill: "transparent" }));
    }
  } else if (a.kind === "textbox" && a.tb) {
    drawTextBox(g, a, a.tb, vp);
  } else if (a.kind === "redact" && a.area) {
    const [x0, y0, x1, y1] = a.area;
    const corners = ([[x0, y1], [x1, y1], [x1, y0], [x0, y0]] as Pt[]).map((p) => toView(vp, p));
    g.append(el("polygon", { points: pts(corners), class: "redact-mark" }));
  } else if (a.kind === "textedit" && a.edit) {
    // The changed line: the old one painted over, the new text on top.
    const e = a.edit;
    const [x0, y0, x1, y1] = e.cover;
    const corners = ([[x0, y1], [x1, y1], [x1, y0], [x0, y0]] as Pt[]).map((p) => toView(vp, p));
    g.append(el("polygon", { points: pts(corners), fill: css(e.bg), class: "hit" }));
    const [ax, ay] = toView(vp, [e.rtl ? e.right : e.x, e.baseline]);
    const t = el("text", {
      x: ax, y: ay, fill: css(a.color), "font-size": e.size * vp.scale, "font-family": `"${cssFamily(e.font.family)}", sans-serif`,
      "font-weight": e.font.bold ? 700 : 400, "font-style": e.font.italic ? "italic" : "normal", direction: e.rtl ? "rtl" : "ltr",
    });
    if (vp.rotation % 360) t.setAttribute("transform", `rotate(${vp.rotation} ${ax} ${ay})`);
    t.style.whiteSpace = "pre";
    t.textContent = e.text;
    g.append(t);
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

/** Where an image sits on screen, from its corners. */
function imageRect(a: Annot, vp: PageViewport) {
  const [tl, tr, bl] = a.box!.map((p) => toView(vp, p));
  return { x: tl[0], y: tl[1], w: tr[0] - tl[0], h: bl[1] - tl[1] };
}

/** The corners (in PDF space) of a box drawn on screen at x, y with size w x h. */
function screenBox(vp: PageViewport, x: number, y: number, w: number, h: number): Pt[] {
  return [[x, y], [x + w, y], [x, y + h]].map(([px, py]) => vp.convertToPdfPoint(px, py) as Pt);
}

/** How far up from the bottom of a line the underline sits (0..1). */
const underlineOffset = (_ul: Pt, _ll: Pt) => 0.06;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const pts = (list: Pt[]) => list.map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(" ");
export const css = (c: Rgb) => `rgb(${c.map((v) => Math.round(v * 255)).join(" ")})`;

// --- creating annotations ----------------------------------------------------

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
      // A whole text block rather than a piece of a line.
      if (Math.min(r.width, r.height) > Math.min(d.width, d.height) / 4) continue;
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
    // On a turned page the lines run down or up the screen: merge them as
    // columns, and name the corners as the text sees them (its upper-left...).
    const rot = ((vp.rotation % 360) + 360) % 360;
    const t = (b: Box): Box => ({ left: b.top, top: b.left, right: b.bottom, bottom: b.right });
    const lines = rot % 180 ? mergeLines(boxes.map(t)).map(t) : mergeLines(boxes);
    const quads = lines.map(({ left: l, top: tp, right: r, bottom: bt }) => {
      const corners: Record<number, number[][]> = {
        0: [[l, tp], [r, tp], [l, bt], [r, bt]],
        90: [[r, tp], [r, bt], [l, tp], [l, bt]],
        180: [[r, bt], [l, bt], [r, tp], [l, tp]],
        270: [[l, bt], [l, tp], [r, bt], [r, tp]],
      };
      return (corners[rot] ?? corners[0]).map(([x, y]) => vp.convertToPdfPoint(x, y) as Pt);
    });
    edits.add({ page: n, kind: tool, color, quads });
  }
  sel.removeAllRanges();
  changed(byPage.keys());
}

const inside = (r: DOMRect, x: number, y: number) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

function onPagePointerDown(e: PointerEvent) {
  if (!editing || !edits || e.button !== 0) return;
  // A press anywhere else on the pages finishes the open editor first, so the
  // press can go on to pick another line (it used to be swallowed).
  commitOpenEditor();
  if (e === closingPress) return;
  const target = e.target as Element;
  const hit = target.closest?.<SVGGElement>("[data-annot]");
  if (hit && tool !== "ink") {
    e.preventDefault();
    const id = Number(hit.dataset.annot);
    const a = edits.annots.find((x) => x.id === id);
    if (a?.kind === "image") dragImage(e, a, target.classList.contains("handle"));
    else if (a?.kind === "textbox") {
      if (tool === "text" && !target.classList.contains("handle")) editTextBox(a);
      else dragTextBox(e, a, target.classList.contains("handle"));
    }
    else if (a?.kind === "textedit" && tool === "edittext") void editLine(a.page, null, a);
    else select(id);
    return;
  }
  const div = target.closest?.<HTMLElement>(".page");
  if (!div || !["note", "ink", "text", "sign", "edittext", "redact"].includes(tool)) return;
  if (target.closest(".annotationLayer section, .text-edit")) return; // a form field
  const n = Number(div.dataset.page);
  const vp = viewports.get(n);
  if (!vp) return;
  e.preventDefault();
  const local = (ev: PointerEvent): Pt => {
    const r = div.getBoundingClientRect();
    return [ev.clientX - r.left, ev.clientY - r.top];
  };
  if (tool === "text") {
    startTextBox(e, div, n, vp, local);
    return;
  }
  if (tool === "edittext") {
    const [x, y] = local(e);
    void editLine(n, vp.convertToPdfPoint(x, y) as Pt, null);
    return;
  }
  if (tool === "redact") {
    drawRedactBox(e, div, n, vp, local);
    return;
  }
  if (tool === "sign") {
    const sig = pendingSignature;
    if (!sig) return void setTool("select");
    const [x, y] = local(e);
    const w = SIGN_WIDTH * vp.scale;
    const h = (w * sig.height) / sig.width;
    // The click is the middle of the signature's baseline area.
    const a = edits.add({ page: n, kind: "image", color: [0, 0, 0], src: sig.src, signature: true, box: screenBox(vp, x - w / 2, y - h / 2, w, h) });
    changed([n]);
    void setTool("select");
    select(a.id);
    return;
  }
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

// --- typed text and images ---------------------------------------------------

/**
 * Type text on the page at (x, y) in page pixels. When done it is kept as a
 * picture of the text, so any language and the Windows fonts work, and it can
 * be edited again with a double-click.
 */
function editText(n: number, div: HTMLElement, vp: PageViewport, x: number, y: number, existing: Annot | null) {
  closePopover();
  const size = existing?.typed?.size ?? TEXT_SIZE;
  const color = existing?.color ?? currentColor();
  const box = document.createElement("textarea");
  box.className = "text-edit";
  box.value = existing?.typed?.text ?? "";
  box.rows = Math.max(1, box.value.split("\n").length);
  box.style.left = `${x}px`;
  box.style.top = `${y}px`;
  box.style.fontSize = `${size * vp.scale}px`;
  box.style.color = css(color);
  box.style.fontFamily = TEXT_FONT;
  box.dir = "auto";
  box.placeholder = "Type here";
  const fit = () => {
    box.style.width = "0";
    box.style.width = `${Math.max(box.scrollWidth + 4, 40)}px`;
    box.rows = Math.max(1, box.value.split("\n").length);
  };
  let done = false;
  const commit = () => {
    if (done) return;
    done = true;
    if (closeEditor === commit) closeEditor = null;
    box.remove();
    if (!edits) return;
    const text = box.value.replace(/\s+$/, "");
    if (existing) {
      if (text === existing.typed?.text) return;
      if (!text) { edits.remove(existing.id); changed([n]); return; }
    }
    const img = renderText(text, { font: TEXT_FONT, size: size * TEXT_RES, color: css(color) });
    if (!img) return;
    const w = (img.width / TEXT_RES) * vp.scale;
    const h = (img.height / TEXT_RES) * vp.scale;
    // Keep the text where it was typed: the picture has a small margin.
    const m = (size * TEXT_RES * 0.15 / TEXT_RES) * vp.scale;
    const boxPts = screenBox(vp, x - m + 3, y - m / 2 + 2, w, h);
    if (existing) {
      edits.checkpoint();
      Object.assign(existing, { src: img.src, box: boxPts, typed: { text, size } });
      changed([n]);
    } else {
      edits.add({ page: n, kind: "image", color, src: img.src, box: boxPts, typed: { text, size } });
      changed([n]);
    }
  };
  box.addEventListener("input", fit);
  box.addEventListener("blur", commit);
  box.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape" || (e.key === "Enter" && e.ctrlKey)) box.blur();
  });
  box.addEventListener("pointerdown", (e) => e.stopPropagation());
  commitOpenEditor();
  closeEditor = commit;
  div.append(box);
  fit();
  setTimeout(() => box.focus(), 0);
}

/** Change a line of the PDF's own text: at a point (PDF space) or an earlier change. */
let lineEditing = false;
async function editLine(n: number, at: Pt | null, existing: Annot | null) {
  if (!edits || lineEditing) return;
  lineEditing = true;
  try {
    await openLineEditor(n, at, existing);
  } catch (err) {
    lineEditing = false;
    console.error(err);
    host.setStatus(`Could not edit that text: ${err}`);
  }
}

async function openLineEditor(n: number, at: Pt | null, existing: Annot | null) {
  closePopover();
  const div = pageDiv(n);
  const vp = viewports.get(n);
  const list = edits;
  if (!div || !vp || !list) { lineEditing = false; return; }
  let e: TextEdit;
  let color: Rgb;
  if (existing?.edit) {
    e = existing.edit;
    color = existing.color;
  } else {
    const page = await host.getPage(n);
    if (!page || !at) { lineEditing = false; return; }
    const { items, styles } = await pageText(page);
    const run = findRun(items, at[0], at[1], styles);
    if (!run?.text) {
      lineEditing = false;
      host.setStatus("There's no text there to edit. Scanned pages need \"Recognize text\" first, and then the Text tool can type over them.");
      return;
    }
    // A line changed before: edit that change.
    const box = removeBox(run);
    const before = list.annots.find((a) => a.kind === "textedit" && a.page === n && a.edit && overlap(a.edit.remove, box));
    if (before) return openLineEditor(n, null, before);
    host.setStatus("Matching the font…");
    const [facts] = await Promise.all([
      runFont(host.docBytes(), n - 1, run).catch(() => null),
      import("./save-pdf").then((m) => m.loadInstalledFonts()),
    ]);
    const cover = coverBox(run);
    // Sample the colours from the page as drawn now (it may have been redrawn meanwhile).
    const now = pageDiv(n), nowVp = viewports.get(n);
    const canvas = now?.querySelector("canvas");
    const colors = canvas && nowVp ? sampleColors(canvas, screenRect(nowVp, cover), now!.clientWidth) : { text: [0, 0, 0] as Rgb, bg: [1, 1, 1] as Rgb };
    e = {
      text: run.text, original: run.text, x: run.x0, right: run.x1, baseline: run.baseline, size: run.size,
      font: matchFont(facts, run.generic, HEBREW.test(run.text)), rtl: run.rtl, remove: box, cover, bg: colors.bg,
    };
    color = colors.text;
    const used = `${e.font.family}${e.font.bold ? " Bold" : ""}${e.font.italic ? " Italic" : ""}, ${Math.round(e.size * 10) / 10} pt`;
    // Say so when the PDF's own font isn't on this PC (embedded fonts are only partial copies).
    const own = (facts?.baseFont ?? "").replace(/^[A-Z]{6}\+/, "");
    const missing = own && installedFonts().length > 0 && !ownFamily(own, HEBREW.test(run.text));
    host.setStatus(missing
      ? `This text's font, ${own}, isn't installed on this PC, so Folio is using ${used}. You can pick another font in the toolbar.`
      : `${used}. Enter to finish, Esc to cancel.`);
  }
  // The page may have been redrawn (zoom, resize) while the font was looked up.
  const pageEl = pageDiv(n);
  const view = viewports.get(n);
  if (edits !== list || !pageEl || !view) { lineEditing = false; return; }
  openInput(n, pageEl, view, list, e, color, existing);
}

function openInput(n: number, div: HTMLElement, vp: PageViewport, list: Edits, e: TextEdit, color: Rgb, existing: Annot | null) {
  // The font and size can be changed with the bar above the line.
  let style = { ...e.font, size: e.size };
  const [x0, y0, x1, y1] = e.cover;
  const minW = (x1 - x0) * vp.scale;
  const input = document.createElement("input");
  input.className = "text-edit line-edit";
  input.value = e.text;
  input.dir = e.rtl ? "rtl" : "ltr";
  input.spellcheck = false;
  input.setAttribute("aria-label", "Edit this line of text");
  Object.assign(input.style, { color: css(color), background: css(e.bg), transform: `rotate(${vp.rotation}deg)`, transformOrigin: "0 0" });
  const measure = document.createElement("canvas").getContext("2d")!;
  const apply = () => {
    const sizePx = style.size * vp.scale;
    const font = `${style.italic ? "italic " : ""}${style.bold ? 700 : 400} ${sizePx}px "${cssFamily(style.family)}", sans-serif`;
    // As tall as the line's cover box, or the new size if that is bigger.
    const h = Math.max((y1 - y0) * vp.scale, sizePx * 1.1);
    measure.font = font;
    const w = Math.max(minW, measure.measureText(input.value).width + sizePx * 0.6);
    // Grow to the right, or to the left for right-to-left text.
    const [left, top] = vp.convertToViewportPoint(e.rtl ? x1 - w / vp.scale : x0, y0 + h / vp.scale);
    Object.assign(input.style, { font, height: `${h}px`, lineHeight: `${h}px`, width: `${w}px`, left: `${left}px`, top: `${top}px` });
  };
  const bar = lineBar(e.rtl, style, (next) => {
    style = next;
    apply();
    input.focus();
  });
  let done = false;
  const finish = (keep: boolean) => {
    if (done) return;
    done = true;
    lineEditing = false;
    if (closeEditor === commit) closeEditor = null;
    input.remove();
    bar.remove();
    hintEl.hidden = false;
    if (!keep || edits !== list) return;
    const text = input.value.replace(/\s+$/, "");
    const font = { family: style.family, bold: style.bold, italic: style.italic };
    const base = existing?.edit ?? e;
    const restyled = font.family !== base.font.family || font.bold !== base.font.bold || font.italic !== base.font.italic || style.size !== base.size;
    if (existing?.edit) {
      if (text === existing.edit.text && !restyled) return;
      // Typed back to how it was: no change left.
      if (text === existing.edit.original && !restyled) { list.remove(existing.id); changed([n]); return; }
      list.checkpoint();
      existing.edit = { ...existing.edit, text, font, size: style.size };
    } else {
      if (text === e.text && !restyled) return;
      list.add({ page: n, kind: "textedit", color, edit: { ...e, text, font, size: style.size } });
    }
    changed([n]);
    host.setStatus("Text changed. Save to keep it; Ctrl+Z undoes it.");
  };
  const commit = () => finish(true);
  // Moving to the font bar keeps the line open.
  const leftBoth = () => setTimeout(() => { if (!bar.contains(document.activeElement) && document.activeElement !== input) finish(true); }, 0);
  input.addEventListener("input", apply);
  input.addEventListener("blur", leftBoth);
  bar.addEventListener("focusout", leftBoth);
  const keys = (ev: KeyboardEvent) => {
    ev.stopPropagation();
    if (ev.key === "Enter" && ev.target === input) { ev.preventDefault(); finish(true); }
    else if (ev.key === "Escape") { ev.preventDefault(); finish(false); }
  };
  input.addEventListener("keydown", keys);
  bar.addEventListener("keydown", keys);
  input.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  commitOpenEditor();
  closeEditor = commit;
  div.append(input);
  // The bar sits in the edit toolbar, in place of the hint, so it never covers
  // the lines around the one being edited.
  hintEl.hidden = true;
  hintEl.after(bar);
  apply();
  setTimeout(() => {
    input.focus();
    input.select();
  }, 0);
}

/** Fonts offered for a changed line: ones with Hebrew letters first for right-to-left text. */
const HEBREW = /[\u0590-\u05FF\uFB1D-\uFB4F]/;
const HEBREW_FONTS = ["David", "Frank Ruehl", "Miriam", "Narkisim", "Gisha", "Arial", "Times New Roman", "Tahoma", "Segoe UI", "Courier New"];

/** The small bar above a line being edited: font, size, bold, italic. */
function lineBar(rtl: boolean, start: { family: string; bold: boolean; italic: boolean; size: number }, onChange: (s: typeof start) => void): HTMLDivElement {
  let s = { ...start };
  const bar = document.createElement("div");
  bar.className = "textbox-bar line-bar";
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "Font of the line being edited");
  bar.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  const font = document.createElement("select");
  font.title = "Font";
  // Then every other font installed on this PC (with Hebrew letters, for Hebrew).
  const extra = availableFonts().filter((f) => !rtl || f.hebrew).map((f) => f.family).sort((a, b) => a.localeCompare(b));
  const families = [...new Set([...(rtl ? HEBREW_FONTS : Object.keys(FONT_FILES)), ...extra])];
  if (!families.includes(s.family)) families.unshift(s.family);
  for (const f of families) {
    const o = document.createElement("option");
    o.value = f;
    o.textContent = f;
    o.style.fontFamily = `"${cssFamily(f)}"`;
    font.append(o);
  }
  font.value = s.family;
  font.addEventListener("change", () => { s = { ...s, family: font.value }; onChange({ ...s }); });
  const size = document.createElement("input");
  size.type = "number";
  size.min = "4";
  size.max = "200";
  size.step = "0.5";
  size.value = String(Math.round(s.size * 10) / 10);
  size.title = "Size (points)";
  size.addEventListener("change", () => {
    const v = Math.min(200, Math.max(4, Number(size.value) || s.size));
    size.value = String(v);
    s = { ...s, size: v };
    onChange({ ...s });
  });
  const toggle = (label: string, title: string, key: "bold" | "italic") => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.className = `tb-${key}`;
    b.setAttribute("aria-pressed", String(s[key]));
    b.addEventListener("pointerdown", (ev) => ev.preventDefault());
    b.addEventListener("click", () => { s = { ...s, [key]: !s[key] }; b.setAttribute("aria-pressed", String(s[key])); onChange({ ...s }); });
    return b;
  };
  const hint = document.createElement("span");
  hint.className = "line-bar-hint";
  hint.textContent = "Enter to finish · Esc to cancel";
  bar.append(font, size, toggle("B", "Bold", "bold"), toggle("I", "Italic", "italic"), hint);
  return bar;
}

const overlap = (a: number[], b: number[]) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/** A PDF-space box (x0, y0, x1, y1) on screen, in page pixels. */
function screenRect(vp: PageViewport, [x0, y0, x1, y1]: number[]) {
  const pts = [vp.convertToViewportPoint(x0, y0), vp.convertToViewportPoint(x1, y1)];
  const left = Math.min(pts[0][0], pts[1][0]), top = Math.min(pts[0][1], pts[1][1]);
  return { left, top, width: Math.abs(pts[0][0] - pts[1][0]), height: Math.abs(pts[0][1] - pts[1][1]) };
}

/** Move an image (signature or typed text), or resize it by its corner handle. */
function dragImage(e: PointerEvent, a: Annot, resize: boolean) {
  if (selectedId !== a.id) select(a.id);
  const div = pageDiv(a.page);
  const vp = viewports.get(a.page);
  const g = div?.querySelector<SVGGElement>(`[data-annot="${a.id}"]`);
  if (!div || !vp || !g) return;
  const start = imageRect(a, vp);
  const x0 = e.clientX, y0 = e.clientY;
  let moved = false;
  let rect = start;
  const svg = g.ownerSVGElement!;
  svg.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => {
    const dx = ev.clientX - x0, dy = ev.clientY - y0;
    if (!moved && Math.hypot(dx, dy) < 3) return;
    if (!moved) {
      moved = true;
      pop?.remove();
      pop = null;
    }
    if (resize) {
      const w = Math.max(16, start.w + dx);
      rect = { ...start, w, h: (w * start.h) / start.w };
    } else rect = { ...start, x: start.x + dx, y: start.y + dy };
    const sx = rect.w / start.w;
    g.setAttribute("transform", `translate(${rect.x - start.x * sx} ${rect.y - start.y * sx}) scale(${sx})`);
  };
  const up = () => {
    svg.removeEventListener("pointermove", move);
    svg.removeEventListener("pointerup", up);
    svg.removeEventListener("pointercancel", up);
    if (!moved || !edits) return;
    edits.checkpoint();
    a.box = screenBox(vp, rect.x, rect.y, rect.w, rect.h);
    if (a.typed) a.typed = { ...a.typed, size: a.typed.size * (rect.w / start.w) };
    changed([a.page]);
    select(a.id);
  };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerup", up);
  svg.addEventListener("pointercancel", up);
}

function editTypedText(a: Annot) {
  const div = pageDiv(a.page);
  const vp = viewports.get(a.page);
  if (!div || !vp || !a.typed) return;
  const r = imageRect(a, vp);
  const m = (a.typed.size * 0.15) * vp.scale;
  editText(a.page, div, vp, r.x + m - 3, r.y + m / 2 - 2, a);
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
  if (a.kind === "textbox" && a.tb) {
    pop.remove();
    pop = styleBar(a.page, a.tb, a.color, (style, color) => {
      const cur = edits?.annots.find((x) => x.id === a.id);
      if (!cur?.tb) return;
      edits!.checkpoint();
      cur.tb = relayout({ ...cur.tb, ...style });
      cur.color = color;
      changed([a.page]);
    }, { onEdit: () => editTextBox(a), onDelete: () => deleteSelected() });
    placeBar(pop, div, box.left - d.left, box.top - d.top, box.bottom - d.top);
    div.append(pop);
    return;
  }
  if (a.kind === "image") {
    // Signatures and typed text: no comment; typed text can be edited.
    text.remove();
    for (const s of row.querySelectorAll(".swatch")) s.remove();
    if (a.typed) {
      const edit = document.createElement("button");
      edit.className = "annot-edit";
      edit.textContent = "Edit text";
      edit.addEventListener("click", () => editTypedText(a));
      row.prepend(edit);
    } else {
      const note = document.createElement("span");
      note.className = "annot-pop-note";
      note.textContent = "Drag to move, drag the corner to resize.";
      row.prepend(note);
    }
    pop.append(row);
  } else if (a.kind === "redact") {
    text.remove();
    for (const s of row.querySelectorAll(".swatch")) s.remove();
    del.textContent = "Remove mark";
    const note = document.createElement("span");
    note.className = "annot-pop-note";
    note.textContent = a.term ? `Marked for "${a.term}"` : "Marked for redaction";
    row.prepend(note);
    pop.append(row);
  } else if (a.kind === "textedit") {
    text.remove();
    for (const s of row.querySelectorAll(".swatch")) s.remove();
    del.textContent = "Restore original";
    del.title = "Put the original text back (Del)";
    const edit = document.createElement("button");
    edit.className = "annot-edit";
    edit.textContent = "Edit text";
    edit.addEventListener("click", () => void editLine(a.page, null, a));
    row.prepend(edit);
    pop.append(row);
  } else pop.append(text, row);
  pop.addEventListener("keydown", (e) => {
    e.stopPropagation(); // typing in the note must not trigger shortcuts
    if (e.key === "Escape") closePopover();
  });
  div.append(pop);
  if (focusText && a.kind !== "image") text.focus();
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
  const t = ({ v: "select", h: "highlight", u: "underline", n: "note", d: "ink", t: "text", s: "sign", x: "edittext", r: "redact" } as const)[key];
  if (t) void setTool(t);
}

// --- redaction marks ---------------------------------------------------------

/** Drag out a box to black out. */
function drawRedactBox(e: PointerEvent, div: HTMLElement, n: number, vp: PageViewport, local: (ev: PointerEvent) => Pt) {
  const svg = div.querySelector<SVGSVGElement>("svg.shapes");
  if (!svg || !edits) return;
  const start = local(e);
  const box = el("rect", { x: start[0], y: start[1], width: 0, height: 0, class: "redact-mark" });
  svg.append(box);
  svg.style.pointerEvents = "all";
  svg.setPointerCapture(e.pointerId);
  let end = start;
  const move = (ev: PointerEvent) => {
    end = local(ev);
    box.setAttribute("x", String(Math.min(start[0], end[0])));
    box.setAttribute("y", String(Math.min(start[1], end[1])));
    box.setAttribute("width", String(Math.abs(end[0] - start[0])));
    box.setAttribute("height", String(Math.abs(end[1] - start[1])));
  };
  const up = () => {
    svg.removeEventListener("pointermove", move);
    svg.removeEventListener("pointerup", up);
    svg.removeEventListener("pointercancel", up);
    svg.style.pointerEvents = "";
    box.remove();
    if (Math.abs(end[0] - start[0]) < 3 || Math.abs(end[1] - start[1]) < 3 || !edits) return;
    const [ax, ay] = vp.convertToPdfPoint(start[0], start[1]) as Pt;
    const [bx, by] = vp.convertToPdfPoint(end[0], end[1]) as Pt;
    edits.add({ page: n, kind: "redact", color: [0, 0, 0], area: [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)] });
    changed([n]);
    host.setStatus("Marked. Nothing is removed until you press Apply.");
  };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerup", up);
  svg.addEventListener("pointercancel", up);
}

/** Mark every match of the typed word or phrase, on every page. */
async function markAll() {
  const term = redactTerm.value.trim();
  if (!term || !edits) return;
  const list = edits;
  const needle = term.toLocaleLowerCase();
  const found: Omit<Annot, "id">[] = [];
  for (let n = 1; n <= host.pageCount(); n++) {
    const page = await host.getPage(n);
    if (!page) return;
    const { items } = await pageText(page);
    for (const it of items) {
      const [a, b, c, d, x, y] = it.transform;
      const str = it.str.toLocaleLowerCase();
      if (!str || a <= 0 || d <= 0 || Math.abs(b) > a * 0.01 || Math.abs(c) > d * 0.01) continue;
      const per = it.width / it.str.length; // the letters' average width
      for (let i = str.indexOf(needle); i >= 0; i = str.indexOf(needle, i + needle.length)) {
        // A little wider than the letters' estimated place, so none is missed.
        const pad = per * 0.35;
        found.push({ page: n, kind: "redact", color: [0, 0, 0], term, area: [x + i * per - pad, y - 0.25 * d, x + (i + needle.length) * per + pad, y + 0.9 * d] });
      }
    }
  }
  if (edits !== list) return;
  if (!found.length) { host.setStatus(`No "${term}" found (words split across lines aren't found).`); return; }
  list.addAll(found);
  changed(found.map((f) => f.page));
  host.setStatus(`Marked ${found.length} match${found.length === 1 ? "" : "es"} of "${term}". Check them, then press Apply.`);
}

// --- text boxes ------------------------------------------------------------------

/** The style of the last box made or changed: new boxes start with it (handy for forms). */
let lastStyle: TextBoxStyle = { family: "Arial", size: TEXT_SIZE, bold: false, italic: false, align: "auto", bg: null, border: null };
let lastBoxColor: Rgb | null = null;

const measureCtx = document.createElement("canvas").getContext("2d")!;
const cssFont = (s: TextBoxStyle, px: number) => `${s.italic ? "italic " : ""}${s.bold ? 700 : 400} ${px}px "${cssFamily(s.family)}", Arial, sans-serif`;
/** Width in points of text in the box's font (Windows lays it out with the same fonts). */
function measurer(s: TextBoxStyle) {
  const font = cssFont(s, 100);
  return (t: string) => {
    measureCtx.font = font;
    return (measureCtx.measureText(t).width * s.size) / 100;
  };
}
/** Break the box's text into lines again (after a change of text, font, size or width). */
function relayout(tb: TextBox): TextBox {
  return { ...tb, lines: wrapLines(tb.text, tb.width, measurer(tb)) };
}

/** The box on screen, in page pixels. */
function textBoxRect(tb: TextBox, vp: PageViewport) {
  const [x, y] = toView(vp, tb.at);
  return { x, y, w: boxWidth(tb, measurer(tb)) * vp.scale, h: boxHeight(tb) * vp.scale };
}

function drawTextBox(g: SVGGElement, a: Annot, tb: TextBox, vp: PageViewport) {
  const r = textBoxRect(tb, vp);
  const pad = PAD * vp.scale;
  if (tb.bg || tb.border) {
    g.append(el("rect", {
      x: r.x - pad, y: r.y - pad, width: r.w + 2 * pad, height: r.h + 2 * pad,
      fill: tb.bg ? css(tb.bg) : "none", stroke: tb.border ? css(tb.border) : "none", "stroke-width": tb.border ? Math.max(1, 0.75 * vp.scale) : 0,
    }));
  }
  const size = tb.size * vp.scale;
  tb.lines.forEach((line, i) => {
    if (!line) return;
    const align = lineAlign(tb, line);
    const rtl = startsRtl(line);
    const x = align === "left" ? r.x : align === "right" ? r.x + r.w : r.x + r.w / 2;
    const anchor = align === "center" ? "middle" : (align === "left") !== rtl ? "start" : "end";
    const t = el("text", {
      x, y: r.y + (i * LINE_HEIGHT + FIRST_BASELINE) * size, fill: css(a.color), "font-size": size,
      "font-family": `"${cssFamily(tb.family)}", Arial, sans-serif`, "font-weight": tb.bold ? 700 : 400,
      "font-style": tb.italic ? "italic" : "normal", direction: rtl ? "rtl" : "ltr", "text-anchor": anchor,
    });
    t.style.whiteSpace = "pre";
    t.textContent = line;
    g.append(t);
  });
  const hitPad = Math.max(pad, 4);
  g.append(el("rect", { x: r.x - hitPad, y: r.y - hitPad, width: r.w + 2 * hitPad, height: r.h + 2 * hitPad, class: a.id === selectedId ? "frame" : "hit", fill: "transparent" }));
  if (a.id === selectedId) {
    // Drag the right edge to set the width (the text wraps to it).
    g.append(el("rect", { x: r.x + r.w + hitPad - 5, y: r.y + r.h / 2 - 8, width: 10, height: 16, rx: 3, class: "handle width-handle" }));
  }
}

/** Click to type where you click, or drag to set the box's width. */
function startTextBox(e: PointerEvent, div: HTMLElement, n: number, vp: PageViewport, local: (ev: PointerEvent) => Pt) {
  closePopover();
  const start = local(e);
  const svg = div.querySelector<SVGSVGElement>("svg.shapes");
  if (!svg) return;
  const outline = el("rect", { x: start[0], y: start[1], width: 0, height: lastStyle.size * LINE_HEIGHT * vp.scale, class: "textbox-draft" });
  svg.append(outline);
  let end = start;
  // The page may be redrawn (and its element replaced) during the drag: follow
  // the pointer on the window and measure against the page as it is now.
  const at = (ev: PointerEvent): Pt => {
    const r = (pageDiv(n) ?? div).getBoundingClientRect();
    return [ev.clientX - r.left, ev.clientY - r.top];
  };
  const move = (ev: PointerEvent) => {
    end = at(ev);
    outline.setAttribute("x", String(Math.min(start[0], end[0])));
    outline.setAttribute("width", String(Math.abs(end[0] - start[0])));
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    outline.remove();
    const dragged = Math.abs(end[0] - start[0]) > 12;
    const left = dragged ? Math.min(start[0], end[0]) : start[0];
    const top = start[1] - (dragged ? 0 : lastStyle.size * vp.scale * 0.8);
    const fresh = (): TextBox => ({
      ...lastStyle, text: "", lines: [""], angle: screenAngle(vp),
      at: vp.convertToPdfPoint(left, top) as Pt, width: dragged ? Math.abs(end[0] - start[0]) / vp.scale : null,
    });
    // A click (not a drag) just under a line of text: continue it in its style.
    if (!dragged && !e.altKey) void addLineHere(n, vp.convertToPdfPoint(start[0], start[1]) as Pt).then((ok) => { if (!ok) openTextBoxEditor(n, fresh(), lastBoxColor ?? currentColor(), null); });
    else openTextBoxEditor(n, fresh(), lastBoxColor ?? currentColor(), null);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

/** The direction of a screen-horizontal line in PDF space, in degrees. */
function screenAngle(vp: PageViewport): number {
  const [x0, y0] = vp.convertToPdfPoint(0, 0);
  const [x1, y1] = vp.convertToPdfPoint(100, 0);
  return Math.round((Math.atan2(y1 - y0, x1 - x0) * 180) / Math.PI);
}

/** "Add a line here": a new box under existing text, in its font, size, colour and spacing. */
async function addLineHere(n: number, at: Pt): Promise<boolean> {
  const page = await host.getPage(n);
  if (!page || !edits) return false;
  const { items, styles } = await pageText(page);
  const below = lineBelow(items, at[0], at[1], styles);
  if (!below) return false;
  const vp = viewports.get(n);
  if (!vp || screenAngle(vp) !== 0) return false;
  const { run } = below;
  const [facts] = await Promise.all([
    runFont(host.docBytes(), n - 1, run).catch(() => null),
    import("./save-pdf").then((m) => m.loadInstalledFonts()),
  ]);
  const font = matchFont(facts, run.generic, HEBREW.test(run.text));
  const now = pageDiv(n), nowVp = viewports.get(n);
  const canvas = now?.querySelector("canvas");
  const colors = canvas && nowVp ? sampleColors(canvas, screenRect(nowVp, coverBox(run)), now!.clientWidth) : { text: [0, 0, 0] as Rgb, bg: [1, 1, 1] as Rgb };
  const tb: TextBox = {
    family: TEXTBOX_FONTS.some(([f]) => f === font.family) ? font.family : font.family,
    size: Math.round(run.size * 10) / 10, bold: font.bold, italic: font.italic, align: "auto", bg: null, border: null,
    text: "", lines: [""], angle: 0, width: below.x1 - below.x0,
    at: [below.x0, below.baseline + FIRST_BASELINE * run.size],
  };
  host.setStatus(below.crowded
    ? "Matched the text above. There's no empty line here, so the new text will overlap the next line: drag it, or use Edit text to change a line instead."
    : `New line in ${font.family} ${tb.size} pt, matching the text above. Click away or Ctrl+Enter when done; Alt+click places a plain text box.`);
  openTextBoxEditor(n, tb, colors.text, null);
  return true;
}

function editTextBox(a: Annot) {
  if (a.tb) openTextBoxEditor(a.page, a.tb, a.color, a);
}

let boxEditing = false;

/** Type in a box: a text area over the page, with the style bar above it. */
function openTextBoxEditor(n: number, start: TextBox, startColor: Rgb, existing: Annot | null) {
  closePopover();
  const div = pageDiv(n);
  const vp = viewports.get(n);
  const list = edits;
  if (!div || !vp || !list || boxEditing) return;
  boxEditing = true;
  let tb = { ...start };
  let color = startColor;
  const area = document.createElement("textarea");
  area.className = "text-edit textbox-edit";
  area.value = tb.text;
  area.dir = "auto";
  area.spellcheck = true;
  area.placeholder = "Type here";
  area.setAttribute("aria-label", "Text box");
  if (existing) {
    // Hide the box being edited while its text area is open.
    div.querySelector<SVGGElement>(`[data-annot="${existing.id}"]`)?.setAttribute("visibility", "hidden");
  }
  const apply = () => {
    const [x, y] = toView(vp, tb.at);
    const size = tb.size * vp.scale;
    const align = tb.align === "auto" ? "start" : tb.align;
    Object.assign(area.style, {
      left: `${x}px`, top: `${y}px`, font: cssFont(tb, size), lineHeight: String(LINE_HEIGHT), color: css(color),
      textAlign: align, background: tb.bg ? css(tb.bg) : "rgba(255,255,255,0.6)", whiteSpace: tb.width === null ? "pre" : "pre-wrap",
      width: tb.width === null ? "0" : `${tb.width * vp.scale}px`,
    });
    if (tb.width === null) area.style.width = `${Math.max(area.scrollWidth + 4, size * 2)}px`;
    area.style.height = "0";
    area.style.height = `${area.scrollHeight}px`;
  };
  const bar = styleBar(n, tb, color, (style, c) => {
    tb = { ...tb, ...style };
    color = c;
    apply();
    area.focus();
  }, { onDelete: () => { area.value = ""; finish(); } });
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    boxEditing = false;
    if (closeEditor === finish) closeEditor = null;
    area.remove();
    bar.remove();
    if (edits !== list) return;
    const text = area.value.replace(/\s+$/, "");
    lastStyle = { family: tb.family, size: tb.size, bold: tb.bold, italic: tb.italic, align: tb.align, bg: tb.bg, border: tb.border };
    lastBoxColor = color;
    if (!text) {
      if (existing) { list.remove(existing.id); changed([n]); } else drawPage(n);
      return;
    }
    const next = relayout({ ...tb, text });
    if (existing) {
      list.checkpoint();
      existing.tb = next;
      existing.color = color;
    } else {
      list.add({ page: n, kind: "textbox", color, tb: next });
    }
    changed([n]);
  };
  area.addEventListener("input", apply);
  area.addEventListener("blur", () => {
    // Moving to the style bar keeps the box open.
    setTimeout(() => { if (!bar.contains(document.activeElement) && document.activeElement !== area) finish(); }, 0);
  });
  bar.addEventListener("focusout", () => {
    setTimeout(() => { if (!bar.contains(document.activeElement) && document.activeElement !== area) finish(); }, 0);
  });
  area.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Escape" || (ev.key === "Enter" && ev.ctrlKey)) { ev.preventDefault(); finish(); }
  });
  area.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  closeEditor = finish;
  div.append(area, bar);
  apply();
  const [x, y] = toView(vp, tb.at);
  placeBar(bar, div, x, y, y + area.offsetHeight);
  setTimeout(() => area.focus(), 0);
}

/** Put a bar above a box (or below it near the top of the page). */
function placeBar(bar: HTMLElement, div: HTMLElement, left: number, top: number, bottom: number) {
  bar.style.left = `${Math.max(0, Math.min(left, div.clientWidth - 420))}px`;
  bar.style.top = top > 52 ? `${top - 48}px` : `${bottom + 8}px`;
}

const BG_CHOICES: { name: string; bg: Rgb | null; border: Rgb | null }[] = [
  { name: "No background", bg: null, border: null },
  { name: "White background", bg: [1, 1, 1], border: null },
  { name: "White with border", bg: [1, 1, 1], border: [0.2, 0.2, 0.2] },
  { name: "Yellow note", bg: [1, 0.96, 0.62], border: [0.85, 0.7, 0.1] },
];

/** Font, size, bold, italic, colour, alignment and background for a text box. */
function styleBar(n: number, tb: TextBoxStyle, color: Rgb, onChange: (s: TextBoxStyle, c: Rgb) => void, opts: { onEdit?: () => void; onDelete: () => void }): HTMLDivElement {
  void n;
  let s: TextBoxStyle = { family: tb.family, size: tb.size, bold: tb.bold, italic: tb.italic, align: tb.align, bg: tb.bg, border: tb.border };
  let c = color;
  const bar = document.createElement("div");
  bar.className = "textbox-bar";
  bar.addEventListener("pointerdown", (e) => e.stopPropagation());
  bar.addEventListener("keydown", (e) => e.stopPropagation());
  const emit = () => onChange({ ...s }, c);

  const font = document.createElement("select");
  font.title = "Font";
  const families = TEXTBOX_FONTS.map(([f]) => f);
  if (!families.includes(s.family)) families.unshift(s.family);
  for (const f of families) {
    const o = document.createElement("option");
    o.value = f;
    o.textContent = f;
    o.style.fontFamily = `"${cssFamily(f)}"`;
    font.append(o);
  }
  font.value = s.family;
  font.addEventListener("change", () => { s = { ...s, family: font.value }; emit(); });

  const size = document.createElement("input");
  size.type = "number";
  size.min = "4";
  size.max = "200";
  size.step = "0.5";
  size.value = String(s.size);
  size.title = "Size (points)";
  size.addEventListener("change", () => {
    const v = Math.min(200, Math.max(4, Number(size.value) || s.size));
    size.value = String(v);
    s = { ...s, size: v };
    emit();
  });

  const toggle = (label: string, title: string, key: "bold" | "italic") => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.className = `tb-${key}`;
    b.setAttribute("aria-pressed", String(s[key]));
    b.addEventListener("pointerdown", (e) => e.preventDefault());
    b.addEventListener("click", () => { s = { ...s, [key]: !s[key] }; b.setAttribute("aria-pressed", String(s[key])); emit(); });
    return b;
  };

  const swatches = document.createElement("span");
  swatches.className = "tb-swatches";
  const colors: { name: string; rgb: Rgb }[] = [{ name: "Black", rgb: [0, 0, 0] }, { name: "Dark blue", rgb: [0.1, 0.2, 0.55] }, ...PALETTE.filter((p) => p.name === "Red" || p.name === "Blue" || p.name === "Green")];
  for (const p of colors) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "swatch";
    b.title = p.name;
    b.style.setProperty("--c", css(p.rgb));
    b.setAttribute("aria-pressed", String(p.rgb.every((v, i) => Math.abs(v - c[i]) < 0.02)));
    b.addEventListener("pointerdown", (e) => e.preventDefault());
    b.addEventListener("click", () => {
      c = p.rgb;
      for (const x of swatches.children) x.setAttribute("aria-pressed", String(x === b));
      emit();
    });
    swatches.append(b);
  }

  const align = document.createElement("select");
  align.title = "Alignment";
  for (const [v, label] of [["auto", "Auto ⇆"], ["left", "Left"], ["center", "Center"], ["right", "Right"]] as [Align, string][]) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    align.append(o);
  }
  align.value = s.align;
  align.addEventListener("change", () => { s = { ...s, align: align.value as Align }; emit(); });

  const bg = document.createElement("select");
  bg.title = "Background";
  BG_CHOICES.forEach((b, i) => {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = b.name;
    bg.append(o);
  });
  const same = (x: Rgb | null, y: Rgb | null) => (!x && !y) || (!!x && !!y && x.every((v, i) => Math.abs(v - y[i]) < 0.02));
  bg.value = String(Math.max(0, BG_CHOICES.findIndex((b) => same(b.bg, s.bg) && same(b.border, s.border))));
  bg.addEventListener("change", () => { const b = BG_CHOICES[Number(bg.value)]; s = { ...s, bg: b.bg, border: b.border }; emit(); });

  bar.append(font, size, toggle("B", "Bold", "bold"), toggle("I", "Italic", "italic"), swatches, align, bg);
  if (opts.onEdit) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "annot-edit";
    edit.textContent = "Edit";
    edit.title = "Type in this box (or click it with the Add text tool)";
    edit.addEventListener("click", opts.onEdit);
    bar.append(edit);
  }
  const del = document.createElement("button");
  del.type = "button";
  del.className = "annot-delete";
  del.textContent = "Delete";
  del.addEventListener("pointerdown", (e) => e.preventDefault());
  del.addEventListener("click", opts.onDelete);
  bar.append(del);
  return bar;
}

/** Move a box, or drag its right edge to change the width. A click on a selected box types in it. */
function dragTextBox(e: PointerEvent, a: Annot, resize: boolean) {
  const wasSelected = selectedId === a.id;
  if (!wasSelected) select(a.id);
  const vp = viewports.get(a.page);
  const g = pageDiv(a.page)?.querySelector<SVGGElement>(`[data-annot="${a.id}"]`);
  if (!vp || !g || !a.tb) return;
  const tb = a.tb;
  const r = textBoxRect(tb, vp);
  const x0 = e.clientX, y0 = e.clientY;
  let moved = false;
  let dx = 0, dy = 0;
  const move = (ev: PointerEvent) => {
    dx = ev.clientX - x0;
    dy = ev.clientY - y0;
    if (!moved && Math.hypot(dx, dy) < 3) return;
    if (!moved) { moved = true; pop?.remove(); pop = null; }
    if (resize) {
      const sx = Math.max(20, r.w + dx) / r.w;
      g.setAttribute("transform", `translate(${r.x - r.x * sx} 0) scale(${sx} 1)`);
    } else g.setAttribute("transform", `translate(${dx} ${dy})`);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    if (!edits) return;
    if (!moved) {
      if (wasSelected && !resize) editTextBox(a);
      return;
    }
    edits.checkpoint();
    if (resize) a.tb = relayout({ ...tb, width: Math.max(20, r.w + dx) / vp.scale });
    else a.tb = { ...tb, at: vp.convertToPdfPoint(r.x + dx, r.y + dy) as Pt };
    changed([a.page]);
    select(a.id);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}
