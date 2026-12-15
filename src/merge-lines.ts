/** A rectangle in page pixels, used when joining a text selection into lines. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Join the pieces of each line (one per text span) into one box per line. */
export function mergeLines(boxes: Box[]): Box[] {
  const sorted = [...boxes].sort((a, b) => a.top - b.top || a.left - b.left);
  const out: Box[] = [];
  for (const b of sorted) {
    const h = b.bottom - b.top;
    const line = out.find((o) => {
      const overlap = Math.min(o.bottom, b.bottom) - Math.max(o.top, b.top);
      const gap = Math.max(o.left, b.left) - Math.min(o.right, b.right);
      return overlap > 0.5 * Math.min(h, o.bottom - o.top) && gap < 1.5 * h;
    });
    if (line) {
      line.left = Math.min(line.left, b.left);
      line.right = Math.max(line.right, b.right);
      line.top = Math.min(line.top, b.top);
      line.bottom = Math.max(line.bottom, b.bottom);
    } else out.push({ ...b });
  }
  return out;
}
