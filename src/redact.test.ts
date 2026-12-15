import { describe, expect, it } from "vitest";
import { PDFDocument, PDFName, PDFRawStream, StandardFonts, decodePDFRawStream, rgb } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { applyRedactions, type JpegDecoder } from "./redact";

const noJpeg: JpegDecoder = async () => null;

/** A page with a secret line, a picture, a small drawing (a "signature"), a note, and metadata. */
async function sample() {
  const pdf = await PDFDocument.create();
  pdf.setTitle("Case SECRET-42");
  pdf.setAuthor("Agent Smith");
  const page = pdf.addPage([600, 800]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText("Name: John SECRET Doe", { x: 50, y: 700, size: 14, font });
  page.drawText("Public line", { x: 50, y: 650, size: 14, font });
  // A 20 x 10 grey picture placed at 300,400, 200 x 100 points.
  const px = new Uint8Array(20 * 10 * 3).fill(180);
  const img = pdf.context.register(pdf.context.flateStream(px, { Type: "XObject", Subtype: "Image", Width: 20, Height: 10, ColorSpace: "DeviceRGB", BitsPerComponent: 8 }));
  const name = page.node.newXObject("Im", img);
  const draw = pdf.context.flateStream(`q 200 0 0 100 300 400 cm /${name.decodeText()} Do Q 0 0 1 RG 2 w 60 500 m 80 520 l 100 505 l S`);
  page.node.addContentStream(pdf.context.register(draw));
  page.drawRectangle({ x: 0, y: 0, width: 600, height: 20, color: rgb(0.9, 0.9, 0.9) });
  const note = pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "Text", Rect: [400, 700, 420, 720], Contents: "SECRET note" }));
  page.node.addAnnot(note);
  return PDFDocument.load(await pdf.save()).then((d) => d.save());
}

async function texts(bytes: Uint8Array) {
  const doc = await getDocument({ data: bytes.slice(), useWorkerFetch: false }).promise;
  const tc = await (await doc.getPage(1)).getTextContent();
  return (tc.items as TextItem[]).map((i) => i.str).join("|");
}

/** All of the file's streams, decoded, as text. */
async function everything(bytes: Uint8Array) {
  const pdf = await PDFDocument.load(bytes);
  let all = new TextDecoder("latin1").decode(bytes);
  for (const [, o] of pdf.context.enumerateIndirectObjects()) {
    if (o instanceof PDFRawStream) try { all += new TextDecoder("latin1").decode(decodePDFRawStream(o).decode()); } catch { /* images */ }
  }
  return all;
}

describe("applyRedactions", () => {
  it("removes text, pictures, drawings, notes and metadata under the areas", async () => {
    const before = await sample();
    expect(await texts(before)).toContain("SECRET");
    // "SECRET" sits after "Name: John " (about 79 points at size 14).
    const out = await applyRedactions(before, [
      { page: 1, area: [125, 695, 190, 715] },
      { page: 1, area: [290, 390, 400, 510] }, // left half of the picture
      { page: 1, area: [55, 495, 105, 525] }, // the drawing
    ], noJpeg);
    const text = await texts(out.bytes);
    expect(text).not.toContain("SECRET");
    expect(text).toContain("Name: John");
    expect(text).toContain("Doe");
    expect(text).toContain("Public line");
    expect(out.letters).toBeGreaterThanOrEqual(6); // the letters and the spaces around them
    expect(out.pictures).toBe(1);

    const all = await everything(out.bytes);
    expect(all).not.toContain("SECRET");
    expect(all).not.toContain("Agent Smith");
    expect(all).not.toContain("80 520 l"); // the drawing is gone

    // The left half of the picture is black, the right half kept.
    const pdf = await PDFDocument.load(out.bytes);
    const img = pdf.context.enumerateIndirectObjects().map(([, o]) => o).find((o) => o instanceof PDFRawStream && o.dict.get(PDFName.of("Subtype"))?.toString() === "/Image") as PDFRawStream;
    const px = decodePDFRawStream(img).decode();
    expect(px[0]).toBe(0);
    expect(px[(19) * 3]).toBe(180);
  });
});

