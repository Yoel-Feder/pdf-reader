# PDF Reader

A fast, lightweight, **read-only** PDF reader for Windows. No accounts, no upsells, no "edit with Pro" banners: just open a PDF and read it.

Built with [Tauri 2](https://tauri.app) (small native Windows app using the built-in WebView2) and [pdf.js](https://mozilla.github.io/pdf.js/) (Mozilla's PDF renderer, the one inside Firefox).

## Scope

| Feature | Status |
| --- | --- |
| Open a PDF (button, `Ctrl+O`, or drag and drop) | ✅ Done |
| Continuous scroll, page jump, prev/next, `PgUp`/`PgDn` | ✅ Done |
| Zoom in/out (`Ctrl +` / `Ctrl -`), fit to width | ✅ Done |
| Select and copy text (`Ctrl+C`) | ✅ Done |
| Find in document (`Ctrl+F`, `Enter`/`F3` for next), every match highlighted | ✅ Done |
| Sidebar with page thumbnails and the PDF's bookmarks (`F4`) | ✅ Done |
| Tabs (`Ctrl+Tab`, `Ctrl+W`), recent files, reopen each PDF on the page you left | ✅ Done |
| Light/dark theme (`Ctrl+Shift+D`), optional dark pages, full-screen reading (`F11`) | ✅ Done |
| OCR for scanned pages (English, offline): select, copy and search scanned text | ✅ Done |
| Export to Word (.docx) | Planned |
| Export pages as images (PNG/JPG) | Planned |
| Share button (Windows share sheet / email) | Planned |
| Set as default PDF app (open files from Explorer) | Planned |

**Out of scope:** editing PDFs (text, annotations, forms, signatures). This app only reads.

## Run it on Windows

One-time setup (see the [Tauri prerequisites](https://tauri.app/start/prerequisites/#windows)):

1. Install [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with the **Desktop development with C++** workload.
2. WebView2 is already on Windows 10 and 11.
3. Install [Rust](https://www.rust-lang.org/tools/install) (`rustup`, default MSVC toolchain).
4. Install [Node.js](https://nodejs.org) 22 LTS or newer.

Then, in this folder:

```powershell
npm install
npm run tauri dev      # opens the app with live reload
npm run tauri build    # makes an installer in src-tauri\target\release\bundle\
```

**No setup at all:** every push to `main` builds a Windows installer on GitHub Actions. Open the **Actions** tab, pick the latest **Windows build** run, and download `pdf-reader-windows-installer`.

## Project layout

```
index.html            UI shell (toolbar + viewer)
src/main.ts           Opening files, tabs, rendering pages with pdf.js, zoom and navigation
src/pdf.ts            Loads pdf.js on demand and shares one warmed-up pdf.js worker
src/text-layer.ts     Invisible, selectable text over each page (copy with Ctrl+C)
src/search.ts         Find bar: searches every page, highlights matches
src/sidebar.ts        Sidebar: page thumbnails and bookmarks (outline)
src/recent.ts         Recent files menu and start screen, last-read page per PDF
src/view.ts           Theme (system/light/dark, dark pages) and full-screen reading view
src/ocr.ts            OCR of scanned pages with Tesseract (bundled, works offline)
scripts/              copy-ocr-assets.mjs: copies the OCR engine and English data into public/ocr/
src/styles.css        Styles (light and dark themes)
src-tauri/            Native Windows side (Rust): window, file dialog, file reading
  src/recent.rs       Recent-files list (only files you opened can be reopened)
  tauri.conf.json     App name, window size, installer settings
  capabilities/       What the UI is allowed to do (open dialog, read .pdf files only)
.github/workflows/    Windows installer build
```
