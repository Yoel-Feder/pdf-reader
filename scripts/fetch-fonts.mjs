// Downloads Folio's bundled font pack from the npm registry (Fontsource
// packages: Google's free fonts, OFL or Apache licensed) into
// public/fonts/bundled/, with each family's licence, and writes index.json
// listing every file with its family, PostScript name and style.
//
// English (Latin) letters only, regular, bold, italic and bold italic. WOFF, not
// WOFF2: fontkit can't subset composite glyphs from WOFF2's transformed glyf table.
// Run by hand when the list changes: `node scripts/fetch-fonts.mjs`.
// The files are committed, so building the app needs no network.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import fontkit from "@cantoo/fontkit";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "public", "fonts", "bundled");

/** Fontsource ids of popular free fonts that Windows doesn't come with. */
const FAMILIES = [
  // Sans serif
  "roboto", "open-sans", "lato", "montserrat", "poppins", "inter", "raleway", "oswald", "source-sans-3",
  "noto-sans", "pt-sans", "nunito", "nunito-sans", "work-sans", "fira-sans", "ibm-plex-sans", 
  "libre-franklin", "barlow", "mulish", "rubik", "quicksand", "josefin-sans", "archivo", "dm-sans", "cabin",
  "karla", "manrope", "titillium-web", "hind", "exo-2", "arimo", "carlito",
  // Serif
  "noto-serif", "source-serif-4", "pt-serif", "merriweather", "playfair-display", "lora", "roboto-slab",
  "libre-baskerville", "eb-garamond", "crimson-text", "ibm-plex-serif", "bitter", "zilla-slab", "cormorant-garamond",
  "spectral", "domine", "tinos", "caladea", "gelasio", "old-standard-tt",
  // Monospace
  "roboto-mono", "ibm-plex-mono", "source-code-pro", "fira-mono", "inconsolata", "jetbrains-mono", "cousine",
  // Display and handwriting often seen in PDFs
  "bebas-neue", "anton", "dancing-script", "pacifico", "caveat", "lobster", "great-vibes", "satisfy", "indie-flower",
  "shadows-into-light", "permanent-marker", "amatic-sc", "comfortaa", "righteous", "abril-fatface", "alfa-slab-one",
  "archivo-black", "fjalla-one", "teko", "kanit", "prompt", "questrial", "varela-round", "maven-pro", "signika",
  "asap", "overpass", "red-hat-display", "red-hat-text", "space-grotesk", "public-sans", "lexend", "outfit",
  "sora", "plus-jakarta-sans", "figtree", "noto-sans-mono", "libre-caslon-text", "cardo", "alegreya", "vollkorn", "arvo",
];
const STYLES = [["400", "normal"], ["700", "normal"], ["400", "italic"], ["700", "italic"]];
const LICENSES = new Set(["OFL-1.1", "Apache-2.0"]);

/** The files of a .tgz, by path. */
function untar(tgz) {
  const tar = gunzipSync(tgz);
  const files = new Map();
  for (let off = 0; off + 512 <= tar.length;) {
    const name = tar.subarray(off, off + 100).toString().replace(/\0.*$/s, "");
    if (!name) break;
    const size = parseInt(tar.subarray(off + 124, off + 136).toString().replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(tar[off + 156]);
    const prefix = tar.subarray(off + 345, off + 500).toString().replace(/\0.*$/s, "");
    if (type === "0" || type === "\0") files.set(prefix ? `${prefix}/${name}` : name, tar.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const index = [];
const skipped = [];
for (const id of FAMILIES) {
  const meta = await (await fetch(`https://registry.npmjs.org/@fontsource/${id}/latest`)).json().catch(() => null);
  if (!meta?.dist?.tarball) { skipped.push(`${id} (not found)`); continue; }
  if (!LICENSES.has(meta.license)) { skipped.push(`${id} (licence ${meta.license})`); continue; }
  const files = untar(Buffer.from(await (await fetch(meta.dist.tarball)).arrayBuffer()));
  const dir = join(out, id);
  let any = false;
  for (const [weight, style] of STYLES) {
    const name = `${id}-latin-${weight}-${style}.woff`;
    const data = files.get(`package/files/${name}`);
    if (!data) continue;
    const face = fontkit.create(data);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), data);
    index.push({
      family: face.familyName, postscript: face.postscriptName, bold: weight === "700", italic: style === "italic",
      hebrew: false, file: `bundled/${id}/${name}`,
    });
    any = true;
  }
  const license = files.get("package/LICENSE");
  if (any && license) writeFileSync(join(dir, "LICENSE"), license);
  if (!any) skipped.push(`${id} (no Latin files)`);
}
writeFileSync(join(out, "index.json"), JSON.stringify(index, null, 0).replace(/},{/g, "},\n{") + "\n");
console.log(`${index.length} files from ${new Set(index.map((f) => f.family)).size} families`);
if (skipped.length) console.log(`Skipped: ${skipped.join(", ")}`);
