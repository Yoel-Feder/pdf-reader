import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from "pdfjs-dist";
import { loadPdfjs } from "./pdf";
import "./annotation-layer.css";

/**
 * Fillable forms, and the pop-up text of notes already in the PDF, using
 * pdf.js's annotation layer. Typed values live in the document's
 * annotationStorage until the file is saved (pdf.js writes them back with
 * saveDocument, see main.ts).
 *
 * Links are left out: following them needs its own safety rules (only
 * http(s), opened in the browser), which this layer does not apply.
 */

/** What pdf.js asks of a link service, for the annotations we do show. */
const noLinks = {
  externalLinkEnabled: false,
  pagesCount: 0,
  page: 1,
  rotation: 0,
  isInPresentationMode: false,
  eventBus: null,
  addLinkAttributes() {},
  getDestinationHash: () => "#",
  getAnchorUrl: () => "#",
  goToDestination: async () => {},
  goToPage() {},
  executeNamedAction() {},
  executeSetOCGState: async () => {},
  getAttachmentContent: async () => null,
};

/** Draws form fields and note pop-ups over a page that has just been rendered. */
export async function renderFormLayer(
  doc: PDFDocumentProxy,
  page: PDFPageProxy,
  viewport: PageViewport,
  div: HTMLElement,
  annotationCanvasMap: Map<string, HTMLCanvasElement>,
  stillCurrent: () => boolean = () => true,
) {
  const annotations = (await page.getAnnotations({ intent: "display" })).filter(
    (a: { subtype: string }) => a.subtype !== "Link",
  );
  if (!annotations.length || !div.isConnected || !stillCurrent()) return;
  const { AnnotationLayer } = await loadPdfjs();
  if (!stillCurrent() || !div.isConnected) return;
  const layerDiv = document.createElement("div");
  layerDiv.className = "annotationLayer";
  div.append(layerDiv);
  const layer = new AnnotationLayer({
    div: layerDiv,
    page,
    viewport,
    accessibilityManager: null,
    annotationCanvasMap,
    annotationEditorUIManager: null,
    structTreeLayer: null,
    commentManager: null,
    linkService: noLinks,
    annotationStorage: doc.annotationStorage,
  });
  try {
    await layer.render({
      div: layerDiv,
      page,
      viewport: viewport.clone({ dontFlip: true }),
      annotations,
      linkService: noLinks as never,
      annotationStorage: doc.annotationStorage,
      renderForms: true,
      imageResourcesPath: "",
      enableScripting: false,
      hasJSActions: false,
      fieldObjects: null,
      annotationCanvasMap,
    });
  } finally {
    if (!stillCurrent()) layerDiv.remove();
  }
}

/** True if form fields were filled in or changed since the document was opened. */
export function formsChanged(doc: PDFDocumentProxy) {
  return doc.annotationStorage.size > 0;
}
