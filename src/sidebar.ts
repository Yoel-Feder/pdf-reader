import type { PDFDocumentProxy } from "pdfjs-dist";

/**
 * Left sidebar with two views: page thumbnails, and the document's bookmarks
 * (its outline / table of contents). Toggle with the toolbar button or F4.
 */

interface SidebarHost {
  viewer: HTMLElement;
  goTo(page: number): void;
  currentPage(): number;
  getScale(): number;
  /** Move a page to a new position (1-based). */
  movePage(from: number, to: number): void;
  /** Pages can be dragged to a new place only while editing. */
  canMovePages(): boolean;
}

type OutlineNode = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>[number];

const THUMB_WIDTH = 140; // CSS px
const STORE_OPEN = "sidebar.open";
const STORE_VIEW = "sidebar.view";

const sidebar = document.getElementById("sidebar") as HTMLElement;
const toggleBtn = document.getElementById("sidebar-btn") as HTMLButtonElement;
const thumbsEl = document.getElementById("thumbs") as HTMLDivElement;
const outlineEl = document.getElementById("outline") as HTMLDivElement;
const tabThumbs = document.getElementById("tab-thumbs") as HTMLButtonElement;
const tabOutline = document.getElementById("tab-outline") as HTMLButtonElement;

let host: SidebarHost;
let doc: PDFDocumentProxy | null = null;
let thumbObserver: IntersectionObserver | null = null;
let activeThumb: HTMLElement | null = null;
/** Increases on every document change so late async work can tell it is stale. */
let generation = 0;

export function initSidebar(h: SidebarHost) {
  host = h;
  toggleBtn.addEventListener("click", () => setOpen(sidebar.hidden === true));
  tabThumbs.addEventListener("click", () => showView("thumbs"));
  tabOutline.addEventListener("click", () => showView("outline"));
  window.addEventListener("keydown", (e) => {
    if (e.key === "F4") {
      e.preventDefault();
      setOpen(sidebar.hidden === true);
    }
  });
  let raf = 0;
  host.viewer.addEventListener("scroll", () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(markCurrentPage);
  });
  showView(localStorage.getItem(STORE_VIEW) === "outline" ? "outline" : "thumbs");
  setOpen(localStorage.getItem(STORE_OPEN) !== "false", false);
}

function setOpen(open: boolean, remember = true) {
  sidebar.hidden = !open;
  toggleBtn.setAttribute("aria-pressed", String(open));
  if (remember) localStorage.setItem(STORE_OPEN, String(open));
  if (open) markCurrentPage();
}

function showView(view: "thumbs" | "outline") {
  thumbsEl.hidden = view !== "thumbs";
  outlineEl.hidden = view !== "outline";
  tabThumbs.setAttribute("aria-selected", String(view === "thumbs"));
  tabOutline.setAttribute("aria-selected", String(view === "outline"));
  localStorage.setItem(STORE_VIEW, view);
  if (view === "thumbs") markCurrentPage();
}

/** Call whenever a different document becomes the visible one (or null when none). */
export async function setSidebarDocument(next: PDFDocumentProxy | null) {
  if (next === doc) return;
  doc = next;
  const gen = ++generation;
  thumbObserver?.disconnect();
  thumbsEl.replaceChildren();
  outlineEl.replaceChildren();
  activeThumb = null;
  toggleBtn.disabled = !next;
  sidebar.classList.toggle("no-doc", !next);
  if (!next) return;
  // Let the first page of the document draw before thumbnails compete with it.
  await new Promise((r) => requestIdleCallback(r, { timeout: 600 }));
  if (gen !== generation) return;
  await buildThumbs(next, gen);
  await buildOutline(next, gen);
}

// --- thumbnails ---------------------------------------------------------

