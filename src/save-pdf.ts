import {
  PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, concatTransformationMatrix, degrees, drawObject,
  popGraphicsState, pushGraphicsState,
} from "@cantoo/pdf-lib";
import type { Annot, Pt, Rgb } from "./annotate";
import { applyTextBoxes, applyTextEdits, type FontLoader } from "./text-edit-pdf";
import { setBundledFonts, setInstalledFonts, type InstalledFont } from "./text-edit";

/** A font file: one of Folio's own (public/fonts/bundled), or read by the app from the Windows Fonts folders (see fonts.rs). */
export const windowsFont: FontLoader = async (file) => {
  if (/^bundled\/[a-z0-9-]+\/[a-z0-9-]+\.woff$/.test(file)) {
    const res = await fetch(`/fonts/${file}`);
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const data = await invoke<ArrayBuffer>("system_font", { file });
  return new Uint8Array(data);
};

let fontList: Promise<void> | null = null;
/** Learn which fonts are installed (once a session), so edits can use the PDF's own font. */
export function loadInstalledFonts(): Promise<void> {
  fontList ??= (async () => {
    let onPc: InstalledFont[] = [];
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      onPc = (await invoke<InstalledFont[]>("installed_fonts")) ?? [];
    } catch { /* not in the app: the fixed list of Windows fonts only */ }
    setInstalledFonts(onPc);
    // The PC's own fonts come first: a font installed there wins over Folio's copy.
    setBundledFonts(await bundledFonts(new Set(onPc.map((f) => f.family.toLowerCase()))));
  })();
  return fontList;
}

/**
 * Folio's own font pack (free English fonts, see scripts/fetch-fonts.mjs),
 * made available to the page too so edits show in them on screen.
 */
async function bundledFonts(onPc: Set<string>): Promise<InstalledFont[]> {
  try {
    const res = await fetch("/fonts/bundled/index.json");
    if (!res.ok) return [];
    // Families the PC has itself are left out, so the screen and the saved file use the same font.
    const list = ((await res.json()) as InstalledFont[]).filter((f) => !onPc.has(f.family.toLowerCase()));
    if (typeof FontFace !== "undefined" && typeof document !== "undefined") {
      for (const f of list) {
        // Loaded only when something on screen uses it.
        document.fonts.add(new FontFace(f.family, `url("/fonts/${f.file}")`, { weight: f.bold ? "700" : "400", style: f.italic ? "italic" : "normal" }));
      }
    }
    return list;
  } catch {
    return [];
  }
}

/** A PDF dictionary written as a plain object (what pdf-lib's context.obj takes). */
type Dict = NonNullable<Parameters<PDFDocument["context"]["flateStream"]>[1]>;

/**
 * Writes the edits made in the app into a copy of the PDF. Loaded only when a
 * document is first saved, so pdf-lib stays out of the startup bundle.
 *
 * Annotations become standard PDF annotations (Highlight, Underline, Text,
 * Ink) with their own appearance, so they show the same in Adobe Reader, Edge
 * or a browser, and stay editable there.
 */

/**
 * Passwords of documents open in this session, so they can still be edited
 * and saved. Kept in memory only, never written anywhere.
 */
const passwords = new Set<string>();
export function rememberPassword(password: string) { passwords.add(password); }
export function forgetPassword(password: string) { passwords.delete(password); }

export async function loadForEditing(bytes: Uint8Array): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (!/encrypt/i.test(String(err))) throw err;
  }
  // PDFs that only restrict editing or printing are encrypted with an empty
  // password; they open in every reader, so open them here too. Others need
  // the password the user typed when opening them.
  let last: unknown;
  for (const password of ["", ...passwords]) {
    let pdf: PDFDocument;
    try {
      pdf = await PDFDocument.load(bytes, { password, updateMetadata: false });
    } catch (err) {
      last = err;
      continue;
    }
    keepProtection(pdf, bytes, password);
    return pdf;
  }
  throw last;
}

