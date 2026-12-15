import type { PDFPageProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import type { PDFDocument } from "@cantoo/pdf-lib";
import type { Rgb } from "./annotate";
import type { FontFacts } from "./text-removal";

/**
 * Finding the line of text the user clicked with "Edit text", and what it
 * looks like (font, size, colours), so the editor can match it.
 */

/** A piece of one line of text, in PDF user space. */
export interface Run {
  text: string;
  x0: number;
  x1: number;
  baseline: number;
  size: number;
  rtl: boolean;
  /** pdf.js's name for the font, and its generic family ("serif", "sans-serif", "monospace"). */
  fontName: string;
  generic?: string;
}

interface Item { str: string; x0: number; x1: number; baseline: number; size: number; rtl: boolean; fontName: string }

/** Text items that run left to right on the page (not rotated or vertical). */
function flatItems(items: TextItem[]): Item[] {
  const out: Item[] = [];
  for (const it of items) {
    const [a, b, c, d, e, f] = it.transform;
    if (!it.str || a <= 0 || d <= 0 || Math.abs(b) > a * 0.01 || Math.abs(c) > d * 0.01) continue;
    out.push({ str: it.str, x0: e, x1: e + it.width, baseline: f, size: d, rtl: it.dir === "rtl", fontName: it.fontName });
  }
  return out;
}

/** The run of text under the point (x, y), or null. */
export function findRun(items: TextItem[], x: number, y: number, styles: Record<string, { fontFamily?: string }> = {}): Run | null {
  const flat = flatItems(items);
  let hit: Item | null = null;
  for (const it of flat) {
    if (!it.str.trim()) continue;
    const inside = x >= it.x0 - 1 && x <= it.x1 + 1 && y >= it.baseline - 0.25 * it.size && y <= it.baseline + 0.85 * it.size;
    if (inside && (!hit || Math.abs(y - it.baseline - 0.3 * it.size) < Math.abs(y - hit.baseline - 0.3 * hit.size))) hit = it;
  }
  if (!hit) return null;
  const h = hit;
  // The pieces of the same line, in the same font and size, close together.
  const line = flat
    .filter((it) => Math.abs(it.baseline - h.baseline) < 0.15 * h.size && Math.abs(it.size - h.size) < 0.1 * h.size && it.fontName === h.fontName)
    .sort((p, q) => p.x0 - q.x0);
  let lo = line.indexOf(h), hi = lo;
  const maxGap = 0.8 * h.size;
  while (lo > 0 && line[lo].x0 - line[lo - 1].x1 < maxGap) lo--;
  while (hi < line.length - 1 && line[hi + 1].x0 - line[hi].x1 < maxGap) hi++;
  const parts = line.slice(lo, hi + 1);
  const rtl = parts.filter((p) => p.rtl).length * 2 > parts.length;
  // Join in reading order, with a space where the gap looks like one.
  const ordered = rtl ? [...parts].reverse() : parts;
  let text = "";
  ordered.forEach((p, i) => {
    if (i) {
      const prev = ordered[i - 1];
      const gap = rtl ? prev.x0 - p.x1 : p.x0 - prev.x1;
      if (gap > 0.2 * h.size && !/\s$/.test(text) && !/^\s/.test(p.str)) text += " ";
    }
    text += p.str;
  });
  text = text.replace(/\s+$/, "").replace(/^\s+/, "");
  const x0 = Math.min(...parts.filter((p) => p.str.trim()).map((p) => p.x0));
  const x1 = Math.max(...parts.filter((p) => p.str.trim()).map((p) => p.x1));
  return { text, x0, x1, baseline: h.baseline, size: h.size, rtl, fontName: h.fontName, generic: styles[h.fontName]?.fontFamily };
}

/** The area the old letters are taken out of (their middles lie inside it). */
export function removeBox(r: Run): [number, number, number, number] {
  return [r.x0 - 0.5, r.baseline - 0.3 * r.size, r.x1 + 0.5, r.baseline + 0.95 * r.size];
}

/** The area painted over while editing, and over text that can't be taken out. */
export function coverBox(r: Run): [number, number, number, number] {
  return [r.x0 - 0.5, r.baseline - 0.24 * r.size, r.x1 + 0.5, r.baseline + 0.86 * r.size];
}

export interface FontChoice { family: string; bold: boolean; italic: boolean }

/** Windows font files per family: regular, bold, italic, bold italic. */
export const FONT_FILES: Record<string, [string, string, string, string]> = {
  "Arial": ["arial", "arialbd", "ariali", "arialbi"],
  "Times New Roman": ["times", "timesbd", "timesi", "timesbi"],
  "Courier New": ["cour", "courbd", "couri", "courbi"],
  "Calibri": ["calibri", "calibrib", "calibrii", "calibriz"],
  "Verdana": ["verdana", "verdanab", "verdanai", "verdanaz"],
  "Tahoma": ["tahoma", "tahomabd", "tahoma", "tahomabd"],
  "Georgia": ["georgia", "georgiab", "georgiai", "georgiaz"],
  "Segoe UI": ["segoeui", "segoeuib", "segoeuii", "segoeuiz"],
  "Trebuchet MS": ["trebuc", "trebucbd", "trebucit", "trebucbi"],
  "Consolas": ["consola", "consolab", "consolai", "consolaz"],
  "Comic Sans MS": ["comic", "comicbd", "comici", "comicz"],
  "Palatino Linotype": ["pala", "palab", "palai", "palabi"],
  "Constantia": ["constan", "constanb", "constani", "constanz"],
  "Corbel": ["corbel", "corbelb", "corbeli", "corbelz"],
  "Candara": ["candara", "candarab", "candarai", "candaraz"],
  "Impact": ["impact", "impact", "impact", "impact"],
  "Lucida Console": ["lucon", "lucon", "lucon", "lucon"],
};

/** Name fragments (lower case, no spaces) and the Windows family that looks like them. */
const LOOKALIKES: [RegExp, string][] = [
  [/arial|helvetica|liberationsans|nimbussans|roboto|opensans|lato|sourcesans|notosans|inter|dejavusans(?!mono)/, "Arial"],
  [/timesnewroman|times|liberationserif|nimbusrom|dejavuserif|minion|cmr\d|lmroman|garamond|notoserif/, "Times New Roman"],
  [/courier|liberationmono|nimbusmono|dejavusansmono|cmtt|sourcecode/, "Courier New"],
  [/calibri|aptos|carlito/, "Calibri"],
  [/cambria|caladea|georgia/, "Georgia"],
  [/verdana/, "Verdana"],
  [/tahoma/, "Tahoma"],
  [/segoe/, "Segoe UI"],
  [/trebuchet/, "Trebuchet MS"],
  [/consolas/, "Consolas"],
  [/comicsans/, "Comic Sans MS"],
  [/palatino|bookantiqua|palladio/, "Palatino Linotype"],
  [/constantia/, "Constantia"],
  [/corbel/, "Corbel"],
  [/candara/, "Candara"],
  [/impact/, "Impact"],
  [/lucidaconsole/, "Lucida Console"],
];

/** The Windows font that best matches the PDF's font. */
export function matchFont(facts: FontFacts | null, generic?: string): FontChoice {
  const key = (facts?.baseFont ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  let family = LOOKALIKES.find(([re]) => re.test(key))?.[1];
  if (!family) {
    if (facts?.fixedPitch || generic === "monospace") family = "Courier New";
    else if (facts?.serif || generic === "serif") family = "Times New Roman";
    else family = "Arial";
  }
  return { family, bold: !!facts?.bold, italic: !!facts?.italic };
}

export function fontFile(c: FontChoice): string {
  const files = FONT_FILES[c.family] ?? FONT_FILES.Arial;
  return files[(c.bold ? 1 : 0) + (c.italic ? 2 : 0)] + ".ttf";
}

// --- the page's text and fonts -------------------------------------------------

const textCache = new WeakMap<PDFPageProxy, Promise<{ items: TextItem[]; styles: Record<string, { fontFamily?: string }> }>>();

export function pageText(page: PDFPageProxy) {
  let p = textCache.get(page);
  if (!p) {
    p = page.getTextContent({ disableNormalization: true }).then((tc) => ({
      items: tc.items.filter((i): i is TextItem => "str" in i),
      styles: tc.styles as Record<string, { fontFamily?: string }>,
    }));
    textCache.set(page, p);
  }
  return p;
}

const docCache = new WeakMap<Uint8Array, Promise<PDFDocument>>();

/** Which font the PDF itself uses for the letters in the run. */
export async function runFont(bytes: Uint8Array, pageIndex: number, r: Run): Promise<FontFacts | null> {
  const [{ loadForEditing }, { fontInRect }] = await Promise.all([import("./save-pdf"), import("./text-removal")]);
  let doc = docCache.get(bytes);
  if (!doc) {
    doc = loadForEditing(bytes);
    docCache.set(bytes, doc);
  }
  const pdf = await doc;
  const [x0, y0, x1, y1] = removeBox(r);
  return fontInRect(pdf, pdf.getPage(pageIndex), { x0, y0, x1, y1 });
}

// --- colours ------------------------------------------------------------------

/**
 * The text and background colours inside a box on the page's canvas (in
 * screen pixels of the page). The background is the most common colour on
 * the box's edge; the text is the colour furthest from it.
 */
export function sampleColors(canvas: HTMLCanvasElement, box: { left: number; top: number; width: number; height: number }, cssWidth: number): { text: Rgb; bg: Rgb } {
  const k = canvas.width / cssWidth;
  const x = Math.max(0, Math.floor(box.left * k)), y = Math.max(0, Math.floor(box.top * k));
  const w = Math.min(canvas.width - x, Math.ceil(box.width * k)), h = Math.min(canvas.height - y, Math.ceil(box.height * k));
  const fallback = { text: [0, 0, 0] as Rgb, bg: [1, 1, 1] as Rgb };
  if (w < 2 || h < 2) return fallback;
  let data: Uint8ClampedArray;
  try { data = canvas.getContext("2d")!.getImageData(x, y, w, h).data; } catch { return fallback; }
  const px = (i: number): Rgb => [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
  const counts = new Map<string, { n: number; c: Rgb }>();
  const edge = (i: number) => {
    const c = px(i);
    const key = c.map((v) => v >> 3).join(",");
    const e = counts.get(key);
    if (e) e.n++; else counts.set(key, { n: 1, c });
  };
  for (let i = 0; i < w; i++) { edge(i); edge((h - 1) * w + i); }
  for (let j = 0; j < h; j++) { edge(j * w); edge(j * w + w - 1); }
  let bg: Rgb = [255, 255, 255];
  let best = 0;
  for (const { n, c } of counts.values()) if (n > best) { best = n; bg = c; }
  const dist = (c: Rgb) => Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]);
  let text: Rgb = bg[0] + bg[1] + bg[2] > 380 ? [0, 0, 0] : [255, 255, 255];
  let far = 60; // ignore faint anti-aliasing when there is no clear text colour
  for (let i = 0; i < w * h; i++) {
    const c = px(i);
    const d = dist(c);
    if (d > far) { far = d; text = c; }
  }
  const norm = (c: Rgb): Rgb => c.map((v) => Math.round((v / 255) * 1000) / 1000) as Rgb;
  return { text: norm(text), bg: norm(bg) };
}
