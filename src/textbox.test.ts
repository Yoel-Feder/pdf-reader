import { describe, expect, it } from "vitest";
import { PDFDocument } from "@cantoo/pdf-lib";
import { readFileSync } from "node:fs";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { lineOrigin, wrapLines, type TextBox } from "./textbox";
import { applyTextBoxes } from "./text-edit-pdf";
import { lineBelow } from "./text-edit";
import type { Annot } from "./annotate";

const mono = (s: string) => s.length * 6; // 6 points per letter

describe("wrapLines", () => {
  it("wraps at the width, keeps Enter, splits long words", () => {
    expect(wrapLines("one two three four", 60, mono)).toEqual(["one two", "three four"]);
    expect(wrapLines("a\nb c", null, mono)).toEqual(["a", "b c"]);
    expect(wrapLines("abcdefghijklmnop", 36, mono)).toEqual(["abcdef", "ghijkl", "mnop"]);
    expect(wrapLines("", 50, mono)).toEqual([""]);
  });
});

const box = (over: Partial<TextBox>): TextBox => ({
  family: "Arial", size: 10, bold: false, italic: false, align: "auto", bg: null, border: null,
  text: "", lines: [], at: [100, 700], angle: 0, width: 200, ...over,
});

describe("lineOrigin", () => {
  it("places lines down the box and aligns Hebrew right", () => {
    const tb = box({ lines: ["Hello", "שלום"] });
    expect(lineOrigin(tb, 0, 30, 200)).toEqual([100, 700 - 9.5]);
    const [x, y] = lineOrigin(tb, 1, 20, 200);
    expect(x).toBeCloseTo(280);
    expect(y).toBeCloseTo(700 - 21.5);
  });
});

const font = (file: string) => {
  try { return Promise.resolve(new Uint8Array(readFileSync(`/tmp/harness/public/fonts/${file}`))); } catch { return Promise.resolve(null); }
};

describe("applyTextBoxes", () => {
  it("writes the text as real, searchable text", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([600, 800]);
    const a: Annot = { id: 1, page: 1, kind: "textbox", color: [0, 0, 0.5], tb: box({ text: "Paid in full\nThank you", lines: ["Paid in full", "Thank you"], bg: [1, 1, 0.8], border: [0, 0, 0] }) };
    await applyTextBoxes(pdf, [a], font);
    const doc = await getDocument({ data: await pdf.save(), useWorkerFetch: false }).promise;
    const items = (await (await doc.getPage(1)).getTextContent()).items as TextItem[];
    const text = items.map((i) => i.str).join("|");
    expect(text).toContain("Paid in full");
    expect(text).toContain("Thank you");
    const first = items.find((i) => i.str.includes("Paid"))!;
    expect(first.transform[4]).toBeCloseTo(100, 0);
    expect(first.transform[5]).toBeCloseTo(690.5, 0);
  });
});

const item = (str: string, x: number, y: number, size = 10): TextItem =>
  ({ str, dir: "ltr", width: str.length * size * 0.5, height: size, transform: [size, 0, 0, size, x, y], fontName: "f1", hasEOL: false }) as TextItem;

describe("lineBelow", () => {
  const items = [item("First line of a paragraph here", 72, 700), item("Second line of it", 72, 686), item("Far away text", 72, 400)];
  it("continues the paragraph under its last line, with its spacing", () => {
    const r = lineBelow(items, 100, 676)!;
    expect(r.x0).toBe(72);
    expect(r.baseline).toBeCloseTo(672);
    expect(r.crowded).toBe(false);
    expect(r.run.size).toBe(10);
  });
  it("says when the new line would overlap the next one", () => {
    expect(lineBelow(items, 100, 690)!.crowded).toBe(true);
  });
  it("ignores clicks far from text", () => {
    expect(lineBelow(items, 100, 550)).toBeNull();
  });
});