/**
 * pdf-lib saves a decrypted document without its encryption. Put the same
 * password and restrictions back, so saving an edited protected PDF keeps it
 * protected (now with AES-256).
 */
function keepProtection(pdf: PDFDocument, bytes: Uint8Array, password: string) {
  const text = new TextDecoder("latin1").decode(bytes);
  const refs = [...text.matchAll(/\/Encrypt\s+(\d+)\s+(\d+)\s+R/g)];
  const last = refs[refs.length - 1];
  let p = -1; // everything allowed
  if (last) {
    const dict = pdf.context.lookup(PDFRef.of(Number(last[1]), Number(last[2])));
    const v = dict instanceof PDFDict ? dict.lookup(PDFName.of("P")) : undefined;
    if (v instanceof PDFNumber) p = v.asNumber();
  }
  const bit = (n: number) => (p & (1 << (n - 1))) !== 0;
  pdf.encrypt({
    userPassword: password,
    ownerPassword: randomPassword(),
    algorithm: "AES-256",
    permissions: {
      printing: bit(3) ? (bit(12) ? "highResolution" : "lowResolution") : false,
      modifying: bit(4),
      copying: bit(5),
      annotating: bit(6),
      fillingForms: bit(9),
      contentAccessibility: bit(10),
      documentAssembly: bit(11),
    },
  });
}

const randomPassword = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");

export interface Protection {
  /** Needed to open the file; empty for none. */
  password: string;
  noPrint: boolean;
  noCopy: boolean;
  noChanges: boolean;
}

/** A copy of the PDF protected with AES-256, the strongest standard PDF encryption. */
export async function protectPdf(bytes: Uint8Array, p: Protection): Promise<Uint8Array> {
  const pdf = await loadForEditing(bytes);
  const restricted = p.noPrint || p.noCopy || p.noChanges;
  // The owner password lifts the restrictions. Nobody needs it, so it is random.
  const random = randomPassword();
  pdf.encrypt({
    userPassword: p.password,
    ownerPassword: restricted || !p.password ? random : p.password,
    algorithm: "AES-256",
    permissions: {
      printing: p.noPrint ? false : "highResolution",
      copying: !p.noCopy,
      contentAccessibility: true,
      modifying: !p.noChanges,
      annotating: !p.noChanges,
      fillingForms: true,
      documentAssembly: !p.noChanges,
    },
  });
  return pdf.save({ useObjectStreams: true });
}

/** A copy of the PDF with its password and restrictions removed. */
export async function unprotectPdf(bytes: Uint8Array): Promise<Uint8Array> {
  const pdf = await loadForEditing(bytes);
  pdf.context.security = undefined;
  delete pdf.context.trailerInfo.Encrypt;
  return pdf.save({ useObjectStreams: true });
}

/** Add the annotations to the PDF in `bytes` and return the new file. */
export async function buildPdf(bytes: Uint8Array, annots: Annot[], fonts: FontLoader = windowsFont): Promise<Uint8Array> {
  const pdf = await loadForEditing(bytes);
  if (fonts === windowsFont) await loadInstalledFonts();
  // Changed text first: it rewrites the page content that the rest draws on top of.
  await applyTextEdits(pdf, annots, fonts);
  // New text boxes, as real text in the page.
  await applyTextBoxes(pdf, annots, fonts);
  addAnnotations(pdf, annots);
  await drawImages(pdf, annots);
  return pdf.save({ useObjectStreams: true });
}

export function addAnnotations(pdf: PDFDocument, annots: Annot[]) {
  const pages = pdf.getPages();
  for (const a of annots) {
    const page = pages[a.page - 1];
    if (!page) continue;
    const ref = writeAnnot(pdf, a);
    if (ref) page.node.addAnnot(ref);
  }
}

/**
 * Signatures and typed text are drawn into the page itself (flattened), as
 * Adobe's Fill & Sign does, so they cannot be lifted off as a loose object.
 */