describe("hidden copies and edge cases (review findings)", () => {
  async function tricky() {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([600, 800]);
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const f = page.node.newFontDictionary("F", font.ref).decodeText();
    // 1. Visible text with a hidden ActualText copy, and an invisible (OCR-style) text layer.
    // 3. A wide letter whose middle falls just outside the area.
    const content = [
      `/Span <</ActualText (HIDDENCOPY)>> BDC BT /${f} 14 Tf 100 700 Td (XXXX) Tj ET EMC`,
      `BT 3 Tr /${f} 14 Tf 100 650 Td (INVISIBLE) Tj ET`,
      `BT /${f} 20 Tf 100 600 Td (W) Tj ET`,
      `BT /${f} 14 Tf 300 700 Td (KEEPME) Tj ET`,
    ].join("\n");
    // 2. A grey picture whose soft mask draws a "signature" shape.
    const px = new Uint8Array(10 * 10).fill(0);
    const alpha = new Uint8Array(10 * 10).map((_, i) => (i % 3 === 0 ? 255 : 0));
    const smask = pdf.context.register(pdf.context.flateStream(alpha, { Type: "XObject", Subtype: "Image", Width: 10, Height: 10, ColorSpace: "DeviceGray", BitsPerComponent: 8 }));
    const img = pdf.context.register(pdf.context.flateStream(px, { Type: "XObject", Subtype: "Image", Width: 10, Height: 10, ColorSpace: "DeviceGray", BitsPerComponent: 8, SMask: smask }));
    const im = page.node.newXObject("Sig", img).decodeText();
    page.node.addContentStream(pdf.context.register(pdf.context.flateStream(`${content}\nq 100 0 0 100 100 300 cm /${im} Do Q`)));
    // 4. A bookmark that names the secret.
    const outline = pdf.context.register(pdf.context.obj({ Type: "Outlines", Count: 1 }));
    const item = pdf.context.register(pdf.context.obj({ Title: "BOOKMARKSECRET", Parent: outline, Dest: [page.ref, PDFName.of("Fit")] }));
    const o = pdf.context.lookup(outline) as unknown as { set: (k: PDFName, v: unknown) => void };
    o.set(PDFName.of("First"), item); o.set(PDFName.of("Last"), item);
    pdf.catalog.set(PDFName.of("Outlines"), outline);
    pdf.catalog.set(PDFName.of("StructTreeRoot"), pdf.context.register(pdf.context.obj({ Type: "StructTreeRoot", Alt: "TAGSECRET" })));
    return pdf.save();
  }

  it("leaves no hidden copy, mask outline, edge letter or bookmark", async () => {
    const out = await applyRedactions(await tricky(), [
      { page: 1, area: [95, 640, 200, 720] }, // the visible and invisible lines
      { page: 1, area: [112, 590, 140, 625] }, // right part of the W only (its middle is at ~109.4)
      { page: 1, area: [90, 290, 210, 410] }, // the whole picture
    ], noJpeg);
    const all = await everything(out.bytes);
    for (const s of ["HIDDENCOPY", "INVISIBLE", "BOOKMARKSECRET", "TAGSECRET"]) expect(all).not.toContain(s);
    expect(all).toContain("KEEPME");
    const text = await texts(out.bytes);
    expect(text).not.toContain("W");
    expect(text).not.toContain("XXXX");

    // The soft mask is solid under the area, so no outline shows through.
    const pdf = await PDFDocument.load(out.bytes);
    const masks = pdf.context.enumerateIndirectObjects().map(([, x]) => x)
      .filter((x) => x instanceof PDFRawStream && x.dict.get(PDFName.of("Subtype"))?.toString() === "/Image" && x.dict.get(PDFName.of("SMask"))) as PDFRawStream[];
    expect(masks.length).toBe(1);
    const mask = pdf.context.lookup(masks[0].dict.get(PDFName.of("SMask"))) as PDFRawStream;
    expect([...decodePDFRawStream(mask).decode()].every((v) => v === 255)).toBe(true);
  });
});
