import { open } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { renderTextLayer } from "./text-layer";
import { initSearch, onTextLayerRendered, setSearchDocument } from "./search";
import { initSidebar, setSidebarDocument } from "./sidebar";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const viewer = $<HTMLElement>("viewer");
const pagesEl = $<HTMLDivElement>("pages");
const emptyState = $<HTMLDivElement>("empty-state");
const pageInput = $<HTMLInputElement>("page-input");
const pageCount = $<HTMLSpanElement>("page-count");
const zoomLabel = $<HTMLSpanElement>("zoom-label");
const statusEl = $<HTMLElement>("status");
const navButtons = ["prev-btn", "next-btn", "zoom-out-btn", "zoom-in-btn", "fit-btn"].map((id) =>
  $<HTMLButtonElement>(id),
);

const actionButtons = ["export-word-btn", "export-image-btn", "share-btn"].map((id) =>
  $<HTMLButtonElement>(id),
);
const imageMenu = $<HTMLDivElement>("image-menu");
const imageMenuBtn = $<HTMLButtonElement>("export-image-btn");

const ZOOM_STEPS = [0.25, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

let doc: PDFDocumentProxy | null = null;
let docPath = "";
let docName = ""; // file name without ".pdf"
let busy = false;
let scale = 1;
let observer: IntersectionObserver | null = null;
const rendered = new Map<number, number>(); // page number -> scale it was rendered at

function setStatus(text: string) {
  statusEl.textContent = text;
}

async function pickAndOpen() {
  const path = await open({ multiple: false, filters: [{ name: "PDF", extensions: ["pdf"] }] });
  if (typeof path === "string") await openPath(path);
}

async function openPath(path: string) {
  try {
    setStatus(`Opening ${path}…`);
    const data = await readFile(path);
    await doc?.loadingTask.destroy();
    doc = await pdfjs.getDocument({ data }).promise;
    setSearchDocument(doc);
    void setSidebarDocument(doc);
    const name = path.split(/[\\/]/).pop() ?? path;
    docPath = path;
    docName = name.replace(/\.pdf$/i, "");
    await getCurrentWindow().setTitle(`${name} - PDF Reader`);
    emptyState.hidden = true;
    pageInput.disabled = false;
    pageInput.max = String(doc.numPages);
    pageCount.textContent = `/ ${doc.numPages}`;
    navButtons.forEach((b) => (b.disabled = false));
    actionButtons.forEach((b) => (b.disabled = busy));
    await fitWidth();
    viewer.scrollTop = 0;
    setStatus(`${name} · ${doc.numPages} page${doc.numPages === 1 ? "" : "s"}`);
  } catch (err) {
    console.error(err);
    setStatus(`Could not open file: ${err}`);
  }
}

/** Lay out placeholder boxes for every page, then render the visible ones lazily. */
async function layoutPages() {
  if (!doc) return;
  observer?.disconnect();
  rendered.clear();
  pagesEl.replaceChildren();
  zoomLabel.textContent = `${Math.round(scale * 100)}%`;

  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) void renderPage(Number((e.target as HTMLElement).dataset.page));
      }
    },
    { root: viewer, rootMargin: "400px 0px" },
  );

  // Use page 1's size for all placeholders; real sizes are applied when each page renders.
  const first = (await doc.getPage(1)).getViewport({ scale });
  for (let n = 1; n <= doc.numPages; n++) {
    const div = document.createElement("div");
    div.className = "page";
    div.dataset.page = String(n);
    div.style.width = `${first.width}px`;
    div.style.height = `${first.height}px`;
    pagesEl.appendChild(div);
    observer.observe(div);
  }
}

