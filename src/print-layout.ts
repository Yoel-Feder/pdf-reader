/** Paper sizes and page placement for printing. No DOM here, so it can be tested. */

export type PaperId = "letter" | "legal" | "tabloid" | "a3" | "a4" | "a5";
export type Duplex = "one" | "long" | "short";
export type Orientation = "auto" | "portrait" | "landscape";

/** Width and height in inches, portrait. */
export const PAPERS: Record<PaperId, { label: string; size: [number, number] }> = {
  letter: { label: "Letter (8.5 × 11 in)", size: [8.5, 11] },
  legal: { label: "Legal (8.5 × 14 in)", size: [8.5, 14] },
  tabloid: { label: "Tabloid (11 × 17 in)", size: [11, 17] },
  a3: { label: "A3", size: [297 / 25.4, 420 / 25.4] },
  a4: { label: "A4", size: [210 / 25.4, 297 / 25.4] },
  a5: { label: "A5", size: [148 / 25.4, 210 / 25.4] },
};

export function isPaperId(v: unknown): v is PaperId {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(PAPERS, v);
}

/** Letter where it is the usual paper (US, Canada, Mexico, Philippines, Chile, Colombia...), A4 elsewhere. */
export function defaultPaper(locale: string): PaperId {
  const region = (/[-_]([A-Za-z]{2})\b/.exec(locale)?.[1] ?? "").toUpperCase();
  if (!region) return locale.toLowerCase().startsWith("en") ? "letter" : "a4";
  return ["US", "CA", "MX", "PH", "CL", "CO", "VE", "CR", "GT", "PR"].includes(region) ? "letter" : "a4";
}

/** "Auto" turns the paper to match the page: wide pages print landscape. */
export function isLandscape(orientation: Orientation, pageWidth: number, pageHeight: number): boolean {
  if (orientation === "auto") return pageWidth > pageHeight;
  return orientation === "landscape";
}

/**
 * On Auto, a page that does not match the sheet (a wide page in a mostly tall
 * document) is turned a quarter so it prints as large as it can. Returns the
 * extra rotation in degrees.
 */
export function autoTurn(orientation: Orientation, landscapeSheet: boolean, pageWidth: number, pageHeight: number): 0 | 90 {
  if (orientation !== "auto" || pageWidth === pageHeight) return 0;
  return pageWidth > pageHeight === landscapeSheet ? 0 : 90;
}

/** The sheet in inches, turned for the orientation. */
export function sheetSize(paper: PaperId, landscape: boolean): [number, number] {
  const [w, h] = PAPERS[paper].size;
  return landscape ? [h, w] : [w, h];
}

/** Space left at each edge when fitting, so printers that cannot print to the edge do not cut anything off. */
export const FIT_MARGIN = 0.25;

/**
 * Where a page of `pageW` by `pageH` points goes on a `sheetW` by `sheetH` inch
 * sheet: shrunk or grown to fit inside the margins ("fit"), or at its real size
 * ("actual", cut off at the sheet's edges if larger). Always centred.
 * Returns inches from the sheet's top left corner.
 */
export function placePage(pageW: number, pageH: number, sheetW: number, sheetH: number, mode: "fit" | "actual") {
  let w = pageW / 72, h = pageH / 72;
  if (mode === "fit") {
    const s = Math.min((sheetW - 2 * FIT_MARGIN) / w, (sheetH - 2 * FIT_MARGIN) / h);
    w *= s;
    h *= s;
  }
  return { x: (sheetW - w) / 2, y: (sheetH - h) / 2, w, h };
}
