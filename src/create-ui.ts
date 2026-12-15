import { open } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import { IMAGE_EXT, isImage, type PageSize } from "./create-pdf";

/**
 * The Create menu: a new PDF from pictures and PDFs (in an order the user
 * picks), or from a Word document. The new PDF is saved where the user
 * chooses and then opened.
 */

interface Host {
  openPath(path: string): Promise<void>;
  setStatus(text: string): void;
}

interface Item { name: string; bytes: Uint8Array }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const dialog = $<HTMLDialogElement>("create-dialog");
const listEl = $<HTMLOListElement>("create-list");
const sizeSel = $<HTMLSelectElement>("create-size");
const goBtn = $<HTMLButtonElement>("create-go");
const menu = $<HTMLDivElement>("create-menu");
const menuBtn = $<HTMLButtonElement>("create-btn");

let host: Host;
let items: Item[] = [];
let working = false;

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;
const stem = (name: string) => name.replace(/\.[^.]+$/, "");

export function initCreate(h: Host) {
  host = h;
  menuBtn.addEventListener("click", (e) => { e.stopPropagation(); toggleMenu(); });
  document.addEventListener("click", () => toggleMenu(false));
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") toggleMenu(false); });
  $("create-files").addEventListener("click", () => { toggleMenu(false); void startFiles(); });
  $("create-word").addEventListener("click", () => { toggleMenu(false); void fromWord(); });
  $("welcome-create").addEventListener("click", () => void startFiles());
  $("welcome-word").addEventListener("click", () => void fromWord());
  $("create-add").addEventListener("click", () => void addFiles());
  $("create-cancel").addEventListener("click", () => dialog.close());
  goBtn.addEventListener("click", () => void create());
}

function toggleMenu(show = menu.hidden) {
  menu.hidden = !show;
  menuBtn.setAttribute("aria-expanded", String(show));
}

async function pickFiles(): Promise<Item[]> {
  const picked = await open({
    multiple: true,
    title: "Choose pictures or PDFs",
    filters: [{ name: "Pictures and PDFs", extensions: [...IMAGE_EXT, "pdf"] }],
  });
  const paths = Array.isArray(picked) ? picked : typeof picked === "string" ? [picked] : [];
  const out: Item[] = [];
  for (const p of paths) {
    try {
      out.push({ name: fileName(p), bytes: await readFile(p) });
    } catch (err) {
      host.setStatus(`Could not read ${fileName(p)}: ${err}`);
    }
  }
  return out;
}

async function startFiles() {
  if (working) return;
  const picked = await pickFiles();
  if (!picked.length) return;
  items = picked;
  render();
  dialog.showModal();
}

async function addFiles() {
  items.push(...(await pickFiles()));
  render();
}

function render() {
  listEl.replaceChildren(...items.map((it, i) => {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = it.name;
    name.title = it.name;
    const kind = document.createElement("span");
    kind.className = "kind";
    kind.textContent = isImage(it.name) ? "picture" : "PDF";
    const btn = (label: string, title: string, disabled: boolean, run: () => void) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = title;
      b.setAttribute("aria-label", `${title}: ${it.name}`);
      b.disabled = disabled;
      b.addEventListener("click", () => { run(); render(); });
      return b;
    };
    li.append(
      name, kind,
      btn("↑", "Move up", i === 0, () => items.splice(i - 1, 0, ...items.splice(i, 1))),
      btn("↓", "Move down", i === items.length - 1, () => items.splice(i + 1, 0, ...items.splice(i, 1))),
      btn("✕", "Remove", false, () => items.splice(i, 1)),
    );
    return li;
  }));
  goBtn.disabled = !items.length;
  $("create-size").closest("label")!.hidden = !items.some((it) => isImage(it.name));
}

async function create() {
  if (working || !items.length) return;
  working = true;
  goBtn.disabled = true;
  try {
    host.setStatus("Creating the PDF…");
    const { makePdf, browserRecode } = await import("./create-pdf");
    const bytes = await makePdf(items, sizeSel.value as PageSize, browserRecode);
    dialog.close();
    await saveAndOpen(bytes, items.length === 1 ? stem(items[0].name) : "Combined");
  } catch (err) {
    console.error(err);
    host.setStatus(`Could not create the PDF: ${err}`);
  } finally {
    working = false;
    goBtn.disabled = !items.length;
  }
}

/** Ask where to save the new PDF, write it, and open it. */
async function saveAndOpen(bytes: Uint8Array, suggestedName: string) {
  const path = await invoke<string | null>("pick_save_pdf", { suggestedName });
  if (!path) {
    host.setStatus("Not saved.");
    return;
  }
  const written = await invoke<string>("write_pdf", bytes);
  await host.openPath(written);
  host.setStatus(`Created ${written}`);
}

async function fromWord() {
  if (working) return;
  const picked = await open({
    multiple: false,
    title: "Choose a Word document",
    filters: [{ name: "Word documents", extensions: ["docx", "doc", "odt"] }],
  });
  if (typeof picked !== "string") return;
  const name = fileName(picked);
  working = true;
  try {
    let bytes: Uint8Array;
    try {
      host.setStatus(`Converting ${name} with Microsoft Word…`);
      bytes = new Uint8Array(await invoke<ArrayBuffer>("word_to_pdf", { path: picked }));
    } catch (err) {
      const internet = String(err).includes("FROM_INTERNET");
      if (!internet && !String(err).includes("WORD_NOT_INSTALLED")) throw err;
      if (!/\.docx$/i.test(name)) {
        throw new Error(internet
          ? "it came from the internet, so Folio won't open it in Word behind the scenes. Open it in Word yourself and use File > Save As > PDF"
          : "Microsoft Word isn't installed, and without it only .docx files can be converted");
      }
      host.setStatus(internet
        ? `${name} came from the internet, so for safety Folio converts it itself instead of using Word. The layout may differ a little.`
        : `Microsoft Word isn't installed, so ${name} is converted by Folio. The layout may differ a little from Word's.`);
      const [{ docxToPdf }, { windowsFont }] = await Promise.all([import("./docx-to-pdf"), import("./save-pdf")]);
      bytes = await docxToPdf(await readFile(picked), windowsFont);
    }
    await saveAndOpen(bytes, stem(name));
  } catch (err) {
    console.error(err);
    host.setStatus(`Could not convert ${name}: ${err}`);
  } finally {
    working = false;
  }
}
