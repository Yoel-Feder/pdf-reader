// Export to Excel (.xlsx) and PowerPoint (.pptx).
//
// Excel: each page becomes a sheet. Text is split into rows by line and into
// columns where the page has a gap wider than a few spaces, so tables land in
// cells; numbers become real numbers Excel can add up.
//
// PowerPoint: each page becomes a slide the size of the page. The page is the
// slide's picture with its text taken out, and the text is put back on top as
// text boxes you can edit, in a matching Windows font and colour.
//
// Both files are written from scratch (plain Office XML in a zip), so nothing
// here runs macros or needs Office installed.

import { zipSync, strToU8, type Zippable } from "fflate";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { RTL_CHAR } from "./text-edit-pdf";

// --- reading lines and cells --------------------------------------------------

export interface Cell {
  text: string;
  x0: number;
  x1: number;
  /** Baseline, PDF points from the bottom. */
  y: number;
  size: number;
  rtl: boolean;
}

export interface Row {
  y: number;
  size: number;
  cells: Cell[];
}

const sizeOf = (t: TextItem) => Math.hypot(t.transform[2], t.transform[3]) || t.height || 10;
const isRtl = (s: string) => {
  let r = 0, l = 0;
  for (const ch of s) {
    if (RTL_CHAR.test(ch)) r++;
    else if (/\p{L}/u.test(ch)) l++;
  }
  return r > l;
};

/**
 * Group text items into rows (same baseline) and each row into cells,
 * splitting where the gap is wider than about two spaces. Only horizontal
 * text is used; rotated text is left out.
 */
export function rowsOf(items: TextItem[], gapFactor = 0.9): Row[] {
  const flat = items.filter((t) => t.str.trim() && Math.abs(t.transform[1]) < 1e-3 && Math.abs(t.transform[2]) < 1e-3 && t.transform[0] > 0);
  flat.sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4]);
  const rows: { y: number; size: number; items: TextItem[] }[] = [];
  for (const t of flat) {
    const y = t.transform[5], size = sizeOf(t);
    const row = rows.find((r) => Math.abs(r.y - y) < Math.min(r.size, size) * 0.45);
    if (row) {
      row.items.push(t);
      row.size = Math.max(row.size, size);
    } else rows.push({ y, size, items: [t] });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map((r) => {
    const sorted = [...r.items].sort((a, b) => a.transform[4] - b.transform[4]);
    const groups: TextItem[][] = [];
    let endX = -Infinity;
    for (const t of sorted) {
      const x = t.transform[4];
      const gap = x - endX;
      if (!groups.length || gap > sizeOf(t) * gapFactor) groups.push([t]);
      else groups[groups.length - 1].push(t);
      endX = Math.max(endX, x + t.width);
    }
    const cells = groups.map((g): Cell => {
      const rtl = isRtl(g.map((t) => t.str).join(""));
      // pdf.js gives each piece in reading order; right-to-left pieces sit right to left.
      const ordered = rtl ? [...g].reverse() : g;
      let text = "";
      let prev: TextItem | null = null;
      for (const t of ordered) {
        if (prev) {
          const gap = rtl ? prev.transform[4] - (t.transform[4] + t.width) : t.transform[4] - (prev.transform[4] + prev.width);
          if (gap > sizeOf(t) * 0.15 && !text.endsWith(" ") && !t.str.startsWith(" ")) text += " ";
        }
        text += t.str;
        prev = t;
      }
      return {
        text: text.replace(/\s+/g, " ").trim(),
        x0: Math.min(...g.map((t) => t.transform[4])),
        x1: Math.max(...g.map((t) => t.transform[4] + t.width)),
        y: r.y,
        size: Math.max(...g.map(sizeOf)),
        rtl,
      };
    });
    return { y: r.y, size: r.size, cells: cells.filter((c) => c.text) };
  }).filter((r) => r.cells.length);
}

/**
 * Column bands for a page: the x ranges of cells in table-like rows (two or
 * more cells), merged where they overlap. Returns left-to-right bands.
 */
