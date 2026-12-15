/**
 * Reading and writing PDF page content streams: the list of drawing
 * operators ("BT /F1 12 Tf 72 700 Td (Hello) Tj ET") that make up a page.
 *
 * Only what is needed to find and rewrite text is modelled. Each operator
 * remembers where it sits in the original bytes, so a page can be written
 * back with only the changed operators replaced and everything else copied
 * byte for byte.
 */

export type Operand =
  | number
  | boolean
  | null
  | { name: string }
  | { str: Uint8Array; hex: boolean }
  | Operand[]
  | { dict: Map<string, Operand> };

export interface Op {
  op: string;
  args: Operand[];
  /** Byte offsets of the operator in the stream, operands included. */
  start: number;
  end: number;
}

/** A 2D transform [a b c d e f], as in PDF. */
export type Matrix = [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** m1 then m2 (PDF's row-vector order: m1 × m2). */
export function mul(m1: Matrix, m2: Matrix): Matrix {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + b1 * c2, a1 * b2 + b1 * d2,
    c1 * a2 + d1 * c2, c1 * b2 + d1 * d2,
    e1 * a2 + f1 * c2 + e2, e1 * b2 + f1 * d2 + f2,
  ];
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

const isWhite = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const isDelim = (c: number) => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
const isRegular = (c: number) => !isWhite(c) && !isDelim(c);

const decoder = new TextDecoder("latin1");

/** Split a content stream into operators with their operands. */
export function parseContent(data: Uint8Array): Op[] {
  const ops: Op[] = [];
  let pos = 0;
  const len = data.length;

  const skipSpace = () => {
    while (pos < len) {
      const c = data[pos];
      if (isWhite(c)) pos++;
      else if (c === 0x25) { // % comment to end of line
        while (pos < len && data[pos] !== 0x0a && data[pos] !== 0x0d) pos++;
      } else break;
    }
  };

  const readLiteral = (): Uint8Array => {
    // pos is after "("
    const out: number[] = [];
    let depth = 1;
    while (pos < len) {
      let c = data[pos++];
      if (c === 0x5c) { // backslash
        if (pos >= len) break;
        c = data[pos++];
        const esc: Record<number, number> = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c };
        if (c in esc) out.push(esc[c]);
        else if (c >= 0x30 && c <= 0x37) {
          let v = c - 0x30;
          for (let i = 0; i < 2 && pos < len && data[pos] >= 0x30 && data[pos] <= 0x37; i++) v = v * 8 + data[pos++] - 0x30;
          out.push(v & 0xff);
        } else if (c === 0x0d) { if (data[pos] === 0x0a) pos++; } // line continuation
        else if (c !== 0x0a) out.push(c);
        continue;
      }
      if (c === 0x28) depth++;
      else if (c === 0x29 && --depth === 0) break;
      out.push(c);
    }
    return Uint8Array.from(out);
  };

  const readHex = (): Uint8Array => {
    // pos is after "<"
    const digits: number[] = [];
    while (pos < len && data[pos] !== 0x3e) {
      const c = data[pos++];
      const v = c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x41 && c <= 0x46 ? c - 55 : c >= 0x61 && c <= 0x66 ? c - 87 : -1;
      if (v >= 0) digits.push(v);
    }
    pos++; // ">"
    if (digits.length % 2) digits.push(0);
    const out = new Uint8Array(digits.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = digits[2 * i] * 16 + digits[2 * i + 1];
    return out;
  };

  const readName = (): string => {
    // pos is after "/"
    const start = pos;
    while (pos < len && isRegular(data[pos])) pos++;
    return decoder.decode(data.subarray(start, pos)).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  };

  const readWord = (): string => {
    const start = pos;
    while (pos < len && isRegular(data[pos])) pos++;
    return decoder.decode(data.subarray(start, pos));
  };

  /** One operand, or a keyword (operator) as a string. */
  const readObject = (): Operand | { keyword: string } | undefined => {
    skipSpace();
    if (pos >= len) return undefined;
    const c = data[pos];
    if (c === 0x2f) { pos++; return { name: readName() }; }
    if (c === 0x28) { pos++; return { str: readLiteral(), hex: false }; }
    if (c === 0x3c) {
      if (data[pos + 1] === 0x3c) {
        pos += 2;
        const dict = new Map<string, Operand>();
        for (;;) {
          skipSpace();
          if (pos >= len) break;
          if (data[pos] === 0x3e && data[pos + 1] === 0x3e) { pos += 2; break; }
          const key = readObject();
          const value = readObject();
          if (key && typeof key === "object" && "name" in key && value !== undefined && !(value && typeof value === "object" && "keyword" in value)) dict.set(key.name, value as Operand);
          else if (key === undefined) break;
        }
        return { dict };
      }
      pos++;
      return { str: readHex(), hex: true };
    }
    if (c === 0x5b) {
      pos++;
      const arr: Operand[] = [];
      for (;;) {
        skipSpace();
        if (pos >= len) break;
        if (data[pos] === 0x5d) { pos++; break; }
        const v = readObject();
        if (v === undefined) break;
        if (v && typeof v === "object" && "keyword" in v) continue; // stray keyword in an array
        arr.push(v);
      }
      return arr;
    }
    if (c === 0x5d || c === 0x3e || c === 0x29 || c === 0x7b || c === 0x7d) { pos++; return readObject(); } // stray
    const word = readWord();
    if (!word) { pos++; return readObject(); }
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return Number(word);
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    return { keyword: word };
  };

  let args: Operand[] = [];
  let argStart = -1;
  while (pos < len) {
    skipSpace();
    if (pos >= len) break;
    const at = pos;
    const v = readObject();
    if (v === undefined) break;
    if (argStart < 0) argStart = at;
    if (v && typeof v === "object" && "keyword" in v) {
      const op = v.keyword;
      if (op === "BI") {
        // Inline image: skip its dictionary and data up to "EI".
        const idAt = indexOfKeyword(data, "ID", pos);
        if (idAt < 0) { pos = len; break; }
        let p = idAt + 3; // "ID" and one white-space byte
        let end = -1;
        while (p < len) {
          const e = indexOfKeyword(data, "EI", p);
          if (e < 0) break;
          // "EI" must be followed by white space or the end, else it is image data.
          const after = data[e + 2];
          if (after === undefined || isWhite(after)) { end = e + 2; break; }
          p = e + 1;
        }
        pos = end < 0 ? len : end;
        ops.push({ op: "BI", args: [], start: argStart, end: pos });
      } else {
        ops.push({ op, args, start: argStart, end: pos });
      }
      args = [];
      argStart = -1;
    } else {
      args.push(v);
    }
  }
  return ops;
}

/** Where `word` appears as a whole keyword at or after `from` (preceded by white space). */
function indexOfKeyword(data: Uint8Array, word: string, from: number): number {
  const a = word.charCodeAt(0), b = word.charCodeAt(1);
  for (let i = Math.max(from, 1); i < data.length - 1; i++) {
    if (data[i] === a && data[i + 1] === b && isWhite(data[i - 1])) return i;
  }
  return -1;
}

// --- writing ------------------------------------------------------------------

const num = (v: number) => {
  if (!Number.isFinite(v)) return "0";
  const s = (Math.abs(v) < 1e-6 ? 0 : v).toFixed(4).replace(/\.?0+$/, "");
  return s === "-0" || s === "" ? "0" : s;
};

const hex = (b: Uint8Array) => "<" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("") + ">";

export function writeOperand(v: Operand): string {
  if (typeof v === "number") return num(v);
  if (typeof v === "boolean") return String(v);
  if (v === null) return "null";
  if (Array.isArray(v)) return "[" + v.map(writeOperand).join(" ") + "]";
  if ("name" in v) return "/" + v.name.replace(/[^!-~]|[()<>[\]{}/%#]/g, (c) => "#" + c.charCodeAt(0).toString(16).padStart(2, "0"));
  if ("str" in v) return hex(v.str);
  return "<<" + [...v.dict].map(([k, x]) => writeOperand({ name: k }) + " " + writeOperand(x)).join(" ") + ">>";
}

export function writeOp(op: string, args: Operand[]): string {
  return [...args.map(writeOperand), op].join(" ");
}

/**
 * The stream with some operators replaced. `replacements` maps an operator's
 * index to the text that takes its place (an empty string deletes it).
 */
export function rewriteContent(data: Uint8Array, ops: Op[], replacements: Map<number, string>): Uint8Array {
  const parts: Uint8Array[] = [];
  const enc = new TextEncoder();
  let at = 0;
  const sorted = [...replacements.keys()].sort((a, b) => a - b);
  for (const i of sorted) {
    const o = ops[i];
    parts.push(data.subarray(at, o.start), enc.encode(" " + replacements.get(i)! + " "));
    at = o.end;
  }
  parts.push(data.subarray(at));
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let p = 0;
  for (const part of parts) { out.set(part, p); p += part.length; }
  return out;
}
