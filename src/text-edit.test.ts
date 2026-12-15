import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import type { Annot } from "./annotate";
import { buildPdf } from "./save-pdf";
import { coverBox, findRun, fontFile, matchFont, removeBox } from "./text-edit";
import { bidiRuns } from "./text-edit-pdf";

async function items(bytes: Uint8Array) {
  const doc = await getDocument({ data: bytes.slice(), useWorkerFetch: false }).promise;
  const tc = await (await doc.getPage(1)).getTextContent();
  return (tc.items as TextItem[]).filter((i) => i.str.trim());
}

const noFonts = async () => null;

describe("matchFont", () => {
  it("maps PDF font names to Windows fonts", () => {
    expect(matchFont({ baseFont: "Calibri-Bold", serif: false, fixedPitch: false, bold: true, italic: false })).toEqual({ family: "Calibri", bold: true, italic: false });
    expect(matchFont({ baseFont: "TimesNewRomanPS-ItalicMT", serif: true, fixedPitch: false, bold: false, italic: true }).family).toBe("Times New Roman");
    expect(matchFont({ baseFont: "Helvetica", serif: false, fixedPitch: false, bold: false, italic: false }).family).toBe("Arial");
    expect(matchFont({ baseFont: "Unknown", serif: true, fixedPitch: false, bold: false, italic: false }).family).toBe("Times New Roman");
    expect(matchFont(null, "monospace").family).toBe("Courier New");
  });

  it("names the font file", () => {
    expect(fontFile({ family: "Arial", bold: true, italic: true })).toBe("arialbi.ttf");
    expect(fontFile({ family: "Nope", bold: false, italic: false })).toBe("arial.ttf");
  });
});

describe("bidiRuns", () => {
  it("leaves left-to-right text alone", () => {
    expect(bidiRuns("Hello 123")).toEqual([{ text: "Hello 123", rtl: false }]);
  });
  it("orders Hebrew with numbers and English from left to right", () => {
    // Reading order: שלום, then 2024, then עולם; on the page עולם is leftmost.
    // Each Hebrew run keeps reading order; the font engine lays it out right to left.
    expect(bidiRuns("שלום 2024 עולם")).toEqual([
      { text: " עולם", rtl: true },
      { text: "2024", rtl: false },
      { text: "שלום ", rtl: true },
    ]);
  });
});

describe("findRun", () => {
  const t = (str: string, x: number, y: number, w: number, fontName = "f1", dir = "ltr") =>
    ({ str, transform: [12, 0, 0, 12, x, y], width: w, height: 12, dir, fontName, hasEOL: false }) as TextItem;

  it("joins the pieces of the clicked line", () => {
    const run = findRun([t("Total", 50, 700, 30), t("due:", 84, 700, 24), t("Other line", 50, 680, 60), t("far away", 400, 700, 50)], 60, 704);
    expect(run?.text).toBe("Total due:");
    expect(run?.x0).toBe(50);
    expect(run?.x1).toBe(108);
  });

  it("returns null away from text", () => {
    expect(findRun([t("Hi", 50, 700, 12)], 300, 300)).toBeNull();
  });
});

describe("saving a text edit", () => {
  async function sample() {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([600, 800]);
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    page.drawText("Invoice total: 100 USD", { x: 50, y: 700, size: 14, font });
    page.drawText("Thank you", { x: 50, y: 680, size: 14, font });
    return pdf.save();
  }

  function edit(text: string, original: string, x0: number, x1: number, baseline: number, size: number): Annot {
    const run = { text: original, x0, x1, baseline, size, rtl: false, fontName: "f" };
    return {
      id: 1, page: 1, kind: "textedit", color: [0, 0, 0],
      edit: { text, original, x: x0, right: x1, baseline, size, font: { family: "Arial", bold: false, italic: false }, rtl: false, remove: removeBox(run), cover: coverBox(run), bg: [1, 1, 1] },
    };
  }

  it("replaces the old line with real text", async () => {
    const bytes = await sample();
    const before = await items(bytes);
    const line = before.find((i) => i.str.startsWith("Invoice"))!;
    const out = await buildPdf(bytes, [edit("Invoice total: 250 USD", line.str, 50, 50 + line.width, 700, 14)], noFonts);
    const after = (await items(out)).map((i) => i.str);
    expect(after.join("|")).toContain("Invoice total: 250 USD");
    expect(after.join("|")).not.toContain("100");
    expect(after.join("|")).toContain("Thank you");
  });

  const ttf = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
  it.runIf(existsSync(ttf))("writes Hebrew with a font that has it", async () => {
    const bytes = await sample();
    const fonts = async () => new Uint8Array(readFileSync(ttf));
    const out = await buildPdf(bytes, [edit("שלום עולם", "Thank you", 50, 115, 680, 14)], fonts);
    const after = (await items(out)).map((i) => i.str).join("|");
    expect(after).toContain("שלום");
    expect(after).not.toContain("Thank you");
  });
});
