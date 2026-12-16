import fontkit from "@cantoo/fontkit";
import { StandardFonts, degrees, rgb, type PDFDocument, type PDFFont, type PDFPage } from "@cantoo/pdf-lib";
import type { Annot } from "./annotate";
import { removeText } from "./text-removal";
import { fontFile, type FontChoice } from "./text-edit";
import { axes, boxHeight, lineOrigin, PAD } from "./textbox";

/**
 * Writing "Edit text" changes into a PDF: the old letters are taken out of
 * the page (see text-removal.ts) and the new text is written in their place
 * as real, selectable text, in the Windows font closest to the original.
 */

// --- right-to-left text ----------------------------------------------------------

export const RTL_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const LTR_CHAR = /[\p{L}\p{N}]/u;

/**
 * Split a line into runs of one direction, in the order they appear on the
 * page from left to right. Hebrew (or Arabic) runs keep their letters in
 * reading order; the font engine lays them out right to left.
 */
export function bidiRuns(text: string): { text: string; rtl: boolean }[] {
  const chars = [...text];
  const type = chars.map((c) => (RTL_CHAR.test(c) ? "R" : LTR_CHAR.test(c) ? "L" : "N"));
  const firstStrong = type.find((t) => t !== "N");
  const base = firstStrong === "R" ? "R" : "L";
  if (!type.includes("R")) return text ? [{ text, rtl: false }] : [];
  // Neutral characters (spaces, punctuation) take the direction around them.
  const resolved = type.map((t, i) => {
    if (t !== "N") return t;
    let a = i - 1, b = i + 1;
    while (a >= 0 && type[a] === "N") a--;
    while (b < type.length && type[b] === "N") b++;
    const before = a >= 0 ? type[a] : base, after = b < type.length ? type[b] : base;
    return before === after ? before : base;
  });
  const runs: { text: string; rtl: boolean }[] = [];
  chars.forEach((c, i) => {
    const rtl = resolved[i] === "R";
    const last = runs[runs.length - 1];
    if (last && last.rtl === rtl) last.text += c;
    else runs.push({ text: c, rtl });
  });
  return base === "R" ? runs.reverse() : runs;
}

const MIRROR: Record<string, string> = { "(": ")", ")": "(", "[": "]", "]": "[", "{": "}", "}": "{", "<": ">", ">": "<" };

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * A right-to-left run reversed for drawing left to right: letter by letter,
 * each with its vowel points and marks kept after it, brackets mirrored.
 */
export function visualOrder(text: string): string {
  return [...graphemes.segment(text)].map((g) => MIRROR[g.segment] ?? g.segment).reverse().join("");
}

// --- writing --------------------------------------------------------------------

/** Gets a Windows font file's bytes (null when it isn't available). */
export type FontLoader = (file: string) => Promise<Uint8Array | null>;

const STANDARD_FALLBACK: Record<string, StandardFonts[]> = {
  sans: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
  serif: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
  mono: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
};

export class Fonts {
  private cache = new Map<string, Promise<PDFFont | null>>();
  private parsed = new Map<string, { hasGlyphForCodePoint(cp: number): boolean } | null>();
  /** Fonts whose layout tables make fontkit put right-to-left text in visual order itself. */
  private ordersRtl = new WeakMap<PDFFont, boolean>();

  constructor(private pdf: PDFDocument, private load: FontLoader) {
    pdf.registerFontkit(fontkit);
  }

  private async bytes(file: string) {
    try { return await this.load(file); } catch { return null; }
  }

  /** A font for `text`: the chosen one if it has every letter, else Arial or Segoe UI. */
  async forText(choice: FontChoice, text: string): Promise<PDFFont> {
    const cps = [...text].map((c) => c.codePointAt(0)!).filter((cp) => cp > 32);
    const tries = [choice, { ...choice, family: "Arial" }, { ...choice, family: "Segoe UI" }, { ...choice, family: "Times New Roman" }];
    for (const c of tries) {
      const file = fontFile(c);
      if (!this.parsed.has(file)) {
        const data = await this.bytes(file);
        let face: { hasGlyphForCodePoint(cp: number): boolean } | null = null;
        if (data) try { face = fontkit.create(data) as unknown as typeof face; } catch { face = null; }
        this.parsed.set(file, face);
        if (face && data) this.cache.set(file, this.pdf.embedFont(data, { subset: true }));
      }
      const face = this.parsed.get(file);
      if (face && cps.every((cp) => face.hasGlyphForCodePoint(cp))) {
        const f = await this.cache.get(file);
        if (f) {
          // fontkit reverses right-to-left runs only in its OpenType/AAT layout
          // engines, which run only for fonts with GSUB, GPOS or morx tables.
          // Many Hebrew fonts have none, and their text came out backwards.
          if (!this.ordersRtl.has(f)) {
            const t = face as unknown as { GSUB?: unknown; GPOS?: unknown; morx?: unknown };
            let engine = false;
            try { engine = !!(t.morx || t.GSUB || t.GPOS); } catch { engine = false; }
            this.ordersRtl.set(f, engine);
          }
          return f;
        }
      }
    }
    // No Windows fonts (not on Windows): PDF's built-in fonts, Latin letters only.
    const kind = choice.family === "Courier New" || choice.family === "Consolas" || choice.family === "Lucida Console" ? "mono"
      : ["Times New Roman", "Georgia", "Palatino Linotype", "Constantia"].includes(choice.family) ? "serif" : "sans";
    const name = STANDARD_FALLBACK[kind][(choice.bold ? 1 : 0) + (choice.italic ? 2 : 0)];
    const key = `std:${name}`;
    if (!this.cache.has(key)) this.cache.set(key, this.pdf.embedFont(name));
    const f = (await this.cache.get(key))!;
    this.ordersRtl.set(f, false);
    try { f.encodeText(text); } catch {
      throw new Error("this text needs a Windows font that isn't available on this computer");
    }
    return f;
  }

