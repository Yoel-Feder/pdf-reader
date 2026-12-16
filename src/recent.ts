import { invoke } from "@tauri-apps/api/core";
import { baseName, dirName, formatOpened, matchesFilter } from "./recent-format";

/**
 * Recent files (toolbar menu and the start screen) and the page each PDF was
 * left on. The recent list itself lives on the native side (src-tauri/src/recent.rs),
 * because reopening a file needs read permission that only the native side can grant.
 * Reading positions are plain UI state and live in localStorage.
 */

export interface ReadingPosition {
  page: number;
  /** How far down that page, 0 to 1. */
  offset: number;
}

const POSITIONS_KEY = "reading-positions";
/** When each recent file was last opened, keyed by lower-case path. */
const OPENED_KEY = "recent-opened";
const MAX_POSITIONS = 300;

const menuBtn = document.getElementById("recent-btn") as HTMLButtonElement;
const menu = document.getElementById("recent-menu") as HTMLDivElement;
const startList = document.getElementById("recent-start") as HTMLDivElement;
const filterInput = document.getElementById("recent-filter") as HTMLInputElement;

let onOpen: (path: string) => void = () => {};
let current: string[] = [];
/** Windows paths are case-insensitive. */
export const samePath = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function initRecent(open: (path: string) => void) {
  onOpen = open;
  menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setMenuOpen(menu.hidden === true);
  });
  document.addEventListener("click", () => setMenuOpen(false));
  filterInput.addEventListener("input", renderStart);
  filterInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && filterInput.value) {
      e.stopPropagation();
      filterInput.value = "";
      renderStart();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      startList.querySelector<HTMLButtonElement>(".recent-open")?.focus();
    }
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setMenuOpen(false);
  });
  void refreshRecent();
}

function setMenuOpen(open: boolean) {
  menu.hidden = !open;
  menuBtn.setAttribute("aria-expanded", String(open));
}

/** Redraw the recent lists, from `list` or from the native side. */
export async function refreshRecent(list?: string[]) {
  try {
    list ??= await invoke<string[]>("recent_files");
  } catch (err) {
    console.warn("Could not load recent files:", err);
    list = [];
  }
  menuBtn.disabled = list.length === 0;
  menu.replaceChildren(...list.map((p) => recentItem(p, "menuitem")));
  current = list;
  renderStart();
}

/** The start screen's table: every recent file, newest first, narrowed by the filter box. */
function renderStart() {
  const filter = filterInput.value;
  const opened = readOpened();
  const positions = readPositions();
  const shown = current.filter((p) => matchesFilter(p, filter));
  filterInput.hidden = current.length < 2;
  if (!shown.length) {
    const empty = document.createElement("p");
    empty.className = "recent-empty";
    empty.textContent = current.length
      ? "No recent files match."
      : "Files you open will show up here.";
    startList.replaceChildren(empty);
    return;
  }
  startList.replaceChildren(...shown.map((p) => {
    const key = p.toLowerCase();
    return recentRow(p, opened[key] ?? positions[key]?.at);
  }));
}

