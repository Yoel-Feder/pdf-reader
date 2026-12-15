/** One rendered page stays under this many pixels (about 160 MB of raw RGBA). */
export const MAX_PAGE_PIXELS = 40_000_000;

/**
 * Shrink `scale` so a page of `width` by `height` (CSS pixels at scale 1, times
 * `scale`) stays within `maxPixels`. A normal page is left unchanged.
 */
export function scaleWithinPixels(width: number, height: number, scale: number, maxPixels = MAX_PAGE_PIXELS): number {
  if (!(width > 0) || !(height > 0) || !(scale > 0)) return scale;
  if (width * height * scale * scale <= maxPixels) return scale;
  return Math.sqrt(maxPixels / (width * height));
}
