import {
  PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream,
  StandardFontEmbedder, StandardFonts, type PDFDocument, type PDFObject, type PDFPage,
} from "@cantoo/pdf-lib";
import { IDENTITY, apply, mul, parseContent, rewriteContent, writeOp, type Matrix, type Op, type Operand } from "./pdf-content";

/**
 * Finds the text drawn on a page, letter by letter, and can take letters out
 * of the page for good. Used by "Edit text" (the old words are removed, not
 * just covered) and by redaction.
 *
 * A removed letter is replaced by a gap of the same width, so the text after
 * it on the same line stays where it was.
 */

/** An area in PDF user space (points, origin bottom-left). */
export interface Rect { x0: number; y0: number; x1: number; y1: number }

export interface FontFacts {
  /** The PDF's font name without the subset prefix, e.g. "Calibri-Bold". */
  baseFont: string;
  serif: boolean;
  fixedPitch: boolean;
  bold: boolean;
  italic: boolean;
}

interface FontInfo extends FontFacts {
  /** Byte length of the character code at `i`, or null if it can't be read. */
  codeLen(bytes: Uint8Array, i: number): number | null;
  /** Advance width of a code, in text space units per unit of font size. */
  width(code: number): number;
  /** False when the letters can't be placed (vertical writing, unknown encoding). */
  ok: boolean;
}

interface TextState {
  ctm: Matrix;
  font: FontInfo | null;
  size: number;
  charSpace: number;
  wordSpace: number;
  hScale: number;
  leading: number;
  rise: number;
}

/** What happened to each area asked for. */
export interface RemovalResult {
  /** Letters taken out, per area. */
  removed: number[];
  /** Text in the area that couldn't be taken out (cover it instead), per area. */
  unremovable: number[];
}

const MAX_DEPTH = 8;

const inRect = (r: Rect, p: [number, number]) => p[0] >= r.x0 && p[0] <= r.x1 && p[1] >= r.y0 && p[1] <= r.y1;

// --- reading PDF objects ----------------------------------------------------

function lookup(doc: PDFDocument, obj: PDFObject | undefined): PDFObject | undefined {
  return obj instanceof PDFRef ? doc.context.lookup(obj) : obj;
}

function dictGet(doc: PDFDocument, dict: PDFDict | undefined, key: string): PDFObject | undefined {
  return dict ? lookup(doc, dict.get(PDFName.of(key))) : undefined;
}

const asDict = (o: PDFObject | undefined) => (o instanceof PDFDict ? o : o instanceof PDFStream ? o.dict : undefined);
const asNum = (o: PDFObject | undefined, d = 0) => (o instanceof PDFNumber ? o.asNumber() : d);
const asName = (o: PDFObject | undefined) => (o instanceof PDFName ? o.decodeText() : undefined);

function asArray(doc: PDFDocument, o: PDFObject | undefined): PDFObject[] {
  return o instanceof PDFArray ? o.asArray().map((x) => lookup(doc, x)!) : [];
}

export function streamBytes(s: PDFObject | undefined): Uint8Array {
  if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode();
  const any = s as { getUnencodedContents?: () => Uint8Array; getContents?: () => Uint8Array } | undefined;
  if (any?.getUnencodedContents) return any.getUnencodedContents();
  return any?.getContents?.() ?? new Uint8Array();
}

/** The page's resources, looking up the page tree if the page inherits them. */
function pageResources(doc: PDFDocument, page: PDFPage): PDFDict | undefined {
  let node: PDFDict | undefined = page.node;
  for (let i = 0; node && i < 64; i++) {
    const r = asDict(dictGet(doc, node, "Resources"));
    if (r) return r;
    node = asDict(dictGet(doc, node, "Parent"));
  }
  return undefined;
}

/** The page's content, all its streams joined. */
export function pageContent(doc: PDFDocument, page: PDFPage): Uint8Array {
  const c = dictGet(doc, page.node, "Contents");
  const streams = c instanceof PDFArray ? asArray(doc, c) : c ? [c] : [];
  const parts = streams.map(streamBytes);
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length + 1, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; out[at++] = 0x0a; }
  return out;
}

// --- fonts ---------------------------------------------------------------------