export function columnsOf(rows: Row[]): [number, number][] {
  const multi = rows.filter((r) => r.cells.length > 1);
  if (!multi.length) return [];
  // Use the rows with the most common cell count, so a heading that spans
  // two columns doesn't glue them together.
  const counts = new Map<number, number>();
  for (const r of multi) counts.set(r.cells.length, (counts.get(r.cells.length) ?? 0) + 1);
  const best = Math.max(...counts.values());
  const common = Math.max(...[...counts].filter(([, n]) => n === best).map(([k]) => k));
  const spans = multi.filter((r) => r.cells.length >= common).flatMap((r) => r.cells.map((c) => [c.x0, c.x1] as [number, number]));
  spans.sort((a, b) => a[0] - b[0]);
  const bands: [number, number][] = [];
  for (const [a, b] of spans) {
    const last = bands[bands.length - 1];
    if (last && a < last[1] - 0.5) last[1] = Math.max(last[1], b);
    else bands.push([a, b]);
  }
  return bands;
}

/** The band a cell belongs in: most overlap, else the nearest. */
function bandOf(c: Cell, bands: [number, number][]): number {
  let best = 0, bestScore = -Infinity;
  bands.forEach(([a, b], i) => {
    const overlap = Math.min(b, c.x1) - Math.max(a, c.x0);
    const score = overlap > 0 ? overlap : -Math.min(Math.abs(c.x0 - b), Math.abs(a - c.x1), Math.abs(c.x0 - a));
    if (score > bestScore) { bestScore = score; best = i; }
  });
  return best;
}

/** A grid of cell texts for one page, top row first. */
export function gridOf(rows: Row[]): { grid: string[][]; rtl: boolean } {
  const bands = columnsOf(rows);
  let rtlChars = 0, all = 0;
  for (const r of rows) for (const c of r.cells) { all += c.text.length; if (c.rtl) rtlChars += c.text.length; }
  const rtl = rtlChars > all / 2;
  const width = Math.max(1, bands.length);
  const grid = rows.map((r) => {
    const line: string[] = Array(width).fill("");
    for (const c of r.cells) {
      let col = bands.length ? bandOf(c, bands) : 0;
      if (rtl) col = width - 1 - col;
      line[col] = line[col] ? (rtl ? `${c.text} ${line[col]}` : `${line[col]} ${c.text}`) : c.text;
    }
    return line;
  });
  return { grid, rtl };
}

// --- numbers ------------------------------------------------------------------

export interface NumberCell {
  value: number;
  /** Excel number format code. */
  format: string;
}

const CURRENCY: Record<string, string> = { "$": '"$"', "€": '"€"', "£": '"£"', "₪": '"₪"', "¥": '"¥"' };

/** "1,250", "(3.5)", "-12%", "$1,000.00" and the like as numbers. */
export function parseNumber(text: string): NumberCell | null {
  const s = text.replace(/[−–]/g, "-").replace(/ /g, " ").trim();
  const m = /^(\()?(-)?\s*([$€£₪¥])?\s*(-)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*([$€£₪¥])?\s*(%)?(\))?$/.exec(s);
  if (!m) return null;
  const [, open, minus1, cur1, minus2, whole, frac, cur2, pct, close] = m;
  if (!!open !== !!close) return null;
  // Leading zeros are codes (zip codes, ids), not numbers.
  if (/^0\d/.test(whole)) return null;
  let value = Number(whole.replace(/,/g, "") + (frac ?? ""));
  if (open || minus1 || minus2) value = -value;
  const decimals = frac ? frac.length - 1 : 0;
  const body = (whole.includes(",") || cur1 || cur2 ? "#,##0" : "0") + (decimals ? "." + "0".repeat(decimals) : "");
  if (pct) return { value: value / 100, format: body.replace("#,##", "") + "%" };
  const sym = cur1 ?? cur2;
  const format = sym ? (cur1 ? CURRENCY[sym] + body : body + CURRENCY[sym]) : body;
  return { value, format };
}

// --- XML helpers ----------------------------------------------------------------

