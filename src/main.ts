import "@fontsource/nunito/latin-800.css"; // brand font (Coral package), bundled so it works offline
import { ask, open } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { initBookletDialog } from "./booklet-dialog";
import { loadPdfjs, openDocument, passwordProblem, warmUpPdfjs } from "./pdf";
import { askPassword, askProtection } from "./protect-ui";
import { renderTextLayer } from "./text-layer";
import { forgetDrawnPage, initSearch, onTextLayerRendered, openFind, setSearchDocument } from "./search";
import { APP_NAME } from "./brand";
import { initSidebar, setSidebarDocument } from "./sidebar";
import { initView, isReadingView, setReadingView } from "./view";
import { ocrLines, pageHasNoText, recognizePage, renderOcrLayer, stopOcr } from "./ocr";
import { onOcrText } from "./search";
import { commitOpenEditor, Edits, editsChanged, initAnnotate, isEditing, renderAnnotLayer, setAnnotDocument } from "./annotate";
import type { PageOp } from "./save-pdf";
import { formsChanged, renderFormLayer } from "./forms";
import { initSign } from "./sign";
import { initCreate } from "./create-ui";
import {
  allowRecent, initRecent, loadPosition, rememberRecent, samePath, savePosition,
  type ReadingPosition,
} from "./recent";
import { WheelSteps } from "./wheel-steps";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const viewer = $<HTMLElement>("viewer");
const pagesEl = $<HTMLDivElement>("pages");
const emptyState = $<HTMLDivElement>("empty-state");
const pageInput = $<HTMLInputElement>("page-input");
const pageCount = $<HTMLSpanElement>("page-count");
const zoomLabel = $<HTMLSpanElement>("zoom-label");
const fitPageBtn = $<HTMLButtonElement>("fit-page-btn");
const fitWidthBtn = $<HTMLButtonElement>("fit-btn");
const statusEl = $<HTMLElement>("status");
const navButtons = ["prev-btn", "next-btn", "zoom-out-btn", "zoom-in-btn", "fit-btn", "fit-page-btn", "fullscreen-btn", "ocr-btn", "find-btn", "compare-btn"].map((id) =>
  $<HTMLButtonElement>(id),
);

const actionButtons = ["export-btn", "share-btn", "print-btn"].map((id) =>
  $<HTMLButtonElement>(id),
);
const exportMenu = $<HTMLDivElement>("export-menu");
const exportMenuBtn = $<HTMLButtonElement>("export-btn");