  /**
   * A run's characters in the order to hand to `font`: reading order where
   * the font engine lays right-to-left text out itself, else already
   * reversed (with brackets mirrored) so it reads right to left on the page.
   */
  glyphOrder(text: string, rtl: boolean, font: PDFFont): string {
    if (!rtl || (RTL_CHAR.test(text) && this.ordersRtl.get(font))) return text;
    return visualOrder(text);
  }
}

/** Write the text edits among `annots` into `pdf`. */
export async function applyTextEdits(pdf: PDFDocument, annots: Annot[], load: FontLoader): Promise<void> {
  const list = annots.filter((a) => a.kind === "textedit" && a.edit);
  if (!list.length) return;
  const fonts = new Fonts(pdf, load);
  const pages = pdf.getPages();
  const byPage = new Map<number, Annot[]>();
  for (const a of list) byPage.set(a.page, [...(byPage.get(a.page) ?? []), a]);
  for (const [n, edits] of byPage) {
    const page = pages[n - 1];
    if (!page) continue;
    const result = removeText(pdf, page, edits.map((a) => {
      const [x0, y0, x1, y1] = a.edit!.remove;
      return { x0, y0, x1, y1 };
    }));
    for (const [i, a] of edits.entries()) {
      const e = a.edit!;
      if (result.unremovable[i] > 0) {
        // Some of the old text couldn't be taken out: cover it instead.
        const [x0, y0, x1, y1] = e.cover;
        page.drawRectangle({ x: x0, y: y0, width: x1 - x0, height: y1 - y0, color: rgb(...e.bg) });
      }
      const text = e.text.replace(/\s+$/, "");
      if (!text) continue;
      const runs = bidiRuns(text);
      const drawn: { text: string; font: PDFFont; width: number }[] = [];
      for (const r of runs) {
        const font = await fonts.forText(e.font, r.text);
        const t = fonts.glyphOrder(r.text, r.rtl, font);
        drawn.push({ text: t, font, width: font.widthOfTextAtSize(t, e.size) });
      }
      const total = drawn.reduce((s, d) => s + d.width, 0);
      let x = e.rtl ? e.right - total : e.x;
      for (const d of drawn) {
        page.drawText(d.text, { x, y: e.baseline, size: e.size, font: d.font, color: rgb(...a.color) });
        x += d.width;
      }
    }
  }
}

/** A line laid out in PDF fonts: its pieces (in left-to-right order) and total width. */
async function layoutLine(fonts: Fonts, choice: FontChoice, text: string, size: number) {
  const drawn: { text: string; font: PDFFont; width: number }[] = [];
  for (const r of bidiRuns(text)) {
    const font = await fonts.forText(choice, r.text);
    const t = fonts.glyphOrder(r.text, r.rtl, font);
    drawn.push({ text: t, font, width: font.widthOfTextAtSize(t, size) });
  }
  return { drawn, width: drawn.reduce((s, d) => s + d.width, 0) };
}

/** Write the text boxes among `annots` into their pages as real text. */
export async function applyTextBoxes(pdf: PDFDocument, annots: Annot[], load: FontLoader): Promise<void> {
  const list = annots.filter((a) => a.kind === "textbox" && a.tb && a.tb.text.trim());
  if (!list.length) return;
  const fonts = new Fonts(pdf, load);
  const pages = pdf.getPages();
  for (const a of list) {
    const tb = a.tb!;
    const page: PDFPage | undefined = pages[a.page - 1];
    if (!page) continue;
    const choice: FontChoice = { family: tb.family, bold: tb.bold, italic: tb.italic };
    const lines = await Promise.all(tb.lines.map((l) => layoutLine(fonts, choice, l, tb.size)));
    // A saved line can come out a little wider than on screen (font hinting, a fallback
    // font for some letters); widen the box rather than let text stick out of its background.
    const width = Math.max(tb.width ?? 0, tb.size, ...lines.map((l) => l.width));
    const { u, d } = axes(tb.angle);
    if (tb.bg || tb.border) {
      const h = boxHeight(tb);
      // Bottom-left corner of the padded box; the rectangle turns around it.
      const x = tb.at[0] + d[0] * (h + PAD) - u[0] * PAD, y = tb.at[1] + d[1] * (h + PAD) - u[1] * PAD;
      page.drawRectangle({
        x, y, width: width + 2 * PAD, height: h + 2 * PAD, rotate: degrees(tb.angle),
        ...(tb.bg ? { color: rgb(...tb.bg) } : {}),
        ...(tb.border ? { borderColor: rgb(...tb.border), borderWidth: 0.75 } : {}),
      });
    }
    lines.forEach((line, i) => {
      let [x, y] = lineOrigin(tb, i, line.width, width);
      for (const piece of line.drawn) {
        page.drawText(piece.text, { x, y, size: tb.size, font: piece.font, color: rgb(...a.color), rotate: degrees(tb.angle) });
        x += u[0] * piece.width;
        y += u[1] * piece.width;
      }
    });
  }
}
