import { degrees, PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFPage, PDFRef, PDFStream, rgb } from "@cantoo/pdf-lib";
import { loadForEditing } from "./save-pdf";
import { bookletSheets, PAPER, type BookletOptions, type Slot } from "./booklet-layout";

export * from "./booklet-layout";

// Builds booklet sheets as a PDF (pages stay vector, text stays sharp). The page order is in booklet-layout.ts.

/**
 * Draws each annotation's printed appearance into its page, so highlights,
 * notes, drawings and filled-in form fields show on the booklet too (a page
 * is copied with its content only, not its annotations).
 */
export function flattenAnnotations(pdf: PDFDocument) {
  for (const page of pdf.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    const ops: string[] = [];
    for (let i = 0; i < annots.size(); i++) {
      const annot = annots.lookupMaybe(i, PDFDict);
      if (!annot || annot.get(PDFName.of("Subtype")) === PDFName.of("Popup")) continue;
      const flags = annot.lookupMaybe(PDFName.of("F"), PDFNumber)?.asNumber() ?? 0;
      if (!(flags & 4) || flags & 2) continue; // only what prints: Print flag set, not Hidden
      const ref = appearanceRef(annot);
      const rect = numbers(annot.lookupMaybe(PDFName.of("Rect"), PDFArray));
      if (!ref || rect.length !== 4) continue;
      const stream = pdf.context.lookup(ref);
      if (!(stream instanceof PDFStream)) continue;
      const bbox = numbers(stream.dict.lookupMaybe(PDFName.of("BBox"), PDFArray));
      if (bbox.length !== 4) continue;
      const m = numbers(stream.dict.lookupMaybe(PDFName.of("Matrix"), PDFArray));
      const [a, b, c, d, e, f] = m.length === 6 ? m : [1, 0, 0, 1, 0, 0];
      const xs: number[] = [], ys: number[] = [];
      for (const [x, y] of [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[0], bbox[3]], [bbox[2], bbox[3]]]) {
        xs.push(a * x + c * y + e);
        ys.push(b * x + d * y + f);
      }
      const bx = Math.min(...xs), by = Math.min(...ys), bw = Math.max(...xs) - bx, bh = Math.max(...ys) - by;
      if (bw <= 0 || bh <= 0) continue;
      const rx = Math.min(rect[0], rect[2]), ry = Math.min(rect[1], rect[3]);
      const sx = Math.abs(rect[2] - rect[0]) / bw, sy = Math.abs(rect[3] - rect[1]) / bh;
      const name = page.node.newXObject("FolioAP", ref);
      ops.push(`q ${num(sx)} 0 0 ${num(sy)} ${num(rx - bx * sx)} ${num(ry - by * sy)} cm ${name} Do Q`);
    }
    if (!ops.length) continue;
    const start = pdf.context.register(pdf.context.stream("q"));
    const end = pdf.context.register(pdf.context.stream("Q\n" + ops.join("\n")));
    // A page with no content yet has nothing to wrap: just add both.
    if (!page.node.wrapContentStreams(start, end)) {
      page.node.addContentStream(start);
      page.node.addContentStream(end);
    }
    page.node.delete(PDFName.of("Annots"));
  }
}

function appearanceRef(annot: PDFDict): PDFRef | null {
  const ap = annot.lookupMaybe(PDFName.of("AP"), PDFDict);
  const normal = ap?.get(PDFName.of("N"));
  if (normal instanceof PDFRef) {
    const target = annot.context.lookup(normal);
    if (target instanceof PDFStream) return normal;
    if (!(target instanceof PDFDict)) return null;
    return stateRef(annot, target);
  }
  if (normal instanceof PDFDict) return stateRef(annot, normal);
  return null;
}

/** Check boxes and radio buttons: the appearance for the current state (/AS). */
function stateRef(annot: PDFDict, states: PDFDict): PDFRef | null {
  const as = annot.get(PDFName.of("AS"));
  const ref = as instanceof PDFName ? states.get(as) : undefined;
  return ref instanceof PDFRef ? ref : null;
}

