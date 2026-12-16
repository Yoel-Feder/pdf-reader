import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { invoke } from "@tauri-apps/api/core";
import { loadPdfjs } from "./pdf";
import { parsePageRange } from "./booklet-layout";
import {
  PAPERS, autoTurn, defaultPaper, isLandscape, isPaperId, placePage, sheetSize,
  type Duplex, type Orientation, type PaperId,
} from "./print-layout";

/**
 * Folio's own print window. Edge's built-in print preview shows the page as
 * wide as the window, so on most screens the bottom is cut off and needs
 * scrolling. Here the whole sheet of paper always fits in the preview, and the
 * printer, copies, pages, paper, two-sided and colour are picked before
 * printing. print.ts then prints with these settings.
 */

export interface PrintChoice {
  pages: number[];
  printer: string;
  copies: number;
  paper: PaperId;
  landscape: boolean;
  /** Turn pages that do not match the sheet (Auto orientation). */
  autoTurn: boolean;
  mode: "fit" | "actual";
  duplex: Duplex;
  color: boolean;
  /** Print with the Windows print dialog instead (more printer settings). */
  system: boolean;
}

export interface PrintRequest {
  /** The page shown on screen, for "Current page". */
  current: number;
  /** Fixed pages (booklet sheet sides): the page choice is hidden. */
  pages?: number[];
  paper?: PaperId;
  orientation?: Orientation;
  duplex?: Duplex;
  /** Shown under the title, e.g. "Booklet: fronts of 3 sheets". */
  note?: string;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const STORE = "folio.print";

interface Saved { printer?: string; paper?: string; duplex?: string; color?: boolean; mode?: string }
function loadSaved(): Saved {
  try { return JSON.parse(localStorage.getItem(STORE) ?? "{}") as Saved; } catch { return {}; }
}

let printers: Promise<{ names: string[]; default: string | null }> | null = null;

export function choosePrint(doc: PDFDocumentProxy, req: PrintRequest): Promise<PrintChoice | null> {
  const dialog = $<HTMLDialogElement>("print-dialog");
  const printerSel = $<HTMLSelectElement>("print-printer");
  const copies = $<HTMLInputElement>("print-copies");
  const rangeInput = $<HTMLInputElement>("print-range");
  const pagesRow = $<HTMLDivElement>("print-pages-row");
  const paperSel = $<HTMLSelectElement>("print-paper");
  const orientSel = $<HTMLSelectElement>("print-orient");
  const duplexSel = $<HTMLSelectElement>("print-duplex");
  const colorSel = $<HTMLSelectElement>("print-color");
  const total = $<HTMLParagraphElement>("print-total");
  const error = $<HTMLParagraphElement>("print-error");
  const goBtn = $<HTMLButtonElement>("print-go");
  const pane = $<HTMLDivElement>("print-preview-pane");
  const sheet = $<HTMLDivElement>("print-sheet");
  const canvas = $<HTMLCanvasElement>("print-preview");
  const pos = $<HTMLSpanElement>("print-pos");
  const prevBtn = $<HTMLButtonElement>("print-prev");
  const nextBtn = $<HTMLButtonElement>("print-next");
  const pagesRadio = (v: string) => dialog.querySelector<HTMLInputElement>(`input[name=print-pages][value=${v}]`)!;
  const modeSel = $<HTMLSelectElement>("print-mode");

  const saved = loadSaved();
  const n = doc.numPages;
  $("print-note").textContent = req.note ?? "";
  pagesRow.hidden = !!req.pages;
  pagesRadio("all").checked = true;
  pagesRadio("current").nextElementSibling!.textContent = `Current page (${req.current})`;
  rangeInput.value = "";
  rangeInput.placeholder = `e.g. 1-${Math.min(n, 3)}, ${n}`;
  copies.value = "1";
  paperSel.replaceChildren(...Object.entries(PAPERS).map(([id, p]) => new Option(p.label, id)));
  paperSel.value = req.paper ?? (isPaperId(saved.paper) ? saved.paper : defaultPaper(navigator.language));
  orientSel.value = req.orientation ?? "auto";
  duplexSel.value = req.duplex ?? (["one", "long", "short"].includes(saved.duplex ?? "") ? saved.duplex! : "one");
  colorSel.value = saved.color === false ? "gray" : "color";
  modeSel.value = saved.mode === "actual" ? "actual" : "fit";
  error.hidden = true;

  // Printers: the saved one if it is still there, else the Windows default.
  printerSel.replaceChildren(new Option("Default printer", ""));
  printers ??= invoke<{ names: string[]; default: string | null }>("list_printers").catch(() => ({ names: [], default: null }));
  void printers.then((list) => {
    if (!list.names.length) { printers = null; return; } // try again next time
    printerSel.replaceChildren(...list.names.map((name) => new Option(name === list.default ? `${name} (default)` : name, name)));
    const pick = list.names.includes(saved.printer ?? "") ? saved.printer! : list.default ?? list.names[0];
    printerSel.value = pick;
  });

  let shown = 0; // index into selected()
  let task: RenderTask | null = null;
  let drawn = "";

  const selected = (): number[] | null => {
    if (req.pages) return req.pages;
    const which = dialog.querySelector<HTMLInputElement>("input[name=print-pages]:checked")!.value;
    if (which === "current") return [req.current];
    if (which === "custom") return parsePageRange(rangeInput.value, n);
    return Array.from({ length: n }, (_, i) => i + 1);
  };
  const mode = () => (modeSel.value === "actual" ? "actual" : "fit");

  /** Orientation follows the first page printed when set to Auto. */
  async function landscapeFor(pages: number[]) {
    const first = await doc.getPage(pages[0]);
    const vp = first.getViewport({ scale: 1 });
    return isLandscape(orientSel.value as Orientation, vp.width, vp.height);
  }

  async function update() {
    const pages = selected();
    rangeInput.toggleAttribute("aria-invalid", !pages);
    if (!pages) {
      error.textContent = `Type page numbers from 1 to ${n}, with dashes for ranges (like 2-5) and commas between them.`;
      error.hidden = false;
      goBtn.disabled = true;
      return;
    }
    error.hidden = true;
    goBtn.disabled = false;
    shown = Math.min(shown, pages.length - 1);
    const count = Number(copies.value) || 1;
    const sides = pages.length * Math.max(1, Math.min(999, count));
    const twoSided = duplexSel.value !== "one";
    const paperCount = twoSided ? Math.ceil(pages.length / 2) * count : sides;
    total.textContent = `${pages.length} page${pages.length === 1 ? "" : "s"}, ${paperCount} sheet${paperCount === 1 ? "" : "s"} of paper`;
    pos.textContent = `Page ${pages[shown]}  ·  ${shown + 1} of ${pages.length}`;
    prevBtn.disabled = shown === 0;
    nextBtn.disabled = shown >= pages.length - 1;
    await drawPreview(pages);
  }

  /** Draws the sheet as large as the preview area allows, whole, with the page placed on it. */
  async function drawPreview(pages: number[]) {
    const landscape = await landscapeFor(pages);
    const [sw, sh] = sheetSize(paperSel.value as PaperId, landscape);
    const box = pane.getBoundingClientRect();
    const availW = Math.max(100, box.width - 32), availH = Math.max(100, box.height - 32);
    const pxPerIn = Math.min(availW / sw, availH / sh);
    sheet.style.width = `${Math.floor(sw * pxPerIn)}px`;
    sheet.style.height = `${Math.floor(sh * pxPerIn)}px`;
    const num = pages[shown];
    const page = await doc.getPage(num);
    const upright = page.getViewport({ scale: 1 });
    const rotation = (page.rotate + autoTurn(orientSel.value as Orientation, landscape, upright.width, upright.height)) % 360;
    const base = page.getViewport({ scale: 1, rotation });
    const place = placePage(base.width, base.height, sw, sh, mode());
    canvas.style.left = `${place.x * pxPerIn}px`;
    canvas.style.top = `${place.y * pxPerIn}px`;
    canvas.style.width = `${place.w * pxPerIn}px`;
    canvas.style.height = `${place.h * pxPerIn}px`;
    const dpr = window.devicePixelRatio || 1;
    const scale = (place.w * pxPerIn * dpr) / base.width;
    const key = `${num}|${scale.toFixed(4)}|${rotation}`;
    if (key === drawn) return;
    task?.cancel();
    const { AnnotationMode } = await loadPdfjs();
    const viewport = page.getViewport({ scale, rotation });
    const off = document.createElement("canvas");
    off.width = Math.max(1, Math.floor(viewport.width));
    off.height = Math.max(1, Math.floor(viewport.height));
    const ctx = off.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, off.width, off.height);
    const t = page.render({ canvas: off, canvasContext: ctx, viewport, intent: "print", annotationMode: AnnotationMode.ENABLE_STORAGE });
    task = t;
    try {
      await t.promise;
    } catch {
      return; // cancelled by a newer preview
    }
    if (task !== t) return;
    canvas.width = off.width;
    canvas.height = off.height;
    canvas.getContext("2d")!.drawImage(off, 0, 0);
    off.width = off.height = 0;
    drawn = key;
  }

