import { invoke } from "@tauri-apps/api/core";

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
const MAX_POSITIONS = 300;

const menuBtn = document.getElementById("recent-btn") as HTMLButtonElement;
const menu = document.getElementById("recent-menu") as HTMLDivElement;
const startList = document.getElementById("recent-start") as HTMLDivElement;

let onOpen: (path: string) => void = () => {};

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;
const dirName = (p: string) => p.slice(0, Math.max(0, p.length - baseName(p).length - 1));
/** Windows paths are case-insensitive. */
export const samePath = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function initRecent(open: (path: string) => void) {
  onOpen = open;
  menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setMenuOpen(menu.hidden === true);
  });
  document.addEventListener("click", () => setMenuOpen(false));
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
  if (list.length) {
    const heading = document.createElement("h2");
    heading.textContent = "Recent files";
    startList.replaceChildren(heading, ...list.slice(0, 8).map((p) => recentItem(p)));
  } else {
    startList.replaceChildren();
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
