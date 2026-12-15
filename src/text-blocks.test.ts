import { describe, expect, it } from "vitest";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { textToParagraphs } from "./export";
import { mergeLines } from "./merge-lines";
import { scaleWithinPixels } from "./raster";

function text(str: string, x: number, y: number, size: number, width = str.length * size * 0.5, hasEOL = false): TextItem {
  return { str, transform: [size, 0, 0, size, x, y], width, height: size, hasEOL } as TextItem;
}

describe("textToParagraphs", () => {
  it("returns nothing when the page has no text", () => {
    expect(textToParagraphs([])).toEqual([]);
    expect(textToParagraphs([text("", 0, 0, 12, 0)])).toEqual([]);
  });

  it("joins words on one line and keeps the next line in the same paragraph", () => {
    const paras = textToParagraphs([
      text("Hello", 0, 100, 10, 40),
      text("there", 60, 100, 10, 40, true),
      text("friend", 0, 88, 10, 40),
    ]);
    expect(paras).toEqual([{ text: "Hello there friend", size: 10, heading: false }]);
  });

  it("rejoins a word split with a hyphen at the end of a line", () => {
    const paras = textToParagraphs([
      text("exam-", 0, 100, 10, 40, true),
      text("ple", 0, 88, 10, 30),
    ]);
    expect(paras.map((p) => p.text)).toEqual(["example"]);
  });

  it("treats a much larger line as a heading and starts a new paragraph for it", () => {
    const paras = textToParagraphs([
      text("Title", 0, 200, 24, 80, true),
      text("Body text that is long enough to decide the body size.", 0, 170, 12, 200),
    ]);
    expect(paras.map((p) => p.heading)).toEqual([true, false]);
    expect(paras[0].text).toBe("Title");
    expect(paras[1].text).toContain("Body text");
  });
});

describe("mergeLines", () => {
  it("merges pieces of the same line and leaves the next line alone", () => {
    const lines = mergeLines([
      { left: 0, top: 10, right: 20, bottom: 20 },
      { left: 24, top: 11, right: 40, bottom: 21 },
      { left: 0, top: 40, right: 30, bottom: 50 },
    ]);
    expect(lines).toEqual([
      { left: 0, top: 10, right: 40, bottom: 21 },
      { left: 0, top: 40, right: 30, bottom: 50 },
    ]);
  });

  it("returns an empty list for no boxes", () => {
    expect(mergeLines([])).toEqual([]);
  });
});

describe("scaleWithinPixels", () => {
  it("keeps a normal page at the requested scale", () => {
    expect(scaleWithinPixels(612, 792, 150 / 72)).toBeCloseTo(150 / 72);
  });

  it("shrinks a poster-sized page so it stays under the pixel cap", () => {
    const scale = scaleWithinPixels(5000, 5000, 4);
    expect(scale).toBeLessThan(4);
    expect(5000 * 5000 * scale * scale).toBeLessThanOrEqual(40_000_000 + 1);
  });
});
