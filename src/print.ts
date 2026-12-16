import type { PDFDocumentProxy } from "pdfjs-dist";
import { invoke } from "@tauri-apps/api/core";
import { loadPdfjs } from "./pdf";
import { scaleWithinPixels } from "./raster";
import { choosePrint, type PrintChoice, type PrintRequest } from "./print-dialog";
import { PAPERS, autoTurn, placePage, sheetSize } from "./print-layout";

/**
 * Printing: Folio's own print window (print-dialog.ts) picks the printer and
 * settings with a preview that always fits on screen. Then every page is drawn
 * at print resolution into a hidden area that only shows when printing (see
 * #print-area in styles.css), placed on the sheet as the preview showed, and
 * Rust prints it straight to the printer (src-tauri/src/print.rs). Outside the
 * app (browser preview) the browser's print window is used instead.
 */

const DPI = 150;
const area = document.getElementById("print-area") as HTMLDivElement;
let urls: string[] = [];
/** Sheet size and page placement for this print. A constructed style sheet, because the app's content policy blocks <style> elements. */
let pageStyle: CSSStyleSheet | null = null;

function clear() {
  for (const u of urls) URL.revokeObjectURL(u);
  urls = [];
  area.replaceChildren();
  if (pageStyle) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== pageStyle);
  pageStyle = null;
}
window.addEventListener("afterprint", clear);

export type PrintOptions = Omit<PrintRequest, "current"> & { current?: number };

/**
 * Shows the print window and prints. Returns "sent" when the pages went to
 * the printer, "dialog" when the Windows print dialog took over, or null if
 * the user cancelled.
 * `progress` is called while pages are being prepared.
 */
export async function printDocument(doc: PDFDocumentProxy, progress: (n: number, total: number) => void, options: PrintOptions = {}): Promise<"sent" | "dialog" | null> {
  clear();
  const choice = await choosePrint(doc, { current: 1, ...options });
  if (!choice) return null;
  await layOut(doc, choice, progress);
  if (choice.system) {
    // The Windows print dialog picks the paper, so the pages just fill whatever sheet it uses.
    try {
      await invoke("print_with_system_dialog");
    } catch {
      await window.print();
    }
    return "dialog";
  }
  const [w, h] = PAPERS[choice.paper].size;
  try {
    await invoke("print_now", {
      job: { printer: choice.printer, copies: choice.copies, landscape: choice.landscape, duplex: choice.duplex, color: choice.color, paperWidth: w, paperHeight: h },
    });
    clear();
  } catch (err) {
    if (err !== "unsupported") throw err;
    await window.print(); // not on Windows: the browser's print window
    return "dialog";
  }
  return "sent";
}

/** Draws the chosen pages into the print area, each on its own sheet. */
async function layOut(doc: PDFDocumentProxy, choice: PrintChoice, progress: (n: number, total: number) => void) {
  const [sw, sh] = sheetSize(choice.paper, choice.landscape);
  if (!choice.system) {
    pageStyle = new CSSStyleSheet();
    // 1px less than the sheet, so rounding never spills a page onto a second sheet.
    pageStyle.replaceSync(`@page { size: ${sw}in ${sh}in; margin: 0; }
@media print { .print-page.placed { width: ${sw}in; height: calc(${sh}in - 1px); } }`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, pageStyle];
  }
  const { AnnotationMode } = await loadPdfjs();
  for (const [i, n] of choice.pages.entries()) {
    progress(i + 1, choice.pages.length);
    const page = await doc.getPage(n);
    const upright = page.getViewport({ scale: 1 });
    const turn = choice.autoTurn ? autoTurn("auto", choice.landscape, upright.width, upright.height) : 0;
    const rotation = (page.rotate + turn) % 360;
    const base = page.getViewport({ scale: 1, rotation });
    const place = placePage(base.width, base.height, sw, sh, choice.mode);
    // Enough pixels for DPI at the size it prints.
    const scale = Math.max((place.w * DPI) / base.width, 0.1);
    const viewport = page.getViewport({ scale: scaleWithinPixels(base.width, base.height, scale), rotation });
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
      if (!choice.system) {
        // Placed exactly as in the preview: fitted inside the margins, or at actual size.
        sheet.classList.add("placed");
        Object.assign(img.style, { left: `${place.x}in`, top: `${place.y}in`, width: `${place.w}in`, height: `${place.h}in` });
      }
      sheet.append(img);
      area.append(sheet);
      await img.decode();
    } finally {
      page.cleanup();
      canvas.width = canvas.height = 0;
    }
  }
}