const ZOOM_STEPS = [0.25, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

/** One open PDF. Only the active tab's pages are in the DOM. */
interface Tab {
  path: string;
  name: string;
  doc: PDFDocumentProxy;
  /** Zoom and position to restore when switching back; null (a new tab) = fit page. */
  scale: number | Fit | null;
  pos: ReadingPosition | null;
  el: HTMLElement;
  /** Set once the "this page is scanned, try OCR" hint has been shown. */
  scanHintShown?: boolean;
  /** The file as opened; saving writes the edits into a copy of it. */
  bytes: Uint8Array;
  edits: Edits;
  /** Changed since it was opened or last saved. */
  dirty: boolean;
  /** The password it was opened with, if it needed one (memory only). */
  password?: string;
}

const tabStrip = $<HTMLElement>("tab-strip");
const tabs: Tab[] = [];
let active: Tab | null = null;
let doc: PDFDocumentProxy | null = null;
let docPath = "";
let docName = ""; // file name without ".pdf"
let busy = false;
let scale = 1;
/** How the zoom follows the window: whole page, page width, or null after a manual zoom. */
type Fit = "page" | "width";
let fitMode: Fit | null = "page";
let observer: IntersectionObserver | null = null;
const rendered = new Map<number, number>(); // page number -> scale it was rendered at
/** Bumped on every layout so a render started for a previous zoom or tab is ignored. */
let layoutGen = 0;
let paintSeq = 0;
const inflight = new Map<number, { gen: number; scale: number; token: number }>();

function setStatus(text: string) {
  statusEl.textContent = text;
}

async function pickAndOpen() {
  const path = await open({ multiple: false, filters: [{ name: "PDF", extensions: ["pdf"] }] });
  if (typeof path === "string") await openPath(path);
}

/** Open a PDF in a new tab, or switch to its tab if it is already open. */
async function openPath(path: string) {
  const existing = tabs.find((t) => samePath(t.path, path));
  if (existing) return switchTo(existing);
  const name = path.split(/[\\/]/).pop() ?? path;
  try {
    setStatus(`Opening ${path}…`);
    // Read the file while pdf.js loads, if it hasn't yet.
    const [data] = await Promise.all([readFile(path), loadPdfjs()]);
    const opened = await openProtected(data, name);
    if (!opened) return setStatus("");
    const { doc: newDoc, password } = opened;
    const tab: Tab = {
      path, name, doc: newDoc, scale: null, pos: loadPosition(path), el: makeTabEl(name, path),
      bytes: data, edits: new Edits(), dirty: false, password,
    };
    watchForms(tab);
    tabs.push(tab);
    tabStrip.append(tab.el);
    tabStrip.hidden = false;
    tab.el.addEventListener("click", () => void switchTo(tab));
    tab.el.addEventListener("auxclick", (e) => { if (e.button === 1) void closeTab(tab); });
    tab.el.querySelector(".tab-close")!.addEventListener("click", (e) => { e.stopPropagation(); void closeTab(tab); });
    await switchTo(tab);
    void rememberRecent(path);
  } catch (err) {
    console.error(err);
    setStatus(`Could not open ${name}: ${err}`);
  }
}

/** Open a PDF with pdf.js, asking for its password if it has one. Null if cancelled. */
async function openProtected(data: Uint8Array, name: string): Promise<{ doc: PDFDocumentProxy; password?: string } | null> {
  let password: string | undefined;
  for (;;) {
    try {
      // pdf.js takes ownership of the bytes it gets, so give it a copy.
      const d = await openDocument(data.slice(), password);
      if (password !== undefined) {
        const { rememberPassword } = await import("./save-pdf");
        rememberPassword(password);
      }
      return { doc: d, password };
    } catch (err) {
      const problem = passwordProblem(err);
      if (!problem) throw err;
      const typed = await askPassword(name, problem === "wrong");
      if (typed === null) return null;
      password = typed;
    }
  }
}

/** Reopen a file from the recent list (needs read access granted again). */
async function openRecent(path: string) {
  if (tabs.some((t) => samePath(t.path, path)) || (await allowRecent(path))) await openPath(path);
  else setStatus(`${path} is no longer available.`);
}

function makeTabEl(name: string, path: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "tab";
  el.setAttribute("role", "tab");
  el.title = path;
  const label = document.createElement("span");
  label.className = "tab-name";
  label.textContent = name;
  const close = document.createElement("button");
  close.className = "tab-close";
  close.title = "Close (Ctrl+W)";
  close.textContent = "×";
  el.append(label, close);
  return el;
}

/** Where the reader is in the active document. */
function readingPosition(): ReadingPosition | null {
  if (!doc) return null;
  const page = currentPage();
  const div = pagesEl.querySelector<HTMLElement>(`[data-page="${page}"]`);
  if (!div) return null;
  const offset = (viewer.scrollTop - div.offsetTop) / div.offsetHeight;
  return { page, offset: Math.min(Math.max(offset, 0), 1) };
}

function restorePosition(pos: ReadingPosition | null) {
  if (!doc || !pos) return void (viewer.scrollTop = 0);
  const n = Math.min(pos.page, doc.numPages);
  const div = pagesEl.querySelector<HTMLElement>(`[data-page="${n}"]`);
  if (!div) return;
  viewer.scrollTop = div.offsetTop + pos.offset * div.offsetHeight;
  pageInput.value = String(n);
}

/** Save the active tab's place, in the tab and on disk for next time. */
function saveActive() {
  if (!active) return;
  const pos = readingPosition();
  if (!pos) return;
  active.pos = pos;
  active.scale = fitMode ?? scale;
  savePosition(active.path, pos);
}

async function switchTo(tab: Tab) {
  if (tab === active) return;
  commitOpenEditor(); // into the tab it was typed in, before that tab stops being active
  saveActive();
  active = tab;
  doc = tab.doc;
  docPath = tab.path; // used by export and share
  docName = tab.name.replace(/\.pdf$/i, "");
  for (const t of tabs) {
    t.el.classList.toggle("active", t === tab);
    t.el.setAttribute("aria-selected", String(t === tab));
  }
  tab.el.scrollIntoView({ block: "nearest", inline: "nearest" });
  setSearchDocument(doc);
  void setSidebarDocument(doc);
  setAnnotDocument(tab.edits);
  await updateTitle();
  emptyState.hidden = true;
  pageInput.disabled = false;
  pageInput.max = String(doc.numPages);
  pageCount.textContent = `/ ${doc.numPages}`;
  navButtons.forEach((b) => (b.disabled = false));
  actionButtons.forEach((b) => (b.disabled = busy));
  if (tab.scale === null || typeof tab.scale === "string") await fit(tab.scale ?? "page");
  else {
    setFitMode(null);
    scale = tab.scale;
    await layoutPages();
  }
  if (active !== tab) return; // switched again meanwhile
  restorePosition(tab.pos);
  const where = tab.pos && tab.pos.page > 1 ? ` · back on page ${Math.min(tab.pos.page, doc.numPages)}` : "";
  setStatus(`${tab.name} · ${doc.numPages} page${doc.numPages === 1 ? "" : "s"}${where}`);
}

async function closeTab(tab: Tab) {
  if (!tabs.includes(tab)) return;
  if (tab.dirty) {
    if (tab !== active) await switchTo(tab);
    const discard = await ask(`${tab.name} has changes that are not saved. Close it and lose them?`, {
      title: APP_NAME, kind: "warning", okLabel: "Close without saving", cancelLabel: "Keep open",
    });
    if (!discard) return;
  }
  const i = tabs.indexOf(tab);
  if (i < 0) return;
  if (tab === active) saveActive();
  tabs.splice(i, 1);
  tab.el.remove();
  reportUnsaved();
  if (tab === active) {
    active = null;
    const next = tabs[Math.min(i, tabs.length - 1)];
    if (next) await switchTo(next);
    else await showNoDocument();
  }
  void tab.doc.loadingTask.destroy();
  // Forget its password once no open tab needs it.
  const pw = tab.password;
  if (pw !== undefined && !tabs.some((t) => t.password === pw)) void import("./save-pdf").then((m) => m.forgetPassword(pw));
}

async function showNoDocument() {
  layoutGen++;
  inflight.clear();
  if (ocrRun) ocrRun.cancelled = true;
  void stopOcr();
  if (isReadingView()) void setReadingView(false);
  doc = null;
  observer?.disconnect();
  rendered.clear();
  pagesEl.replaceChildren();
  tabStrip.hidden = true;
  emptyState.hidden = false;
  pageInput.disabled = true;
  pageInput.value = "1";
  pageCount.textContent = "/ 0";
  navButtons.forEach((b) => (b.disabled = true));
  actionButtons.forEach((b) => (b.disabled = true));
  docPath = docName = "";
  setSearchDocument(null);
  void setSidebarDocument(null);
  setAnnotDocument(null);
  setStatus("");
  await getCurrentWindow().setTitle(APP_NAME);
}

function cycleTab(dir: 1 | -1) {
  if (tabs.length < 2 || !active) return;
  const i = tabs.indexOf(active);
  void switchTo(tabs[(i + dir + tabs.length) % tabs.length]);
}

/** Lay out placeholder boxes for every page, then render the visible ones lazily. */
async function layoutPages() {
  if (!doc) return;
  const gen = ++layoutGen;
  const d = doc;
  const s = scale;
  observer?.disconnect();
  observer = null;
  rendered.clear();
  inflight.clear();
  pagesEl.replaceChildren();
  zoomLabel.textContent = `${Math.round(s * 100)}%`;

  // Use page 1's size for all placeholders; real sizes are applied when each page renders.
  const first = (await d.getPage(1)).getViewport({ scale: s });
  if (gen !== layoutGen || doc !== d) return;

  const obs = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const el = e.target as HTMLElement;
        if (e.isIntersecting) void renderPage(Number(el.dataset.page));
        else releasePage(el);
      }
    },
    { root: viewer, rootMargin: "400px 0px" },
  );
  const frag = document.createDocumentFragment();
  const divs: HTMLDivElement[] = [];
  for (let n = 1; n <= d.numPages; n++) {
    const div = document.createElement("div");
    div.className = "page";
    div.dataset.page = String(n);
    div.style.width = `${first.width}px`;
    div.style.height = `${first.height}px`;
    frag.append(div);
    divs.push(div);
  }
  if (gen !== layoutGen || doc !== d) return;
  observer = obs;
  pagesEl.append(frag);
  for (const div of divs) obs.observe(div);
}

/** Drop a page's bitmap and text once it scrolls well out of view. The placeholder keeps its size. */
function releasePage(div: HTMLElement) {
  const n = Number(div.dataset.page);
  if (!Number.isFinite(n)) return;
  if (div.querySelector(".text-edit, .annot-pop")) return;
  const activeEl = document.activeElement;
  if (activeEl && activeEl !== document.body && div.contains(activeEl)) return;
  if (!div.querySelector("canvas") && !rendered.has(n) && !inflight.has(n)) return;
  inflight.delete(n);
  rendered.delete(n);
  forgetDrawnPage(n);
  for (const canvas of div.querySelectorAll("canvas")) {
    canvas.width = 0;
    canvas.height = 0;
  }
  div.replaceChildren();
}

