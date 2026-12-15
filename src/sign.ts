/**
 * The "Add signature" dialog: draw a signature with the mouse or a pen, or
 * type a name in a handwriting font. Gives back a PNG (transparent, cropped
 * to the ink) for the edit tools to place on the page.
 *
 * The last signature is kept for this session only, so it is never written
 * to disk unless it is placed in a PDF that is then saved.
 */

export interface InkImage {
  src: string; // PNG data URL
  width: number; // px
  height: number;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const dialog = $<HTMLDialogElement>("sign-dialog");
const pad = $<HTMLCanvasElement>("sign-pad");
const typed = $<HTMLInputElement>("sign-typed");
const tabDraw = $<HTMLButtonElement>("sign-tab-draw");
const tabType = $<HTMLButtonElement>("sign-tab-type");
const lastBtn = $<HTMLButtonElement>("sign-last");
const useBtn = $<HTMLButtonElement>("sign-use");
const colorSel = $<HTMLSelectElement>("sign-color");

const SCRIPT_FONT = `"Segoe Script", "Lucida Handwriting", "Brush Script MT", cursive`;
let mode: "draw" | "type" = "draw";
let drawn = false;
let last: InkImage | null = null;
let resolve: ((v: InkImage | null) => void) | null = null;

export function initSign() {
  const ctx = pad.getContext("2d")!;
  let drawing = false;
  const point = (e: PointerEvent) => {
    const r = pad.getBoundingClientRect();
    return [(e.clientX - r.left) * (pad.width / r.width), (e.clientY - r.top) * (pad.height / r.height)] as const;
  };
  pad.addEventListener("pointerdown", (e) => {
    drawing = true;
    pad.setPointerCapture(e.pointerId);
    ctx.strokeStyle = colorSel.value;
    ctx.lineWidth = 4;
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(...point(e));
    ctx.lineTo(...point(e));
    ctx.stroke();
  });
  pad.addEventListener("pointermove", (e) => {
    if (!drawing) return;
    for (const c of e.getCoalescedEvents?.() ?? [e]) ctx.lineTo(...point(c));
    ctx.stroke();
    drawn = true;
    updateUse();
  });
  const stop = () => (drawing = false);
  pad.addEventListener("pointerup", stop);
  pad.addEventListener("pointercancel", stop);

  tabDraw.addEventListener("click", () => setMode("draw"));
  tabType.addEventListener("click", () => setMode("type"));
  typed.addEventListener("input", () => {
    typed.style.color = colorSel.value;
    updateUse();
  });
  colorSel.addEventListener("change", () => (typed.style.color = colorSel.value));
  $("sign-clear").addEventListener("click", clear);
  $("sign-cancel").addEventListener("click", () => finish(null));
  lastBtn.addEventListener("click", () => finish(last));
  useBtn.addEventListener("click", () => finish(mode === "draw" ? cropInk(pad) : renderTyped(typed.value, colorSel.value)));
  dialog.addEventListener("cancel", () => finish(null));
  typed.style.fontFamily = SCRIPT_FONT;
}

/** Ask for a signature. Resolves with the image, or null if cancelled. */
export function askSignature(): Promise<InkImage | null> {
  clear();
  typed.value = "";
  lastBtn.hidden = !last;
  setMode(mode);
  dialog.showModal();
  return new Promise((r) => (resolve = r));
}

function finish(result: InkImage | null) {
  if (!resolve) return;
  if (result) last = result;
  const r = resolve;
  resolve = null;
  dialog.close();
  r(result);
}

function setMode(m: "draw" | "type") {
  mode = m;
  tabDraw.setAttribute("aria-selected", String(m === "draw"));
  tabType.setAttribute("aria-selected", String(m === "type"));
  pad.hidden = m !== "draw";
  typed.hidden = m !== "type";
  $("sign-clear").hidden = m !== "draw";
  if (m === "type") typed.focus();
  updateUse();
}

function clear() {
  pad.getContext("2d")!.clearRect(0, 0, pad.width, pad.height);
  drawn = false;
  updateUse();
}

function updateUse() {
  useBtn.disabled = mode === "draw" ? !drawn : !typed.value.trim();
}

/** The drawn ink, cropped to its bounds with a small margin. */
function cropInk(canvas: HTMLCanvasElement): InkImage | null {
  const ctx = canvas.getContext("2d")!;
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const m = 6;
  x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m);
  x1 = Math.min(width - 1, x1 + m); y1 = Math.min(height - 1, y1 + m);
  const out = document.createElement("canvas");
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext("2d")!.drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return { src: out.toDataURL("image/png"), width: out.width, height: out.height };
}

function renderTyped(text: string, color: string): InkImage | null {
  return renderText(text.trim(), { font: SCRIPT_FONT, size: 96, color });
}

/**
 * Draw text onto a transparent PNG. Used for typed signatures and for text
 * added to the page (any language, since the system fonts draw it).
 */
export function renderText(text: string, opts: { font: string; size: number; color: string }): InkImage | null {
  const lines = text.split("\n");
  if (!text.trim()) return null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  const font = `${opts.size}px ${opts.font}`;
  ctx.font = font;
  const lineHeight = Math.ceil(opts.size * 1.25);
  const widths = lines.map((l) => ctx.measureText(l).width);
  const pad = Math.ceil(opts.size * 0.15);
  canvas.width = Math.ceil(Math.max(...widths, 1)) + pad * 2;
  canvas.height = lineHeight * lines.length + pad;
  ctx.font = font; // reset by the resize
  ctx.fillStyle = opts.color;
  ctx.textBaseline = "top";
  ctx.direction = "inherit";
  lines.forEach((l, i) => {
    const rtl = /[֐-ࣿ]/.test(l);
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.textAlign = rtl ? "right" : "left";
    ctx.fillText(l, rtl ? canvas.width - pad : pad, pad / 2 + i * lineHeight + opts.size * 0.1);
  });
  return { src: canvas.toDataURL("image/png"), width: canvas.width, height: canvas.height };
}