  return new Promise((resolve) => {
    const ac = new AbortController();
    const on = (el: EventTarget, type: string, fn: () => void) => el.addEventListener(type, fn, { signal: ac.signal });
    const refresh = () => void update();
    const observer = new ResizeObserver(refresh);
    let result: PrintChoice | null = null;

    const finish = async (system: boolean) => {
      const pages = selected();
      if (!pages) return;
      const choice: PrintChoice = {
        pages,
        printer: printerSel.value,
        copies: Math.max(1, Math.min(999, Math.floor(Number(copies.value)) || 1)),
        paper: paperSel.value as PaperId,
        landscape: await landscapeFor(pages),
        autoTurn: orientSel.value === "auto",
        mode: mode(),
        duplex: duplexSel.value as Duplex,
        color: colorSel.value !== "gray",
        system,
      };
      const keep: Saved = { printer: choice.printer, color: choice.color, mode: choice.mode };
      // A booklet's own paper and two-sided setting are not remembered for normal printing.
      if (!req.paper) keep.paper = choice.paper;
      if (!req.duplex) keep.duplex = choice.duplex;
      localStorage.setItem(STORE, JSON.stringify(keep));
      result = choice;
      dialog.close();
    };

    dialog.querySelectorAll("input[name=print-pages]").forEach((el) => on(el, "change", refresh));
    on(rangeInput, "focus", () => { pagesRadio("custom").checked = true; refresh(); });
    on(rangeInput, "input", () => { shown = 0; refresh(); });
    for (const el of [copies, paperSel, orientSel, duplexSel, modeSel]) on(el, "input", refresh);
    on(prevBtn, "click", () => { shown--; refresh(); });
    on(nextBtn, "click", () => { shown++; refresh(); });
    dialog.addEventListener("keydown", (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === "ArrowLeft" || e.key === "PageUp") { if (!prevBtn.disabled) { shown--; refresh(); } e.preventDefault(); }
      if (e.key === "ArrowRight" || e.key === "PageDown") { if (!nextBtn.disabled) { shown++; refresh(); } e.preventDefault(); }
    }, { signal: ac.signal });
    on(goBtn, "click", () => void finish(false));
    on($("print-system"), "click", () => void finish(true));
    on($("print-cancel"), "click", () => dialog.close());
    on(dialog, "close", () => {
      ac.abort();
      observer.disconnect();
      task?.cancel();
      canvas.width = canvas.height = 0;
      resolve(result);
    });

    dialog.showModal();
    observer.observe(pane);
    goBtn.focus();
  });
}
