import type { PDFDocumentProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { bookletSheets, looksRtl, parsePageRange, type BookletOptions, type Paper } from "./booklet-layout";

/** The Print as a booklet dialog. The PDF work is in booklet.ts. */

export interface BookletHost {
  /** The open document as shown on screen. */
  doc(): PDFDocumentProxy | null;
  /** The open document as it would be saved now (edits and form values included). */
  bytes(): Promise<Uint8Array>;
  name(): string;
  /** Runs one task at a time with the toolbar's action buttons disabled. */
  run(task: () => Promise<void>, what: string): Promise<void>;
  /** Prints a PDF (the booklet sheets), only the given sheet sides. False if the user cancelled. */
  print(bytes: Uint8Array, pages: number[], options: { paper: Paper; orientation: "landscape"; duplex: "one" | "short"; note: string }): Promise<boolean>;
  /** Asks where to save and writes the PDF; returns the path or null if cancelled. */
  save(bytes: Uint8Array, suggestedName: string): Promise<string | null>;
  setStatus(text: string): void;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function initBookletDialog(host: BookletHost) {
  const dialog = $<HTMLDialogElement>("booklet-dialog");
  const binding = $<HTMLSelectElement>("booklet-binding");
  const paper = $<HTMLSelectElement>("booklet-paper");
  const pagesInput = $<HTMLInputElement>("booklet-pages");
  const gutter = $<HTMLSelectElement>("booklet-gutter");
  const backCover = $<HTMLInputElement>("booklet-backcover");
  const split = $<HTMLInputElement>("booklet-split");
  const sheetsInput = $<HTMLInputElement>("booklet-sheets");
  const marks = $<HTMLInputElement>("booklet-marks");
  const summary = $("booklet-summary");
  const error = $("booklet-error");
  const goBtn = $<HTMLButtonElement>("booklet-go");
  const backsBtn = $<HTMLButtonElement>("booklet-backs");
  const saveBtn = $<HTMLButtonElement>("booklet-save");
  const reverseRow = $("booklet-reverse-row");
  const reverse = $<HTMLInputElement>("booklet-reverse");
  let detectedFor: PDFDocumentProxy | null = null;

  const oneSided = () => dialog.querySelector<HTMLInputElement>("input[name=booklet-duplex]:checked")?.value === "one";

  function options(): BookletOptions | null {
    const doc = host.doc();
    if (!doc) return null;
    const pages = parsePageRange(pagesInput.value, doc.numPages);
    error.hidden = !!pages;
    error.textContent = pages ? "" : `Type page numbers from 1 to ${doc.numPages}, with dashes for ranges (like 2-5) and commas between them.`;
    if (!pages) return null;
    const sheets = Math.round(Number(sheetsInput.value));
    return {
      rtl: binding.value === "rtl",
      paper: paper.value as Paper,
      pages,
      backCoverLast: backCover.checked,
      sheetsPerBooklet: split.checked && sheets >= 1 ? Math.min(sheets, 50) : 0,
      foldMarks: marks.checked,
      gutter: Number(gutter.value) || 0,
    };
  }

  function update() {
    const o = options();
    goBtn.disabled = saveBtn.disabled = backsBtn.disabled = !o;
    goBtn.textContent = oneSided() ? "Print fronts" : "Print";
    if (!oneSided()) backsBtn.hidden = true;
    reverseRow.hidden = backsBtn.hidden;
    if (!o) return (summary.textContent = "");
    const sheets = bookletSheets(o.pages, o).length;
    const blanks = sheets * 4 - o.pages.length;
    const booklets = o.sheetsPerBooklet ? Math.ceil(sheets / o.sheetsPerBooklet) : 1;
    summary.textContent = `${o.pages.length} page${o.pages.length === 1 ? "" : "s"} on ${sheets} sheet${sheets === 1 ? "" : "s"}` +
      (booklets > 1 ? ` (${booklets} booklets)` : "") +
      (blanks ? `, ${blanks} blank page${blanks === 1 ? "" : "s"} added.` : ".");
  }

  /** Bind on the right when most of the first pages' text is Hebrew or Arabic. */
  async function detectBinding(doc: PDFDocumentProxy) {
    if (detectedFor === doc) return;
    detectedFor = doc;
    let text = "";
    try {
      for (let n = 1; n <= Math.min(doc.numPages, 3); n++) {
        const content = await (await doc.getPage(n)).getTextContent();
        text += (content.items as TextItem[]).map((i) => i.str ?? "").join(" ");
      }
    } catch {
      return;
    }
    binding.value = looksRtl(text) ? "rtl" : "ltr";
    update();
  }

  async function build(o: BookletOptions) {
    const { makeBooklet } = await import("./booklet");
    host.setStatus("Making the booklet…");
    return makeBooklet(await host.bytes(), o);
  }

  /** Sheet sides in the booklet PDF: 1, 3, 5… are fronts and 2, 4, 6… backs. */
  const sides = (sheets: number, back: boolean) => Array.from({ length: sheets }, (_, i) => i * 2 + (back ? 2 : 1));

  async function print(which: "all" | "fronts" | "backs") {
    const o = options();
    if (!o) return;
    dialog.close();
    await host.run(async () => {
      const booklet = await build(o);
      let pages = which === "all" ? Array.from({ length: booklet.sheets * 2 }, (_, i) => i + 1) : sides(booklet.sheets, which === "backs");
      if (which === "backs" && reverse.checked) pages = pages.reverse();
      const what = which === "all" ? "Booklet" : which === "fronts" ? "Booklet, fronts" : "Booklet, backs";
      const printed = await host.print(booklet.bytes, pages, {
        paper: o.paper,
        orientation: "landscape",
        // Both sides: flip on the short edge, so the backs are not upside down.
        duplex: which === "all" ? "short" : "one",
        note: `${what}: ${booklet.sheets} sheet${booklet.sheets === 1 ? "" : "s"} of paper, folded in half`,
      });
      if (!printed) {
        host.setStatus("");
        if (which === "backs") dialog.showModal();
      } else if (which === "fronts") {
        host.setStatus("When the fronts are printed, put the stack back in the tray to print on the other side, then click Print backs. Not sure which way round? Try the first sheet on its own first.");
        backsBtn.hidden = false;
        update();
        dialog.showModal();
      } else if (which === "all") {
        host.setStatus(`Booklet sent to the printer: ${booklet.sheets} sheet${booklet.sheets === 1 ? "" : "s"}. Print on both sides, flipping on the short edge.`);
      } else {
        host.setStatus("Backs sent to the printer. Fold the stack in half and staple at the fold.");
      }
    }, "Booklet printing");
  }

  async function save() {
    const o = options();
    if (!o) return;
    dialog.close();
    await host.run(async () => {
      const booklet = await build(o);
      const path = await host.save(booklet.bytes, `${host.name().replace(/\.pdf$/i, "")} (booklet)`);
      host.setStatus(path ? `Saved ${path}. Print it on both sides, flipping on the short edge.` : "");
    }, "Booklet");
  }

  for (const el of [binding, paper, pagesInput, gutter, backCover, split, sheetsInput, marks]) {
    el.addEventListener("input", update);
    el.addEventListener("change", update);
  }
  sheetsInput.addEventListener("input", () => { split.checked = true; update(); });
  dialog.querySelectorAll("input[name=booklet-duplex]").forEach((r) => r.addEventListener("change", update));
  goBtn.addEventListener("click", () => void print(oneSided() ? "fronts" : "all"));
  backsBtn.addEventListener("click", () => void print("backs"));
  saveBtn.addEventListener("click", () => void save());
  $("booklet-cancel").addEventListener("click", () => dialog.close());

  return function open() {
    const doc = host.doc();
    if (!doc) return;
    if (detectedFor !== doc) {
      pagesInput.value = "";
      backsBtn.hidden = true;
      reverse.checked = false;
    }
    update();
    dialog.showModal();
    void detectBinding(doc);
  };
}