function recentRow(path: string, at: number | undefined): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "recent-row";
  row.setAttribute("role", "row");
  row.title = path;

  const nameCell = document.createElement("span");
  nameCell.setAttribute("role", "cell");
  const open = document.createElement("button");
  open.className = "recent-open";
  open.innerHTML = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/></svg>';
  const name = document.createElement("span");
  name.className = "recent-name";
  name.textContent = baseName(path);
  open.append(name);
  open.setAttribute("aria-label", `Open ${baseName(path)}`);
  nameCell.append(open);

  const dir = document.createElement("span");
  dir.className = "recent-dir";
  dir.setAttribute("role", "cell");
  dir.textContent = dirName(path);

  const when = document.createElement("span");
  when.className = "recent-when";
  when.setAttribute("role", "cell");
  when.textContent = formatOpened(at);
  if (at) when.title = new Date(at).toLocaleString();

  const removeCell = document.createElement("span");
  removeCell.setAttribute("role", "cell");
  const remove = document.createElement("button");
  remove.className = "recent-remove";
  remove.title = "Remove from recent files";
  remove.setAttribute("aria-label", `Remove ${baseName(path)} from recent files`);
  remove.textContent = "\u00d7";
  remove.addEventListener("click", (e) => {
    e.stopPropagation();
    void forgetRecent(path);
  });
  removeCell.append(remove);

  row.append(nameCell, dir, when, removeCell);
  row.addEventListener("click", () => onOpen(path));
  open.addEventListener("click", (e) => {
    e.stopPropagation();
    onOpen(path);
  });
  open.addEventListener("keydown", (e) => {
    const rows = [...startList.querySelectorAll<HTMLButtonElement>(".recent-open")];
    const i = rows.indexOf(open);
    if (e.key === "ArrowDown" && i < rows.length - 1) { e.preventDefault(); rows[i + 1].focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); (i > 0 ? rows[i - 1] : filterInput).focus(); }
    if (e.key === "Delete") {
      e.preventDefault();
      // Keep the keyboard in the table: focus the row that takes this one's place.
      void forgetRecent(path).then(() => {
        const left = startList.querySelectorAll<HTMLButtonElement>(".recent-open");
        (left[Math.min(i, left.length - 1)] ?? filterInput).focus();
      });
    }
  });
  return row;
}

/** Take a file off the recent list (the file itself is untouched). */
async function forgetRecent(path: string) {
  try {
    await refreshRecent(await invoke<string[]>("forget_recent", { path }));
  } catch (err) {
    console.warn("Could not remove recent file:", err);
  }
}

function recentItem(path: string, role?: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = "recent-item";
  if (role) b.setAttribute("role", role);
  b.title = path;
  const name = document.createElement("span");
  name.className = "recent-name";
  name.textContent = baseName(path);
  const dir = document.createElement("span");
  dir.className = "recent-dir";
  dir.textContent = dirName(path);
  b.append(name, dir);
  b.addEventListener("click", () => {
    setMenuOpen(false);
    onOpen(path);
  });
  return b;
}

/** Record that the user opened `path` (ignored natively unless they really chose it). */
export async function rememberRecent(path: string) {
  stampOpened(path);
  try {
    await refreshRecent(await invoke<string[]>("remember_recent", { path }));
  } catch (err) {
    console.warn("Could not update recent files:", err);
  }
}

/** Ask for read access to a recent file again. False if it is gone or not on the list. */
export async function allowRecent(path: string): Promise<boolean> {
  try {
    if (await invoke<boolean>("allow_recent", { path })) return true;
    await refreshRecent(await invoke<string[]>("forget_recent", { path }));
  } catch (err) {
    console.warn("Could not reopen recent file:", err);
  }
  return false;
}

// --- when files were opened ---------------------------------------------

function readOpened(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(OPENED_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

function stampOpened(path: string) {
  const all = readOpened();
  all[path.toLowerCase()] = Date.now();
  // Keep only the newest entries; the native list holds 15 at most.
  const keys = Object.keys(all).sort((a, b) => all[b] - all[a]);
  for (const k of keys.slice(50)) delete all[k];
  try {
    localStorage.setItem(OPENED_KEY, JSON.stringify(all));
  } catch {
    /* storage full or off: the table just shows no time */
  }
}

// --- reading positions ---------------------------------------------------

type Positions = Record<string, ReadingPosition & { at: number }>;

function readPositions(): Positions {
  try {
    return JSON.parse(localStorage.getItem(POSITIONS_KEY) ?? "{}") as Positions;
  } catch {
    return {};
  }
}

export function loadPosition(path: string): ReadingPosition | null {
  const p = readPositions()[path.toLowerCase()];
  return p && p.page >= 1 ? { page: p.page, offset: Math.min(Math.max(p.offset || 0, 0), 1) } : null;
}

export function savePosition(path: string, pos: ReadingPosition) {
  const all = readPositions();
  all[path.toLowerCase()] = { ...pos, at: Date.now() };
  const keys = Object.keys(all);
  if (keys.length > MAX_POSITIONS) {
    keys.sort((a, b) => all[a].at - all[b].at);
    for (const k of keys.slice(0, keys.length - MAX_POSITIONS)) delete all[k];
  }
  localStorage.setItem(POSITIONS_KEY, JSON.stringify(all));
}