async function renderPage(n: number) {
  const gen = layoutGen;
  const d = doc;
  const s = scale;
  if (!d || rendered.get(n) === s) return;
  const pending = inflight.get(n);
  if (pending && pending.gen === gen && pending.scale === s) return;
  const token = ++paintSeq;
  inflight.set(n, { gen, scale: s, token });
  const still = () => inflight.get(n)?.token === token && layoutGen === gen;
  let canvas: HTMLCanvasElement | null = null;
  try {
    const page = await d.getPage(n);
    if (!still()) return;
    const viewport = page.getViewport({ scale: s });
    const dpr = window.devicePixelRatio || 1;
    canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    const div = pagesEl.querySelector<HTMLDivElement>(`[data-page="${n}"]`);
    if (!div || !still()) return;
    div.style.width = `${viewport.width}px`;
    div.style.height = `${viewport.height}px`;
    const { AnnotationMode } = await loadPdfjs();
    if (!still()) return;
    const annotationCanvasMap = new Map<string, HTMLCanvasElement>();
    await page.render({
      canvas,
      canvasContext: canvas.getContext("2d")!,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      // Form fields are drawn as real inputs by the form layer, not on the canvas.
      annotationMode: AnnotationMode.ENABLE_FORMS,
      annotationCanvasMap,
    }).promise;
    if (!still() || !div.isConnected) return;
    // Keep an open editor (text box, line edit, note) so a late re-render doesn't close it mid-typing.
    const open = [...div.querySelectorAll(":scope > .text-edit, :scope > .textbox-bar, :scope > .annot-pop")];
    div.replaceChildren(canvas, ...open);
    canvas = null; // the page owns this bitmap now
    renderAnnotLayer(n, div, viewport);
    try {
      const ocr = ocrLines(d, n);
      const spans = ocr ? renderOcrLayer(ocr, div) : await renderTextLayer(page, viewport, div, still);
      if (!still()) return;
      onTextLayerRendered(n, spans);
      if (!ocr && !spans.some((span) => span.textContent?.trim())) noteScannedPage(n);
    } catch (err) {
      console.warn(`No selectable text on page ${n}:`, err);
    }
    if (!still()) return;
    try {
      await renderFormLayer(d, page, viewport, div, annotationCanvasMap, still);
    } catch (err) {
      console.warn(`Could not show the form fields on page ${n}:`, err);
    }
    if (still()) rendered.set(n, s);
  } catch {
    // Failed or the document was closed. Leave the page unmarked so a later layout can retry.
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (inflight.get(n)?.token === token) inflight.delete(n);
  }
}

// --- OCR (scanned pages) ---------------------------------------------------

const ocrBtn = $<HTMLButtonElement>("ocr-btn");
const OCR_TITLE = ocrBtn.title;
let ocrRun: { doc: PDFDocumentProxy; cancelled: boolean } | null = null;

/** The first time a tab shows a page with no text, point at the OCR button. */
function noteScannedPage(n: number) {
  if (!active || active.scanHintShown || ocrRun) return;
  active.scanHintShown = true;
  ocrBtn.classList.add("attention");
  setStatus(`Page ${n} is a scanned image with no text. Click "Recognize text" in the toolbar to make it searchable and copyable.`);
}

/** Recognize every page without text in the active document, the current page first. */
async function runOcr() {
  if (ocrRun) {
    ocrRun.cancelled = true;
    return;
  }
  if (!doc) return;
  const run = { doc, cancelled: false };
  ocrRun = run;
  ocrBtn.setAttribute("aria-pressed", "true");
  ocrBtn.title = "Stop recognizing text";
  ocrBtn.classList.remove("attention");
  const d = doc;
  const first = currentPage();
  const order = [first, ...Array.from({ length: d.numPages }, (_, i) => i + 1).filter((n) => n !== first)];
  let done = 0;
  try {
    setStatus("Looking for scanned pages…");
    const todo: number[] = [];
    for (const n of order) {
      if (run.cancelled) break;
      if (!ocrLines(d, n) && (await pageHasNoText(d, n))) todo.push(n);
    }
    if (!todo.length && !run.cancelled) {
      setStatus("Every page already has text, so OCR isn't needed.");
      return;
    }
    for (const n of todo) {
      if (run.cancelled) break;
      setStatus(`Recognizing text: page ${n} (${done + 1} of ${todo.length} scanned pages)…${done === 0 ? " The first page takes longer while the OCR engine starts." : ""}`);
      const lines = await recognizePage(d, n);
      done++;
      if (d !== doc) continue; // the user switched tabs; the result is kept for later
      onOcrText(n);
      const div = pagesEl.querySelector<HTMLDivElement>(`[data-page="${n}"]`);
      if (div?.querySelector("canvas")) onTextLayerRendered(n, renderOcrLayer(lines, div));
    }
    setStatus(
      run.cancelled
        ? `OCR stopped after ${done} page${done === 1 ? "" : "s"}.`
        : `Recognized text on ${done} scanned page${done === 1 ? "" : "s"}. It can now be selected, copied and searched.`,
    );
  } catch (err) {
    console.error(err);
    setStatus(`OCR failed: ${err}`);
  } finally {
    ocrRun = null;
    ocrBtn.setAttribute("aria-pressed", "false");
    ocrBtn.title = OCR_TITLE;
    // Free the engine's memory (~100 MB) when no document needs it any more.
    if (!tabs.length) void stopOcr();
  }
}

function currentPage(): number {
  const children = pagesEl.children;
  const count = children.length;
  if (!count) return doc?.numPages ?? 1;
  // Pages are stacked in order, so the one under the reading line is a binary search.
  const mid = viewer.scrollTop + viewer.clientHeight / 3;
  let lo = 0;
  let hi = count - 1;
  let found = count - 1;
  while (lo <= hi) {
    const i = (lo + hi) >> 1;
    const div = children[i] as HTMLElement;
    if (div.offsetTop + div.offsetHeight > mid) {
      found = i;
      hi = i - 1;
    } else {
      lo = i + 1;
    }
  }
  return Number((children[found] as HTMLElement).dataset.page);
}

function goTo(n: number) {
  if (!doc) return;
  n = Math.min(Math.max(1, n), doc.numPages);
  pagesEl.querySelector<HTMLElement>(`[data-page="${n}"]`)?.scrollIntoView({ block: "start" });
  pageInput.value = String(n);
}

/** A screen point (client coordinates) to keep over the same spot of the page while zooming. */
type ZoomAnchor = { x: number; y: number };

