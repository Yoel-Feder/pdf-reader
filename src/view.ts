import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * Appearance and reading view:
 * - Theme: follow Windows, light, or dark. Dark can also darken the pages
 *   themselves (colours inverted, hues kept), for reading at night.
 * - Full-screen reading view (F11): only the pages, no toolbar or sidebar.
 * - The same menu shows Folio's version and a "Check for updates" button. The
 *   check itself runs in Rust (update.rs), which shows the answer.
 */

type Theme = "system" | "light" | "dark";

const THEME_KEY = "view.theme";
const DARK_PAGES_KEY = "view.dark-pages";

const root = document.documentElement;
const themeBtn = document.getElementById("theme-btn") as HTMLButtonElement;
const themeMenu = document.getElementById("theme-menu") as HTMLDivElement;
const darkPagesBox = document.getElementById("dark-pages") as HTMLInputElement;
const fullscreenBtn = document.getElementById("fullscreen-btn") as HTMLButtonElement;
const exitBtn = document.getElementById("exit-reading") as HTMLButtonElement;
const checkUpdatesBtn = document.getElementById("check-updates") as HTMLButtonElement;
const versionLine = document.getElementById("app-version") as HTMLParagraphElement;
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

let theme: Theme = "system";
let reading = false;

function storedTheme(): Theme {
  const t = localStorage.getItem(THEME_KEY);
  return t === "light" || t === "dark" ? t : "system";
}

function applyTheme() {
  const dark = theme === "dark" || (theme === "system" && systemDark.matches);
  root.classList.toggle("dark", dark);
  root.classList.toggle("dark-pages", dark && darkPagesBox.checked);
  darkPagesBox.disabled = !dark;
  for (const b of themeMenu.querySelectorAll<HTMLButtonElement>("[data-theme]")) {
    b.setAttribute("aria-checked", String(b.dataset.theme === theme));
  }
  // Match the Windows title bar (null = follow Windows).
  void getCurrentWindow()
    .setTheme(theme === "system" ? null : theme)
    .catch(() => {});
}

function setTheme(next: Theme) {
  theme = next;
  localStorage.setItem(THEME_KEY, next);
  applyTheme();
}

function setMenuOpen(open: boolean) {
  themeMenu.hidden = !open;
  themeBtn.setAttribute("aria-expanded", String(open));
}

// --- full-screen reading view ---------------------------------------------

let hideTimer = 0;

export async function setReadingView(on: boolean) {
  if (on === reading) return;
  reading = on;
  document.body.classList.toggle("reading", on);
  fullscreenBtn.setAttribute("aria-pressed", String(on));
  try {
    await getCurrentWindow().setFullscreen(on);
  } catch (err) {
    console.warn("Could not change full screen:", err);
  }
  if (on) showExitHint();
  // Let the viewer settle at its new size before anything re-measures it.
  window.dispatchEvent(new Event("reading-view-changed"));
}

/** Briefly show the exit button; it reappears whenever the mouse moves. */
function showExitHint() {
  exitBtn.classList.add("visible");
  clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => exitBtn.classList.remove("visible"), 2000);
}

export function isReadingView() {
  return reading;
}

export function initView() {
  theme = storedTheme();
  darkPagesBox.checked = localStorage.getItem(DARK_PAGES_KEY) === "true";
  applyTheme();
  systemDark.addEventListener("change", applyTheme);

  themeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setMenuOpen(themeMenu.hidden === true);
  });
  themeMenu.addEventListener("click", (e) => e.stopPropagation());
  for (const b of themeMenu.querySelectorAll<HTMLButtonElement>("[data-theme]")) {
    b.addEventListener("click", () => setTheme(b.dataset.theme as Theme));
  }
  darkPagesBox.addEventListener("change", () => {
    localStorage.setItem(DARK_PAGES_KEY, String(darkPagesBox.checked));
    applyTheme();
  });
  document.addEventListener("click", () => setMenuOpen(false));

  void getVersion()
    .then((v) => (versionLine.textContent = `Folio version ${v}`))
    .catch(() => {});
  checkUpdatesBtn.addEventListener("click", () => {
    setMenuOpen(false);
    void invoke("check_for_updates").catch((err) => console.warn("Update check failed:", err));
  });

  fullscreenBtn.addEventListener("click", () => void setReadingView(!reading));
  exitBtn.addEventListener("click", () => void setReadingView(false));
  document.addEventListener("mousemove", () => {
    if (reading) showExitHint();
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "F11") {
      e.preventDefault();
      if (!fullscreenBtn.disabled || reading) void setReadingView(!reading);
    } else if (e.key === "Escape") {
      setMenuOpen(false);
      // Esc closes the find bar first if it is open (search.ts marks that with preventDefault).
      if (reading && !e.defaultPrevented) void setReadingView(false);
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d") {
      e.preventDefault();
      const dark = root.classList.contains("dark");
      setTheme(dark ? "light" : "dark");
    }
  });
}