export async function drawImages(pdf: PDFDocument, annots: Annot[]) {
  const pages = pdf.getPages();
  for (const a of annots) {
    const page = pages[a.page - 1];
    if (a.kind !== "image" || !a.box || !a.src || !page) continue;
    const img = await pdf.embedPng(dataUrlBytes(a.src));
    const name = page.node.newXObject("Img", img.ref);
    // Map the image's unit square onto its corners: x along the top edge,
    // y from the bottom-left corner up to the top-left one.
    const [tl, tr, bl] = a.box;
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(tr[0] - tl[0], tr[1] - tl[1], tl[0] - bl[0], tl[1] - bl[1], bl[0], bl[1]),
      drawObject(name),
      popGraphicsState(),
    );
  }
}

function dataUrlBytes(url: string): Uint8Array {
  const b64 = url.slice(url.indexOf(",") + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const n = (v: number) => {
  const s = v.toFixed(3).replace(/\.?0+$/, "");
  return s === "-0" ? "0" : s;
};
const rg = (c: Rgb) => c.map(n).join(" ");

function bounds(points: Pt[], pad = 0): [number, number, number, number] {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
}

function writeAnnot(pdf: PDFDocument, a: Annot): PDFRef | null {
  const ctx = pdf.context;
  const common = {
    Type: "Annot",
    C: a.color,
    F: 4, // print
    M: PDFString.fromDate(new Date()),
    NM: PDFString.of(`folio-${Date.now().toString(36)}-${a.id}`),
    ...(a.text ? { Contents: PDFHexString.fromText(a.text) } : {}),
  };
  /** An appearance stream: the drawing other readers show for the annotation. */
  const appearance = (rect: number[], ops: string, resources?: Dict) =>
    ctx.register(ctx.flateStream(ops, { Type: "XObject", Subtype: "Form", BBox: rect, ...(resources ? { Resources: resources } : {}) }));

  if ((a.kind === "highlight" || a.kind === "underline") && a.quads?.length) {
    const quads = a.quads;
    const rect = bounds(quads.flat(), 1);
    let ops: string;
    let resources: Dict | undefined;
    if (a.kind === "highlight") {
      // Multiply keeps the text under the colour readable, like a marker pen.
      resources = { ExtGState: { GS0: { Type: "ExtGState", BM: "Multiply", ca: 1, CA: 1 } } };
      ops = `/GS0 gs ${rg(a.color)} rg\n` + quads.map(([ul, ur, ll, lr]) =>
        `${n(ul[0])} ${n(ul[1])} m ${n(ur[0])} ${n(ur[1])} l ${n(lr[0])} ${n(lr[1])} l ${n(ll[0])} ${n(ll[1])} l h f`).join("\n");
    } else {
      ops = `${rg(a.color)} RG 0 J\n` + quads.map(([ul, ur, ll, lr]) => {
        const h = Math.hypot(ul[0] - ll[0], ul[1] - ll[1]);
        const t = 0.06; // same place as in the app (annotate.ts)
        const p1: Pt = [ll[0] + (ul[0] - ll[0]) * t, ll[1] + (ul[1] - ll[1]) * t];
        const p2: Pt = [lr[0] + (ur[0] - lr[0]) * t, lr[1] + (ur[1] - lr[1]) * t];
        return `${n(Math.max(0.75, h * 0.08))} w ${n(p1[0])} ${n(p1[1])} m ${n(p2[0])} ${n(p2[1])} l S`;
      }).join("\n");
    }
    return ctx.register(ctx.obj({
      ...common,
      Subtype: a.kind === "highlight" ? "Highlight" : "Underline",
      Rect: rect,
      QuadPoints: quads.flatMap((q) => q.flat()),
      AP: { N: appearance(rect, ops, resources) },
    }));
  }

  if (a.kind === "ink" && a.strokes?.length) {
    const w = a.width ?? 2;
    const rect = bounds(a.strokes.flat(), w);
    const ops = `${rg(a.color)} RG ${n(w)} w 1 J 1 j\n` + a.strokes.map((s) =>
      s.map((p, i) => `${n(p[0])} ${n(p[1])} ${i ? "l" : "m"}`).join(" ") + " S").join("\n");
    return ctx.register(ctx.obj({
      ...common,
      Subtype: "Ink",
      Rect: rect,
      InkList: a.strokes.map((s) => s.flat()),
      BS: { W: w, S: "S" },
      AP: { N: appearance(rect, ops) },
    }));
  }

  if (a.kind === "note" && a.at) {
    const [x, top] = a.at;
    const rect = [x, top - 20, x + 20, top];
    // A speech bubble, drawn in a 20 x 20 box (same shape as in the app).
    const ops = [
      "q 1 0 0 -1 0 20 cm", // draw top-down, like the SVG in the app
      `${rg(a.color)} rg 0.35 0.35 0.35 RG 1 w`,
      "2 1 m 18 1 l 18.6 1 19 1.4 19 2 c 19 14 l 19 14.6 18.6 15 18 15 c 8 15 l 4 19 l 4 15 l 2 15 l 1.4 15 1 14.6 1 14 c 1 2 l 1 1.4 1.4 1 2 1 c h B",
      "1.2 w 1 J 5 5.5 m 15 5.5 l 5 8.5 m 15 8.5 l 5 11.5 m 11 11.5 l S Q",
    ].join("\n");
    const ap = ctx.register(ctx.flateStream(ops, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 20, 20], Matrix: [1, 0, 0, 1, 0, 0] }));
    return ctx.register(ctx.obj({
      ...common,
      Subtype: "Text",
      Rect: rect,
      Name: PDFName.of("Comment"),
      Open: false,
      Contents: PDFHexString.fromText(a.text ?? ""),
      AP: { N: ap },
    }));
  }
  return null;
}

