import {
  PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream,
  type PDFContext, type PDFObject,
} from "@cantoo/pdf-lib";
import { loadForEditing } from "./save-pdf";

/**
 * Making a PDF file smaller: oversized pictures are scaled down and saved as
 * JPEG, unused leftovers are dropped, and the rest is packed tighter. The
 * text and drawings are not touched, so they stay sharp.
 */

export type Level = "small" | "medium" | "high";

/** Longest side in pixels and JPEG quality, per level. */
export const LEVELS: Record<Level, { maxSide: number; quality: number }> = {
  small: { maxSide: 1100, quality: 0.6 },
  medium: { maxSide: 1600, quality: 0.72 },
  high: { maxSide: 2500, quality: 0.85 },
};

/** A picture to re-encode: JPEG bytes, or raw 8-bit pixels (1 or 3 per pixel). */
export type Picture =
  | { kind: "jpeg"; bytes: Uint8Array; width: number; height: number }
  | { kind: "raw"; data: Uint8Array; width: number; height: number; comps: 1 | 3 };

/** Re-encodes a picture as JPEG, no larger than maxSide. Null if it can't. */
export type Encoder = (pic: Picture, maxSide: number, quality: number) => Promise<{ bytes: Uint8Array; width: number; height: number } | null>;

export interface CompressResult { bytes: Uint8Array; images: number }

const name = (o: PDFObject | undefined) => (o instanceof PDFName ? o.decodeText() : undefined);

function filters(dict: PDFDict): string[] {
  const f = dict.lookup(PDFName.of("Filter"));
  if (f instanceof PDFName) return [f.decodeText()];
  if (f instanceof PDFArray) return f.asArray().map((x) => name(x) ?? "");
  return [];
}

/** Undo PNG predictors (Predictor 10-15), used by many PDF makers for pictures. */
export function unpredict(data: Uint8Array, columns: number, colors: number): Uint8Array | null {
  const bpp = colors;
  const row = columns * colors;
  const rows = Math.floor(data.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let y = 0; y < rows; y++) {
    const type = data[y * (row + 1)];
    const src = y * (row + 1) + 1;
    const dst = y * row;
    for (let x = 0; x < row; x++) {
      const raw = data[src + x];
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y > 0 ? out[dst - row + x] : 0;
      const c = x >= bpp && y > 0 ? out[dst - row + x - bpp] : 0;
      let v: number;
      switch (type) {
        case 0: v = raw; break;
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: return null;
      }
      out[dst + x] = v & 255;
    }
  }
  return out;
}

/** The picture in an image stream, if it is one this can re-encode. */
export function readPicture(stream: PDFRawStream): Picture | null {
  const d = stream.dict;
  const width = (d.lookup(PDFName.of("Width")) as PDFNumber | undefined)?.asNumber() ?? 0;
  const height = (d.lookup(PDFName.of("Height")) as PDFNumber | undefined)?.asNumber() ?? 0;
  const bpc = (d.lookup(PDFName.of("BitsPerComponent")) as PDFNumber | undefined)?.asNumber();
  if (!width || !height || d.lookup(PDFName.of("ImageMask"))?.toString() === "true" || d.has(PDFName.of("Decode"))) return null;
  if (d.has(PDFName.of("Mask"))) return null; // colour-key masks depend on exact pixel values
  const cs = d.lookup(PDFName.of("ColorSpace"));
  let comps: number | undefined;
  if (cs instanceof PDFName) comps = { DeviceRGB: 3, DeviceGray: 1, CalRGB: 3, CalGray: 1 }[cs.decodeText()];
  else if (cs instanceof PDFArray && name(cs.get(0)) === "ICCBased") {
    const icc = cs.lookup(1);
    const n = icc instanceof PDFStream ? (icc.dict.lookup(PDFName.of("N")) as PDFNumber | undefined)?.asNumber() : undefined;
    comps = n === 1 || n === 3 ? n : undefined;
  }
  if (comps !== 1 && comps !== 3) return null; // CMYK, indexed and others stay as they are

  const fs = filters(d);
  if (fs.length && fs[fs.length - 1] === "DCTDecode") {
    // JPEG: decode any outer filters (and the file's encryption), keep the JPEG data.
    const outer = d.clone(d.context);
    if (fs.length === 1) outer.delete(PDFName.of("Filter"));
    else outer.set(PDFName.of("Filter"), d.context.obj(fs.slice(0, -1)));
    outer.delete(PDFName.of("DecodeParms"));
    const bytes = decodePDFRawStream({ dict: outer, contents: stream.contents, transform: stream.transform } as PDFRawStream).decode();
    return { kind: "jpeg", bytes, width, height };
  }
  if (bpc !== 8 || fs.some((f) => f !== "FlateDecode" && f !== "LZWDecode")) return null; // also leaves fax/JBIG2 scans alone
  let data = decodePDFRawStream(stream).decode();
  const parms = d.lookup(PDFName.of("DecodeParms"));
  const pred = parms instanceof PDFDict ? (parms.lookup(PDFName.of("Predictor")) as PDFNumber | undefined)?.asNumber() ?? 1 : 1;
  if (pred >= 10) {
    const un = unpredict(data, width, comps);
    if (!un) return null;
    data = un;
  } else if (pred !== 1) return null;
  if (data.length < width * height * comps) return null;
  return { kind: "raw", data, width, height, comps: comps as 1 | 3 };
}