function numbers(arr: PDFArray | undefined): number[] {
  if (!arr) return [];
  const out: number[] = [];
  for (let i = 0; i < arr.size(); i++) {
    const v = arr.lookup(i);
    if (!(v instanceof PDFNumber)) return [];
    out.push(v.asNumber());
  }
  return out;
}

const num = (v: number) => (Math.round(v * 10000) / 10000).toString();

/** Builds the booklet: one PDF page per sheet side (front, back, front, back…). */
export async function makeBooklet(bytes: Uint8Array, o: BookletOptions): Promise<{ bytes: Uint8Array; sheets: number; blanks: number }> {
  const src = await loadForEditing(bytes);
  flattenAnnotations(src);
  const srcPages = src.getPages();
  const pages = o.pages.filter((n) => n >= 1 && n <= srcPages.length);
  if (!pages.length) throw new Error("There are no pages to print.");
  const sheets = bookletSheets(pages, o);

  const out = await PDFDocument.create();
  const used = [...new Set(pages)];
  // pdf-lib can't copy a page with no content at all (a blank page some tools write); give it an empty one.
  for (const n of used) {
    const node = srcPages[n - 1].node;
    if (!node.Contents()) node.set(PDFName.of("Contents"), src.context.register(src.context.stream("")));
  }
  const embedded = await out.embedPages(used.map((n) => srcPages[n - 1]), used.map((n) => box(srcPages[n - 1])));
  const byNumber = new Map(used.map((n, i) => [n, { page: srcPages[n - 1], emb: embedded[i] }]));

  const [W, H] = PAPER[o.paper];
  const gutter = Math.max(0, Math.min(o.gutter, W / 4));
  const half = (W - gutter) / 2;
  const side = (slots: [Slot, Slot], marks: boolean) => {
    const sheet = out.addPage([W, H]);
    slots.forEach((n, i) => {
      const item = n == null ? undefined : byNumber.get(n);
      if (item) place(sheet, item.page, item.emb, i === 0 ? 0 : half + gutter, half, H, i === 0 ? "right" : "left");
    });
    if (marks) {
      const grey = rgb(0.6, 0.6, 0.6);
      sheet.drawLine({ start: { x: W / 2, y: H }, end: { x: W / 2, y: H - 14 }, thickness: 0.5, color: grey });
      sheet.drawLine({ start: { x: W / 2, y: 0 }, end: { x: W / 2, y: 14 }, thickness: 0.5, color: grey });
    }
  };
  for (const s of sheets) {
    side(s.front, o.foldMarks);
    side(s.back, false);
  }
  out.setCreator("Folio");
  out.setProducer("Folio");
  const blanks = sheets.length * 4 - pages.length;
  return { bytes: await out.save({ useObjectStreams: true }), sheets: sheets.length, blanks };
}

/** The visible area of a page (its crop box). */
function box(page: PDFPage) {
  const b = page.getCropBox();
  return { left: b.x, bottom: b.y, right: b.x + b.width, top: b.y + b.height };
}

/** Fits a page into one half of the sheet, turned as it shows on screen, pushed toward the fold. */
function place(sheet: PDFPage, page: PDFPage, emb: Awaited<ReturnType<PDFDocument["embedPage"]>>, x0: number, w: number, h: number, toward: "left" | "right") {
  const angle = (((page.getRotation().angle % 360) + 360) % 360) as 0 | 90 | 180 | 270;
  const { width: pw, height: ph } = page.getCropBox();
  const turned = angle === 90 || angle === 270;
  const dw = turned ? ph : pw, dh = turned ? pw : ph;
  const s = Math.min(w / dw, h / dh);
  const x = toward === "left" ? x0 : x0 + w - dw * s;
  const y = (h - dh * s) / 2;
  // drawPage scales, then turns about (x, y); move the corner back into place.
  const offset: Record<typeof angle, [number, number]> = { 0: [0, 0], 90: [0, pw * s], 180: [pw * s, ph * s], 270: [ph * s, 0] };
  const [ox, oy] = offset[angle] ?? [0, 0];
  sheet.drawPage(emb, { x: x + ox, y: y + oy, xScale: s, yScale: s, rotate: degrees(-angle) });
}

