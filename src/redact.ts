import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, rgb, type PDFDocument, type PDFPage } from "@cantoo/pdf-lib";
import { reachable, readPicture } from "./compress";
import type { Matrix } from "./pdf-content";
import { loadForEditing } from "./save-pdf";
import { redactPage, type ImageHit, type Rect } from "./text-removal";

/**
 * Redaction: everything under the marked areas is taken out of the file for
 * good (letters, the covered part of pictures, drawings, comments and form
 * fields), a black box is drawn in its place, and hidden information that
 * could give it away (title, author, attachments, page thumbnails, old
 * versions of objects) is removed.
 */

export interface RedactMark { page: number; area: [number, number, number, number] }

/** Decodes a JPEG to RGB pixels (3 bytes each). */
export type JpegDecoder = (bytes: Uint8Array) => Promise<{ data: Uint8Array; width: number; height: number } | null>;

export interface RedactSummary { bytes: Uint8Array; letters: number; pictures: number }

function invert(m: Matrix): Matrix | null {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-12) return null;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

/** A copy of the picture with the parts under the areas blacked out, or null to drop it. */
async function blackOut(pdf: PDFDocument, hit: ImageHit, rects: Rect[], decodeJpeg: JpegDecoder): Promise<PDFRef | null> {
  const stream = pdf.context.lookup(hit.ref);
  if (!(stream instanceof PDFRawStream)) return null;
  let pic;
  try { pic = readPicture(stream); } catch { return null; }
  if (!pic) return null; // can't edit its pixels: drop the whole picture
  let data: Uint8Array, comps: number;
  const { width, height } = pic;
  if (pic.kind === "jpeg") {
    const d = await decodeJpeg(pic.bytes).catch(() => null);
    if (!d || d.width !== width || d.height !== height) return null;
    data = d.data;
    comps = 3;
  } else {
    data = pic.data.slice(0, width * height * pic.comps);
    comps = pic.comps;
  }
  const inv = invert(hit.ctm);
  if (!inv) return null;
  // The areas in the picture's own unit square (0..1, v up).
  const squares = rects.map((r) => {
    const corners = [[r.x0, r.y0], [r.x1, r.y0], [r.x0, r.y1], [r.x1, r.y1]].map(([x, y]) => [inv[0] * x + inv[2] * y + inv[4], inv[1] * x + inv[3] * y + inv[5]]);
    const us = corners.map((c) => c[0]), vs = corners.map((c) => c[1]);
    return { u0: Math.min(...us), u1: Math.max(...us), v0: Math.min(...vs), v1: Math.max(...vs) };
  });
  /** Set the pixels under the areas (row 0 at the top) to `value`. */
  const fill = (pixels: Uint8Array, w: number, h: number, c: number, value: number) => {
    const clamp = (v: number, hi: number) => Math.min(hi, Math.max(0, v));
    for (const q of squares) {
      const px0 = clamp(Math.floor(q.u0 * w), w), px1 = clamp(Math.ceil(q.u1 * w), w);
      const py0 = clamp(Math.floor((1 - q.v1) * h), h), py1 = clamp(Math.ceil((1 - q.v0) * h), h);
      if (px1 <= px0 || py1 <= py0) continue; // this area misses the picture
      for (let y = py0; y < py1; y++) pixels.fill(value, (y * w + px0) * c, (y * w + px1) * c);
    }
  };
  fill(data, width, height, comps, 0);
  const extra: Record<string, unknown> = {};
  // A soft mask (transparency) would still show the outline of what was
  // there, e.g. a signature: make it solid under the areas, or drop it.
  const smaskObj = stream.dict.lookup(PDFName.of("SMask"));
  if (smaskObj instanceof PDFRawStream) {
    let mask;
    try { mask = readPicture(smaskObj); } catch { mask = null; }
    if (mask && mask.kind !== "jpeg" && mask.comps === 1) {
      const alpha = mask.data.slice(0, mask.width * mask.height);
      fill(alpha, mask.width, mask.height, 1, 255);
      extra.SMask = pdf.context.register(pdf.context.flateStream(alpha, {
        Type: "XObject", Subtype: "Image", Width: mask.width, Height: mask.height, ColorSpace: "DeviceGray", BitsPerComponent: 8,
      } as Parameters<typeof pdf.context.flateStream>[1]));
    }
  }
  const out = pdf.context.flateStream(data, {
    Type: "XObject", Subtype: "Image", Width: width, Height: height,
    ColorSpace: comps === 1 ? "DeviceGray" : "DeviceRGB", BitsPerComponent: 8, ...extra,
  } as Parameters<typeof pdf.context.flateStream>[1]);
  return pdf.context.register(out);
}

function rectOf(o: unknown): Rect | null {
  if (!(o instanceof PDFArray) || o.size() !== 4) return null;
  const v = o.asArray().map((x) => Number(x.toString()));
  if (v.some((n) => !Number.isFinite(n))) return null;
  return { x0: Math.min(v[0], v[2]), y0: Math.min(v[1], v[3]), x1: Math.max(v[0], v[2]), y1: Math.max(v[1], v[3]) };
}

const overlaps = (r: Rect, b: Rect) => r.x0 < b.x1 && b.x0 < r.x1 && r.y0 < b.y1 && b.y0 < r.y1;

