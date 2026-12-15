import { existsSync, readFileSync } from "node:fs";
import fontkit from "@cantoo/fontkit";
import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { parseContent } from "./pdf-content";
import { fontInRect, removeText } from "./text-removal";

async function textItems(bytes: Uint8Array) {
  const doc = await getDocument({ data: bytes.slice(), useWorkerFetch: false }).promise;
  const page = await doc.getPage(1);
  const tc = await page.getTextContent();
  return (tc.items as TextItem[]).filter((i) => i.str.trim());
}

async function sample() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.TimesRomanBold);
  page.drawText("Hello World", { x: 50, y: 700, size: 20, font });
  page.drawText("Second line stays", { x: 50, y: 660, size: 20, font: bold });
  return PDFDocument.load(await pdf.save());
}

describe("parseContent", () => {
  it("reads operators, strings and arrays", () => {
    const ops = parseContent(new TextEncoder().encode("BT /F1 12 Tf 72 700 Td (a\\(b\\)) Tj [<0041> -250 (B)] TJ ET % note\nq 1 0 0 1 0 0 cm Q"));
    expect(ops.map((o) => o.op)).toEqual(["BT", "Tf", "Td", "Tj", "TJ", "ET", "q", "cm", "Q"]);
    const tj = ops[3].args[0] as { str: Uint8Array };
    expect(new TextDecoder().decode(tj.str)).toBe("a(b)");
    expect((ops[4].args[0] as unknown[]).length).toBe(3);
  });

  it("skips inline images", () => {
    const ops = parseContent(new TextEncoder().encode("q BI /W 1 /H 1 /CS /G /BPC 8 ID \x01EIx\x02 EI Q"));
    expect(ops.map((o) => o.op)).toEqual(["q", "BI", "Q"]);
  });
});

describe("removeText", () => {
  it("removes only the letters in the area and keeps the rest in place", async () => {
    const pdf = await sample();
    const before = await textItems(await pdf.save());
    // "World" starts after "Hello " (about 62 points wide at size 20).
    const result = removeText(pdf, pdf.getPage(0), [{ x0: 108, y0: 695, x1: 200, y1: 720 }]);
    expect(result.removed).toEqual([5]);
    expect(result.unremovable).toEqual([0]);
    const after = await textItems(await pdf.save());
    const all = after.map((i) => i.str).join("|");
    expect(all).not.toContain("World");
    expect(all).toContain("Hello");
    expect(all).toContain("Second line stays");
    const hello = after.find((i) => i.str.startsWith("Hello"))!;
    expect(hello.transform[4]).toBeCloseTo(before[0].transform[4], 1);
  });

  it("finds the font of the text in an area", async () => {
    const pdf = await sample();
    const f = fontInRect(pdf, pdf.getPage(0), { x0: 40, y0: 650, x1: 300, y1: 680 });
    expect(f?.baseFont).toBe("Times-Bold");
    expect(f?.bold).toBe(true);
  });

  it("leaves the page alone when nothing is in the area", async () => {
    const pdf = await sample();
    const result = removeText(pdf, pdf.getPage(0), [{ x0: 0, y0: 0, x1: 10, y1: 10 }]);
    expect(result.removed).toEqual([0]);
  });
});

describe("removeText with an embedded (Type0) font", () => {
  const ttf = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
  it.runIf(existsSync(ttf))("removes letters drawn with two-byte codes", async () => {
    const pdf = await PDFDocument.create();
    pdf.registerFontkit(fontkit);
    const font = await pdf.embedFont(readFileSync(ttf), { subset: true });
    const page = pdf.addPage([600, 800]);
    page.drawText("Alpha Beta Gamma", { x: 50, y: 700, size: 20, font });
    const loaded = await PDFDocument.load(await pdf.save());
    const betaX = 50 + font.widthOfTextAtSize("Alpha ", 20);
    const r = removeText(loaded, loaded.getPage(0), [{ x0: betaX - 1, y0: 690, x1: betaX + font.widthOfTextAtSize("Beta", 20) + 1, y1: 720 }]);
    expect(r.removed).toEqual([4]);
    const after = (await textItems(await loaded.save())).map((i) => i.str).join("|");
    expect(after).toContain("Alpha");
    expect(after).toContain("Gamma");
    expect(after).not.toContain("Beta");
  });
});
