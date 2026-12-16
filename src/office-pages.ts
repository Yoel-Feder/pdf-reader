// Turning the open PDF's pages into the data for Excel and PowerPoint export
// (see office-export.ts for the file formats).

import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { buildPptx, buildXlsx, gridOf, rowsOf, type SheetData, type SlideData, type TextBox } from "./office-export";
import { openDocument } from "./pdf";
import { scaleWithinPixels } from "./raster";
import { loadForEditing } from "./save-pdf";
import { fontInRect, removeText, type Rect } from "./text-removal";
import { installedFonts, matchFont, sampleColors } from "./text-edit";

type Progress = (page: number, total: number) => void;

async function textItems(page: PDFPageProxy) {
  const tc = await page.getTextContent();
  return { items: tc.items.filter((i): i is TextItem => "str" in i), styles: tc.styles as Record<string, { fontFamily?: string }> };
}

/** One sheet per page; tables land in cells. */
export async function pdfToXlsx(doc: PDFDocumentProxy, progress: Progress): Promise<Uint8Array> {
  const sheets: SheetData[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    progress(n, doc.numPages);
    const page = await doc.getPage(n);
    const { items } = await textItems(page);
    const { grid, rtl } = gridOf(rowsOf(items));
    sheets.push({
      name: `Page ${n}`,
      grid,
      rtl,
      note: grid.length ? undefined : "This page has no text (it may be a scan). Use Recognize text first, then export again.",
    });
    page.cleanup();
  }
  return buildXlsx(sheets);
}

/** Draw a page onto a new canvas, on white paper. */
async function render(page: PDFPageProxy, dpi: number) {
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: scaleWithinPixels(base.width, base.height, dpi / 72, 16_000_000) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  return canvas;
}

async function encode(canvas: HTMLCanvasElement): Promise<{ data: Uint8Array; type: "png" | "jpeg" }> {
  const blob = (type: string, q?: number) =>
    new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not encode the page"))), type, q));
  const png = await blob("image/png");
  // Photos make huge PNGs; a good JPEG looks the same and is far smaller.
  if (png.size > 700_000) {
    const jpg = await blob("image/jpeg", 0.88);
    if (jpg.size < png.size) return { data: new Uint8Array(await jpg.arrayBuffer()), type: "jpeg" };
  }
  return { data: new Uint8Array(await png.arrayBuffer()), type: "png" };
}

const hex = (c: number[]) => c.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("").toUpperCase();

/**
 * One slide per page: the page as a picture with its text taken out, and
 * the text on top as editable text boxes. Text that can't be taken out
 * (unusual fonts) stays in the picture instead.
 */
export async function pdfToPptx(doc: PDFDocumentProxy, bytes: Uint8Array, password: string | undefined, progress: Progress): Promise<Uint8Array> {
  const pdf = await loadForEditing(bytes);
  const pages: { cells: { rect: Rect; box: TextBox; generic?: string }[] }[] = [];

  // First pass: find the text, its font, and take it out of a copy.
  for (let n = 1; n <= doc.numPages; n++) {
    progress(n, doc.numPages * 2);
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const rotated = page.rotate % 360 !== 0;
    const { items, styles } = await textItems(page);
    const cells: (typeof pages)[number]["cells"] = [];
    if (!rotated) {
      for (const row of rowsOf(items)) {
        for (const c of row.cells) {
          const rect: Rect = { x0: c.x0 - 0.5, y0: c.y - 0.3 * c.size, x1: c.x1 + 0.5, y1: c.y + 0.9 * c.size };
          const [left, base] = vp.convertToViewportPoint(c.x0, c.y);
          const generic = items.find((t) => t.str.trim() && Math.abs(t.transform[5] - c.y) < 0.5 && t.transform[4] >= c.x0 - 0.5)?.fontName;
          cells.push({
            rect,
            generic: generic ? styles[generic]?.fontFamily : undefined,
            box: {
              left, top: base - 0.92 * c.size, width: (c.x1 - c.x0) + c.size * 0.3, height: c.size * 1.25,
              text: c.text, size: c.size, font: "Arial", bold: false, italic: false, color: "000000", rtl: c.rtl,
            },
          });
        }
      }
    }
    if (cells.length) {
      const pdfPage = pdf.getPage(n - 1);
      for (const c of cells) {
        const facts = fontInRect(pdf, pdfPage, c.rect);
        // Fonts on this PC only: Folio's own pack isn't installed in Office.
        const choice = matchFont(facts, c.generic, false, installedFonts(), []);
        Object.assign(c.box, { font: choice.family, bold: choice.bold, italic: choice.italic });
      }
      const result = removeText(pdf, pdfPage, cells.map((c) => c.rect));
      // Keep a text box only where its letters really left the picture.
      pages.push({ cells: cells.filter((_, i) => result.removed[i] > 0) });
    } else pages.push({ cells: [] });
    page.cleanup();
  }

  const stripped = await openDocument(await pdf.save(), password);
  const slides: SlideData[] = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      progress(doc.numPages + n, doc.numPages * 2);
      const info = pages[n - 1];
      const original = await doc.getPage(n);
      const vp = original.getViewport({ scale: 1 });
      const boxes: TextBox[] = [];
      if (info.cells.length) {
        // Colours come from the page as it looks.
        const look = await render(original, 110);
        try {
          for (const c of info.cells) {
            const b = c.box;
            const { text } = sampleColors(look, { left: b.left, top: b.top + b.height * 0.1, width: b.width - c.box.size * 0.3, height: b.height * 0.8 }, vp.width);
            boxes.push({ ...b, color: hex(text) });
          }
        } finally {
          look.width = look.height = 0;
        }
      }
      const bg = await render(await stripped.getPage(n), 150);
      let picture: Awaited<ReturnType<typeof encode>>;
      try {
        picture = await encode(bg);
      } finally {
        bg.width = bg.height = 0;
      }
      slides.push({ width: vp.width, height: vp.height, picture: picture.data, pictureType: picture.type, boxes });
      original.cleanup();
    }
  } finally {
    void stripped.loadingTask.destroy();
  }
  return buildPptx(slides);
}