// --- page tools ----------------------------------------------------------------

/** How old page numbers (1-based) map to new ones after a page change; null = deleted. */
export type PageMap = (page: number) => number | null;

export type PageOp =
  | { kind: "rotate"; pages: number[]; by: 90 | -90 }
  | { kind: "delete"; page: number }
  | { kind: "move"; from: number; to: number }
  | { kind: "insert"; after: number; bytes: Uint8Array };

/** Apply a page change to the PDF in `bytes`. Returns the new file and the page map. */
export async function changePages(bytes: Uint8Array, op: PageOp): Promise<{ bytes: Uint8Array; map: PageMap; added?: number }> {
  const pdf = await loadForEditing(bytes);
  let map: PageMap = (n) => n;
  let added: number | undefined;
  switch (op.kind) {
    case "rotate":
      for (const n of op.pages) {
        const page = pdf.getPage(n - 1);
        page.setRotation(degrees((((page.getRotation().angle + op.by) % 360) + 360) % 360));
      }
      break;
    case "delete":
      if (pdf.getPageCount() <= 1) throw new Error("a PDF needs at least one page");
      pdf.removePage(op.page - 1);
      map = (n) => (n === op.page ? null : n > op.page ? n - 1 : n);
      break;
    case "move": {
      const count = pdf.getPageCount();
      const to = Math.min(Math.max(op.to, 1), count);
      if (to === op.from) break;
      const page = pdf.getPage(op.from - 1);
      pdf.removePage(op.from - 1);
      // removePage also deletes the page object; put it back before re-inserting.
      pdf.context.assign(page.ref, page.node);
      pdf.insertPage(to - 1, page);
      const order = Array.from({ length: count }, (_, i) => i + 1);
      order.splice(op.from - 1, 1);
      order.splice(to - 1, 0, op.from);
      map = (n) => order.indexOf(n) + 1;
      break;
    }
    case "insert": {
      const other = await loadForEditing(op.bytes);
      const pages = await pdf.copyPages(other, other.getPageIndices());
      pages.forEach((p, i) => pdf.insertPage(op.after + i, p));
      added = pages.length;
      map = (n) => (n > op.after ? n + pages.length : n);
      break;
    }
  }
  return { bytes: await pdf.save({ useObjectStreams: true }), map, added };
}