const STANDARD: Record<string, StandardFonts> = {
  Helvetica: StandardFonts.Helvetica, "Helvetica-Bold": StandardFonts.HelveticaBold,
  "Helvetica-Oblique": StandardFonts.HelveticaOblique, "Helvetica-BoldOblique": StandardFonts.HelveticaBoldOblique,
  "Times-Roman": StandardFonts.TimesRoman, "Times-Bold": StandardFonts.TimesRomanBold,
  "Times-Italic": StandardFonts.TimesRomanItalic, "Times-BoldItalic": StandardFonts.TimesRomanBoldItalic,
  Courier: StandardFonts.Courier, "Courier-Bold": StandardFonts.CourierBold,
  "Courier-Oblique": StandardFonts.CourierOblique, "Courier-BoldOblique": StandardFonts.CourierBoldOblique,
  Symbol: StandardFonts.Symbol, ZapfDingbats: StandardFonts.ZapfDingbats,
};

/** Widths of a non-embedded standard font, from its built-in metrics. */
function standardWidths(base: string): ((code: number) => number) | null {
  const clean = base.replace(/^[A-Z]{6}\+/, "");
  const guess = STANDARD[clean]
    ?? (/arial|helvetica/i.test(clean) ? STANDARD[`Helvetica${suffix(clean, "Oblique")}`] : undefined)
    ?? (/times/i.test(clean) ? STANDARD[clean.match(/bold/i) ? (clean.match(/italic/i) ? "Times-BoldItalic" : "Times-Bold") : clean.match(/italic/i) ? "Times-Italic" : "Times-Roman"] : undefined)
    ?? (/courier/i.test(clean) ? STANDARD[`Courier${suffix(clean, "Oblique")}`] : undefined);
  if (!guess) return null;
  const embedder = StandardFontEmbedder.for(guess as unknown as Parameters<typeof StandardFontEmbedder.for>[0]);
  const names = new Map<number, string>();
  for (const cp of embedder.encoding.supportedCodePoints) {
    const g = embedder.encoding.encodeUnicodeCodePoint(cp);
    if (!names.has(g.code)) names.set(g.code, g.name);
  }
  return (code) => {
    const name = names.get(code);
    return ((name && embedder.font.getWidthOfGlyph(name)) || 500) / 1000;
  };
}

function suffix(name: string, italicWord: string) {
  const b = /bold|black|heavy/i.test(name), i = /italic|oblique/i.test(name);
  return b && i ? `-Bold${italicWord}` : b ? "-Bold" : i ? `-${italicWord}` : "";
}

/** Code-space ranges of an embedded CMap: which byte lengths codes have. */
function cmapRanges(data: Uint8Array): { len: number; lo: number; hi: number }[] {
  const text = new TextDecoder("latin1").decode(data);
  const out: { len: number; lo: number; hi: number }[] = [];
  for (const block of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      out.push({ len: m[1].length / 2, lo: parseInt(m[1], 16), hi: parseInt(m[2], 16) });
    }
  }
  return out;
}

function readCode(bytes: Uint8Array, i: number, n: number) {
  let v = 0;
  for (let k = 0; k < n; k++) v = v * 256 + bytes[i + k];
  return v;
}

function fontFacts(doc: PDFDocument, font: PDFDict, descriptor: PDFDict | undefined): FontFacts {
  const baseFont = (asName(dictGet(doc, font, "BaseFont")) ?? "").replace(/^[A-Z]{6}\+/, "");
  const flags = asNum(dictGet(doc, descriptor, "Flags"));
  const weight = asNum(dictGet(doc, descriptor, "FontWeight"));
  const italicAngle = asNum(dictGet(doc, descriptor, "ItalicAngle"));
  return {
    baseFont,
    fixedPitch: !!(flags & 1) || /courier|mono|consol|lucida ?console/i.test(baseFont),
    serif: !!(flags & 2) || /times|serif|georgia|cambria|garamond|palatino|book|minion|constan/i.test(baseFont) && !/sans/i.test(baseFont),
    bold: /bold|black|heavy|semibold|demi/i.test(baseFont) || weight >= 600 || !!(flags & (1 << 18)),
    italic: /italic|oblique/i.test(baseFont) || !!(flags & (1 << 6)) || italicAngle !== 0,
  };
}

