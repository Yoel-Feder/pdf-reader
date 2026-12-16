/**
 * Turns wheel movement into whole steps: zoom steps for Ctrl + wheel, and page
 * turns for the plain wheel in Fit page.
 *
 * A mouse wheel notch on Windows is about 100 pixels of deltaY. A touchpad pinch also
 * arrives as Ctrl + wheel, but in many small deltas, so movement is added up and a
 * step is taken each time it passes STEP_PX.
 */
export const STEP_PX = 100;

const LINE_PX = 40;
const PAGE_PX = 800;

export class WheelSteps {
  private acc = 0;
  private lastTime = 0;

  /**
   * Add one wheel event. Returns the steps to take now: positive for the wheel
   * pushed away (zoom in, previous page), negative toward you, 0 for none yet.
   */
  add(deltaY: number, deltaMode: number, time: number): number {
    // Leftover movement from an earlier gesture should not count toward this one.
    if (time - this.lastTime > 400) this.acc = 0;
    this.lastTime = time;
    const px = deltaMode === 1 ? deltaY * LINE_PX : deltaMode === 2 ? deltaY * PAGE_PX : deltaY;
    // Wheel away from you is a negative deltaY.
    this.acc -= px;
    const steps = Math.trunc(this.acc / STEP_PX);
    this.acc -= steps * STEP_PX;
    return steps;
  }
}
