import { describe, expect, it } from "vitest";
import { baseName, dirName, formatOpened, matchesFilter } from "./recent-format";

const now = new Date(2026, 11, 16, 17, 30).getTime();
const at = (y: number, m: number, d: number, h = 9, min = 5) => new Date(y, m, d, h, min).getTime();

describe("formatOpened", () => {
  it("is empty when unknown", () => {
    expect(formatOpened(undefined, now)).toBe("");
    expect(formatOpened(NaN, now)).toBe("");
  });
  it("says today and yesterday with the time", () => {
    expect(formatOpened(at(2026, 11, 16, 14, 14), now, "en-US")).toBe("Today, 2:14 PM");
    expect(formatOpened(at(2026, 11, 15, 23, 59), now, "en-US")).toBe("Yesterday, 11:59 PM");
  });
  it("uses the weekday within a week", () => {
    expect(formatOpened(at(2026, 11, 14), now, "en-US")).toBe("Monday");
  });
  it("uses a date after that, with the year only when it differs", () => {
    expect(formatOpened(at(2026, 10, 3), now, "en-US")).toBe("Nov 3");
    expect(formatOpened(at(2025, 10, 3), now, "en-US")).toBe("Nov 3, 2025");
  });
  it("treats a clock skewed into the future as today", () => {
    expect(formatOpened(now + 60_000, now, "en-US")).toMatch(/^Today/);
  });
});

describe("paths", () => {
  it("splits Windows paths", () => {
    expect(baseName("C:\\Users\\me\\Downloads\\a b.pdf")).toBe("a b.pdf");
    expect(dirName("C:\\Users\\me\\Downloads\\a b.pdf")).toBe("C:\\Users\\me\\Downloads");
  });
  it("filters on name or folder, ignoring case", () => {
    expect(matchesFilter("C:\\Docs\\TAVLIN ad.pdf", "tavlin")).toBe(true);
    expect(matchesFilter("C:\\Docs\\TAVLIN ad.pdf", "docs")).toBe(true);
    expect(matchesFilter("C:\\Docs\\TAVLIN ad.pdf", "grocery")).toBe(false);
    expect(matchesFilter("C:\\Docs\\x.pdf", "  ")).toBe(true);
  });
});
