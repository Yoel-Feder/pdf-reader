import { describe, expect, it } from "vitest";
import { PDFDocument, PDFName, PDFRawStream, StandardFonts } from "@cantoo/pdf-lib";
import { compressPdf, unpredict, type Encoder } from "./compress";

/** A PDF with one big raw RGB picture, some text, and an unused leftover object. */
async function sample(size = 3000) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  const pixels = new Uint8Array(size * 10 * 3).fill(200);
  const img = pdf.context.flateStream(pixels, { Type: "XObject", Subtype: "Image", Width: size, Height: 10, ColorSpace: "DeviceRGB", BitsPerComponent: 8 });
  const ref = pdf.context.register(img);
  const name = page.node.newXObject("Im", ref);
  const content = pdf.context.flateStream(`q 500 0 0 10 50 500 cm /${name.decodeText()} Do Q`);
  page.node.set(PDFName.of("Contents"), pdf.context.obj([pdf.context.register(content)]));
  page.drawText("Keep this text", { x: 50, y: 700, size: 12, font: await pdf.embedFont(StandardFonts.Helvetica) });
  pdf.context.register(pdf.context.flateStream(new Uint8Array(50000).map((_, i) => i * 7)));
  return pdf.save();
}

const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

describe("compressPdf", () => {
  it("shrinks big pictures and drops unused objects", async () => {
    const before = await sample();
    const calls: number[] = [];
    const enc: Encoder = async (pic, maxSide) => {
      calls.push(maxSide);
      expect(pic.kind).toBe("raw");
      return { bytes: fakeJpeg, width: Math.min(pic.width, maxSide), height: 4 };
    };
    const { bytes, images } = await compressPdf(before, "medium", enc);
    expect(images).toBe(1);
    expect(calls).toEqual([1600]);
    expect(bytes.length).toBeLessThan(before.length);
    const pdf = await PDFDocument.load(bytes);
    const imgs = pdf.context.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFRawStream && o.dict.get(PDFName.of("Subtype"))?.toString() === "/Image");
    expect(imgs.length).toBe(1);
    const dict = (imgs[0][1] as PDFRawStream).dict;
    expect(dict.get(PDFName.of("Filter"))?.toString()).toBe("/DCTDecode");
    expect(dict.get(PDFName.of("Width"))?.toString()).toBe("1600");
    // The 50 kB leftover is gone.
    expect(pdf.context.enumerateIndirectObjects().some(([, o]) => o instanceof PDFRawStream && o.contents.length > 40000)).toBe(false);
  });

  it("keeps a picture when re-encoding doesn't help", async () => {
    const before = await sample(100);
    const enc: Encoder = async () => ({ bytes: new Uint8Array(100000), width: 100, height: 10 });
    const { images } = await compressPdf(before, "high", enc);
    expect(images).toBe(0);
  });
});

describe("unpredict", () => {
  it("undoes PNG Sub and Up filters", () => {
    // 2 pixels wide, 1 colour: row 1 Sub [10, +5], row 2 Up [+1, +1].
    const out = unpredict(Uint8Array.from([1, 10, 5, 2, 1, 1]), 2, 1);
    expect(Array.from(out!)).toEqual([10, 15, 11, 16]);
  });
});
