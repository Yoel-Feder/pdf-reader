import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { Worker as OcrWorker } from "tesseract.js";

/**
 * OCR for scanned PDFs. Pages without any text are drawn at ~300 DPI and read
 * with Tesseract (WebAssembly, bundled with the app: no internet needed). The
 * recognized lines become an invisible text layer, like the one for normal
 * PDFs, so scanned text can be selected, copied and found with Ctrl+F.
 *
 * Results stay in memory for as long as the document is open.
 */

/**
 * One recognized word (with its trailing space, except at the end of a line),
 * positioned as fractions (0..1) of the page size.
 */
export interface OcrLine {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  /** Last word of its line. */
  eol: boolean;
}

const OCR_DPI = 300;
const MAX_SIDE = 4200; // px: caps memory and time for huge pages
const MIN_CONFIDENCE = 30;

const results = new WeakMap<PDFDocumentProxy, Map<number, OcrLine[]>>();
const textless = new WeakMap<PDFDocumentProxy, Map<number, boolean>>();

let workerPromise: Promise<OcrWorker> | null = null;

export function ocrLines(doc: PDFDocumentProxy, page: number): OcrLine[] | undefined {
  return results.get(doc)?.get(page);
}

/** True if the page has no text of its own (typically a scanned image). */
export async function pageHasNoText(doc: PDFDocumentProxy, n: number): Promise<boolean> {
  let known = textless.get(doc);
  if (!known) textless.set(doc, (known = new Map()));
  const cached = known.get(n);
  if (cached !== undefined) return cached;
  const page = await doc.getPage(n);
  const tc = await page.getTextContent();
  const none = !tc.items.some((it) => "str" in it && it.str.trim() !== "");
  known.set(n, none);
  return none;
}

function getWorker(): Promise<OcrWorker> {
  workerPromise ??= import("tesseract.js").then(({ createWorker, OEM }) =>
    createWorker("eng", OEM.LSTM_ONLY, {
      // Everything is served by the app itself (copied by scripts/copy-ocr-assets.mjs).
      workerPath: "/ocr/worker.min.js",
      corePath: "/ocr/tesseract-core-simd-lstm.wasm.js",
      langPath: "/ocr",
      workerBlobURL: false,
      gzip: true,
      // Keep the language model in IndexedDB after the first load.
      cacheMethod: "write",
    }),
  );
  workerPromise.catch(() => (workerPromise = null));
  return workerPromise;
}

/** Stop the OCR engine (frees its memory). It restarts on the next use. */
export async function stopOcr() {
  const w = workerPromise;
  workerPromise = null;
  if (w) await (await w).terminate().catch(() => {});
}

async function renderForOcr(page: PDFPageProxy): Promise<HTMLCanvasElement> {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(OCR_DPI / 72, MAX_SIDE / Math.max(base.width, base.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  return canvas;
}

/** Recognize one page and remember the result. */
export async function recognizePage(doc: PDFDocumentProxy, n: number): Promise<OcrLine[]> {
  const existing = ocrLines(doc, n);
  if (existing) return existing;
  const [worker, page] = await Promise.all([getWorker(), doc.getPage(n)]);
  const canvas = await renderForOcr(page);
  const { data } = await worker.recognize(canvas, {}, { text: false, blocks: true });
  const W = canvas.width;
  const H = canvas.height;
  canvas.width = canvas.height = 0; // release the bitmap now
  const lines: OcrLine[] = [];
  for (const block of data.blocks ?? []) {
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        if (line.confidence < MIN_CONFIDENCE) continue;
        const words = line.words.filter((w) => w.text.trim());
        // All words of a line share the line's top and height, so the text sits on one baseline.
        const { y0, y1 } = line.bbox;
        words.forEach((w, i) => {
          const next = words[i + 1];
          const eol = !next;
          // A word's box reaches to the next word, so the space between them is selectable too.
          const x1 = next ? Math.max(next.bbox.x0, w.bbox.x1) : w.bbox.x1;
          lines.push({
            text: w.text.trim() + (eol ? "" : " "),
            left: w.bbox.x0 / W,
            top: y0 / H,
            width: (x1 - w.bbox.x0) / W,
            height: (y1 - y0) / H,
            eol,
          });
        });
      }
    }
  }
  let map = results.get(doc);
  if (!map) results.set(doc, (map = new Map()));
  map.set(n, lines);
  return lines;
}

/**
 * Lay recognized words over a page as invisible, selectable text, in place of
 * pdf.js's (empty) text layer. Returns one span per word, in `lines` order.
 */
export function renderOcrLayer(lines: OcrLine[], pageDiv: HTMLElement): HTMLElement[] {
  pageDiv.querySelector(".textLayer")?.remove();
  const container = document.createElement("div");
  container.className = "textLayer ocrLayer";
  pageDiv.append(container);
  const pageW = pageDiv.clientWidth;
  const pageH = pageDiv.clientHeight;
  const measure = document.createElement("canvas").getContext("2d")!;
  const spans = lines.map((line) => {
    const span = document.createElement("span");
    span.textContent = line.text;
    const fontPx = line.height * pageH;
    span.style.left = `${line.left * 100}%`;
    span.style.top = `${line.top * 100}%`;
    span.style.fontSize = `${fontPx}px`;
    span.style.fontFamily = "sans-serif";
    // Stretch the text so it covers the word exactly as it appears on the scan.
    measure.font = `${fontPx}px sans-serif`;
    const natural = measure.measureText(line.text).width;
    if (natural > 0) span.style.transform = `scaleX(${(line.width * pageW) / natural})`;
    container.append(span);
    if (line.eol) container.append(document.createElement("br"));
    return span;
  });
  const end = document.createElement("div");
  end.className = "endOfContent";
  container.append(end);
  container.addEventListener("mousedown", () => container.classList.add("selecting"));
  return spans;
}
