import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts, degrees } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { bookletSheets, looksRtl, makeBooklet, padPages, parsePageRange } from "./booklet";

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe("booklet order", () => {
  it("puts 8 pages on two sheets, bound on the left", () => {
    expect(bookletSheets(range(8), { rtl: false, backCoverLast: false, sheetsPerBooklet: 0 })).toEqual([
      { front: [8, 1], back: [2, 7] },
      { front: [6, 3], back: [4, 5] },
    ]);
  });

  it("mirrors each side when bound on the right (Hebrew)", () => {
    expect(bookletSheets(range(8), { rtl: true, backCoverLast: false, sheetsPerBooklet: 0 })).toEqual([
      { front: [1, 8], back: [7, 2] },
      { front: [3, 6], back: [5, 4] },
    ]);
  });

  it("pads with blanks, keeping the back cover last when asked", () => {
    expect(padPages(range(6), false)).toEqual([1, 2, 3, 4, 5, 6, null, null]);
    expect(padPages(range(6), true)).toEqual([1, 2, 3, 4, 5, null, null, 6]);
    expect(padPages(range(4), true)).toEqual([1, 2, 3, 4]);
  });

  it("splits long documents into separate booklets", () => {
    const sheets = bookletSheets(range(16), { rtl: false, backCoverLast: false, sheetsPerBooklet: 2 });
    expect(sheets).toEqual([
      { front: [8, 1], back: [2, 7] },
      { front: [6, 3], back: [4, 5] },
      { front: [16, 9], back: [10, 15] },
      { front: [14, 11], back: [12, 13] },
    ]);
  });
});

describe("page ranges", () => {
  it("reads ranges and rejects bad ones", () => {
    expect(parsePageRange("", 3)).toEqual([1, 2, 3]);
    expect(parsePageRange("2-4, 7", 9)).toEqual([2, 3, 4, 7]);
    expect(parsePageRange("8-", 9)).toEqual([8, 9]);
    expect(parsePageRange("5", 4)).toBeNull();
    expect(parsePageRange("abc", 4)).toBeNull();
  });

  it("detects Hebrew documents", () => {
    expect(looksRtl("שלום עולם, this is mixed")).toBe(false);
    expect(looksRtl("דוח רבעוני לשנת 2026 PDF")).toBe(true);
  });
});

describe("makeBooklet", () => {
  it("places pages two to a landscape sheet, turned pages upright, annotations kept", async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    for (let n = 1; n <= 5; n++) {
      const page = pdf.addPage([595.28, 841.89]);
      page.drawText(`Page ${n}`, { x: 50, y: 780, size: 20, font });
    }
    pdf.getPage(2).setRotation(degrees(90));
    // A printable annotation with an appearance stream, as Folio saves highlights.
    const ap = pdf.context.register(pdf.context.stream("BT /F1 12 Tf 0 0 Td (Noted) Tj ET", {
      Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 20],
      Resources: { Font: { F1: pdf.context.obj({ Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" }) } },
    }));
    const annot = pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "FreeText", Rect: [300, 400, 400, 420], F: 4, AP: { N: ap } }));
    pdf.getPage(0).node.addAnnot(annot);

    const result = await makeBooklet(await pdf.save(), {
      rtl: false, paper: "a4", pages: range(5), backCoverLast: true, sheetsPerBooklet: 0, foldMarks: true, gutter: 0,
    });
    expect(result.sheets).toBe(2);
    expect(result.blanks).toBe(3);

    const doc = await getDocument({ data: result.bytes, useWorkerFetch: false }).promise;
    expect(doc.numPages).toBe(4);
    const read = async (n: number) => {
      const page = await doc.getPage(n);
      expect(page.view[2]).toBeGreaterThan(page.view[3]); // landscape
      const items = (await page.getTextContent()).items as TextItem[];
      return items.filter((i) => i.str.trim()).map((i) => ({ s: i.str, x: i.transform[4], y: i.transform[5], turned: Math.abs(i.transform[1]) > 0.01 }));
    };
    // Front of sheet 1: back cover (page 5) on the left, page 1 on the right.
    const front = await read(1);
    const p5 = front.find((i) => i.s === "Page 5")!;
    const p1 = front.find((i) => i.s === "Page 1")!;
    expect(p5.x).toBeLessThan(421);
    expect(p1.x).toBeGreaterThan(421);
    expect(front.some((i) => i.s === "Noted" && i.x > 421)).toBe(true);
    // Back of sheet 1: page 2 on the left, a blank on the right.
    expect((await read(2)).map((i) => i.s)).toEqual(["Page 2"]);
    // Front of sheet 2: blank | page 3 (turned 90°, so its text runs down the page).
    const p3 = (await read(3)).find((i) => i.s === "Page 3")!;
    expect(p3.x).toBeGreaterThan(421);
    expect(p3.turned).toBe(true);
    expect(p3.y).toBeGreaterThan(0);
    expect(p3.y).toBeLessThan(595.28);
    expect((await read(4)).map((i) => i.s)).toEqual(["Page 4"]);
  });
});
