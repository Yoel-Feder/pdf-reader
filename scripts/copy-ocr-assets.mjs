// Copies the OCR engine (tesseract.js worker + WebAssembly core) and the
// English language data into public/ocr/, so they ship inside the app and
// OCR works offline, with no downloads from a CDN. Runs before dev and build.
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "public", "ocr");
const pkgDir = (name) => dirname(require.resolve(`${name}/package.json`));

const files = [
  // tesseract.js's Web Worker script.
  [join(pkgDir("tesseract.js"), "dist", "worker.min.js"), "worker.min.js"],
  // OCR engine with SIMD (every WebView2 has it), LSTM recognizer only.
  [join(pkgDir("tesseract.js-core"), "tesseract-core-simd-lstm.wasm.js"), "tesseract-core-simd-lstm.wasm.js"],
  // English model, "best (integer)" variant: accurate and only ~3 MB.
  [join(pkgDir("@tesseract.js-data/eng"), "4.0.0_best_int", "eng.traineddata.gz"), "eng.traineddata.gz"],
];

mkdirSync(out, { recursive: true });
for (const [from, name] of files) {
  const to = join(out, name);
  let fresh = false;
  try {
    fresh = statSync(to).mtimeMs >= statSync(from).mtimeMs && statSync(to).size === statSync(from).size;
  } catch {}
  if (!fresh) copyFileSync(from, to);
}
