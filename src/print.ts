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

function clear() {
  for (const u of urls) URL.revokeObjectURL(u);
  urls = [];
  area.replaceChildren();
}
window.addEventListener("afterprint", clear);

export async function printDocument(doc: PDFDocumentProxy, progress: (n: number, total: number) => void) {
  clear();
  const { AnnotationMode } = await loadPdfjs();
  for (let n = 1; n <= doc.numPages; n++) {
    progress(n, doc.numPages);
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