/** Escape text for XML, dropping characters XML can't hold. */
export function xml(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

function zip(files: Record<string, string | Uint8Array>): Uint8Array {
  // [Content_Types].xml first, as Office expects; pictures are stored, not compressed again.
  const names = Object.keys(files).sort((a, b) => Number(b === "[Content_Types].xml") - Number(a === "[Content_Types].xml"));
  const entries: Zippable = {};
  for (const name of names) {
    const data = files[name];
    entries[name] = typeof data === "string" ? strToU8(data) : [data, { level: 0 }];
  }
  return zipSync(entries, { level: 6, mtime: new Date(2026, 0, 1) });
}

function colName(i: number): string {
  let s = "";
  for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
}

// --- Excel ----------------------------------------------------------------------

export interface SheetData {
  name: string;
  grid: string[][];
  rtl?: boolean;
  /** Shown in A1 when the page has no text. */
  note?: string;
}

/** Build an .xlsx workbook. */
export function buildXlsx(sheets: SheetData[]): Uint8Array {
  if (!sheets.length) sheets = [{ name: "Sheet1", grid: [] }];
  const formats: string[] = [];
  const styleOf = (format: string) => {
    let i = formats.indexOf(format);
    if (i < 0) { formats.push(format); i = formats.length - 1; }
    return i + 1; // style 0 is the default
  };
  const usedNames = new Set<string>();
  const names = sheets.map((s) => {
    const base = s.name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31) || "Sheet";
    let name = base, n = 2;
    while (usedNames.has(name.toLowerCase())) name = `${base.slice(0, 27)} (${n++})`;
    usedNames.add(name.toLowerCase());
    return name;
  });

  const sheetXml = sheets.map((s) => {
    const grid = s.note && !s.grid.length ? [[s.note]] : s.grid;
    const widths: number[] = [];
    const rows = grid.map((line, r) => {
      const cells = line.map((text, c) => {
        if (!text) return "";
        widths[c] = Math.max(widths[c] ?? 0, Math.min(60, text.length * 1.1 + 2));
        const ref = colName(c) + (r + 1);
        const num = parseNumber(text);
        if (num) return `<c r="${ref}" s="${styleOf(num.format)}"><v>${num.value}</v></c>`;
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`;
      });
      return `<row r="${r + 1}">${cells.join("")}</row>`;
    });
    const cols = widths.length
      ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.max(8, w ?? 8).toFixed(1)}" customWidth="1"/>`).join("")}</cols>`
      : "";
    return `${HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetViews><sheetView workbookViewId="0"${s.rtl ? ' rightToLeft="1"' : ""}/></sheetViews><sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rows.join("")}</sheetData></worksheet>`;
  });

  const numFmts = formats.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xml(f)}"/>`).join("");
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>', ...formats.map((_, i) => `<xf numFmtId="${164 + i}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`)];
  const styles = `${HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${formats.length ? `<numFmts count="${formats.length}">${numFmts}</numFmts>` : ""}<fonts count="1"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

  const files: Record<string, string> = {
    "[Content_Types].xml": `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`,
    "_rels/.rels": `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `${HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>${names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    "xl/styles.xml": styles,
  };
  sheetXml.forEach((x, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = x));
  return zip(files);
}

// --- PowerPoint -------------------------------------------------------------------

export interface TextBox {
  /** Position and size in points from the slide's top left. */
  left: number;
  top: number;
  width: number;
  height: number;
  text: string;
  size: number;
  font: string;
  bold: boolean;
  italic: boolean;
  /** "rrggbb" */
  color: string;
  rtl: boolean;
}

export interface SlideData {
  /** Points. */
  width: number;
  height: number;
  /** PNG of the page without its text (or with it, for text we couldn't take out). */
  picture?: Uint8Array;
  pictureType?: "png" | "jpeg";
  boxes: TextBox[];
}

const EMU = 12700; // per point
const emu = (pt: number) => Math.round(pt * EMU);

const THEME = `${HEAD}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Folio"><a:themeElements><a:clrScheme name="Folio"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="FF5A4E"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Folio"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Folio"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;

const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const EMPTY_TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function textBoxXml(b: TextBox, id: number): string {
  const sz = Math.round(Math.min(4000, Math.max(1, b.size)) * 100);
  const run = `<a:rPr lang="${b.rtl ? "he-IL" : "en-US"}" sz="${sz}"${b.bold ? ' b="1"' : ""}${b.italic ? ' i="1"' : ""} dirty="0"><a:solidFill><a:srgbClr val="${b.color}"/></a:solidFill><a:latin typeface="${xml(b.font)}"/><a:cs typeface="${xml(b.font)}"/></a:rPr>`;
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(b.left)}" y="${emu(b.top)}"/><a:ext cx="${Math.max(1, emu(b.width))}" cy="${Math.max(1, emu(b.height))}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/><a:p><a:pPr algn="${b.rtl ? "r" : "l"}"${b.rtl ? ' rtl="1"' : ""}><a:lnSpc><a:spcPct val="100000"/></a:lnSpc></a:pPr><a:r>${run}<a:t>${xml(b.text)}</a:t></a:r></a:p></p:txBody></p:sp>`;
}

/** Build a .pptx with one slide per page. */
export function buildPptx(slides: SlideData[]): Uint8Array {
  // PowerPoint allows slides from 1 to 56 inches; one size for the whole deck.
  const w0 = slides[0]?.width ?? 720, h0 = slides[0]?.height ?? 540;
  const k = Math.min(1, 4032 / Math.max(w0, h0)) * Math.max(1, 72 / Math.min(w0, h0));
  const W = emu(w0 * k), H = emu(h0 * k);

  const files: Record<string, string | Uint8Array> = {};
  const overrides: string[] = [];
  const add = (path: string, type: string, body: string) => {
    files[path] = body;
    overrides.push(`<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}"/>`);
  };

  slides.forEach((s, i) => {
    const n = i + 1;
    const ext = s.pictureType === "jpeg" ? "jpeg" : "png";
    // Fit each page into the deck's slide size, centred.
    const f = Math.min(W / emu(s.width), H / emu(s.height));
    const ox = (W - emu(s.width) * f) / 2 / EMU, oy = (H - emu(s.height) * f) / 2 / EMU;
    const pic = s.picture
      ? `<p:pic><p:nvPicPr><p:cNvPr id="2" name="Page ${n}" descr="Page ${n} background"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${emu(ox)}" y="${emu(oy)}"/><a:ext cx="${emu(s.width * f)}" cy="${emu(s.height * f)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
      : "";
    const boxes = s.boxes.map((b, j) => textBoxXml({ ...b, left: ox + b.left * f, top: oy + b.top * f, width: b.width * f, height: b.height * f, size: b.size * f }, j + 3)).join("");
    add(`ppt/slides/slide${n}.xml`, "presentationml.slide+xml", `${HEAD}<p:sld ${NS}><p:cSld><p:spTree>${EMPTY_TREE}${pic}${boxes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>${s.picture ? `<Relationship Id="rId2" Type="${REL}/image" Target="../media/page${n}.${ext}"/>` : ""}</Relationships>`;
    if (s.picture) files[`ppt/media/page${n}.${ext}`] = s.picture;
  });

  add("ppt/presentation.xml", "presentationml.presentation.main+xml", `${HEAD}<p:presentation ${NS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`).join("")}</p:sldIdLst><p:sldSz cx="${W}" cy="${H}"/><p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle/></p:presentation>`);
  files["ppt/_rels/presentation.xml.rels"] = `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="${REL}/theme" Target="theme/theme1.xml"/>${slides.map((_, i) => `<Relationship Id="rId${i + 3}" Type="${REL}/slide" Target="slides/slide${i + 1}.xml"/>`).join("")}<Relationship Id="rId${slides.length + 3}" Type="${REL}/presProps" Target="presProps.xml"/><Relationship Id="rId${slides.length + 4}" Type="${REL}/viewProps" Target="viewProps.xml"/><Relationship Id="rId${slides.length + 5}" Type="${REL}/tableStyles" Target="tableStyles.xml"/></Relationships>`;
  add("ppt/presProps.xml", "presentationml.presProps+xml", `${HEAD}<p:presentationPr ${NS}/>`);
  add("ppt/viewProps.xml", "presentationml.viewProps+xml", `${HEAD}<p:viewPr ${NS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`);
  add("ppt/tableStyles.xml", "presentationml.tableStyles+xml", `${HEAD}<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`);
  add("ppt/theme/theme1.xml", "theme+xml", THEME);
  add("ppt/slideMasters/slideMaster1.xml", "presentationml.slideMaster+xml", `${HEAD}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`);
  files["ppt/slideMasters/_rels/slideMaster1.xml.rels"] = `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL}/theme" Target="../theme/theme1.xml"/></Relationships>`;
  add("ppt/slideLayouts/slideLayout1.xml", "presentationml.slideLayout+xml", `${HEAD}<p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`);
  files["ppt/slideLayouts/_rels/slideLayout1.xml.rels"] = `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`;
  files["_rels/.rels"] = `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`;
  files["[Content_Types].xml"] = `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>${overrides.join("")}</Types>`;
  return zip(files);
}