function loadFont(doc: PDFDocument, font: PDFDict): FontInfo {
  const subtype = asName(dictGet(doc, font, "Subtype"));
  if (subtype === "Type0") {
    const desc = asDict(asArray(doc, dictGet(doc, font, "DescendantFonts"))[0]);
    const descriptor = asDict(dictGet(doc, desc, "FontDescriptor"));
    const enc = dictGet(doc, font, "Encoding");
    const encName = asName(enc);
    let ok = true;
    let codeLen: FontInfo["codeLen"] = () => 2;
    if (encName) {
      if (/-V$/.test(encName)) ok = false; // vertical writing
      else if (!/^Identity-H$|UCS2|UTF16/.test(encName)) ok = false; // mixed-length CJK encodings
    } else if (enc instanceof PDFStream) {
      const ranges = cmapRanges(streamBytes(enc));
      if (asNum(dictGet(doc, enc.dict, "WMode")) === 1) ok = false;
      if (ranges.length) {
        codeLen = (bytes, i) => {
          for (let n = 1; n <= 4 && i + n <= bytes.length; n++) {
            const v = readCode(bytes, i, n);
            if (ranges.some((r) => r.len === n && v >= r.lo && v <= r.hi)) return n;
          }
          return null;
        };
      }
    } else ok = false;
    const dw = asNum(dictGet(doc, desc, "DW"), 1000);
    const widths = new Map<number, number>();
    const w = asArray(doc, dictGet(doc, desc, "W"));
    for (let i = 0; i < w.length;) {
      const first = asNum(w[i]);
      const next = w[i + 1];
      if (next instanceof PDFArray) {
        asArray(doc, next).forEach((x, k) => widths.set(first + k, asNum(x)));
        i += 2;
      } else {
        const last = asNum(next), width = asNum(w[i + 2]);
        for (let c = first; c <= last && c - first < 65536; c++) widths.set(c, width);
        i += 3;
      }
    }
    return { ...fontFacts(doc, font, descriptor), ok, codeLen, width: (c) => (widths.get(c) ?? dw) / 1000 };
  }

  const descriptor = asDict(dictGet(doc, font, "FontDescriptor"));
  const first = asNum(dictGet(doc, font, "FirstChar"));
  const ws = asArray(doc, dictGet(doc, font, "Widths")).map((x) => asNum(x));
  const missing = asNum(dictGet(doc, descriptor, "MissingWidth"));
  let scale = 1 / 1000;
  if (subtype === "Type3") {
    const m = asArray(doc, dictGet(doc, font, "FontMatrix")).map((x) => asNum(x));
    scale = m.length === 6 ? m[0] : 0.001;
  }
  const facts = fontFacts(doc, font, descriptor);
  const std = ws.length ? null : standardWidths(asName(dictGet(doc, font, "BaseFont")) ?? "");
  return {
    ...facts,
    ok: true,
    codeLen: () => 1,
    width: std ?? ((c) => (ws[c - first] ?? missing) * scale),
  };
}

// --- walking a page ------------------------------------------------------------

interface Glyph { center: [number, number]; font: FontInfo }

interface WalkResult { data?: Uint8Array; resources?: PDFDict }

/** Extra removal for redaction: pictures, drawings and unreadable text under the areas. */
export interface RedactWalk {
  /** Filled with the pictures that overlap an area, numbered in drawing order. */
  imageHits?: ImageHit[];
  /** Replacements for those pictures by number: a new image, or null to drop it. */
  images?: Map<number, PDFRef | null>;
}

/** A picture (image XObject) drawn over an area: its number, object and placement. */
export interface ImageHit { seq: number; ref: PDFRef; ctm: Matrix }

const intersects = (r: Rect, b: Rect) => r.x0 < b.x1 && b.x0 < r.x1 && r.y0 < b.y1 && b.y0 < r.y1;

/** How much of `b` (by width and height) lies inside `r`, 0..1. */
function overlapShare(r: Rect, b: Rect): number {
  const w = Math.min(r.x1, b.x1) - Math.max(r.x0, b.x0), h = Math.min(r.y1, b.y1) - Math.max(r.y0, b.y0);
  if (w <= 0 || h <= 0) return 0;
  return Math.min(w / Math.max(b.x1 - b.x0, 1e-6), h / Math.max(b.y1 - b.y0, 1e-6));
}

/** Keys of a marked-content property list that carry a second copy of the text. */
const TEXT_KEYS = ["ActualText", "Alt", "E"];