async function setScale(next: number, anchor?: ZoomAnchor) {
  const d = doc;
  if (!d) return;
  const page = currentPage();
  // Remember which page, and where on it, sits under the anchor point.
  let spot: { div: HTMLElement; fx: number; fy: number } | null = null;
  if (anchor) {
    const hit = document.elementsFromPoint(anchor.x, anchor.y).find((el) => el instanceof HTMLElement && el.classList.contains("page") && pagesEl.contains(el));
    if (hit) {
      const r = hit.getBoundingClientRect();
      spot = { div: hit as HTMLElement, fx: (anchor.x - r.left) / r.width, fy: (anchor.y - r.top) / r.height };
    }
  }
  const spotPage = spot ? Number(spot.div.dataset.page) : 0;
  scale = Math.min(Math.max(next, ZOOM_STEPS[0]), ZOOM_STEPS[ZOOM_STEPS.length - 1]);
  await layoutPages();
  if (doc !== d) return;
  const div = spot && anchor ? pagesEl.querySelector<HTMLElement>(`[data-page="${spotPage}"]`) : null;
  if (!spot || !anchor || !div) { goTo(page); return; }
  const r = div.getBoundingClientRect();
  viewer.scrollTop += r.top + spot.fy * r.height - anchor.y;
  viewer.scrollLeft += r.left + spot.fx * r.width - anchor.x;
  pageInput.value = String(currentPage());
}

async function zoom(dir: 1 | -1, anchor?: ZoomAnchor) {
  setFitMode(null);
  const steps = dir > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
  const next = steps.find((s) => (dir > 0 ? s > scale + 0.001 : s < scale - 0.001));
  if (next) await setScale(next, anchor);
}

// Ctrl + mouse wheel (and touchpad pinch) zooms around the pointer. Steps that arrive
// while a zoom is still laying out pages are queued, so fast scrolling is not lost.
const wheelZoom = new WheelSteps();
const wheelPages = new WheelSteps();
let wheelQueue = 0;
let wheelAnchor: ZoomAnchor | undefined;
let wheelRunning = false;
async function runWheelSteps() {
  if (wheelRunning) return;
  wheelRunning = true;
  try {
    while (wheelQueue !== 0 && doc) {
      const dir = wheelQueue > 0 ? 1 : -1;
      wheelQueue -= dir;
      await zoom(dir, wheelAnchor);
    }
  } finally {
    wheelQueue = 0;
    wheelRunning = false;
  }
}
window.addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey) {
      // Fit page: one wheel notch turns one page.
      if (fitMode !== "page" || !doc || e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (!(e.target instanceof Element) || !viewer.contains(e.target) || e.target.closest(".annot-pop, .text-edit, textarea")) return;
      // A page bigger than the window (a mixed-size PDF) scrolls normally until its edge shows.
      const cur = pagesEl.querySelector<HTMLElement>(`[data-page="${currentPage()}"]`)?.getBoundingClientRect();
      const box = viewer.getBoundingClientRect();
      if (cur && (e.deltaY > 0 ? cur.bottom > box.bottom + 2 : cur.top < box.top - 2)) return;
      e.preventDefault();
      const steps = wheelPages.add(e.deltaY, e.deltaMode, e.timeStamp);
      const target = currentPage() - steps;
      if (steps && target >= 1 && target <= doc.numPages) goTo(target);
      return;
    }
    // Never let Ctrl + wheel scale the whole app window.
    e.preventDefault();
    if (!doc || !(e.target instanceof Node) || !viewer.contains(e.target)) return;
    const steps = wheelZoom.add(e.deltaY, e.deltaMode, e.timeStamp);
    if (!steps) return;
    // Cap the queue so a long flick doesn't keep zooming after the wheel stops.
    wheelQueue = Math.max(-3, Math.min(3, wheelQueue + steps));
    wheelAnchor = { x: e.clientX, y: e.clientY };
    void runWheelSteps();
  },
  { passive: false },
);

/**
 * Fit page: the whole first page fits the window, and scrolling snaps one page at a
 * time (styles.css, #viewer.fit-page). Fit width: the page fills the window's width.
 * Either one is kept on resize until the user zooms in or out.
 */
async function fit(mode: Fit) {
  const d = doc;
  if (!d) return;
  setFitMode(mode);
  const base = (await d.getPage(1)).getViewport({ scale: 1 });
  if (doc !== d) return;
  const byWidth = (viewer.clientWidth - 48) / base.width;
  // 16px above and below; with the 16px gap between pages, no neighbour shows.
  const byHeight = (viewer.clientHeight - 32) / base.height;
  await setScale(mode === "page" ? Math.min(byWidth, byHeight) : byWidth);
}

function setFitMode(mode: Fit | null) {
  fitMode = mode;
  viewer.classList.toggle("fit-page", mode === "page");
  fitPageBtn.setAttribute("aria-pressed", String(mode === "page"));
  fitWidthBtn.setAttribute("aria-pressed", String(mode === "width"));
}

// --- export and share --------------------------------------------------

/** Run one export at a time, with the export/share buttons disabled meanwhile. */
async function runExclusive(task: () => Promise<void>, what = "Export") {
  if (!doc || busy) return;
  busy = true;
  actionButtons.forEach((b) => (b.disabled = true));
  try {
    await task();
  } catch (err) {
    console.error(err);
    setStatus(`${what} failed: ${err}`);
  } finally {
    busy = false;
    actionButtons.forEach((b) => (b.disabled = !doc));
  }
}

// The export code (and the docx library) loads only when first used.
const exporter = () => import("./export");

const writeExport = (bytes: Uint8Array, headers: Record<string, string> = {}) =>
  invoke<string>("write_export", bytes, { headers });

/**
 * The file as it will be saved, so export includes highlights, drawings,
 * signatures, typed text and filled-in fields. Plain documents are used as-is.
 */
async function openForExport(tab: Tab): Promise<{ doc: PDFDocumentProxy; close: () => void }> {
  if (!tab.edits.annots.length && !formsChanged(tab.doc)) return { doc: tab.doc, close: () => {} };
  const { buildPdf } = await import("./save-pdf");
  const base = formsChanged(tab.doc) ? await tab.doc.saveDocument() : tab.bytes;
  const baked = await openDocument(await buildPdf(base, tab.edits.annots), tab.password);
  return { doc: baked, close: () => void baked.loadingTask.destroy() };
}

function exportWord() {
  return runExclusive(async () => {
    const tab = active;
    if (!tab) return;
    const name = docName;
    const path = await invoke<string | null>("pick_export_file", { kind: "docx", suggestedName: name });
    if (!path) return;
    const baked = await openForExport(tab);
    try {
      const { pdfToDocx } = await exporter();
      const bytes = await pdfToDocx(baked.doc, name, (n, total) =>
        setStatus(`Exporting to Word: page ${n} of ${total}…`),
      );
      await writeExport(bytes);
      setStatus(`Saved Word document: ${path}`);
    } finally {
      baked.close();
    }
  });
}

