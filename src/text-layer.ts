import type { PDFPageProxy, PageViewport } from "pdfjs-dist";
import { loadPdfjs } from "./pdf";
import "./text-layer.css";

/**
 * Lay pdf.js's invisible, selectable text over a rendered page so text can be
 * selected with the mouse and copied with Ctrl+C. Resolves once all text is
 * in place, with one element per text item of the page (in pdf.js's
 * getTextContent order, used by search to highlight matches).
 */
export async function renderTextLayer(
  page: PDFPageProxy,
  viewport: PageViewport,
  pageDiv: HTMLElement,
  stillCurrent: () => boolean = () => true,
): Promise<HTMLElement[]> {
  // The text layer sizes itself from these custom properties (see text-layer.css).
  pageDiv.style.setProperty("--total-scale-factor", String(viewport.scale));
  pageDiv.style.setProperty("--scale-round-x", "1px");
  pageDiv.style.setProperty("--scale-round-y", "1px");

  const { TextLayer } = await loadPdfjs();
  const container = document.createElement("div");
  container.className = "textLayer";
  const layer = new TextLayer({
    textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
    container,
    viewport,
  });
  await layer.render();
  if (!stillCurrent() || !pageDiv.isConnected) return [];

  // Ending a drag past the last line would otherwise select the whole page:
  // pdf.js's viewer uses this end-of-content block to catch the pointer.
  const end = document.createElement("div");
  end.className = "endOfContent";
  container.append(end);
  container.addEventListener("mousedown", () => container.classList.add("selecting"));
  pageDiv.append(container);
  return layer.textDivs;
}

// Mouse-up anywhere ends a selection drag started in a text layer.
document.addEventListener("mouseup", () => {
  for (const el of document.querySelectorAll(".textLayer.selecting")) el.classList.remove("selecting");
});