function boxOf(m: Matrix, x0: number, y0: number, x1: number, y1: number): Rect {
  const pts = [apply(m, x0, y0), apply(m, x1, y0), apply(m, x0, y1), apply(m, x1, y1)];
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

class Walker {
  private fonts = new Map<PDFObject, FontInfo>();
  removed: number[];
  unremovable: number[];
  found: Glyph[] = [];
  private imageSeq = 0;

  constructor(private doc: PDFDocument, private rects: Rect[], private remove: boolean, private redact?: RedactWalk) {
    this.removed = rects.map(() => 0);
    this.unremovable = rects.map(() => 0);
  }

  private font(res: PDFDict | undefined, name: string): FontInfo | null {
    const ref = asDict(dictGet(this.doc, res, "Font"))?.get(PDFName.of(name));
    const dict = asDict(lookup(this.doc, ref));
    if (!dict || !ref) return null;
    let f = this.fonts.get(ref);
    if (!f) {
      try { f = loadFont(this.doc, dict); } catch { return null; }
      this.fonts.set(ref, f);
    }
    return f;
  }

  private hit(p: [number, number]) {
    return this.rects.findIndex((r) => inRect(r, p));
  }

  /** Walk one content stream. Returns the rewritten stream and resources if anything changed. */
  walk(data: Uint8Array, res: PDFDict | undefined, ctm0: Matrix, depth = 0): WalkResult {
    const ops = parseContent(data);
    const replace = new Map<number, string>();
    const newForms = new Map<string, PDFRef>();
    const stack: TextState[] = [];
    let gs: TextState = { ctm: ctm0, font: null, size: 0, charSpace: 0, wordSpace: 0, hScale: 1, leading: 0, rise: 0 };
    let tm: Matrix = IDENTITY;
    let tlm: Matrix = IDENTITY;
    const n = (a: Operand | undefined) => (typeof a === "number" ? a : 0);
    let unreadableHit = false;
    // Open marked-content sequences. One that carries a copy of its text
    // (ActualText, Alt, E) and had something removed loses its properties,
    // or the "hidden" copy would still be readable after redaction.
    const marked: { index: number; tag: string; text: boolean; dirty: boolean }[] = [];
    const touched = () => { for (const m of marked) m.dirty = true; };
    // Pictures swapped or dropped here, and names still drawn as they are.
    const goneNames = new Set<string>();
    const keptNames = new Set<string>();
    // The path being built (redaction removes small drawings under an area).
    let pathStart = -1;
    let pathBox: Rect | null = null;
    let clipping = false;
    const addPoint = (x: number, y: number) => {
      const [px, py] = apply(gs.ctm, x, y);
      pathBox = pathBox ? { x0: Math.min(pathBox.x0, px), y0: Math.min(pathBox.y0, py), x1: Math.max(pathBox.x1, px), y1: Math.max(pathBox.y1, py) } : { x0: px, y0: py, x1: px, y1: py };
    };

    const nextLine = (tx: number, ty: number) => {
      tlm = mul([1, 0, 0, 1, tx, ty], tlm);
      tm = tlm;
    };

    /** Lay out one string; returns its letters (with byte ranges), or null if it can't be read. */
    const layout = (str: Uint8Array) => {
      const f = gs.font;
      if (!f?.ok) return null;
      const out: { start: number; end: number; tx: number; center: [number, number]; box: Rect }[] = [];
      for (let i = 0; i < str.length;) {
        const len = f.codeLen(str, i);
        if (!len) return null;
        const code = readCode(str, i, len);
        const w0 = f.width(code);
        const tx = (w0 * gs.size + gs.charSpace + (len === 1 && code === 32 ? gs.wordSpace : 0)) * gs.hScale;
        const m = mul(tm, gs.ctm);
        const center = apply(m, (w0 * gs.size * gs.hScale) / 2, gs.rise + 0.35 * gs.size);
        // Where the letter may be drawn: its advance, widened a little on both
        // sides for fonts whose shapes stick out (or whose widths are wrong).
        const adv = Math.max(Math.abs(w0), 0.5) * gs.size * gs.hScale;
        const box = boxOf(m, -0.2 * Math.abs(gs.size), gs.rise - 0.25 * gs.size, adv + 0.1 * Math.abs(gs.size), gs.rise + 0.9 * gs.size);
        out.push({ start: i, end: i + len, tx, center, box });
        tm = mul([1, 0, 0, 1, tx, 0], tm);
        i += len;
      }
      return out;
    };

    /** Show a TJ-style list; returns the new list if letters were taken out. */
    const show = (items: Operand[]): Operand[] | null => {
      const start = apply(mul(tm, gs.ctm), 0, gs.rise + 0.35 * gs.size);
      const out: Operand[] = [];
      let changed = false;
      let unreadable = false;
      const pushGap = (v: number) => {
        const last = out[out.length - 1];
        if (typeof last === "number") out[out.length - 1] = last + v;
        else out.push(v);
      };
      for (const item of items) {
        if (typeof item === "number") {
          tm = mul([1, 0, 0, 1, (-item / 1000) * gs.size * gs.hScale, 0], tm);
          pushGap(item);
          continue;
        }
        if (!item || typeof item !== "object" || !("str" in item)) continue;
        const glyphs = layout(item.str);
        if (!glyphs) { unreadable = true; out.push(item); continue; }
        let keep: number[] = [];
        const flush = () => {
          if (keep.length) out.push({ str: Uint8Array.from(keep), hex: true });
          keep = [];
        };
        for (const g of glyphs) {
          // Redaction takes any letter that reaches into an area, not just
          // those centred in it: a half-covered letter could still be read.
          const r = this.redact ? this.rects.findIndex((x) => inRect(x, g.center) || overlapShare(x, g.box) >= 0.3) : this.hit(g.center);
          if (r >= 0 && gs.font) this.found.push({ center: g.center, font: gs.font });
          if (r >= 0 && this.remove && gs.size !== 0 && gs.hScale !== 0) {
            flush();
            pushGap((-g.tx / (gs.size * gs.hScale)) * 1000);
            this.removed[r]++;
            changed = true;
          } else {
            keep.push(...item.str.subarray(g.start, g.end));
          }
        }
        flush();
      }
      unreadableHit = false;
      if (unreadable) {
        const r = this.hit(start);
        if (r >= 0) { this.unremovable[r]++; unreadableHit = true; }
      }
      return changed ? out : null;
    };

    ops.forEach((o: Op, i) => {
      const a = o.args;
      switch (o.op) {
        case "q": stack.push({ ...gs }); break;
        case "Q": if (stack.length) gs = stack.pop()!; break;
        case "cm": if (a.length === 6) gs = { ...gs, ctm: mul(a.map(n) as Matrix, gs.ctm) }; break;
        case "BT": tm = tlm = IDENTITY; break;
        case "Tf": {
          const name = a[0] && typeof a[0] === "object" && "name" in a[0] ? a[0].name : "";
          gs = { ...gs, font: this.font(res, name), size: n(a[1]) };
          break;
        }
        case "Tc": gs = { ...gs, charSpace: n(a[0]) }; break;
        case "Tw": gs = { ...gs, wordSpace: n(a[0]) }; break;
        case "Tz": gs = { ...gs, hScale: n(a[0]) / 100 }; break;
        case "TL": gs = { ...gs, leading: n(a[0]) }; break;
        case "Ts": gs = { ...gs, rise: n(a[0]) }; break;
        case "Td": nextLine(n(a[0]), n(a[1])); break;
        case "TD": gs = { ...gs, leading: -n(a[1]) }; nextLine(n(a[0]), n(a[1])); break;
        case "Tm": if (a.length === 6) { tlm = a.map(n) as Matrix; tm = tlm; } break;
        case "T*": nextLine(0, -gs.leading); break;
        case "Tj": case "TJ": case "'": case '"': {
          let prefix = "";
          if (o.op === "'") { nextLine(0, -gs.leading); prefix = "T* "; }
          if (o.op === '"') {
            gs = { ...gs, wordSpace: n(a[0]), charSpace: n(a[1]) };
            nextLine(0, -gs.leading);
            prefix = `${writeOp("Tw", [a[0]])} ${writeOp("Tc", [a[1]])} T* `;
          }
          const arg = a[a.length - 1];
          const items = o.op === "TJ" ? (Array.isArray(arg) ? arg : []) : [arg];
          const result = show(items);
          // Redaction: text that can't be taken out letter by letter goes whole.
          if (this.redact && unreadableHit) { replace.set(i, prefix); touched(); }
          else if (result) { replace.set(i, prefix + writeOp("TJ", [result])); touched(); }
          break;
        }
        case "BMC": marked.push({ index: i, tag: "", text: false, dirty: false }); break;
        case "BDC": {
          const tag = a[0] && typeof a[0] === "object" && "name" in a[0] ? a[0].name : "Span";
          const p = a[1];
          let text = false;
          if (p && typeof p === "object" && "dict" in p) text = TEXT_KEYS.some((k) => p.dict.has(k));
          else if (p && typeof p === "object" && "name" in p) {
            const props = asDict(dictGet(this.doc, asDict(dictGet(this.doc, res, "Properties")), p.name));
            text = !!props && TEXT_KEYS.some((k) => props.has(PDFName.of(k)));
          }
          marked.push({ index: i, tag, text, dirty: false });
          break;
        }
        case "EMC": {
          const m = marked.pop();
          if (m && this.redact && m.text && m.dirty) replace.set(m.index, writeOp("BMC", [{ name: m.tag }]));
          break;
        }
        case "m": case "l": if (pathStart < 0) { pathStart = i; clipping = false; } addPoint(n(a[0]), n(a[1])); break;
        case "c": if (pathStart < 0) pathStart = i; addPoint(n(a[0]), n(a[1])); addPoint(n(a[2]), n(a[3])); addPoint(n(a[4]), n(a[5])); break;
        case "v": case "y": if (pathStart < 0) pathStart = i; addPoint(n(a[0]), n(a[1])); addPoint(n(a[2]), n(a[3])); break;
        case "re": {
          if (pathStart < 0) { pathStart = i; clipping = false; }
          const [x, y, w, h] = [n(a[0]), n(a[1]), n(a[2]), n(a[3])];
          addPoint(x, y); addPoint(x + w, y + h); addPoint(x + w, y); addPoint(x, y + h);
          break;
        }
        case "h": break;
        case "W": case "W*": clipping = true; break;
        case "S": case "s": case "f": case "F": case "f*": case "B": case "B*": case "b": case "b*": case "n": {
          const box: Rect | null = pathBox;
          if (this.redact && box && !clipping && o.op !== "n" && pathStart >= 0) {
            // A drawing mostly under an area (a signature, a stamp) is removed;
            // big shapes crossing it (table lines, backgrounds) stay, covered by the box.
            const area = (r: Rect) => Math.max(0, r.x1 - r.x0) * Math.max(0, r.y1 - r.y0);
            const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
            const under = this.rects.some((r) => intersects(r, box) && (inRect(r, [cx, cy]) || area(box) <= area(r) * 2));
            if (under) { for (let k = pathStart; k <= i; k++) replace.set(k, ""); touched(); }
          }
          pathStart = -1;
          pathBox = null;
          clipping = false;
          break;
        }
        case "BI": {
          // Inline picture: dropped if it overlaps an area.
          if (this.redact && this.rects.some((r) => intersects(r, boxOf(gs.ctm, 0, 0, 1, 1)))) { replace.set(i, ""); touched(); }
          break;
        }
        case "gs": {
          const name = a[0] && typeof a[0] === "object" && "name" in a[0] ? a[0].name : "";
          const ext = asDict(dictGet(this.doc, asDict(dictGet(this.doc, res, "ExtGState")), name));
          const f = asArray(this.doc, dictGet(this.doc, ext, "Font"));
          if (f.length === 2 && f[0] instanceof PDFDict) {
            gs = { ...gs, font: loadFont(this.doc, f[0]), size: asNum(f[1]) };
          }
          break;
        }
        case "Do": {
          if (depth >= MAX_DEPTH) break;
          const name = a[0] && typeof a[0] === "object" && "name" in a[0] ? a[0].name : "";
          const xobjects = asDict(dictGet(this.doc, res, "XObject"));
          const ref = xobjects?.get(PDFName.of(name));
          const form = lookup(this.doc, ref);
          if (form instanceof PDFStream && asName(dictGet(this.doc, form.dict, "Subtype")) === "Image") {
            const seq = this.imageSeq++;
            const box = boxOf(gs.ctm, 0, 0, 1, 1);
            if (!this.redact || !(ref instanceof PDFRef) || !this.rects.some((r) => intersects(r, box))) {
              keptNames.add(name);
              break;
            }
            this.redact.imageHits?.push({ seq, ref, ctm: gs.ctm });
            touched();
            const swap = this.redact.images?.get(seq);
            if (swap === null) { replace.set(i, ""); goneNames.add(name); }
            else if (swap) {
              const newName = `FolioRedacted${seq}`;
              newForms.set(newName, swap);
              replace.set(i, writeOp("Do", [{ name: newName }]));
              goneNames.add(name);
            } else keptNames.add(name);
            break;
          }
          if (!(form instanceof PDFStream) || asName(dictGet(this.doc, form.dict, "Subtype")) !== "Form") break;
          const m = asArray(this.doc, dictGet(this.doc, form.dict, "Matrix")).map((x) => asNum(x));
          const formCtm = mul(m.length === 6 ? (m as Matrix) : IDENTITY, gs.ctm);
          const formRes = asDict(dictGet(this.doc, form.dict, "Resources")) ?? res;
          const result = this.walk(streamBytes(form), formRes, formCtm, depth + 1);
          if (result.data) {
            touched();
            // A changed copy of the form, used only here (others may share the original).
            const copy = this.doc.context.flateStream(result.data);
            for (const [k, v] of form.dict.entries()) {
              const key = k.decodeText();
              if (key !== "Length" && key !== "Filter" && key !== "DecodeParms") copy.dict.set(k, v);
            }
            if (result.resources) copy.dict.set(PDFName.of("Resources"), result.resources);
            newForms.set(name, this.doc.context.register(copy));
          }
          break;
        }
      }
    });

    // Sequences left open at the end of the stream.
    for (const m of marked) if (this.redact && m.text && m.dirty) replace.set(m.index, writeOp("BMC", [{ name: m.tag }]));
    const out: WalkResult = {};
    if (replace.size) out.data = rewriteContent(data, ops, replace);
    const unused = [...goneNames].filter((k) => !keptNames.has(k));
    if ((newForms.size || unused.length) && res) {
      const xobjects = asDict(dictGet(this.doc, res, "XObject")) ?? this.doc.context.obj({});
      const newX = xobjects.clone(this.doc.context);
      for (const [k, ref] of newForms) newX.set(PDFName.of(k), ref);
      // The original of a blacked-out picture must not stay in the file through this page.
      for (const k of unused) newX.delete(PDFName.of(k));
      const newRes = res.clone(this.doc.context);
      newRes.set(PDFName.of("XObject"), newX);
      out.resources = newRes;
      out.data ??= data;
    }
    return out;
  }
}

/**
 * Take out every letter whose middle is inside one of `rects` on `page`.
 * The page gets one new content stream; nothing else in the file changes.
 */
export function removeText(doc: PDFDocument, page: PDFPage, rects: Rect[]): RemovalResult {
  const w = new Walker(doc, rects, true);
  if (!rects.length) return { removed: [], unremovable: [] };
  const result = w.walk(pageContent(doc, page), pageResources(doc, page), IDENTITY);
  if (result.data) {
    page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(result.data)));
  }
  if (result.resources) page.node.set(PDFName.of("Resources"), result.resources);
  return { removed: w.removed, unremovable: w.unremovable };
}