/** Remove comments, links and form fields that overlap the areas (their text could give it away). */
function removeAnnotations(pdf: PDFDocument, page: PDFPage, rects: Rect[]) {
  const annots = page.node.lookup(PDFName.of("Annots"));
  if (!(annots instanceof PDFArray)) return;
  const fields = pdf.catalog.lookup(PDFName.of("AcroForm"));
  const fieldList = fields instanceof PDFDict ? fields.lookup(PDFName.of("Fields")) : undefined;
  for (let i = annots.size() - 1; i >= 0; i--) {
    const ref = annots.get(i);
    const a = pdf.context.lookup(ref);
    if (!(a instanceof PDFDict)) continue;
    const r = rectOf(a.lookup(PDFName.of("Rect")));
    if (!r || !rects.some((x) => overlaps(x, r))) continue;
    annots.remove(i);
    if (a.lookup(PDFName.of("Subtype"))?.toString() === "/Widget") {
      // A form field: clear its value, and take it out of the form.
      const field = a.has(PDFName.of("T")) ? a : a.lookup(PDFName.of("Parent"));
      if (field instanceof PDFDict) field.delete(PDFName.of("V"));
      if (fieldList instanceof PDFArray) {
        const idx = fieldList.asArray().findIndex((x) => x === ref);
        if (idx >= 0) fieldList.remove(idx);
      }
    }
  }
}

/** Hidden information: document title and author, XMP metadata, attachments, comments, scripts. */
function scrubDocument(pdf: PDFDocument) {
  delete pdf.context.trailerInfo.Info;
  const cat = pdf.catalog;
  // Bookmark titles and the accessibility tags (with their alternate text)
  // can repeat what was redacted, so the copy has neither.
  for (const key of ["Metadata", "PieceInfo", "OpenAction", "AA", "SpiderInfo", "Outlines", "StructTreeRoot", "MarkInfo"]) cat.delete(PDFName.of(key));
  if (cat.lookup(PDFName.of("PageMode"))?.toString() === "/UseOutlines") cat.delete(PDFName.of("PageMode"));
  const names = cat.lookup(PDFName.of("Names"));
  if (names instanceof PDFDict) {
    names.delete(PDFName.of("EmbeddedFiles"));
    names.delete(PDFName.of("JavaScript"));
  }
  for (const page of pdf.getPages()) {
    page.node.delete(PDFName.of("Thumb"));
    page.node.delete(PDFName.of("PieceInfo"));
    page.node.delete(PDFName.of("Metadata"));
    page.node.delete(PDFName.of("StructParents"));
    const annots = page.node.lookup(PDFName.of("Annots"));
    if (!(annots instanceof PDFArray)) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const a = pdf.context.lookup(annots.get(i));
      if (!(a instanceof PDFDict)) continue;
      const sub = a.lookup(PDFName.of("Subtype"))?.toString() ?? "";
      // Sticky notes, pop-ups and attachments go; visible marks (highlights,
      // drawings, links, form fields) stay, without their hidden comment text.
      if (["/Text", "/Popup", "/FileAttachment", "/Sound", "/Movie", "/Screen", "/RichMedia"].includes(sub)) annots.remove(i);
      else {
        for (const key of ["Contents", "RC", "Popup", "T", "StructParent"]) if (sub !== "/Widget" || key !== "T") a.delete(PDFName.of(key));
        // Accessibility text of a form field, and the alternate field name.
        if (sub === "/Widget") a.delete(PDFName.of("TU"));
      }
    }
  }
}

export async function applyRedactions(bytes: Uint8Array, marks: RedactMark[], decodeJpeg: JpegDecoder): Promise<RedactSummary> {
  const pdf = await loadForEditing(bytes);
  const pages = pdf.getPages();
  let letters = 0, pictures = 0;
  const byPage = new Map<number, Rect[]>();
  for (const m of marks) {
    const [x0, y0, x1, y1] = m.area;
    byPage.set(m.page, [...(byPage.get(m.page) ?? []), { x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1) }]);
  }
  for (const [n, rects] of byPage) {
    const page = pages[n - 1];
    if (!page) continue;
    // First find the pictures under the areas, then rewrite the page with them blacked out.
    const hits: ImageHit[] = [];
    redactPage(pdf, page, rects, { imageHits: hits });
    const images = new Map<number, PDFRef | null>();
    for (const hit of hits) {
      images.set(hit.seq, await blackOut(pdf, hit, rects, decodeJpeg));
      pictures++;
    }
    const result = redactPage(pdf, page, rects, { images });
    letters += result.removed.reduce((s, x) => s + x, 0);
    removeAnnotations(pdf, page, rects);
    for (const r of rects) page.drawRectangle({ x: r.x0, y: r.y0, width: r.x1 - r.x0, height: r.y1 - r.y0, color: rgb(0, 0, 0) });
  }
  scrubDocument(pdf);
  // Leave out everything nothing points to any more: the old page contents and pictures.
  const keep = reachable(pdf.context);
  for (const [ref] of pdf.context.enumerateIndirectObjects()) if (!keep.has(ref)) pdf.context.delete(ref);
  return { bytes: await pdf.save({ useObjectStreams: true }), letters, pictures };
}

/** In the app: the browser decodes JPEG pictures. */
export const browserJpegDecoder: JpegDecoder = async (bytes) => {
  const bmp = await createImageBitmap(new Blob([bytes.slice()], { type: "image/jpeg" }), { imageOrientation: "none", colorSpaceConversion: "none" });
  const canvas = document.createElement("canvas");
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const g = canvas.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(bmp, 0, 0);
  bmp.close();
  const rgba = g.getImageData(0, 0, canvas.width, canvas.height).data;
  const data = new Uint8Array(canvas.width * canvas.height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4) { data[j++] = rgba[i]; data[j++] = rgba[i + 1]; data[j++] = rgba[i + 2]; }
  const out = { data, width: canvas.width, height: canvas.height };
  canvas.width = canvas.height = 0;
  return out;
};