async function buildThumbs(d: PDFDocumentProxy, gen: number) {
  const first = (await d.getPage(1)).getViewport({ scale: 1 });
  if (gen !== generation) return;
  const height = Math.round((THUMB_WIDTH * first.height) / first.width);
  thumbObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const item = e.target as HTMLElement;
        if (e.isIntersecting) void renderThumb(d, gen, item);
        else releaseThumb(item);
      }
    },
    { root: thumbsEl, rootMargin: "300px 0px" },
  );
  const frag = document.createDocumentFragment();
  for (let n = 1; n <= d.numPages; n++) {
    const item = document.createElement("button");
    item.className = "thumb";
    item.dataset.page = String(n);
    item.title = `Page ${n}`;
    const box = document.createElement("div");
    box.className = "thumb-img";
    box.style.width = `${THUMB_WIDTH}px`;
    box.style.height = `${height}px`;
    const label = document.createElement("span");
    label.textContent = String(n);
    item.append(box, label);
    item.addEventListener("click", () => {
      if (!dragged) host.goTo(n);
    });
    item.addEventListener("pointerdown", (e) => startDrag(e, n, item));
    frag.append(item);
    thumbObserver.observe(item);
  }
  thumbsEl.append(frag);
  markCurrentPage();
}

let thumbSeq = 0;

/** Drop a thumbnail bitmap once it scrolls out of the sidebar. */
function releaseThumb(item: HTMLElement) {
  item.dataset.paint = "";
  const canvas = item.querySelector("canvas");
  if (!canvas) return;
  canvas.width = canvas.height = 0;
  canvas.remove();
}

async function renderThumb(d: PDFDocumentProxy, gen: number, item: HTMLElement) {
  const token = String(++thumbSeq);
  item.dataset.paint = token;
  const page = await d.getPage(Number(item.dataset.page));
  if (gen !== generation || item.dataset.paint !== token) return;
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: THUMB_WIDTH / base.width });
  const dpr = window.devicePixelRatio || 1;
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  const box = item.querySelector<HTMLElement>(".thumb-img")!;
  box.style.height = `${viewport.height}px`;
  try {
    await page.render({
      canvas,
      canvasContext: canvas.getContext("2d")!,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    }).promise;
  } catch {
    canvas.width = canvas.height = 0;
    return; // document closed while rendering
  }
  if (gen !== generation || item.dataset.paint !== token) {
    canvas.width = canvas.height = 0;
    return;
  }
  box.replaceChildren(canvas);
}

// --- moving pages by dragging their thumbnails (while editing) --------------
// Pointer events rather than HTML drag and drop, which the window's file
// drop handling takes over on Windows.

let dragged = false;

function startDrag(e: PointerEvent, from: number, item: HTMLElement) {
  dragged = false;
  if (e.button !== 0 || !host.canMovePages()) return;
  const y0 = e.clientY;
  let target: { el: HTMLElement; after: boolean } | null = null;
  const clearMark = () => target?.el.classList.remove("drop-before", "drop-after");
  const move = (ev: PointerEvent) => {
    if (!dragged && Math.abs(ev.clientY - y0) < 6) return;
    if (!dragged) {
      dragged = true;
      item.classList.add("dragging");
      item.setPointerCapture(ev.pointerId);
    }
    const over = [...thumbsEl.querySelectorAll<HTMLElement>(".thumb")].find((t) => {
      const r = t.getBoundingClientRect();
      return ev.clientY >= r.top - 6 && ev.clientY <= r.bottom + 6;
    });
    clearMark();
    target = null;
    if (over) {
      const r = over.getBoundingClientRect();
      target = { el: over, after: ev.clientY > r.top + r.height / 2 };
      over.classList.add(target.after ? "drop-after" : "drop-before");
    }
    // Scroll the list when dragging near its edges.
    const box = thumbsEl.getBoundingClientRect();
    if (ev.clientY < box.top + 30) thumbsEl.scrollTop -= 12;
    else if (ev.clientY > box.bottom - 30) thumbsEl.scrollTop += 12;
  };
  const up = () => {
    item.removeEventListener("pointermove", move);
    item.removeEventListener("pointerup", up);
    item.removeEventListener("pointercancel", up);
    item.classList.remove("dragging");
    clearMark();
    if (dragged && target) {
      const t = Number(target.el.dataset.page);
      const slot = target.after ? t : t - 1; // pages before the drop point
      const to = (slot > from - 1 ? slot - 1 : slot) + 1;
      if (to !== from) host.movePage(from, to);
    }
    // The click that follows the drag must not jump to the page.
    setTimeout(() => (dragged = false), 0);
  };
  item.addEventListener("pointermove", move);
  item.addEventListener("pointerup", up);
  item.addEventListener("pointercancel", up);
}