/** The font most of the letters inside `rect` are drawn in. */
export function fontInRect(doc: PDFDocument, page: PDFPage, rect: Rect): FontFacts | null {
  const w = new Walker(doc, [rect], false);
  w.walk(pageContent(doc, page), pageResources(doc, page), IDENTITY);
  const counts = new Map<FontInfo, number>();
  for (const g of w.found) counts.set(g.font, (counts.get(g.font) ?? 0) + 1);
  let best: FontInfo | null = null;
  for (const [f, c] of counts) if (!best || c > counts.get(best)!) best = f;
  if (!best) return null;
  const { baseFont, serif, fixedPitch, bold, italic } = best;
  return { baseFont, serif, fixedPitch, bold, italic };
}

/**
 * Redaction of one page: letters, pictures and drawings under the areas are
 * removed. Pass the result of a first call (with `imageHits`) and the new
 * pictures (with `images`) to replace the pictures too.
 */
export function redactPage(doc: PDFDocument, page: PDFPage, rects: Rect[], opts: RedactWalk): RemovalResult {
  const w = new Walker(doc, rects, true, opts);
  if (!rects.length) return { removed: [], unremovable: [] };
  const result = w.walk(pageContent(doc, page), pageResources(doc, page), IDENTITY);
  if (opts.images) {
    if (result.data) page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(result.data)));
    if (result.resources) page.node.set(PDFName.of("Resources"), result.resources);
  }
  return { removed: w.removed, unremovable: w.unremovable };
}
