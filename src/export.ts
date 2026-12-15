// Export the open PDF to Word (.docx) and to PNG images.
//
// Word export rebuilds the text as editable paragraphs (it does not try to
// copy the exact layout). Pages with no text, such as scans, are put into the
// document as a picture of the page so nothing is lost.

import { APP_NAME } from "./brand";
import { scaleWithinPixels } from "./raster";
import {
  Document,
  ImageRun,
  Packer,
  Paragraph,
  TextRun,
  type IParagraphOptions,
  type ISectionOptions,
} from "docx";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";

/** A paragraph of text pulled from a PDF page. */
export interface Para {
  text: string;
  /** Font size in points. */
  size: number;
  heading: boolean;
}

interface Line {
  text: string;
  y: number;
  size: number;
  x: number;
}

const fontSize = (t: TextItem) => Math.hypot(t.transform[2], t.transform[3]) || t.height || 10;

/**
 * Turn pdf.js text items into paragraphs: items are joined into lines by
 * their baseline, and lines into paragraphs by the gap between them.
 */
export function textToParagraphs(items: TextItem[]): Para[] {
  const lines: Line[] = [];
  let cur: Line | null = null;
  let lastEndX = 0;

  for (const it of items) {
    const size = fontSize(it);
    const x = it.transform[4];
    const y = it.transform[5];
    if (it.str === "" && !it.hasEOL) continue;

    const sameLine = cur && Math.abs(cur.y - y) < Math.max(cur.size, size) * 0.5;
    if (!cur || !sameLine) {
      if (cur && cur.text.trim()) lines.push(cur);
      cur = { text: it.str, y, size, x };
    } else {
      // Add a space if there is a visible gap and neither side has one.
      const gap = x - lastEndX;
      const needsSpace =
        gap > size * 0.15 && !cur.text.endsWith(" ") && !it.str.startsWith(" ") && it.str !== "";
      cur.text += (needsSpace ? " " : "") + it.str;
      cur.size = Math.max(cur.size, size);
    }
    lastEndX = x + it.width;
    if (it.hasEOL && cur) {
      if (cur.text.trim()) lines.push(cur);
      cur = null;
    }
  }
  if (cur && cur.text.trim()) lines.push(cur);
  if (lines.length === 0) return [];

  // The most common font size is the body text size.
  const counts = new Map<number, number>();
  for (const l of lines) {
    const k = Math.round(l.size);
    counts.set(k, (counts.get(k) ?? 0) + l.text.length);
  }
  const body = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const isHeading = (l: Line) => l.size >= body * 1.25;

  // Typical distance between lines of body text, to spot paragraph gaps.
  const steps: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const d = lines[i - 1].y - lines[i].y;
    if (d > 0 && Math.round(lines[i].size) === body) steps.push(d);
  }
  steps.sort((a, b) => a - b);
  const lineStep = steps.length ? steps[Math.floor(steps.length / 2)] : body * 1.2;

  const paras: Para[] = [];
  let p: Para | null = null;
  let prev: Line | null = null;
  for (const l of lines) {
    const startsNew =
      !p ||
      !prev ||
      isHeading(l) !== isHeading(prev) ||
      Math.abs(l.size - prev.size) > body * 0.15 ||
      prev.y - l.y > lineStep * 1.4 || // blank space above
      prev.y - l.y < -1 || // jumped up: new column
      l.x - prev.x > body * 1.5; // indented first line
    if (startsNew) {
      if (p) paras.push(p);
      p = { text: l.text.trim(), size: l.size, heading: isHeading(l) };
    } else {
      const t = p!.text;
      // Re-join words hyphenated across a line break ("exam-" + "ple").
      if (/[a-z]-$/.test(t) && /^[a-z]/.test(l.text.trim())) p!.text = t.slice(0, -1) + l.text.trim();
      else p!.text = `${t} ${l.text.trim()}`;
    }
    prev = l;
  }
  if (p) paras.push(p);
  return paras;
}

export interface PngImage {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Render one page to a PNG at the given resolution (dots per inch). */
export async function renderPagePng(page: PDFPageProxy, dpi = 150): Promise<PngImage> {
  const base = page.getViewport({ scale: 1 });
  // Cap huge pages, then drop the bitmap before the caller keeps the PNG bytes.
  const viewport = page.getViewport({ scale: scaleWithinPixels(base.width, base.height, dpi / 72) });
  const canvas = document.createElement("canvas");
  try {
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext("2d")!;
    // PDFs assume white paper; without this, PNGs get a transparent background.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not encode PNG"))), "image/png"),
    );
    const data = new Uint8Array(await blob.arrayBuffer());
    return { data, width: viewport.width, height: viewport.height };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

type Progress = (page: number, total: number) => void;

/** Build a .docx from the whole PDF. */
export async function pdfToDocx(
  doc: PDFDocumentProxy,
  title: string,
  onProgress: Progress = () => {},
  renderPng: (page: PDFPageProxy) => Promise<PngImage> = (p) => renderPagePng(p),
): Promise<Uint8Array> {
  const first = (await doc.getPage(1)).getViewport({ scale: 1 });
  // Use the PDF's page size and 1 inch margins (sizes in twentieths of a point).
  const margin = 1440;
  const pageWidthPt = first.width;
  const pageHeightPt = first.height;
  const textWidthPx = ((pageWidthPt * 20 - 2 * margin) / 20) * (96 / 72);
  const textHeightPx = ((pageHeightPt * 20 - 2 * margin) / 20) * (96 / 72);

  const children: Paragraph[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    onProgress(n, doc.numPages);
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const items = content.items.filter((i): i is TextItem => "str" in i);
    const paras = textToParagraphs(items);
    const pageParas: IParagraphOptions[] = [];

    if (paras.length === 0) {
      // No text (scanned page or drawing): keep it as a picture. The renderer
      // caps the page and frees its canvas before this stores the PNG bytes.
      const img = await renderPng(page);
      const fit = Math.min(textWidthPx / img.width, textHeightPx / img.height, 1);
      pageParas.push({
          children: [
            new ImageRun({
              type: "png",
              data: img.data,
              transformation: { width: Math.round(img.width * fit), height: Math.round(img.height * fit) },
              altText: { name: `Page ${n}`, title: `Page ${n}`, description: `Page ${n} of ${title}` },
            }),
          ],
      });
    } else {
      for (const p of paras) {
        const half = Math.round(Math.min(Math.max(p.size, 6), 72) * 2); // docx sizes are half-points
        pageParas.push({
          spacing: { after: p.heading ? 160 : 120 },
          children: [new TextRun({ text: p.text, size: half, bold: p.heading })],
        });
      }
    }
    page.cleanup();

    // Start each PDF page on a new Word page.
    pageParas.forEach((opts, i) =>
      children.push(new Paragraph({ ...opts, pageBreakBefore: n > 1 && i === 0 })),
    );
  }

  const section: ISectionOptions = {
    properties: {
      page: {
        size: { width: Math.round(pageWidthPt * 20), height: Math.round(pageHeightPt * 20) },
        margin: { top: margin, bottom: margin, left: margin, right: margin },
      },
    },
    children,
  };
  const word = new Document({
    title,
    creator: APP_NAME,
    styles: { default: { document: { run: { font: "Calibri" } } } },
    sections: [section],
  });
  return Packer.pack(word, "uint8array");
}
