import { PDFDocument, rgb, type PDFFont, type PDFImage } from "@cantoo/pdf-lib";
import { Fonts, RTL_CHAR, type FontLoader } from "./text-edit-pdf";

/**
 * A simple Word (.docx) to PDF conversion for computers without Microsoft
 * Word: headings, paragraphs, bold and italic, lists, tables (as rows of
 * text) and pictures, flowed onto A4 pages. The layout won't match Word's
 * exactly; with Word installed the app asks Word itself instead (word.rs).
 */

interface Span { text: string; bold: boolean; italic: boolean }
type Block =
  | { kind: "text"; spans: Span[]; size: number; indent: number; before: number; prefix?: string }
  | { kind: "image"; src: string };

const PAGE: [number, number] = [595.28, 841.89];
const MARGIN = 64;
const BODY = 11;
const HEADING: Record<string, number> = { H1: 20, H2: 16, H3: 14, H4: 12, H5: 12, H6: 12 };

/** The document's content as blocks, from mammoth's HTML. */
export function htmlToBlocks(html: string): Block[] {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const blocks: Block[] = [];

  const spansOf = (node: Node, bold = false, italic = false, out: Span[] = [], images: string[] = []) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.textContent?.replace(/\s+/g, " ") ?? "";
        if (text) out.push({ text, bold, italic });
      } else if (child instanceof Element) {
        if (child.tagName === "IMG") { const src = child.getAttribute("src"); if (src) images.push(src); continue; }
        if (child.tagName === "BR") { out.push({ text: "\n", bold, italic }); continue; }
        spansOf(child, bold || /^(STRONG|B)$/.test(child.tagName), italic || /^(EM|I)$/.test(child.tagName), out, images);
      }
    }
    return { spans: out, images };
  };

  const text = (el: Element, size: number, indent: number, before: number, prefix?: string, forceBold = false) => {
    const { spans, images } = spansOf(el, forceBold);
    if (spans.some((s) => s.text.trim())) blocks.push({ kind: "text", spans, size, indent, before, prefix });
    for (const src of images) blocks.push({ kind: "image", src });
  };

  const list = (el: Element, level: number) => {
    let n = 1;
    for (const li of el.children) {
      if (li.tagName !== "LI") continue;
      // The item's own text, then any list inside it.
      const own = li.cloneNode(true) as Element;
      for (const sub of own.querySelectorAll("ul, ol")) sub.remove();
      text(own, BODY, 18 * level, 3, el.tagName === "OL" ? `${n++}.` : "•");
      for (const sub of li.children) if (sub.tagName === "UL" || sub.tagName === "OL") list(sub, level + 1);
    }
  };

  for (const el of doc.body.children) {
    if (HEADING[el.tagName]) text(el, HEADING[el.tagName], 0, 12, undefined, true);
    else if (el.tagName === "UL" || el.tagName === "OL") list(el, 1);
    else if (el.tagName === "TABLE") {
      for (const tr of el.querySelectorAll("tr")) {
        const cells = [...tr.children].map((td) => td.textContent?.replace(/\s+/g, " ").trim() ?? "");
        if (cells.some(Boolean)) blocks.push({ kind: "text", spans: [{ text: cells.join("   |   "), bold: tr.querySelector("th") !== null, italic: false }], size: BODY - 1, indent: 0, before: 2 });
      }
    } else text(el, BODY, 0, 6);
  }
  return blocks;
}

interface Piece { text: string; font: PDFFont; size: number; width: number; rtl: boolean; space: boolean }

const isRtl = (t: string) => RTL_CHAR.test(t);
const LTR_STRONG = /[A-Za-z0-9À-ɏЀ-ӿ]/;

/** x of each piece on a line, keeping runs of the other direction in their own order. */
function placeLine(pieces: Piece[], rtlPara: boolean, left: number, right: number): number[] {
  // Group pieces: a group of the paragraph's direction is one piece; words of
  // the other direction (with the spaces between them) form one group.
  const other = (p: Piece) => (rtlPara ? !p.rtl && LTR_STRONG.test(p.text) : p.rtl);
  const groups: Piece[][] = [];
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    const last = groups[groups.length - 1];
    const lastOther = last && other(last[last.length - 1]);
    const nextOther = pieces.slice(i + 1).find((q) => !q.space);
    if (last && lastOther && (other(p) || (p.space && nextOther && other(nextOther)))) last.push(p);
    else groups.push([p]);
  }
  const xs = new Map<Piece, number>();
  let x = rtlPara ? right : left;
  for (const g of groups) {
    const w = g.reduce((s, p) => s + p.width, 0);
    let gx = rtlPara ? x - w : x;
    // Inside a group of the other direction, its own order.
    const inner = other(g[0]) && rtlPara === false ? [...g].reverse() : g;
    for (const p of inner) { xs.set(p, gx); gx += p.width; }
    x = rtlPara ? x - w : x + w;
  }
  return pieces.map((p) => xs.get(p) ?? left);
}

