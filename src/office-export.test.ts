import { describe, expect, it } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { buildPptx, buildXlsx, gridOf, parseNumber, rowsOf, xml } from "./office-export";

const item = (str: string, x: number, y: number, size = 10): TextItem =>
  ({ str, dir: "ltr", width: str.length * size * 0.5, height: size, transform: [size, 0, 0, size, x, y], fontName: "f1", hasEOL: false }) as TextItem;

describe("tables to cells", () => {
  const items = [
    item("Quarterly sales report", 50, 750, 16),
    item("Region", 50, 700), item("Q1", 200, 700), item("Q2", 300, 700),
    item("North", 50, 685), item("1,200", 195, 685), item("(350)", 295, 685),
    item("South", 50, 670), item("980", 205, 670), item("12%", 300, 670),
    item("Notes: figures", 50, 640), item("are rounded.", 50 + 14 * 5 + 3, 640),
  ];
  it("splits rows and columns", () => {
    const rows = rowsOf(items);
    expect(rows.map((r) => r.cells.map((c) => c.text))).toEqual([
      ["Quarterly sales report"],
      ["Region", "Q1", "Q2"],
      ["North", "1,200", "(350)"],
      ["South", "980", "12%"],
      ["Notes: figures are rounded."],
    ]);
    const { grid } = gridOf(rows);
    expect(grid[1]).toEqual(["Region", "Q1", "Q2"]);
    expect(grid[2]).toEqual(["North", "1,200", "(350)"]);
    expect(grid[0]).toEqual(["Quarterly sales report", "", ""]);
  });

  it("reads numbers", () => {
    expect(parseNumber("1,200")).toEqual({ value: 1200, format: "#,##0" });
    expect(parseNumber("(350)")).toEqual({ value: -350, format: "0" });
    expect(parseNumber("12%")).toEqual({ value: 0.12, format: "0%" });
    expect(parseNumber("$1,000.50")).toEqual({ value: 1000.5, format: '"$"#,##0.00' });
    expect(parseNumber("-3.25")).toEqual({ value: -3.25, format: "0.00" });
    expect(parseNumber("0521")).toBeNull();
    expect(parseNumber("2024-01-05")).toBeNull();
    expect(parseNumber("Q1")).toBeNull();
  });

  it("writes a workbook Excel can read", () => {
    const { grid } = gridOf(rowsOf(items));
    const files = unzipSync(buildXlsx([{ name: "Page 1", grid }, { name: "Page 2", grid: [], note: "No text" }]));
    expect(Object.keys(files)[0]).toBe("[Content_Types].xml");
    const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]);
    expect(sheet).toContain('<c r="B3" s="1"><v>1200</v></c>');
    expect(sheet).toContain("<t xml:space=\"preserve\">Region</t>");
    expect(strFromU8(files["xl/workbook.xml"])).toContain('name="Page 2"');
  });

  it("keeps XML safe", () => {
    expect(xml('a<b & "c"\u0001')).toBe("a&lt;b &amp; &quot;c&quot;");
  });
});

describe("PowerPoint", () => {
  it("writes one slide per page with text boxes", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const bytes = buildPptx([
      { width: 612, height: 792, picture: png, boxes: [{ left: 50, top: 40, width: 200, height: 14, text: "Hello & <world>", size: 12, font: "Arial", bold: true, italic: false, color: "1A2B3C", rtl: false }] },
      { width: 612, height: 792, boxes: [{ left: 50, top: 40, width: 200, height: 14, text: "שלום", size: 12, font: "Arial", bold: false, italic: false, color: "000000", rtl: true }] },
    ]);
    const files = unzipSync(bytes);
    expect(Object.keys(files)[0]).toBe("[Content_Types].xml");
    expect(strFromU8(files["ppt/presentation.xml"])).toContain('<p:sldSz cx="7772400" cy="10058400"/>');
    const s1 = strFromU8(files["ppt/slides/slide1.xml"]);
    expect(s1).toContain("Hello &amp; &lt;world&gt;");
    expect(s1).toContain('b="1"');
    expect(files["ppt/media/page1.png"]).toEqual(png);
    expect(strFromU8(files["ppt/slides/slide2.xml"])).toContain('rtl="1"');
  });
});
