import { describe, expect, it } from "vitest";
import { WheelSteps } from "./wheel-steps";

describe("WheelSteps", () => {
  it("takes one step per mouse wheel notch", () => {
    const w = new WheelSteps();
    expect(w.add(-100, 0, 1000)).toBe(1);
    expect(w.add(100, 0, 1100)).toBe(-1);
    expect(w.add(-300, 0, 1200)).toBe(3);
  });

  it("adds up small touchpad deltas", () => {
    const w = new WheelSteps();
    const steps = [-30, -30, -30, -30].map((d, i) => w.add(d, 0, 1000 + i * 16));
    expect(steps).toEqual([0, 0, 0, 1]);
  });

  it("handles line and page delta modes", () => {
    const w = new WheelSteps();
    expect(w.add(-3, 1, 1000)).toBe(1);
    expect(new WheelSteps().add(1, 2, 1000)).toBe(-8);
  });

  it("forgets leftover movement after a pause", () => {
    const w = new WheelSteps();
    expect(w.add(-90, 0, 1000)).toBe(0);
    expect(w.add(-20, 0, 2000)).toBe(0);
  });
});
