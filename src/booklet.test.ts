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

describe("makeBooklet with other PDFs", () => {
  /** A page made the way most PDF tools write them: one content stream, not an array. */
  function rawPage(pdf: PDFDocument, content: string | null, extra: Record<string, unknown> = {}) {
    const font = pdf.context.obj({ Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" });
    const dict: Record<string, unknown> = { Type: "Page", MediaBox: [0, 0, 400, 600], Resources: { Font: { F1: font } }, ...extra };
    if (content != null) dict.Contents = pdf.context.register(pdf.context.stream(content));
    const ref = pdf.context.register(pdf.context.obj(dict as never));
    pdf.catalog.Pages().pushLeafNode(ref);
    return ref;
  }
  const annot = (pdf: PDFDocument, text: string, rect: number[], extra: Record<string, unknown> = {}) => {
    const ap = pdf.context.register(pdf.context.stream(`BT /F1 10 Tf 2 4 Td (${text}) Tj ET`, {
      Type: "XObject", Subtype: "Form", BBox: [0, 0, rect[2] - rect[0], rect[3] - rect[1]],
      Resources: { Font: { F1: pdf.context.obj({ Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" }) } },
    }));
    return { ap, ref: pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "FreeText", Rect: rect, F: 4, AP: { N: ap }, ...extra } as never)) };
  };

  it("keeps printable annotations on single-stream and empty pages, skips hidden ones, uses check box states", async () => {
    const pdf = await PDFDocument.create();
    const a1 = annot(pdf, "OnSingle", [50, 300, 200, 320]);
    const hidden = annot(pdf, "NotPrinted", [50, 200, 200, 220], { F: 0 });
    rawPage(pdf, "BT /F1 14 Tf 40 550 Td (Single stream) Tj ET", { Annots: [a1.ref, hidden.ref] });
    const a2 = annot(pdf, "OnEmpty", [50, 300, 200, 320]);
    rawPage(pdf, null, { Annots: [a2.ref] });
    // A check box: the appearance to print is the one named by /AS.
    const on = annot(pdf, "Ticked", [50, 300, 200, 320]).ap;
    const off = annot(pdf, "Unticked", [50, 300, 200, 320]).ap;
    const box = pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "Widget", Rect: [50, 300, 200, 320], F: 4, AS: "Yes", AP: { N: { Yes: on, Off: off } } } as never));
    rawPage(pdf, "BT /F1 14 Tf 40 550 Td (Form page) Tj ET", { Annots: [box] });
    rawPage(pdf, "BT /F1 14 Tf 40 550 Td (Last) Tj ET");

    const result = await makeBooklet(await pdf.save({ addDefaultPage: false }), {
      rtl: false, paper: "letter", pages: range(4), backCoverLast: false, sheetsPerBooklet: 0, foldMarks: false, gutter: 28,
    });
    const doc = await getDocument({ data: result.bytes, useWorkerFetch: false }).promise;
    const words: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      expect(page.view.slice(2)).toEqual([792, 612]);
      words.push(...((await page.getTextContent()).items as TextItem[]).map((i) => i.str).filter((s) => s.trim()));
    }
    expect(words).toEqual(expect.arrayContaining(["Single stream", "OnSingle", "OnEmpty", "Form page", "Ticked", "Last"]));
    expect(words).not.toContain("NotPrinted");
    expect(words).not.toContain("Unticked");
  });

  it("uses the crop box and turns 180° and 270° pages upright", async () => {
    const pdf = await PDFDocument.create();
    rawPage(pdf, "BT /F1 14 Tf 140 550 Td (Cropped top) Tj ET", { CropBox: [100, 100, 400, 600] });
    rawPage(pdf, "BT /F1 14 Tf 40 550 Td (Upside) Tj ET", { Rotate: 180 });
    rawPage(pdf, "BT /F1 14 Tf 40 550 Td (Sideways) Tj ET", { Rotate: 270 });
    rawPage(pdf, "BT /F1 14 Tf 40 550 Td (Four) Tj ET");
    const result = await makeBooklet(await pdf.save({ addDefaultPage: false }), {
      rtl: false, paper: "a4", pages: range(4), backCoverLast: false, sheetsPerBooklet: 0, foldMarks: false, gutter: 0,
    });
    const doc = await getDocument({ data: result.bytes, useWorkerFetch: false }).promise;
    const items = async (n: number) => ((await (await doc.getPage(n)).getTextContent()).items as TextItem[]).filter((i) => i.str.trim());
    // Sheet 1 front: 4 | 1. Page 1's text sits near the top of its half, inside the sheet.
    const cropped = (await items(1)).find((i) => i.str === "Cropped top")!;
    expect(cropped.transform[4]).toBeGreaterThan(421);
    expect(cropped.transform[5]).toBeGreaterThan(450);
    expect(cropped.transform[5]).toBeLessThan(595.28);
    // Sheet 1 back: 2 | 3. Page 2 is upside down in the file, so on the sheet its text runs right to left near the bottom.
    const back = await items(2);
    const upside = back.find((i) => i.str === "Upside")!;
    expect(upside.transform[0]).toBeLessThan(0);
    expect(upside.transform[4]).toBeGreaterThan(0);
    expect(upside.transform[4]).toBeLessThan(421);
    expect(upside.transform[5]).toBeLessThan(150);
    const sideways = back.find((i) => i.str === "Sideways")!;
    expect(sideways.transform[4]).toBeGreaterThan(421);
    expect(sideways.transform[4]).toBeLessThan(841.89);
    expect(sideways.transform[5]).toBeGreaterThan(0);
    expect(sideways.transform[5]).toBeLessThan(595.28);
  });

  it("copes with blank pages that have no content at all", async () => {
    const pdf = await PDFDocument.create();
    rawPage(pdf, "BT /F1 14 Tf 40 550 Td (Cover) Tj ET");
    rawPage(pdf, null);
    const result = await makeBooklet(await pdf.save({ addDefaultPage: false }), {
      rtl: true, paper: "a4", pages: range(2), backCoverLast: true, sheetsPerBooklet: 0, foldMarks: true, gutter: 0,
    });
    expect(result.sheets).toBe(1);
    const doc = await getDocument({ data: result.bytes, useWorkerFetch: false }).promise;
    expect(doc.numPages).toBe(2);
    // Bound on the right, the front cover is left of the fold when the sheet lies open.
    const cover = ((await (await doc.getPage(1)).getTextContent()).items as TextItem[]).find((i) => i.str === "Cover")!;
    expect(cover.transform[4]).toBeLessThan(421);
  });
});