/** Compare the open file with another PDF the user picks. */
async function compareWith() {
  const tab = active;
  if (!tab || busy) return;
  const path = await open({ multiple: false, filters: [{ name: "PDF", extensions: ["pdf"] }], title: "Choose a PDF to compare with" });
  if (typeof path !== "string") return;
  const name = path.split(/[\\/]/).pop() ?? path;
  let other: PDFDocumentProxy | null = null;
  try {
    const opened = await openProtected(await readFile(path), name);
    if (!opened) return;
    other = opened.doc;
    const { showCompare } = await import("./compare");
    await showCompare({ name: tab.name, doc: tab.doc }, { name, doc: other }, setStatus);
  } catch (err) {
    setStatus(`Could not compare with ${name}: ${err}`);
  } finally {
    void other?.loadingTask.destroy();
  }
}

/** Excel or PowerPoint export of the whole document. */
function exportOffice(kind: "xlsx" | "pptx") {
  return runExclusive(async () => {
    const tab = active;
    if (!tab) return;
    const name = docName;
    const path = await invoke<string | null>("pick_export_file", { kind, suggestedName: name });
    if (!path) return;
    const baked = await openForExport(tab);
    try {
      const what = kind === "xlsx" ? "Excel" : "PowerPoint";
      const { pdfToXlsx, pdfToPptx } = await import("./office-pages");
      const progress = (n: number, total: number) => setStatus(`Exporting to ${what}: ${Math.round((n / total) * 100)}%…`);
      let bytes: Uint8Array;
      if (kind === "xlsx") bytes = await pdfToXlsx(baked.doc, progress);
      else {
        // The text is taken out of a copy of the file as it will be saved.
        const source = baked.doc === tab.doc ? tab.bytes : await baked.doc.getData();
        bytes = await pdfToPptx(baked.doc, source, tab.password, progress);
      }
      await writeExport(bytes);
      setStatus(`Saved ${what} file: ${path}`);
    } finally {
      baked.close();
    }
  });
}

function exportCurrentPagePng() {
  return runExclusive(async () => {
    const tab = active;
    if (!tab) return;
    const n = currentPage();
    const suffix = tab.doc.numPages > 1 ? ` - page ${n}` : "";
    const path = await invoke<string | null>("pick_export_file", { kind: "png", suggestedName: docName + suffix });
    if (!path) return;
    setStatus(`Exporting page ${n}…`);
    const baked = await openForExport(tab);
    try {
      const { renderPagePng } = await exporter();
      const page = await baked.doc.getPage(Math.min(n, baked.doc.numPages));
      const img = await renderPagePng(page);
      page.cleanup();
      await writeExport(img.data);
      setStatus(`Saved image: ${path}`);
    } finally {
      baked.close();
    }
  });
}

