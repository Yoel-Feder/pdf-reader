import { describe, expect, it } from "vitest";
import { autoTurn, defaultPaper, FIT_MARGIN, isLandscape, placePage, sheetSize } from "./print-layout";

describe("print layout", () => {
  it("fits a tall poster whole on Letter, centred, inside the margins", () => {
    // 18 x 24 in poster on 8.5 x 11 in paper.
    const p = placePage(18 * 72, 24 * 72, 8.5, 11, "fit");
    expect(p.h).toBeCloseTo(11 - 2 * FIT_MARGIN);
    expect(p.w).toBeCloseTo((p.h * 18) / 24);
    expect(p.x).toBeCloseTo((8.5 - p.w) / 2);
    expect(p.y).toBeCloseTo(FIT_MARGIN);
  });

  it("grows a small page to fill the paper when fitting", () => {
    const p = placePage(4 * 72, 6 * 72, 8.5, 11, "fit");
    // 4 x 6 in grows 1.75 times, until its height meets the margins.
    expect(p.h).toBeCloseTo(10.5);
    expect(p.w).toBeCloseTo(7);
  });

  it("keeps actual size, centred", () => {
    const p = placePage(612, 792, 8.5, 11, "actual");
    expect(p).toEqual({ x: 0, y: 0, w: 8.5, h: 11 });
    const big = placePage(11 * 72, 17 * 72, 8.5, 11, "actual");
    expect(big.x).toBeCloseTo(-1.25);
    expect(big.y).toBeCloseTo(-3);
  });

  it("turns the paper for wide pages on Auto", () => {
    expect(isLandscape("auto", 842, 595)).toBe(true);
    expect(isLandscape("auto", 595, 842)).toBe(false);
    expect(isLandscape("portrait", 842, 595)).toBe(false);
    expect(isLandscape("landscape", 595, 842)).toBe(true);
    expect(sheetSize("letter", true)).toEqual([11, 8.5]);
  });

  it("picks Letter or A4 from the language", () => {
    expect(defaultPaper("en-US")).toBe("letter");
    expect(defaultPaper("he-IL")).toBe("a4");
    expect(defaultPaper("en-GB")).toBe("a4");
    expect(defaultPaper("en")).toBe("letter");
    expect(defaultPaper("fr")).toBe("a4");
  });
});

describe("auto turn", () => {
  it("turns only pages that do not match the sheet, and only on Auto", () => {
    expect(autoTurn("auto", false, 792, 612)).toBe(90);
    expect(autoTurn("auto", false, 612, 792)).toBe(0);
    expect(autoTurn("auto", true, 612, 792)).toBe(90);
    expect(autoTurn("portrait", false, 792, 612)).toBe(0);
    expect(autoTurn("auto", false, 600, 600)).toBe(0);
  });
});
