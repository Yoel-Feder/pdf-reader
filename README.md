# Folio

Folio is a fast, lightweight PDF reader for Windows, with the everyday editing tools built in. No accounts, no upsells, no "edit with Pro" banners: just open a PDF and read it.

Built with [Tauri 2](https://tauri.app) (small native Windows app using the built-in WebView2) and [pdf.js](https://mozilla.github.io/pdf.js/) (Mozilla's PDF renderer, the one inside Firefox).

## Scope

| Feature | Status |
| --- | --- |
| Open a PDF (button, `Ctrl+O`, or drag and drop) | ✅ Done |
| Continuous scroll, page jump, prev/next, `PgUp`/`PgDn` | ✅ Done |
| Opens on a whole page (Fit page, `Ctrl+0`): the mouse wheel turns one page at a time until you zoom. Fit width (`Ctrl+2`). Zoom in/out (`Ctrl +` / `Ctrl -`, `Ctrl` + mouse wheel or touchpad pinch, centred on the pointer) | ✅ Done |
| Select and copy text (`Ctrl+C`) | ✅ Done |
| Find in document (`Ctrl+F`, `Enter`/`F3` for next), every match highlighted | ✅ Done |
| Sidebar with page thumbnails and the PDF's bookmarks (`F4`) | ✅ Done |
| Tabs (`Ctrl+Tab`, `Ctrl+W`), recent files, reopen each PDF on the page you left | ✅ Done |
| Light/dark theme (`Ctrl+Shift+D`), optional dark pages, full-screen reading (`F11`) | ✅ Done |
| OCR for scanned pages (English, offline): select, copy and search scanned text | ✅ Done |
| Export to Word (.docx): text as editable paragraphs, pages without text kept as pictures | ✅ Done |
| Export to Excel (.xlsx): a sheet per page, tables split into cells, numbers (1,200 / $5.00 / 12% / (350)) become real numbers | ✅ Done |
| Export to PowerPoint (.pptx): a slide per page, the page as a picture with its text taken out and put back as editable text boxes in a matching font and colour | ✅ Done |
| Compare two PDFs (Compare button): side by side, removed/changed words in red on the left, added/changed in green on the right, a list of every difference, F8 / Shift+F8 to step through, scrolling together | ✅ Done |
| Export as image: current page or all pages to a folder (PNG, 150 DPI) | ✅ Done |
| Share button (Windows share sheet: Mail, Outlook, Nearby Share, apps) | ✅ Done |
| Set as default PDF app (open files from Explorer) | ✅ Done |
| Edit tools (`E`): highlight, underline, sticky notes, freehand drawing, with undo/redo | ✅ Done |
| Save (`Ctrl+S`) and Save as (`Ctrl+Shift+S`): edits are written as standard PDF annotations | ✅ Done |
| Fill in PDF forms; add text anywhere (`T`); draw or type a signature and place it (`S`) | ✅ Done |
| Print (`Ctrl+P`), with unsaved edits and filled-in forms | ✅ Done |
| Print as a booklet (Print > Print as a booklet): two pages per sheet in folding order, binding on the left or right (picked from the text, so Hebrew binds on the right), A4/Letter, page range, blank pages before the back cover, split into smaller booklets, fold marks, two-sided or one-sided printers (fronts, then backs), or save the booklet as a PDF for a print shop | ✅ Done |
| Page tools (Edit > Pages): rotate, delete, move pages (or drag thumbnails), add another PDF's pages; all undoable | ✅ Done |
| Edit the PDF's own text (Edit > Edit text, `X`): click a line, retype it; the old words are removed from the page and the new ones written as real text in the matching Windows font (Hebrew too) | ✅ Done |
| Add text (Edit > Add text, `T`): drag a text box to a width or click for one that grows; pick font (Hebrew fonts too), size, bold/italic, colour, alignment and a white or yellow-note background; saved as real, searchable text | ✅ Done |
| Add a line here: with Add text, click just under a line to continue it in the same font, size, colour and spacing, lined up with its left edge | ✅ Done |
| Create (toolbar or welcome screen): a PDF from pictures (JPG, PNG, WebP, GIF, BMP; phone photos turned upright) and other PDFs, in any order; a Word document to PDF with Microsoft Word when installed (hidden, read only, macros off), or a simple built-in conversion for .docx | ✅ Done |
| Smaller copy (Export > Smaller copy): pictures scaled down and saved as JPEG (three levels), unused leftovers removed; text untouched; original kept | ✅ Done |
| Passwords: opens password-protected PDFs (asks for the password); Export > Protected copy (AES-256 password, optionally no printing / copying / changes); Export > Copy without password. Editing a protected PDF keeps it protected. Passwords are never stored | ✅ Done |
| Redact (Edit > Redact, R): drag over text, pictures or drawings, or mark every match of a word, then Apply. The text is really removed (not covered), covered parts of pictures are blacked out in the picture itself, and hidden information (title/author, bookmarks, accessibility tags, hidden text copies, attachments, comments, scripts) is stripped. Saves a new copy and checks it afterwards | ✅ Done |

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

**Just want the app?** Download [PDF-Reader-Setup.exe](https://github.com/Yoel-Feder/folio-releases/releases/latest/download/PDF-Reader-Setup.exe) and run it. Every change merged into `main` is built on GitHub Actions and published to the public [folio-releases](https://github.com/Yoel-Feder/folio-releases) repo, so the link always gives the newest version. (The old link in this private repo, `pdf-reader/releases/latest/download/PDF-Reader-Setup.exe`, keeps working too.)

## Automatic updates

A few seconds after Folio opens, it checks for a newer version. If there is one, it asks **Update now** or **Later**. On yes, it downloads the installer, closes, installs it and opens again with the same PDF. If any tab has unsaved changes it doesn't ask, and waits until next time.

How it stays safe:

- Every installer is signed with Folio's private update key, which lives only on Joel's PC and in GitHub's secret store. The matching public key is built into the app (`plugins.updater.pubkey` in `src-tauri/tauri.conf.json`), and Folio refuses to run any installer whose signature doesn't match. This check is always on in Tauri and can't be turned off.
- The signature also covers the version number (`requireSignedVersion`), so an old installer can't be passed off as a newer one, and Folio never installs an older version than it has.
- HTTPS only. The update check runs in Rust (`src-tauri/src/update.rs`); the web page inside Folio gets no updater permissions.
- The code stays private. Only installers and the update feed (`latest.json`) go to the public `folio-releases` repo, through a token that can write to that one repo only. Even someone with that token couldn't sign an installer Folio would accept.

How a release happens (`.github/workflows/windows-build.yml`): each build gets version `0.1.<run number>`. On a push to `main`, the `publish-update` job signs the installer, checks the signing key matches the app's public key, writes `latest.json`, and publishes release `v0.1.<n>` to folio-releases with `PDF-Reader-Setup.exe`, its `.sig`, the `.msi` and `latest.json`. Pull request builds never see the secrets.

Check a download yourself:

- **Checksum:** every release has `SHA256SUMS.txt`. On Windows run `certutil -hashfile PDF-Reader-Setup.exe SHA256` and compare.
- **Build provenance** (once this repo is public): `gh attestation verify PDF-Reader-Setup.exe --repo Yoel-Feder/pdf-reader` proves the file was built by this repo's GitHub Actions workflow, and shows from which commit.

Secrets it uses: `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, `RELEASES_TOKEN`. Recommended: move them into the `release` environment (Settings > Environments > release, Deployment branches: only `main`), so that only builds of `main` can ever read them. **Keep a backup of the private key and its password.** Without them, installed copies can't be updated any more.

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
src/office-export.ts  Excel and PowerPoint files (rows/columns from text, Office XML in a zip)
src/office-pages.ts   Pages to sheets and slides (text taken out of the slide pictures)
src/compare-diff.ts   Word-level differences between two PDFs (Myers diff, lines then words)
src/compare.ts        The side-by-side compare view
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
src/booklet*.ts       Booklet printing: page order, sheets built with pdf-lib, the dialog
src/save-pdf.ts       Writes the edits into the PDF with pdf-lib (loaded only when saving)
src/text-edit.ts      Edit text: finds the clicked line, its font and colours
src/text-removal.ts   Takes letters out of a page's content (Edit text, redaction)
src/textbox.ts        Text boxes: wrapping, alignment and layout shared by screen and save
src/text-edit-pdf.ts  Writes changed text into the PDF (Windows fonts via src-tauri/src/fonts.rs)
src/create-pdf.ts     Builds a PDF from pictures and PDFs
src/create-ui.ts      Create menu and dialog
src/docx-to-pdf.ts    Simple .docx to PDF when Word isn't installed (mammoth)
src/compress.ts       Smaller copy: re-encodes big pictures, drops unused objects
src/protect-ui.ts     Password dialogs (open a protected PDF, make a protected copy)
src/redact.ts         Redaction: removes marked text/pictures/drawings, scrubs hidden data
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