function exportAllPagesPng() {
  return runExclusive(async () => {
    const tab = active;
    if (!tab) return;
    const folder = await invoke<string | null>("pick_export_folder", { baseName: docName });
    if (!folder) return;
    const baked = await openForExport(tab);
    try {
      const { renderPagePng } = await exporter();
      const total = baked.doc.numPages;
      const digits = String(total).length;
      for (let n = 1; n <= total; n++) {
        setStatus(`Exporting images: page ${n} of ${total}…`);
        const page = await baked.doc.getPage(n);
        const img = await renderPagePng(page);
        page.cleanup();
        await writeExport(img.data, { "x-page": String(n), "x-page-digits": String(digits) });
      }
      setStatus(`Saved ${total} image${total === 1 ? "" : "s"} to ${folder}`);
    } finally {
      baked.close();
    }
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

// --- smaller copy (compress) -----------------------------------------------

const compressDialog = $<HTMLDialogElement>("compress-dialog");
const megabytes = (n: number) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

function compressCopy(level: "small" | "medium" | "high") {
  return runExclusive(async () => {
    const tab = active;
    if (!tab) return;
    setStatus("Making a smaller copy…");
    let base = tab.bytes;
    if (tab.edits.annots.length || formsChanged(tab.doc)) {
      const { buildPdf } = await import("./save-pdf");
      base = await buildPdf(formsChanged(tab.doc) ? await tab.doc.saveDocument() : tab.bytes, tab.edits.annots);
    }
    const { compressPdf, browserEncoder } = await import("./compress");
    const { bytes } = await compressPdf(base, level, browserEncoder, (n, total) => setStatus(`Compressing pictures: ${n} of ${total}…`));
    if (bytes.length >= base.length * 0.97) {
      setStatus(`${tab.name} is already about as small as it can get (${megabytes(base.length)}).`);
      return;
    }
    const path = await invoke<string | null>("pick_save_pdf", { suggestedName: `${tab.name.replace(/\.pdf$/i, "")} (smaller)` });
    if (!path) return setStatus("");
    const written = await invoke<string>("write_pdf", bytes);
    const pct = Math.round((1 - bytes.length / base.length) * 100);
    setStatus(`Saved ${written}: ${megabytes(base.length)} → ${megabytes(bytes.length)} (${pct}% smaller).`);
  }, "Compressing");
}

// --- passwords -------------------------------------------------------------

/** The active document as it would be saved now (edits and form values included). */
async function currentBytes(tab: Tab): Promise<Uint8Array> {
  if (!tab.edits.annots.length && !formsChanged(tab.doc)) return tab.bytes;
  const { buildPdf } = await import("./save-pdf");
  return buildPdf(formsChanged(tab.doc) ? await tab.doc.saveDocument() : tab.bytes, tab.edits.annots);
}

async function protectCopy() {
  const tab = active;
  if (!tab || busy) return;
  const choice = await askProtection();
  if (!choice) return;
  await runExclusive(async () => {
    setStatus("Protecting…");
    const { protectPdf } = await import("./save-pdf");
    const bytes = await protectPdf(await currentBytes(tab), choice);
    const path = await invoke<string | null>("pick_save_pdf", { suggestedName: `${tab.name.replace(/\.pdf$/i, "")} (protected)` });
    if (!path) return setStatus("");
    const written = await invoke<string>("write_pdf", bytes);
    setStatus(`Saved a protected copy: ${written}`);
  }, "Protecting");
}

async function unprotectCopy() {
  const tab = active;
  if (!tab || busy) return;
  const perms = await tab.doc.getPermissions();
  if (!tab.password && !perms) return setStatus(`${tab.name} has no password or restrictions.`);
  await runExclusive(async () => {
    const { unprotectPdf } = await import("./save-pdf");
    const bytes = await unprotectPdf(await currentBytes(tab));
    const path = await invoke<string | null>("pick_save_pdf", { suggestedName: `${tab.name.replace(/\.pdf$/i, "")} (no password)` });
    if (!path) return setStatus("");
    const written = await invoke<string>("write_pdf", bytes);
    setStatus(`Saved a copy without the password: ${written}`);
  }, "Removing the password");
}

// --- redaction -------------------------------------------------------------

/** Letters that pdf.js can still read under the areas (should be none). */
async function readableUnder(bytes: Uint8Array, password: string | undefined, marks: { page: number; area: number[]; term?: string }[]) {
  const check = await openDocument(bytes.slice(), password);
  let left = 0;
  try {
    for (const n of new Set(marks.map((m) => m.page))) {
      const tc = await (await check.getPage(n)).getTextContent();
      const onPage = marks.filter((m) => m.page === n);
      const terms = onPage.flatMap((m) => (m.term ? [m.term.toLocaleLowerCase()] : []));
      for (const it of tc.items) {
        if (!("str" in it) || !it.str.trim()) continue;
        if (terms.some((t) => it.str.toLocaleLowerCase().includes(t))) { left++; continue; }
        const [, , , d, x, y] = it.transform;
        const per = it.width / it.str.length;
        [...it.str].forEach((ch, i) => {
          const cx = x + (i + 0.5) * per, cy = y + 0.35 * d;
          if (ch.trim() && onPage.some((m) => cx > m.area[0] + 1 && cx < m.area[2] - 1 && cy > m.area[1] && cy < m.area[3])) left++;
        });
      }
    }
  } finally {
    void check.loadingTask.destroy();
  }
  return left;
}

async function applyRedactions() {
  const tab = active;
  if (!tab || busy) return;
  const marks = tab.edits.annots.filter((a) => a.kind === "redact" && a.area);
  if (!marks.length) return setStatus("Nothing is marked yet: drag over something, or type a word and press Mark all.");
  const go = await ask(
    `Black out ${marks.length} marked area${marks.length === 1 ? "" : "s"} for good?\n\nEverything under the boxes (text, parts of pictures, drawings, comments) is removed from the file, not just covered. Hidden information is removed too: title, author, bookmarks, attachments, sticky notes and hidden copies of the text.\n\nThis saves a new redacted copy. ${tab.name} itself isn't changed.`,
    { title: APP_NAME, kind: "warning", okLabel: "Redact and save copy…", cancelLabel: "Cancel" },
  );
  if (!go) return;
  await runExclusive(async () => {
    setStatus("Redacting…");
    const [{ applyRedactions: redact, browserJpegDecoder }, { buildPdf }] = await Promise.all([import("./redact"), import("./save-pdf")]);
    const others = tab.edits.annots.filter((a) => a.kind !== "redact");
    const base = others.length || formsChanged(tab.doc) ? await buildPdf(formsChanged(tab.doc) ? await tab.doc.saveDocument() : tab.bytes, others) : tab.bytes;
    const result = await redact(base, marks.map((m) => ({ page: m.page, area: m.area! })), browserJpegDecoder);
    // Check the result the way any reader would see it.
    const left = await readableUnder(result.bytes, tab.password, marks.map((m) => ({ page: m.page, area: m.area!, term: m.term })));
    if (left) {
      const save = await ask(`${left} letter${left === 1 ? "" : "s"} may still be readable in the marked areas (for example in an unusual font). Save the copy anyway? You can check it, and redact again with a bigger box.`, {
        title: APP_NAME, kind: "warning", okLabel: "Save anyway", cancelLabel: "Don't save",
      });
      if (!save) return setStatus("Redaction not saved.");
    }
    const path = await invoke<string | null>("pick_save_pdf", { suggestedName: `${tab.name.replace(/\.pdf$/i, "")} (redacted)` });
    if (!path) return setStatus("Redaction not saved.");
    const written = await invoke<string>("write_pdf", result.bytes);
    // The marks are done with; Ctrl+Z brings them back.
    tab.edits.checkpoint();
    tab.edits.annots = tab.edits.annots.filter((a) => a.kind !== "redact");
    setAnnotDocument(tab.edits);
    if (tab === active) await layoutPages();
    await openPath(written);
    setStatus(`Saved the redacted copy: ${written}. Removed ${result.letters} letters${result.pictures ? ` and blacked out parts of ${result.pictures} picture${result.pictures === 1 ? "" : "s"}` : ""}.`);
  }, "Redaction");
}

$("compress-cancel").addEventListener("click", () => compressDialog.close());
$("compress-go").addEventListener("click", () => {
  const level = compressDialog.querySelector<HTMLInputElement>("input[name=compress-level]:checked")?.value ?? "medium";
  compressDialog.close();
  void compressCopy(level as "small" | "medium" | "high");
});

function toggleExportMenu(open = exportMenu.hidden) {
  exportMenu.hidden = !open;
  exportMenuBtn.setAttribute("aria-expanded", String(open));
}

// --- saving edits ----------------------------------------------------------

async function updateTitle() {
  const t = active;
  await getCurrentWindow().setTitle(t ? `${t.dirty ? "• " : ""}${t.name} - ${APP_NAME}` : APP_NAME);
}

function setDirty(tab: Tab, dirty: boolean) {
  tab.dirty = dirty;
  tab.el.classList.toggle("dirty", dirty);
  if (tab === active) void updateTitle();
  reportUnsaved();
}

/** Tell Rust whether any tab has unsaved edits, so an update never closes Folio over unsaved work. */
let reportedUnsaved = false;
function reportUnsaved() {
  const unsaved = tabs.some((t) => t.dirty);
  if (unsaved === reportedUnsaved) return;
  reportedUnsaved = unsaved;
  void invoke("set_unsaved", { unsaved });
}

let saving = false;

/** Write the edits into a copy of the file and save it, over the file or as a new one. */
async function save(as: boolean) {
  const tab = active;
  if (!tab || saving || busy) return;
  if (tab.edits.annots.some((a) => a.kind === "redact")) {
    const ok = await ask("Some areas are marked for redaction but not blacked out yet, so saving keeps them readable. To remove them, press Apply in the Redact tool. Save anyway?", {
      title: APP_NAME, kind: "warning", okLabel: "Save anyway", cancelLabel: "Cancel",
    });
    if (!ok) return;
  }
  saving = true;
  try {
    let path: string | null = tab.path;
    if (as) path = await invoke<string | null>("pick_save_pdf", { suggestedName: tab.name.replace(/\.pdf$/i, "") });
    else await invoke("set_save_target", { path });
    if (!path) return;
    setStatus("Saving…");
    const { buildPdf } = await import("./save-pdf");
    // pdf.js writes the filled-in form values; pdf-lib then adds the rest.
    const base = formsChanged(tab.doc) ? await tab.doc.saveDocument() : tab.bytes;
    const bytes = await buildPdf(base, tab.edits.annots);
    const written = await invoke<string>("write_pdf", bytes);
    setDirty(tab, false);
    if (as && !samePath(written, tab.path)) {
      // Keep working on the new file; its annotations stay editable.
      tab.path = written;
      tab.name = written.split(/[\\/]/).pop() ?? written;
      tab.el.title = written;
      tab.el.querySelector(".tab-name")!.textContent = tab.name;
      if (tab === active) {
        docPath = written;
        docName = tab.name.replace(/\.pdf$/i, "");
        await updateTitle();
      }
      void rememberRecent(written);
    }
    setStatus(`Saved ${written}`);
  } catch (err) {
    console.error(err);
    setStatus(`Could not save: ${err}`);
  } finally {
    saving = false;
  }
}

// --- page tools: rotate, delete, move, insert another PDF ---------------------

/** Typing in a form field counts as an unsaved change. */
function watchForms(tab: Tab) {
  (tab.doc.annotationStorage as { onSetModified: (() => void) | null }).onSetModified = () => setDirty(tab, true);
}

/** Show new bytes for a tab (after a page change, or undoing one), staying near `page`. */
async function reloadTab(tab: Tab, bytes: Uint8Array, page = currentPage()) {
  const old = tab.doc;
  tab.doc = await openDocument(bytes.slice(), tab.password);
  tab.bytes = bytes;
  watchForms(tab);
  if (tab === active) {
    doc = tab.doc;
    pageInput.max = String(doc.numPages);
    pageCount.textContent = `/ ${doc.numPages}`;
    setSearchDocument(doc);
    void setSidebarDocument(doc);
    setAnnotDocument(tab.edits);
    if (fitMode) await fit(fitMode); // the first page may have turned
    else await layoutPages();
    goTo(Math.min(page, doc.numPages));
  }
  void old.loadingTask.destroy();
}

/** Run a page change on the active document. It can be undone like any other edit. */
async function changePages(op: PageOp, done: string, goToPage?: (added?: number) => number) {
  const tab = active;
  if (!tab || busy || saving) return;
  busy = true;
  try {
    setStatus("Changing pages…");
    const pdfTools = await import("./save-pdf");
    // Form values are kept by writing them into the file first.
    const before = formsChanged(tab.doc) ? await tab.doc.saveDocument() : tab.bytes;
    const result = await pdfTools.changePages(before, op);
    tab.edits.checkpoint(before);
    tab.edits.remapPages(result.map);
    await reloadTab(tab, result.bytes, goToPage?.(result.added));
    setDirty(tab, true);
    editsChanged();
    setStatus(`${done} Ctrl+Z undoes it; Save keeps it.`);
  } catch (err) {
    console.error(err);
    setStatus(`Could not change the pages: ${err}`);
  } finally {
    busy = false;
  }
}

const rotatePage = (by: 90 | -90, all = false) => {
  if (!doc) return;
  const n = currentPage();
  const pages = all ? Array.from({ length: doc.numPages }, (_, i) => i + 1) : [n];
  return changePages({ kind: "rotate", pages, by }, all ? "Rotated all pages." : `Rotated page ${n}.`);
};

async function deletePage() {
  if (!doc) return;
  if (doc.numPages === 1) return setStatus("This is the only page, so it can't be deleted.");
  const n = currentPage();
  await changePages({ kind: "delete", page: n }, `Deleted page ${n}.`, () => n);
}

function movePage(from: number, to: number) {
  if (!doc || from === to) return;
  return changePages({ kind: "move", from, to }, `Moved page ${from} to position ${to}.`, () => to);
}

/** Pick another PDF and put all its pages after page `after` (0 = at the start). */
async function insertPdf(atEnd: boolean) {
  if (!doc) return;
  const path = await open({ multiple: false, filters: [{ name: "PDF", extensions: ["pdf"] }], title: "Choose a PDF to add" });
  if (typeof path !== "string") return;
  const after = atEnd ? doc.numPages : currentPage();
  const name = path.split(/[\\/]/).pop() ?? path;
  try {
    const bytes = await readFile(path);
    await changePages({ kind: "insert", after, bytes }, `Added the pages of ${name}.`, () => after + 1);
  } catch (err) {
    setStatus(`Could not add ${name}: ${err}`);
  }
}

const pagesMenu = $<HTMLDivElement>("pages-menu");
const pagesMenuBtn = $<HTMLButtonElement>("pages-btn");
function togglePagesMenu(open = pagesMenu.hidden) {
  pagesMenu.hidden = !open;
  pagesMenuBtn.setAttribute("aria-expanded", String(open));
}
pagesMenuBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePagesMenu(); });
document.addEventListener("click", () => togglePagesMenu(false));
const pageActions: Record<string, () => unknown> = {
  "page-rotate-left": () => rotatePage(-90),
  "page-rotate-right": () => rotatePage(90),
  "page-rotate-all": () => rotatePage(90, true),
  "page-move-up": () => doc && movePage(currentPage(), currentPage() - 1),
  "page-move-down": () => doc && movePage(currentPage(), currentPage() + 1),
  "page-delete": () => deletePage(),
  "page-insert": () => insertPdf(false),
  "page-append": () => insertPdf(true),
};
for (const [id, run] of Object.entries(pageActions)) {
  $(id).addEventListener("click", () => { togglePagesMenu(false); void run(); });
}

// --- printing ------------------------------------------------------------

/** Print the active document as it looks now, edits and filled-in forms included. */
function print() {
  return runExclusive(async () => {
    const tab = active!;
    let target = tab.doc;
    let temp: PDFDocumentProxy | null = null;
    if (tab.edits.annots.length) {
      // Bake the unsaved edits into a temporary copy, so they print as they will save.
      setStatus("Preparing to print…");
      const { buildPdf } = await import("./save-pdf");
      const base = formsChanged(tab.doc) ? await tab.doc.saveDocument() : tab.bytes;
      temp = await openDocument(await buildPdf(base, tab.edits.annots), tab.password);
      target = temp;
    }
    try {
      const { printDocument } = await import("./print");
      const printed = await printDocument(target, (n, total) => setStatus(`Preparing to print: page ${n} of ${total}…`), { current: currentPage() });
      setStatus(printed === "sent" ? "Sent to the printer." : "");
    } finally {
      void temp?.loadingTask.destroy();
    }
  }, "Printing");
}

// --- wiring -------------------------------------------------------------
initSearch({ viewer, goTo });
initSidebar({ viewer, goTo, currentPage, getScale: () => scale, movePage: (a, b) => void movePage(a, b), canMovePages: isEditing });
initRecent((path) => void openRecent(path));
initCreate({ openPath, setStatus });
initView();
initSign();
initAnnotate({
  pagesEl,
  setStatus,
  changed: () => { if (active) setDirty(active, true); },
  docBytes: () => active!.bytes,
  restoreDocument: (bytes) => reloadTab(active!, bytes),
  getPage: (n) => (doc ? doc.getPage(n) : null),
  pageCount: () => doc?.numPages ?? 0,
  applyRedactions: () => void applyRedactions(),
});
warmUpPdfjs();

// Keep "Fit page" / "Fit width" fitted when the window or reading view changes size.
let refitTimer = 0;
const refit = () => {
  clearTimeout(refitTimer);
  refitTimer = window.setTimeout(async () => {
    if (!doc || !fitMode) return;
    const pos = readingPosition();
    await fit(fitMode);
    restorePosition(pos);
  }, 150);
};
window.addEventListener("resize", refit);
window.addEventListener("reading-view-changed", refit);
$("open-btn").addEventListener("click", () => void pickAndOpen());
$("prev-btn").addEventListener("click", () => goTo(currentPage() - 1));
$("next-btn").addEventListener("click", () => goTo(currentPage() + 1));
$("zoom-in-btn").addEventListener("click", () => void zoom(1));
$("zoom-out-btn").addEventListener("click", () => void zoom(-1));
fitPageBtn.addEventListener("click", () => void fit("page"));
fitWidthBtn.addEventListener("click", () => void fit("width"));
ocrBtn.addEventListener("click", () => void runOcr());
$("welcome-open").addEventListener("click", () => void pickAndOpen());
$("find-btn").addEventListener("click", () => openFind());
$("compare-btn").addEventListener("click", () => void compareWith());
exportMenuBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePrintMenu(false); toggleExportMenu(); });
$("export-word-btn").addEventListener("click", () => { toggleExportMenu(false); void exportWord(); });
$("export-xlsx").addEventListener("click", () => { toggleExportMenu(false); void exportOffice("xlsx"); });
$("export-pptx").addEventListener("click", () => { toggleExportMenu(false); void exportOffice("pptx"); });
$("export-page-png").addEventListener("click", () => { toggleExportMenu(false); void exportCurrentPagePng(); });
$("export-all-png").addEventListener("click", () => { toggleExportMenu(false); void exportAllPagesPng(); });
$("export-protect").addEventListener("click", () => { toggleExportMenu(false); void protectCopy(); });
$("export-unprotect").addEventListener("click", () => { toggleExportMenu(false); void unprotectCopy(); });
$("export-compress").addEventListener("click", () => { toggleExportMenu(false); if (active) compressDialog.showModal(); });
document.addEventListener("click", () => toggleExportMenu(false));
$("share-btn").addEventListener("click", () => void share());
const printMenu = $<HTMLDivElement>("print-menu");
const printBtn = $<HTMLButtonElement>("print-btn");
function togglePrintMenu(open = printMenu.hidden) {
  printMenu.hidden = !open;
  printBtn.setAttribute("aria-expanded", String(open));
}
printBtn.addEventListener("click", (e) => { e.stopPropagation(); toggleExportMenu(false); togglePrintMenu(); });
document.addEventListener("click", () => togglePrintMenu(false));
$("print-normal").addEventListener("click", () => { togglePrintMenu(false); void print(); });
const openBooklet = initBookletDialog({
  doc: () => (active ? active.doc : null),
  bytes: () => currentBytes(active!),
  name: () => active?.name ?? "document.pdf",
  run: (task, what) => runExclusive(task, what),
  print: async (bytes, pages, options) => {
    const sheets = await openDocument(bytes);
    try {
      const { printDocument } = await import("./print");
      const printed = await printDocument(sheets, (n, total) => setStatus(`Preparing to print: sheet side ${n} of ${total}…`), { pages, ...options });
      setStatus("");
      return printed !== null;
    } finally {
      void sheets.loadingTask.destroy();
    }
  },
  save: async (bytes, suggestedName) => {
    const path = await invoke<string | null>("pick_save_pdf", { suggestedName });
    return path ? invoke<string>("write_pdf", bytes) : null;
  },
  setStatus,
});
$("print-booklet").addEventListener("click", () => { togglePrintMenu(false); openBooklet(); });
$("save-btn").addEventListener("click", () => void save(false));
$("save-as-btn").addEventListener("click", () => void save(true));
pageInput.addEventListener("change", () => goTo(Number(pageInput.value)));
let saveTimer = 0;
let scrollFrame = 0;
viewer.addEventListener("scroll", () => {
  if (!scrollFrame) {
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (doc && document.activeElement !== pageInput) pageInput.value = String(currentPage());
    });
  }
  // Remember the place shortly after scrolling stops, so it survives closing the app.
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveActive, 400);
});
window.addEventListener("pagehide", saveActive);

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { toggleExportMenu(false); togglePrintMenu(false); togglePagesMenu(false); }
  if (e.ctrlKey && e.key.toLowerCase() === "w") { e.preventDefault(); if (active) void closeTab(active); return; }
  if (e.ctrlKey && (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp")) {
    e.preventDefault();
    cycleTab(e.key === "PageUp" || (e.key === "Tab" && e.shiftKey) ? -1 : 1);
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === "s") { e.preventDefault(); void save(e.shiftKey); return; }
  if (e.ctrlKey && e.key.toLowerCase() === "p") { e.preventDefault(); void print(); return; }
  if (e.ctrlKey && e.key.toLowerCase() === "o") { e.preventDefault(); void pickAndOpen(); }
  else if (e.ctrlKey && (e.key === "=" || e.key === "+")) { e.preventDefault(); void zoom(1); }
  else if (e.ctrlKey && e.key === "-") { e.preventDefault(); void zoom(-1); }
  else if (e.ctrlKey && e.key === "0") { e.preventDefault(); void fit("page"); }
  else if (e.ctrlKey && e.key === "2") { e.preventDefault(); void fit("width"); }
  else if (!isTypingTarget(e.target) && (e.key === "PageDown" || e.key === "ArrowRight")) { e.preventDefault(); goTo(currentPage() + 1); }
  else if (!isTypingTarget(e.target) && (e.key === "PageUp" || e.key === "ArrowLeft")) { e.preventDefault(); goTo(currentPage() - 1); }
});

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest("input, textarea, [contenteditable]");
}

