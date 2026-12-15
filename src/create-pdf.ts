import { PDFDocument, type PDFImage } from "@cantoo/pdf-lib";
import { loadForEditing } from "./save-pdf";

/**
 * Making a new PDF from pictures and other PDFs, in the order given: each
 * picture becomes a page, each PDF adds all its pages. Everything happens on
 * this computer.
 */

export type PageSize = "a4" | "letter" | "image";

export interface SourceFile { name: string; bytes: Uint8Array }

/** Turns a picture the PDF can't hold directly (WebP, GIF, BMP, a turned photo) into PNG or JPEG. */
export type Recode = (bytes: Uint8Array, name: string) => Promise<{ bytes: Uint8Array; type: "png" | "jpg" }>;

const SIZES: Record<Exclude<PageSize, "image">, [number, number]> = {
  a4: [595.28, 841.89],
  letter: [612, 792],
};
const MARGIN = 24; // points
const PT_PER_PX = 0.75; // a picture's pixel shown at 96 dpi
const MAX_SIDE = 1440; // points (20 inches), for "page the size of the picture"

export const IMAGE_EXT = ["jpg", "jpeg", "png", "webp", "gif", "bmp"];
const ext = (name: string) => name.split(".").pop()?.toLowerCase() ?? "";
export const isImage = (name: string) => IMAGE_EXT.includes(ext(name));

export function isPdfBytes(b: Uint8Array) {
  // "%PDF" near the start (some files have a few junk bytes first).
  const head = new TextDecoder("latin1").decode(b.subarray(0, 1024));
  return head.includes("%PDF");
}

const isJpeg = (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8;
const isPng = (b: Uint8Array) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

/**
 * A JPEG's EXIF orientation (1 = upright). Phones save photos sideways and
 * note the turn here, so it must be applied or the page comes out sideways.
 */
export function jpegOrientation(b: Uint8Array): number {
  if (!isJpeg(b)) return 1;
  let p = 2;
  while (p + 4 < b.length && b[p] === 0xff) {
    const marker = b[p + 1];
    const len = (b[p + 2] << 8) | b[p + 3];
    if (marker === 0xda || marker === 0xd9) break; // image data starts
    if (marker === 0xe1 && b[p + 4] === 0x45 && b[p + 5] === 0x78 && b[p + 6] === 0x69 && b[p + 7] === 0x66) {
      const t = p + 10; // TIFF header, after "Exif\0\0"
      const le = b[t] === 0x49;
      const u16 = (o: number) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
      const u32 = (o: number) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 2 ** 24 : b[o] * 2 ** 24 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]));
      const ifd = t + u32(t + 4);
      const count = ifd + 2 <= b.length ? u16(ifd) : 0;
      for (let i = 0; i < count; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > b.length) break;
        if (u16(e) === 0x0112) {
          const v = u16(e + 8);
          return v >= 1 && v <= 8 ? v : 1;
        }
      }
      return 1;
    }
    p += 2 + len;
  }
  return 1;
}

/** Build one PDF from the files, in order. */
export async function makePdf(files: SourceFile[], size: PageSize, recode: Recode): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  for (const f of files) {
    if (isPdfBytes(f.bytes) && !isImage(f.name)) {
      const other = await loadForEditing(f.bytes);
      const pages = await pdf.copyPages(other, other.getPageIndices());
      for (const p of pages) pdf.addPage(p);
      continue;
    }
    let img: PDFImage;
    if (isJpeg(f.bytes) && jpegOrientation(f.bytes) === 1) img = await pdf.embedJpg(f.bytes);
    else if (isPng(f.bytes)) img = await pdf.embedPng(f.bytes);
    else {
      const r = await recode(f.bytes, f.name);
      img = r.type === "png" ? await pdf.embedPng(r.bytes) : await pdf.embedJpg(r.bytes);
    }
    addImagePage(pdf, img, size);
  }
  if (!pdf.getPageCount()) throw new Error("no pages to put in the PDF");
  return pdf.save({ useObjectStreams: true });
}

function addImagePage(pdf: PDFDocument, img: PDFImage, size: PageSize) {
  const w = img.width * PT_PER_PX, h = img.height * PT_PER_PX;
  if (size === "image") {
    const k = Math.min(1, MAX_SIDE / Math.max(w, h));
    const page = pdf.addPage([w * k, h * k]);
    page.drawImage(img, { x: 0, y: 0, width: w * k, height: h * k });
    return;
  }
  // Turn the page sideways for wide pictures.
  let [pw, ph] = SIZES[size];
  if (w > h) [pw, ph] = [ph, pw];
  const k = Math.min(1, (pw - 2 * MARGIN) / w, (ph - 2 * MARGIN) / h);
  const page = pdf.addPage([pw, ph]);
  page.drawImage(img, { x: (pw - w * k) / 2, y: (ph - h * k) / 2, width: w * k, height: h * k });
}

/** In the app: decode with the browser (applies the EXIF turn) and re-encode. */
export const browserRecode: Recode = async (bytes, name) => {
  const bmp = await createImageBitmap(new Blob([bytes.slice()]), { imageOrientation: "from-image" });
  const canvas = document.createElement("canvas");
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  canvas.getContext("2d")!.drawImage(bmp, 0, 0);
  bmp.close();
  // Photos as JPEG (small); drawings and pictures with transparency as PNG.
  const photo = /^(jpe?g|webp)$/.test(ext(name));
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, photo ? "image/jpeg" : "image/png", 0.92));
  if (!blob) throw new Error(`could not read the picture ${name}`);
  return { bytes: new Uint8Array(await blob.arrayBuffer()), type: photo ? "jpg" : "png" };
};
