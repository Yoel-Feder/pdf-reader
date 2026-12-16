import type { PDFDocumentProxy } from "pdfjs-dist";
import { loadPdfjs } from "./pdf";
import { scaleWithinPixels } from "./raster";

/**
 * Printing: every page is drawn at print resolution into a hidden area that
 * only shows when printing (see #print-area in styles.css), then the Windows
 * print dialog opens. In the app, window.print() is Tauri's print command,
 * which shows WebView2's print dialog (printer, page range, copies).
 */

const DPI = 150;
const area = document.getElementById("print-area") as HTMLDivElement;
let urls: string[] = [];
/** Sets the sheet size while a booklet prints, so the print window starts in landscape. */
// A constructed style sheet, because the app's content policy blocks <style> elements.
let pageStyle: CSSStyleSheet | null = null;

function clear() {
  for (const u of urls) URL.revokeObjectURL(u);
  urls = [];
  area.replaceChildren();
  if (pageStyle) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== pageStyle);
  pageStyle = null;
}

export interface PrintOptions {
  /** Only these pages (1-based), in this order. */
  pages?: number[];
  /** Paper size and orientation for the print window, e.g. "A4 landscape". */
  size?: string;
}
window.addEventListener("afterprint", clear);

export async function printDocument(doc: PDFDocumentProxy, progress: (n: number, total: number) => void, options: PrintOptions = {}) {
  clear();
  if (options.size && /^[a-z0-9 ]+$/i.test(options.size)) {
    pageStyle = new CSSStyleSheet();
    pageStyle.replaceSync(`@page { size: ${options.size}; margin: 0; }`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, pageStyle];
  }
  const { AnnotationMode } = await loadPdfjs();
  const list = options.pages ?? Array.from({ length: doc.numPages }, (_, i) => i + 1);
  for (const [i, n] of list.entries()) {
    progress(i + 1, list.length);
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: scaleWithinPixels(base.width, base.height, DPI / 72) });
    const canvas = document.createElement("canvas");
    try {
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({
        canvas,
        canvasContext: ctx,
        viewport,
        intent: "print",
        // Include what was typed into form fields.
        annotationMode: AnnotationMode.ENABLE_STORAGE,
      }).promise;
      const blob = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("out of memory"))), "image/png"));
      const url = URL.createObjectURL(blob);
      urls.push(url);
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      const sheet = document.createElement("div");
      sheet.className = "print-page";
      sheet.append(img);
      area.append(sheet);
      await img.decode();
    } finally {
      page.cleanup();
      canvas.width = canvas.height = 0;
    }
  }
  await window.print();
}