// Drag and drop a PDF onto the window.
void getCurrentWebview().onDragDropEvent((event) => {
  const p = event.payload;
  if (p.type === "enter" || p.type === "over") document.body.classList.add("drag-over");
  else document.body.classList.remove("drag-over");
  if (p.type === "drop") {
    const pdfs = p.paths.filter((f) => f.toLowerCase().endsWith(".pdf"));
    if (pdfs.length) void (async () => { for (const f of pdfs) await openPath(f); })();
    else setStatus("Only PDF files can be opened.");
  }
});

// Opened from Explorer (double-click, "Open with", or this app set as the
// default PDF app). The native side has already allowed reading that one file.
// A PDF opened while the app is running arrives as an event; the PDF the app
// was started with is picked up once here, after the listener is in place.
void listen<string>("open-file", (event) => void openPath(event.payload)).then(async () => {
  const launchFile = await invoke<string | null>("take_launch_file");
  if (launchFile) await openPath(launchFile);
});

// Closing the window with unsaved changes: ask first.
void getCurrentWindow().onCloseRequested(async (event) => {
  saveActive();
  const unsaved = tabs.filter((t) => t.dirty);
  if (!unsaved.length) return;
  const names = unsaved.map((t) => t.name).join(", ");
  const quit = await ask(`Changes to ${names} are not saved. Close ${APP_NAME} and lose them?`, {
    title: APP_NAME, kind: "warning", okLabel: "Close without saving", cancelLabel: "Keep open",
  });
  if (!quit) event.preventDefault();
});
