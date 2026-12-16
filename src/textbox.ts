// Text boxes: new text placed anywhere on a page, several lines, wrapped to
// a width, in a chosen font. This file has the shared, DOM-free parts: the
// box's data, line wrapping and where each line goes. annotate.ts edits
// boxes on screen; text-edit-pdf.ts writes them into the PDF as real text.

import type { Pt, Rgb } from "./annotate";

export type Align = "auto" | "left" | "center" | "right";

export interface TextBoxStyle {
  family: string;
  size: number; // points
  bold: boolean;
  italic: boolean;
  align: Align;
  /** Fill behind the text, and a thin border, or null. */
  bg: Rgb | null;
  border: Rgb | null;
}

export interface TextBox extends TextBoxStyle {
  text: string;
  /** Top-left corner of the box, PDF user space. */
  at: Pt;
  /** Direction of the lines in PDF space, in degrees (0 on an unturned page). */
  angle: number;
  /** Width in points; null = as wide as the longest line (lines break only at Enter). */
  width: number | null;
  /** The lines as shown when the text was typed, so the saved PDF breaks them the same way. */
  lines: string[];
}

export const LINE_HEIGHT = 1.2;
/** Baseline of the first line below the top of the box, as a share of the size. */
export const FIRST_BASELINE = 0.95;
/** Space between the text and a background or border, in points. */
export const PAD = 3;

/** Fonts offered in the style bar: [shown name, CSS family]. Hebrew ones are in Windows' Hebrew font pack. */
export const TEXTBOX_FONTS: [string, string][] = [
  ["Arial", "Arial"],
  ["Calibri", "Calibri"],
  ["Segoe UI", "Segoe UI"],
  ["Times New Roman", "Times New Roman"],
  ["Georgia", "Georgia"],
  ["Verdana", "Verdana"],
  ["Courier New", "Courier New"],
  ["Comic Sans MS", "Comic Sans MS"],
  ["Impact", "Impact"],
  ["David", "David"],
  ["Frank Ruehl", "FrankRuehl"],
  ["Miriam", "Miriam"],
  ["Gisha", "Gisha"],
  ["Narkisim", "Narkisim"],
];

export const cssFamily = (family: string) => TEXTBOX_FONTS.find(([n]) => n === family)?.[1] ?? family;

/**
 * Break text into lines no wider than `width` (null: only at Enter).
 * Words longer than the width are split by letter.
 */
export function wrapLines(text: string, width: number | null, measure: (s: string) => number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    if (width === null || measure(para) <= width) { out.push(para); continue; }
    let line = "";
    for (const word of para.split(/(?<=\s)/)) {
      const tryLine = line + word;
      if (!line || measure(tryLine.trimEnd()) <= width) {
        line = tryLine;
        // A single word wider than the box: split it.
        while (measure(line.trimEnd()) > width && [...line.trimEnd()].length > 1) {
          const chars = [...line];
          let cut = chars.length - 1;
          while (cut > 1 && measure(chars.slice(0, cut).join("")) > width) cut--;
          out.push(chars.slice(0, cut).join(""));
          line = chars.slice(cut).join("");
        }
        continue;
      }
      out.push(line.trimEnd());
      line = word;
    }
    out.push(line.trimEnd());
  }
  return out;
}

const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
const STRONG = /[\p{L}]/u;

/** True if the paragraph's first strong letter is Hebrew or Arabic. */
export function startsRtl(s: string): boolean {
  for (const ch of s) {
    if (RTL.test(ch)) return true;
    if (STRONG.test(ch)) return false;
  }
  return false;
}

/** The alignment a line gets: "auto" follows the line's direction. */
export function lineAlign(box: TextBoxStyle, line: string): "left" | "center" | "right" {
  if (box.align !== "auto") return box.align;
  return startsRtl(line) ? "right" : "left";
}

/** The box's height in points. */
export const boxHeight = (box: TextBox) => Math.max(1, box.lines.length) * box.size * LINE_HEIGHT;

/** The box's width in points (for auto width: the widest line). */
export function boxWidth(box: TextBox, measure: (s: string) => number): number {
  return box.width ?? Math.max(box.size, ...box.lines.map(measure));
}

/** Unit vectors in PDF space: along the lines, and down the box. */
export function axes(angle: number): { u: Pt; d: Pt } {
  const r = (angle * Math.PI) / 180;
  return { u: [Math.cos(r), Math.sin(r)], d: [Math.sin(r), -Math.cos(r)] };
}

/** Where line i starts (left end of its baseline) in PDF space, given the line's width. */
export function lineOrigin(box: TextBox, i: number, lineWidth: number, width: number): Pt {
  const { u, d } = axes(box.angle);
  const align = lineAlign(box, box.lines[i] ?? "");
  const dx = align === "left" ? 0 : align === "right" ? width - lineWidth : (width - lineWidth) / 2;
  const dy = (i * LINE_HEIGHT + FIRST_BASELINE) * box.size;
  return [box.at[0] + u[0] * dx + d[0] * dy, box.at[1] + u[1] * dx + d[1] * dy];
}
