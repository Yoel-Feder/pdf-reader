import { describe as group, expect, it } from "vitest";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { compareWords, describe, diff, wordsOfPage, type Op } from "./compare-diff";

const apply = (a: string[], b: string[], ops: Op[]) => {
  const outA: string[] = [], outB: string[] = [];
  for (const o of ops) {
    if (o.op === "=") { expect(a[o.a]).toBe(b[o.b]); outA.push(a[o.a]); outB.push(b[o.b]); }
    else if (o.op === "-") outA.push(a[o.a]);
    else outB.push(b[o.b]);
  }
  expect(outA).toEqual(a);
  expect(outB).toEqual(b);
};

const lcs = (a: string[], b: string[]) => {
  const t = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  return t[0][0];
};

group("diff", () => {
  it("finds the shortest edit script", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 300; n++) {
      const a = Array.from({ length: Math.floor(rnd() * 12) }, () => "abc"[Math.floor(rnd() * 3)]);
      const b = Array.from({ length: Math.floor(rnd() * 12) }, () => "abc"[Math.floor(rnd() * 3)]);
      const ops = diff(a, b)!;
      apply(a, b, ops);
      expect(ops.filter((o) => o.op === "=").length).toBe(lcs(a, b));
    }
  });
  it("gives up past the limit", () => {
    expect(diff(["a", "b", "c"], ["x", "y", "z"], undefined, 2)).toBeNull();
  });
});

const item = (str: string, x: number, y: number, eol = true): TextItem =>
  ({ str, dir: "ltr", width: str.length * 5, height: 10, transform: [10, 0, 0, 10, x, y], fontName: "f", hasEOL: eol }) as TextItem;

group("compareWords", () => {
  it("reports changed, added and removed words with their pages", () => {
    const a = wordsOfPage([item("Total revenue: $1,250,000 this quarter.", 50, 700), item("Prepared by the finance team.", 50, 680), item("Old closing line.", 50, 660)], 1, 0);
    const b = wordsOfPage([item("Total income: $1,250,000 this quarter.", 50, 700), item("Prepared by the finance team in Haifa.", 50, 680)], 1, 0);
    const { changes } = compareWords(a.words, b.words);
    expect(changes.map(describe)).toEqual([
      "“revenue:” changed to “income:”",
      "“team. Old closing line.” changed to “team in Haifa.”",
    ]);
    expect(changes[0].old[0].box[0]).toBeCloseTo(50 + 6 * 5);
    expect(changes.some((c) => c.new.some((w) => w.text === "Haifa."))).toBe(true);
  });
  it("finds nothing in identical text", () => {
    const a = wordsOfPage([item("Same words here", 50, 700)], 1, 0);
    expect(compareWords(a.words, a.words).changes).toEqual([]);
  });
});