async function renderPage(n: number) {
  if (!doc || rendered.get(n) === scale) return;
  rendered.set(n, scale);
  const page = await doc.getPage(n);
  const viewport = page.getViewport({ scale });
  const dpr = window.devicePixelRatio || 1;
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  const div = pagesEl.querySelector<HTMLDivElement>(`[data-page="${n}"]`);
  if (!div) return;
  div.style.width = `${viewport.width}px`;
  div.style.height = `${viewport.height}px`;
  await page.render({
    canvas,
    canvasContext: canvas.getContext("2d")!,
    viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
  }).promise;
  if (!div.isConnected) return; // zoomed or switched documents while rendering
  div.replaceChildren(canvas);
  try {
    onTextLayerRendered(n, await renderTextLayer(page, viewport, div));
  } catch (err) {
    console.warn(`No selectable text on page ${n}:`, err);
  }
}

function currentPage(): number {
  const mid = viewer.scrollTop + viewer.clientHeight / 3;
  for (const div of pagesEl.children as HTMLCollectionOf<HTMLElement>) {
    if (div.offsetTop + div.offsetHeight > mid) return Number(div.dataset.page);
  }
  return doc?.numPages ?? 1;
}

function goTo(n: number) {
  if (!doc) return;
  n = Math.min(Math.max(1, n), doc.numPages);
  pagesEl.querySelector<HTMLElement>(`[data-page="${n}"]`)?.scrollIntoView({ block: "start" });
  pageInput.value = String(n);
}

async function setScale(next: number) {
  if (!doc) return;
  const page = currentPage();
  scale = Math.min(Math.max(next, ZOOM_STEPS[0]), ZOOM_STEPS[ZOOM_STEPS.length - 1]);
  await layoutPages();
  goTo(page);
}

async function zoom(dir: 1 | -1) {
  const steps = dir > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
  const next = steps.find((s) => (dir > 0 ? s > scale + 0.001 : s < scale - 0.001));
  if (next) await setScale(next);
}

async function fitWidth() {
  if (!doc) return;
  const base = (await doc.getPage(1)).getViewport({ scale: 1 });
  await setScale((viewer.clientWidth - 48) / base.width);
}

// --- export and share --------------------------------------------------

/** Run one export at a time, with the export/share buttons disabled meanwhile. */
async function runExclusive(task: () => Promise<void>) {
  if (!doc || busy) return;
  busy = true;
  actionButtons.forEach((b) => (b.disabled = true));
  try {
    await task();
  } catch (err) {
    console.error(err);
    setStatus(`Export failed: ${err}`);
  } finally {
    busy = false;
    actionButtons.forEach((b) => (b.disabled = !doc));
  }
}

// The export code (and the docx library) loads only when first used.
const exporter = () => import("./export");

const writeExport = (bytes: Uint8Array, headers: Record<string, string> = {}) =>
  invoke<string>("write_export", bytes, { headers });

function exportWord() {
  return runExclusive(async () => {
    const d = doc!;
    const path = await invoke<string | null>("pick_export_file", { kind: "docx", suggestedName: docName });
    if (!path) return;
    const { pdfToDocx } = await exporter();
    const bytes = await pdfToDocx(d, docName, (n, total) =>
      setStatus(`Exporting to Word: page ${n} of ${total}…`),
    );
    await writeExport(bytes);
    setStatus(`Saved Word document: ${path}`);
  });
}

function exportCurrentPagePng() {
  return runExclusive(async () => {
    const d = doc!;
    const n = currentPage();
    const suffix = d.numPages > 1 ? ` - page ${n}` : "";
    const path = await invoke<string | null>("pick_export_file", { kind: "png", suggestedName: docName + suffix });
    if (!path) return;
    setStatus(`Exporting page ${n}…`);
    const { renderPagePng } = await exporter();
    const img = await renderPagePng(await d.getPage(n));
    await writeExport(img.data);
    setStatus(`Saved image: ${path}`);
  });
}