export async function docxToPdf(bytes: Uint8Array, load: FontLoader): Promise<Uint8Array> {
  const mod = await import("mammoth");
  const mammoth = (mod as unknown as { default?: typeof mod }).default ?? mod;
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const { value: html } = await mammoth.convertToHtml({ arrayBuffer: ab });
  const blocks = htmlToBlocks(html);

  const pdf = await PDFDocument.create();
  const fonts = new Fonts(pdf, load);
  let page = pdf.addPage(PAGE);
  let y = PAGE[1] - MARGIN;
  const newPage = () => { page = pdf.addPage(PAGE); y = PAGE[1] - MARGIN; };
  const width = PAGE[0] - 2 * MARGIN;

  for (const b of blocks) {
    if (b.kind === "image") {
      const img = await embedDataUrl(pdf, b.src);
      if (!img) continue;
      let w = img.width * 0.75, h = img.height * 0.75;
      const k = Math.min(1, width / w, (PAGE[1] - 2 * MARGIN) / h);
      w *= k; h *= k;
      if (y - h < MARGIN) newPage();
      y -= h + 6;
      page.drawImage(img, { x: MARGIN, y, width: w, height: h });
      continue;
    }
    const plain = b.spans.map((s) => s.text).join("");
    const firstStrong = plain.match(/[\p{L}]/u)?.[0] ?? "";
    const rtlPara = isRtl(firstStrong);
    // Words (and the spaces between them) with their fonts.
    const words: Piece[] = [];
    for (const s of b.spans) {
      for (const t of s.text.split(/( +|\n)/)) {
        if (!t) continue;
        const font = await fonts.forText({ family: "Calibri", bold: s.bold, italic: s.italic }, t.trim() || "a");
        const space = /^ +$/.test(t);
        words.push({ text: t, font, size: b.size, width: t === "\n" ? 0 : font.widthOfTextAtSize(t, b.size), rtl: isRtl(t), space });
      }
    }
    if (b.prefix) {
      const font = await fonts.forText({ family: "Calibri", bold: false, italic: false }, b.prefix);
      words.unshift({ text: b.prefix + " ", font, size: b.size, width: font.widthOfTextAtSize(b.prefix + " ", b.size), rtl: false, space: false });
    }
    // Wrap into lines.
    const lineH = b.size * 1.3;
    const left = MARGIN + (rtlPara ? 0 : b.indent), right = PAGE[0] - MARGIN - (rtlPara ? b.indent : 0);
    const lines: Piece[][] = [[]];
    let lw = 0;
    for (const w of words) {
      const line = lines[lines.length - 1];
      if (w.text === "\n") { lines.push([]); lw = 0; continue; }
      if (lw + w.width > right - left && line.some((p) => !p.space) && !w.space) {
        while (line.length && line[line.length - 1].space) line.pop();
        lines.push([w]);
        lw = w.width;
      } else if (!(w.space && !line.length)) {
        line.push(w);
        lw += w.width;
      }
    }
    y -= b.before;
    for (const line of lines) {
      if (y - lineH < MARGIN) newPage();
      y -= lineH;
      const xs = placeLine(line, rtlPara, left, right);
      line.forEach((p, i) => {
        if (!p.space) page.drawText(fonts.glyphOrder(p.text, p.rtl, p.font), { x: xs[i], y: y + b.size * 0.25, size: p.size, font: p.font, color: rgb(0.1, 0.1, 0.1) });
      });
    }
  }
  return pdf.save({ useObjectStreams: true });
}

async function embedDataUrl(pdf: PDFDocument, src: string): Promise<PDFImage | null> {
  const m = src.match(/^data:image\/(png|jpe?g);base64,(.*)$/);
  if (!m) return null;
  const bin = atob(m[2]);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  try {
    return m[1] === "png" ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
  } catch {
    return null;
  }
}