/** Every object still reachable from the document's root. */
export function reachable(ctx: PDFContext): Set<PDFRef> {
  const seen = new Set<PDFRef>();
  const stack: PDFObject[] = [ctx.trailerInfo.Root, ctx.trailerInfo.Info, ctx.trailerInfo.Encrypt].filter(Boolean) as PDFObject[];
  while (stack.length) {
    const o = stack.pop()!;
    if (o instanceof PDFRef) {
      if (seen.has(o)) continue;
      seen.add(o);
      const v = ctx.lookup(o);
      if (v) stack.push(v);
    } else if (o instanceof PDFDict) {
      for (const [, v] of o.entries()) stack.push(v);
    } else if (o instanceof PDFArray) {
      for (const v of o.asArray()) stack.push(v);
    } else if (o instanceof PDFStream) {
      stack.push(o.dict);
    }
  }
  return seen;
}

export async function compressPdf(bytes: Uint8Array, level: Level, encode: Encoder, progress?: (done: number, total: number) => void): Promise<CompressResult> {
  const pdf = await loadForEditing(bytes);
  const ctx = pdf.context;
  const { maxSide, quality } = LEVELS[level];
  const images: [PDFRef, PDFRawStream][] = [];
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && name(obj.dict.lookup(PDFName.of("Subtype"))) === "Image") images.push([ref, obj]);
  }
  let changed = 0;
  for (const [i, [ref, img]] of images.entries()) {
    progress?.(i + 1, images.length);
    let pic: Picture | null = null;
    try { pic = readPicture(img); } catch { pic = null; }
    if (!pic) continue;
    const bigger = Math.max(pic.width, pic.height) > maxSide;
    // Small JPEGs are already compact; re-encoding them would only lose quality.
    if (pic.kind === "jpeg" && !bigger && img.contents.length < pic.width * pic.height * 0.25) continue;
    const out = await encode(pic, maxSide, quality).catch(() => null);
    if (!out || out.bytes.length >= img.contents.length * 0.9) continue;
    const dict: Record<string, PDFObject> = {};
    for (const key of ["SMask", "Interpolate", "Intent", "Metadata", "OC", "StructParent"]) {
      const v = img.dict.get(PDFName.of(key));
      if (v) dict[key] = v;
    }
    const stream = ctx.stream(out.bytes, {
      Type: "XObject", Subtype: "Image", Width: out.width, Height: out.height,
      ColorSpace: pic.kind === "raw" && pic.comps === 1 ? "DeviceGray" : "DeviceRGB",
      BitsPerComponent: 8, Filter: "DCTDecode", ...dict,
    });
    ctx.assign(ref, stream);
    changed++;
  }
  // Drop objects nothing points to any more (old versions, unused fonts...).
  const keep = reachable(ctx);
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!keep.has(ref)) ctx.delete(ref);
  // Squeeze streams saved without compression.
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && !obj.dict.has(PDFName.of("Filter")) && obj.contents.length > 256 && !obj.transform) {
      const packed = ctx.flateStream(obj.contents);
      for (const [k, v] of obj.dict.entries()) if (k.decodeText() !== "Length") packed.dict.set(k, v);
      ctx.assign(ref, packed);
    }
  }
  return { bytes: await pdf.save({ useObjectStreams: true }), images: changed };
}

/** In the app: the browser decodes and re-encodes the picture. */
export const browserEncoder: Encoder = async (pic, maxSide, quality) => {
  const k = Math.min(1, maxSide / Math.max(pic.width, pic.height));
  const w = Math.max(1, Math.round(pic.width * k)), h = Math.max(1, Math.round(pic.height * k));
  let source: CanvasImageSource;
  if (pic.kind === "jpeg") {
    source = await createImageBitmap(new Blob([pic.bytes.slice()], { type: "image/jpeg" }));
  } else {
    const rgba = new Uint8ClampedArray(pic.width * pic.height * 4);
    for (let i = 0, j = 0; i < pic.width * pic.height; i++) {
      if (pic.comps === 3) { rgba[j++] = pic.data[i * 3]; rgba[j++] = pic.data[i * 3 + 1]; rgba[j++] = pic.data[i * 3 + 2]; }
      else { const g = pic.data[i]; rgba[j++] = g; rgba[j++] = g; rgba[j++] = g; }
      rgba[j++] = 255;
    }
    source = await createImageBitmap(new ImageData(rgba, pic.width, pic.height));
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(source, 0, 0, w, h);
  (source as ImageBitmap).close?.();
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", quality));
  canvas.width = canvas.height = 0;
  return blob ? { bytes: new Uint8Array(await blob.arrayBuffer()), width: w, height: h } : null;
};