function exportAllPagesPng() {
  return runExclusive(async () => {
    const d = doc!;
    const folder = await invoke<string | null>("pick_export_folder", { baseName: docName });
    if (!folder) return;
    const { renderPagePng } = await exporter();
    const digits = String(d.numPages).length;
    for (let n = 1; n <= d.numPages; n++) {
      setStatus(`Exporting images: page ${n} of ${d.numPages}…`);
      const page = await d.getPage(n);
      const img = await renderPagePng(page);
      page.cleanup();
      await writeExport(img.data, { "x-page": String(n), "x-page-digits": String(digits) });
    }
    setStatus(`Saved ${d.numPages} image${d.numPages === 1 ? "" : "s"} to ${folder}`);
  });
}

async function share() {
  if (!doc) return;
  try {
    await invoke("share_file", { path: docPath });
  } catch (err) {
    console.error(err);
    setStatus(`${err}`);
  }
}

function toggleImageMenu(open = imageMenu.hidden) {
  imageMenu.hidden = !open;
  imageMenuBtn.setAttribute("aria-expanded", String(open));
}

// --- wiring -------------------------------------------------------------
initSearch({ viewer, goTo });
initSidebar({ viewer, goTo, currentPage, getScale: () => scale });
$("open-btn").addEventListener("click", () => void pickAndOpen());
$("prev-btn").addEventListener("click", () => goTo(currentPage() - 1));
$("next-btn").addEventListener("click", () => goTo(currentPage() + 1));
$("zoom-in-btn").addEventListener("click", () => void zoom(1));
$("zoom-out-btn").addEventListener("click", () => void zoom(-1));
$("fit-btn").addEventListener("click", () => void fitWidth());
$("export-word-btn").addEventListener("click", () => void exportWord());
imageMenuBtn.addEventListener("click", (e) => { e.stopPropagation(); toggleImageMenu(); });
$("export-page-png").addEventListener("click", () => { toggleImageMenu(false); void exportCurrentPagePng(); });
$("export-all-png").addEventListener("click", () => { toggleImageMenu(false); void exportAllPagesPng(); });
document.addEventListener("click", () => toggleImageMenu(false));
$("share-btn").addEventListener("click", () => void share());
pageInput.addEventListener("change", () => goTo(Number(pageInput.value)));
viewer.addEventListener("scroll", () => {
  if (doc && document.activeElement !== pageInput) pageInput.value = String(currentPage());
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") toggleImageMenu(false);
  if (e.ctrlKey && e.key.toLowerCase() === "o") { e.preventDefault(); void pickAndOpen(); }
  else if (e.ctrlKey && (e.key === "=" || e.key === "+")) { e.preventDefault(); void zoom(1); }
  else if (e.ctrlKey && e.key === "-") { e.preventDefault(); void zoom(-1); }
  else if (e.target !== pageInput && (e.key === "PageDown" || e.key === "ArrowRight")) { e.preventDefault(); goTo(currentPage() + 1); }
  else if (e.target !== pageInput && (e.key === "PageUp" || e.key === "ArrowLeft")) { e.preventDefault(); goTo(currentPage() - 1); }
});

// Drag and drop a PDF onto the window.
void getCurrentWebview().onDragDropEvent((event) => {
  const p = event.payload;
  if (p.type === "enter" || p.type === "over") document.body.classList.add("drag-over");
  else document.body.classList.remove("drag-over");
  if (p.type === "drop") {
    const pdf = p.paths.find((f) => f.toLowerCase().endsWith(".pdf"));
    if (pdf) void openPath(pdf);
    else setStatus("Only PDF files can be opened.");
  }
});

// Opened from Explorer (double-click, "Open with", or PDF Reader set as the
// default PDF app). The native side has already allowed reading that one file.
// A PDF opened while the app is running arrives as an event; the PDF the app
// was started with is picked up once here, after the listener is in place.
void listen<string>("open-file", (event) => void openPath(event.payload)).then(async () => {
  const launchFile = await invoke<string | null>("take_launch_file");
  if (launchFile) await openPath(launchFile);
});
