import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PDFDocument } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { bundledFamily, fontFile, matchFont, ownFamily, type InstalledFont } from "./text-edit";
import { Fonts } from "./text-edit-pdf";

const dir = join(__dirname, "..", "public", "fonts");
const pack = JSON.parse(readFileSync(join(dir, "bundled", "index.json"), "utf8")) as InstalledFont[];

describe("bundled font pack", () => {
  it("has about a hundred English families, each file present with its licence", () => {
    const families = new Set(pack.map((f) => f.family));
    expect(families.size).toBeGreaterThanOrEqual(90);
    for (const f of pack) {
      expect(f.file).toMatch(/^bundled\/[a-z0-9-]+\/[a-z0-9-]+-latin-[47]00-(normal|italic)\.woff$/);
      expect(existsSync(join(dir, f.file))).toBe(true);
      expect(existsSync(join(dir, f.file.replace(/[^/]+$/, "LICENSE")))).toBe(true);
      expect(f.hebrew).toBe(false);
    }
  });

  it("matches a PDF's Roboto and Open Sans to the bundled copies", () => {
    const bold = matchFont({ baseFont: "ABCDEF+Roboto-Bold", serif: false, fixedPitch: false, bold: true, italic: false }, undefined, false, [], pack);
    expect(bold).toEqual({ family: "Roboto", bold: true, italic: false });
    expect(fontFile(bold, pack)).toBe("bundled/roboto/roboto-latin-700-normal.woff");
    expect(matchFont({ baseFont: "OpenSans-Regular", serif: false, fixedPitch: false, bold: false, italic: false }, undefined, false, [], pack).family).toBe("Open Sans");
    expect(bundledFamily("Roboto,BoldItalic", pack)).toBe("Roboto");
    // As Folio (pdf-lib) names fonts in files it saved.
    expect(bundledFamily("PlayfairDisplay-Bold-9750", pack)).toBe("Playfair Display");
  });

  it("never stands in for a different font with a longer name, or for Hebrew", () => {
    expect(bundledFamily("Antonio-Bold", pack)).toBeNull();
    expect(bundledFamily("RobotoCondensed-Regular", pack)).toBeNull();
    expect(bundledFamily("LobsterTwo", pack)).toBeNull();
    expect(bundledFamily("Interstate-Light", pack)).toBeNull();
    // Hebrew text: the pack has English letters only.
    const hebrewRubik = matchFont({ baseFont: "Rubik-Regular", serif: false, fixedPitch: false, bold: false, italic: false }, undefined, true, [], pack);
    expect(hebrewRubik.family).toBe("Arial");
    expect(ownFamily("Rubik-Regular", false, [], pack)).toBe("Rubik");
    // A font installed on the PC wins over the pack.
    const pc: InstalledFont[] = [{ family: "Roboto", postscript: "Roboto-Regular", bold: false, italic: false, hebrew: false, file: "Roboto-Regular.ttf" }];
    expect(fontFile({ family: "Roboto", bold: false, italic: false }, [...pc, ...pack])).toBe("Roboto-Regular.ttf");
  });

  it("writes real text with a bundled font", async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([600, 800]);
    const fonts = new Fonts(pdf, async (file) => new Uint8Array(readFileSync(join(dir, file))));
    const choice = { family: "Lora", bold: false, italic: true };
    expect(fontFile(choice, pack)).toBe("bundled/lora/lora-latin-400-italic.woff");
    // Fonts looks the file up in the module's list: give it the pack.
    const { setBundledFonts } = await import("./text-edit");
    setBundledFonts(pack);
    const font = await fonts.forText(choice, "Invoice 2026");
    page.drawText("Invoice 2026", { x: 50, y: 700, size: 14, font });
    const doc = await getDocument({ data: await pdf.save(), useWorkerFetch: false }).promise;
    const items = (await (await doc.getPage(1)).getTextContent()).items as TextItem[];
    expect(items.map((i) => i.str).join("")).toContain("Invoice 2026");
    expect(font.name).toMatch(/Lora/);
    setBundledFonts([]);
  });

  it("every bundled font can be embedded and subset", async () => {
    const text = "The quick brown fox jumps over the lazy dog 0123456789 (fi) & @ %";
    for (const f of pack) {
      const pdf = await PDFDocument.create();
      pdf.registerFontkit((await import("@cantoo/fontkit")).default);
      const font = await pdf.embedFont(readFileSync(join(dir, f.file)), { subset: true });
      const set = new Set(font.getCharacterSet());
      pdf.addPage().drawText([...text].filter((c) => set.has(c.codePointAt(0)!)).join(""), { x: 10, y: 700, size: 12, font });
      await expect(pdf.save()).resolves.toBeInstanceOf(Uint8Array);
    }
  }, 60_000);
});