function markCurrentPage() {
  if (!doc || sidebar.hidden) return;
  const n = host.currentPage();
  const item = thumbsEl.querySelector<HTMLElement>(`.thumb[data-page="${n}"]`);
  if (item === activeThumb) return;
  activeThumb?.classList.remove("current");
  activeThumb = item;
  if (!item) return;
  item.classList.add("current");
  if (!thumbsEl.hidden) {
    const r = item.getBoundingClientRect();
    const c = thumbsEl.getBoundingClientRect();
    if (r.top < c.top || r.bottom > c.bottom) item.scrollIntoView({ block: "nearest" });
  }
}

// --- bookmarks (outline) --------------------------------------------------

async function buildOutline(d: PDFDocumentProxy, gen: number) {
  let outline: OutlineNode[] | null = null;
  try {
    outline = await d.getOutline();
  } catch {
    outline = null;
  }
  if (gen !== generation) return;
  if (!outline?.length) {
    const p = document.createElement("p");
    p.className = "sidebar-empty";
    p.textContent = "This PDF has no bookmarks.";
    outlineEl.replaceChildren(p);
    return;
  }
  outlineEl.replaceChildren(buildOutlineList(d, gen, outline, 0));
}

function buildOutlineList(d: PDFDocumentProxy, gen: number, nodes: OutlineNode[], depth: number): HTMLUListElement {
  const ul = document.createElement("ul");
  ul.setAttribute("role", depth === 0 ? "tree" : "group");
  for (const node of nodes) {
    const li = document.createElement("li");
    li.setAttribute("role", "treeitem");
    const row = document.createElement("div");
    row.className = "outline-row";
    const twisty = document.createElement("button");
    twisty.className = "twisty";
    twisty.tabIndex = -1;
    const link = document.createElement("button");
    link.className = "outline-link";
    link.textContent = node.title || "(untitled)";
    link.title = node.title;
    if (node.bold) link.style.fontWeight = "600";
    if (node.italic) link.style.fontStyle = "italic";
    if (node.dest) {
      link.addEventListener("click", () => void goToDest(d, gen, node.dest!));
    } else {
      // Web links in bookmarks are not followed: this reader only opens PDFs.
      link.disabled = true;
      if (node.url) link.title = `${node.title} (web link: ${node.url})`;
    }
    row.append(twisty, link);
    li.append(row);
    if (node.items?.length) {
      // A negative count means the PDF wants this entry collapsed at first.
      const expanded = depth === 0 ? (node.count ?? 1) >= 0 : (node.count ?? -1) > 0;
      const sub = buildOutlineList(d, gen, node.items, depth + 1);
      sub.hidden = !expanded;
      li.setAttribute("aria-expanded", String(expanded));
      twisty.textContent = expanded ? "▾" : "▸";
      twisty.addEventListener("click", () => {
        sub.hidden = !sub.hidden;
        twisty.textContent = sub.hidden ? "▸" : "▾";
        li.setAttribute("aria-expanded", String(!sub.hidden));
      });
      li.append(sub);
    } else {
      twisty.disabled = true;
    }
    ul.append(li);
  }
  return ul;
}

/** Scroll to an outline destination: its page, and the spot on the page if it names one. */
async function goToDest(d: PDFDocumentProxy, gen: number, dest: string | unknown[]) {
  try {
    const explicit = typeof dest === "string" ? await d.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || gen !== generation) return;
    const target = explicit[0];
    const index =
      typeof target === "number"
        ? target
        : target && typeof target === "object"
          ? await d.getPageIndex(target as Parameters<PDFDocumentProxy["getPageIndex"]>[0])
          : -1;
    if (index < 0 || index >= d.numPages || gen !== generation) return;
    const pageNum = index + 1;
    host.goTo(pageNum);

    // [page, {name: "XYZ"}, left, top, zoom] and [page, {name: "FitH"/"FitBH"}, top] name a spot.
    const kind = (explicit[1] as { name?: string } | undefined)?.name;
    const top = kind === "XYZ" ? explicit[3] : kind === "FitH" || kind === "FitBH" ? explicit[2] : null;
    if (typeof top !== "number") return;
    const page = await d.getPage(pageNum);
    if (gen !== generation) return;
    const viewport = page.getViewport({ scale: host.getScale() });
    const [, y] = viewport.convertToViewportPoint(0, top);
    host.viewer.scrollTop += Math.max(0, y - 8);
  } catch (err) {
    console.warn("Could not follow bookmark:", err);
  }
}
