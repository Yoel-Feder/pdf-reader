import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

/**
 * pdf.js, loaded on demand. Keeping it out of the startup bundle lets the
 * window and the start screen appear before ~450 kB of PDF code is parsed.
 * It is fetched in the background right after startup (warmUpPdfjs), or at
 * once when a PDF is opened, whichever comes first.
 */

type Pdfjs = typeof import("pdfjs-dist");

let loading: Promise<Pdfjs> | null = null;
let worker: InstanceType<Pdfjs["PDFWorker"]> | null = null;

export function loadPdfjs(): Promise<Pdfjs> {
  loading ??= import("pdfjs-dist").then((pdfjs) => {
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    return pdfjs;
  });
  return loading;
}

/**
 * One pdf.js worker shared by every open document (tab), started ahead of time
 * so the first PDF does not wait for the 1.2 MB worker script to load.
 */
export async function getWorker() {
  const pdfjs = await loadPdfjs();
  if (!worker || worker.destroyed) worker = new pdfjs.PDFWorker();
  return worker;
}

/** Load pdf.js and start its worker when the app is otherwise idle. */
export function warmUpPdfjs() {
  const start = () => void getWorker().catch((err) => console.warn("pdf.js warm-up failed:", err));
  if ("requestIdleCallback" in window) requestIdleCallback(start, { timeout: 1500 });
  else setTimeout(start, 200);
}

export async function openDocument(data: Uint8Array, password?: string) {
  const [pdfjs, w] = await Promise.all([loadPdfjs(), getWorker()]);
  return pdfjs.getDocument({ data, worker: w, password }).promise;
}

/** Why pdf.js refused a document: it needs a password, or the one given was wrong. */
export function passwordProblem(err: unknown): "need" | "wrong" | null {
  const e = err as { name?: string; code?: number } | null;
  if (e?.name !== "PasswordException") return null;
  return e.code === 2 ? "wrong" : "need";
}
