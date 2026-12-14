# Folio

Folio is a fast, lightweight PDF reader for Windows, with the everyday editing tools built in. No accounts, no upsells, no "edit with Pro" banners: just open a PDF and read it.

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
| Export to Word (.docx): text as editable paragraphs, pages without text kept as pictures | ✅ Done |
| Export as image: current page or all pages to a folder (PNG, 150 DPI) | ✅ Done |
| Share button (Windows share sheet: Mail, Outlook, Nearby Share, apps) | ✅ Done |
| Set as default PDF app (open files from Explorer) | ✅ Done |
| Edit tools (`E`): highlight, underline, sticky notes, freehand drawing, with undo/redo | ✅ Done |
| Save (`Ctrl+S`) and Save as (`Ctrl+Shift+S`): edits are written as standard PDF annotations | ✅ Done |
| Fill in PDF forms; add text anywhere (`T`); draw or type a signature and place it (`S`) | ✅ Done |
| Print (`Ctrl+P`), with unsaved edits and filled-in forms | ✅ Done |
| Page tools (Edit > Pages): rotate, delete, move pages (or drag thumbnails), add another PDF's pages; all undoable | ✅ Done |

**Not yet:** changing the existing text of a PDF.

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

**Just want the app?** Download [PDF-Reader-Setup.exe](https://github.com/Yoel-Feder/pdf-reader/releases/latest/download/PDF-Reader-Setup.exe) and run it. Every change merged into `main` is built on GitHub Actions and replaces that download, so the link always gives the newest version.

## Make it your default PDF app

**Had the older "PDF Reader" installed?** The app was renamed to Folio, so Windows sees it as a new app. Uninstall **PDF Reader** first (Settings > Apps > Installed apps), then run the new setup. Doing it in that order keeps Folio registered for `.pdf` files.

Install with the **setup .exe** (NSIS installer). It registers Folio for `.pdf` files, but Windows always asks you to confirm a new default once:

1. Right-click any PDF, choose **Open with** > **Choose another app**.
2. Pick **Folio**, then click **Always**.

Or go to **Settings** > **Apps** > **Default apps**, search for `.pdf`, and pick **Folio**.

Double-clicking a PDF while Folio is already open reuses the open window instead of starting a second copy.

## Project layout

```
index.html            UI shell (toolbar + viewer)
src/main.ts           Opening files, tabs, rendering pages with pdf.js, zoom and navigation
src/pdf.ts            Loads pdf.js on demand and shares one warmed-up pdf.js worker
src/export.ts         PDF to Word (.docx) and PNG export
src/text-layer.ts     Invisible, selectable text over each page (copy with Ctrl+C)
src/search.ts         Find bar: searches every page, highlights matches
src/sidebar.ts        Sidebar: page thumbnails and bookmarks (outline)
src/recent.ts         Recent files menu and start screen, last-read page per PDF
src/view.ts           Theme (system/light/dark, dark pages) and full-screen reading view
src/ocr.ts            OCR of scanned pages with Tesseract (bundled, works offline)
src/annotate.ts       Edit tools: highlight, underline, notes, drawing (kept in memory until saved)
src/forms.ts          Fillable form fields and note pop-ups (pdf.js annotation layer)
src/sign.ts           Signature dialog (draw or type), text to image
src/print.ts          Printing (pages drawn at 150 DPI, Windows print dialog)
src/save-pdf.ts       Writes the edits into the PDF with pdf-lib (loaded only when saving)
scripts/              copy-ocr-assets.mjs: copies the OCR engine and English data into public/ocr/
src/styles.css        Styles (light and dark themes)
src-tauri/            Native Windows side (Rust): window, file dialogs, file reading
  src/lib.rs          Launch file, export save dialogs and file writing (the UI has no write access)
  src/recent.rs       Recent-files list (only files you opened can be reopened)
  src/share.rs        Windows share sheet
  src/save.rs         Save / Save as: Rust shows the dialog and writes the PDF
  tauri.conf.json     App name, window size, installer settings, .pdf file association
  windows/            Installer hooks that list the app under Windows "Default apps"
  capabilities/       What the UI is allowed to do (open dialog, read .pdf files only)
.github/workflows/    Windows installer build
```
