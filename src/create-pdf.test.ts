import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PDFDocument } from "@cantoo/pdf-lib";
import { jpegOrientation, makePdf, type Recode } from "./create-pdf";

/** A plain RGB PNG of w x h pixels. */
function png(w: number, h: number): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    t.copy(out, 4);
    out.writeUInt32BE(crc(t), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x80);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

/** The start of a JPEG with an EXIF orientation tag (big-endian TIFF). */
function jpegHead(orientation: number): Uint8Array {
  const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0, 0, 0];
  const app1 = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const len = app1.length + 2;
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, ...app1, 0xff, 0xd9]);
}

const noRecode: Recode = async () => { throw new Error("not expected"); };

describe("jpegOrientation", () => {
  it("reads the EXIF turn of a phone photo", () => {
    expect(jpegOrientation(jpegHead(6))).toBe(6);
    expect(jpegOrientation(jpegHead(1))).toBe(1);
  });
  it("is upright for anything else", () => {
    expect(jpegOrientation(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]))).toBe(1);
    expect(jpegOrientation(png(2, 2))).toBe(1);
  });
});

describe("makePdf", () => {
  it("puts each picture on its own page, wide ones sideways", async () => {
    const out = await makePdf([{ name: "a.png", bytes: png(400, 200) }, { name: "b.png", bytes: png(200, 400) }], "a4", noRecode);
    const pdf = await PDFDocument.load(out);
    expect(pdf.getPageCount()).toBe(2);
    const [w1, h1] = [pdf.getPage(0).getWidth(), pdf.getPage(0).getHeight()];
    expect(w1).toBeGreaterThan(h1);
    expect(pdf.getPage(1).getHeight()).toBeCloseTo(841.89, 1);
  });

  it("makes pages the size of the picture", async () => {
    const pdf = await PDFDocument.load(await makePdf([{ name: "a.png", bytes: png(400, 200) }], "image", noRecode));
    expect(pdf.getPage(0).getWidth()).toBeCloseTo(300);
    expect(pdf.getPage(0).getHeight()).toBeCloseTo(150);
  });

  it("joins PDFs and pictures in order", async () => {
    const other = await PDFDocument.create();
    other.addPage([100, 100]);
    other.addPage([200, 200]);
    const out = await makePdf([{ name: "x.pdf", bytes: await other.save() }, { name: "c.png", bytes: png(10, 10) }], "letter", noRecode);
    const pdf = await PDFDocument.load(out);
    expect(pdf.getPageCount()).toBe(3);
    expect(pdf.getPage(1).getWidth()).toBe(200);
    expect(pdf.getPage(2).getWidth()).toBe(612);
  });

  it("re-encodes turned photos and other formats", async () => {
    const seen: string[] = [];
    const recode: Recode = async (_b, name) => { seen.push(name); return { bytes: png(20, 40), type: "png" }; };
    const out = await makePdf([{ name: "turned.jpg", bytes: jpegHead(6) }, { name: "pic.webp", bytes: Uint8Array.from([0x52, 0x49, 0x46, 0x46]) }], "a4", recode);
    expect(seen).toEqual(["turned.jpg", "pic.webp"]);
    expect((await PDFDocument.load(out)).getPageCount()).toBe(2);
  });
});
