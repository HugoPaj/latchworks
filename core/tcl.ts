// A small Tcl interpreter: Tcl's word and substitution rules (the "dodekalogue": braces,
// quotes, backslashes, [command] and $variable substitution, {*} expansion, comments), lists,
// expr, procedures and the common built-in commands. The embedder registers its own commands
// (`core/tcl-magic.ts` adds Magic's layout commands) and gives it a filesystem and an output.
// Values are strings, as in Tcl; expr keeps integers apart from doubles (64-bit range is not
// kept: integers are JavaScript numbers). Errors carry the line of the script they come from.
// Pure: no DOM, no Node imports.

/** What a script can do to files, through the embedder (paths as the script writes them). */
export interface TclFs {
  /** The folder relative paths start from. */
  cwd: string;
  readText(path: string): string;
  readBytes?(path: string): Uint8Array;
  write(path: string, data: string | Uint8Array): void;
  mkdir(path: string): void;
  exists(path: string): boolean;
  isDirectory?(path: string): boolean;
}

export interface TclHost {
  /** Where `puts` writes (one call per puts; `newline` is false for `puts -nonewline`). */
  out?: (text: string, stream: "stdout" | "stderr", newline: boolean) => void;
  fs?: TclFs;
  /** Most commands one run may execute before it stops (an endless loop in the app). Default 5 000 000. */
  maxSteps?: number;
}

export type TclCommand = (argv: string[], interp: Tcl) => string;

/** A Tcl error: the message, the script line it came from and Tcl's error trace. */
export class TclError extends Error {
  /** Line in the outermost script (1-based), when known. */
  line?: number;
  /** The file the line is in, when the script was read from one. */
  file?: string;
  trace: string[] = [];
  code = 1;
  traced = false;
  constructor(message: string) {
    super(message);
    this.name = "TclError";
  }
  get errorInfo(): string {
    return [this.message, ...this.trace].join("\n");
  }
}

/** return, break and continue travel up as this. */
class Control {
  code: number;
  value: string;
  level: number;
  constructor(code: number, value: string, level = 1) {
    this.code = code;
    this.value = value;
    this.level = level;
  }
}

/** `exit` / `quit`: stops the script without an error. */
class Exit {
  status: number;
  constructor(status: number) {
    this.status = status;
  }
}

const OK = 0, ERROR = 1, RETURN = 2, BREAK = 3, CONTINUE = 4;

// ---------- parsing ----------

type Part = { k: "t"; s: string } | { k: "v"; name: string; index?: Part[] } | { k: "c"; script: Cmd[] };
interface Word {
  parts: Part[];
  expand: boolean;
  /** Line (1-based, in the parsed text) where the word starts. */
  line: number;
  /** Set for a braced word: its text. */
  braced?: string;
}
interface Cmd {
  words: Word[];
  line: number;
  src: string;
}

const isBlank = (c: string | undefined) => c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v";

class Parser {
  pos = 0;
  private nl: number[] = [];
  src: string;
  constructor(src: string) {
    this.src = src;
    for (let i = 0; i < src.length; i++) if (src[i] === "\n") this.nl.push(i);
  }
  lineAt(p: number): number {
    let lo = 0, hi = this.nl.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.nl[m] < p) lo = m + 1;
      else hi = m;
    }
    return lo + 1;
  }
  err(msg: string, at = this.pos): TclError {
    const e = new TclError(msg);
    e.line = this.lineAt(at);
    return e;
  }

  parseScript(inBracket: boolean): Cmd[] {
    const s = this.src;
    const cmds: Cmd[] = [];
    const open = this.pos - 1;
    for (;;) {
      while (this.pos < s.length) {
        const c = s[this.pos];
        if (isBlank(c) || c === "\n" || c === ";") this.pos++;
        else if (c === "\\" && s[this.pos + 1] === "\n") this.pos += 2;
        else break;
      }
      if (this.pos >= s.length) {
        if (inBracket) throw this.err("missing close-bracket", open);
        return cmds;
      }
      const c = s[this.pos];
      if (inBracket && c === "]") {
        this.pos++;
        return cmds;
      }
      if (c === "#") {
        this.skipComment();
        continue;
      }
      const start = this.pos;
      const words: Word[] = [];
      for (;;) {
        while (this.pos < s.length) {
          const ch = s[this.pos];
          if (isBlank(ch)) this.pos++;
          else if (ch === "\\" && s[this.pos + 1] === "\n") {
            this.pos += 2;
            while (isBlank(s[this.pos])) this.pos++;
          } else break;
        }
        if (this.pos >= s.length) break;
        const ch = s[this.pos];
        if (ch === "\n" || ch === ";" || (inBracket && ch === "]")) break;
        words.push(this.parseWord(inBracket));
      }
      if (words.length) cmds.push({ words, line: this.lineAt(start), src: s.slice(start, this.pos).trim() });
    }
  }

  private skipComment() {
    const s = this.src;
    while (this.pos < s.length) {
      const c = s[this.pos];
      if (c === "\\") this.pos += 2;
      else if (c === "\n") return;
      else this.pos++;
    }
  }

  private parseWord(inBracket: boolean): Word {
    const s = this.src;
    const line = this.lineAt(this.pos);
    let expand = false;
    if (s.startsWith("{*}", this.pos)) {
      const n = s[this.pos + 3];
      if (n !== undefined && !isBlank(n) && n !== "\n" && n !== ";" && !(inBracket && n === "]")) {
        expand = true;
        this.pos += 3;
      }
    }
    const c = s[this.pos];
    if (c === "{") {
      const text = this.parseBraced();
      this.checkWordEnd(inBracket, "close-brace");
      return { parts: [{ k: "t", s: text }], expand, line, braced: text };
    }
    if (c === '"') {
      const open = this.pos;
      this.pos++;
      const parts = this.parseParts((ch) => ch === '"');
      if (this.pos >= s.length) throw this.err('missing "', open);
      this.pos++;
      this.checkWordEnd(inBracket, "close-quote");
      return { parts, expand, line };
    }
    const parts = this.parseParts((ch, i) => isBlank(ch) || ch === "\n" || ch === ";" || (inBracket && ch === "]") || (ch === "\\" && s[i + 1] === "\n"));
    return { parts, expand, line };
  }

  private checkWordEnd(inBracket: boolean, what: string) {
    const s = this.src;
    const c = s[this.pos];
    if (c === undefined || isBlank(c) || c === "\n" || c === ";" || (inBracket && c === "]") || (c === "\\" && s[this.pos + 1] === "\n")) return;
    throw this.err(`extra characters after ${what}`);
  }

  /** At "{": the braced text, with backslash-newline (and the blanks after it) turned into one space. */
  parseBraced(): string {
    const s = this.src;
    const open = this.pos;
    let depth = 1, p = this.pos + 1, seg = p, out = "";
    while (p < s.length) {
      const ch = s[p];
      if (ch === "\\") {
        if (s[p + 1] === "\n") {
          out += s.slice(seg, p) + " ";
          p += 2;
          while (isBlank(s[p])) p++;
          seg = p;
          continue;
        }
        p += 2;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        out += s.slice(seg, p);
        this.pos = p + 1;
        return out;
      }
      p++;
    }
    throw this.err("missing close-brace", open);
  }

  /** Text with backslash, $ and [ ] substitutions, up to `stop` (not consumed) or the end. */
  parseParts(stop: (ch: string, i: number) => boolean): Part[] {
    const s = this.src;
    const parts: Part[] = [];
    let text = "";
    while (this.pos < s.length) {
      const ch = s[this.pos];
      if (stop(ch, this.pos)) break;
      if (ch === "\\") {
        text += this.backslash();
        continue;
      }
      if (ch === "$") {
        const v = this.parseVar();
        if (v) {
          if (text) parts.push({ k: "t", s: text });
          text = "";
          parts.push(v);
        } else {
          text += "$";
          this.pos++;
        }
        continue;
      }
      if (ch === "[") {
        if (text) parts.push({ k: "t", s: text });
        text = "";
        this.pos++;
        parts.push({ k: "c", script: this.parseScript(true) });
        continue;
      }
      text += ch;
      this.pos++;
    }
    if (text || !parts.length) parts.push({ k: "t", s: text });
    return parts;
  }

  /** At a backslash: the character(s) it stands for. */
  backslash(): string {
    const s = this.src;
    const n = s[this.pos + 1];
    if (n === undefined) {
      this.pos++;
      return "\\";
    }
    this.pos += 2;
    switch (n) {
      case "a": return "\x07";
      case "b": return "\b";
      case "f": return "\f";
      case "n": return "\n";
      case "r": return "\r";
      case "t": return "\t";
      case "v": return "\v";
      case "\n":
        while (isBlank(s[this.pos])) this.pos++;
        return " ";
      case "x": case "u": case "U": {
        const max = n === "x" ? 2 : n === "u" ? 4 : 8;
        let h = "";
        while (h.length < max && /[0-9a-fA-F]/.test(s[this.pos] ?? "")) h += s[this.pos++];
        return h ? String.fromCodePoint(parseInt(h, 16)) : n;
      }
      default:
        if (n >= "0" && n <= "7") {
          let o = n;
          while (o.length < 3 && /[0-7]/.test(s[this.pos] ?? "")) o += s[this.pos++];
          return String.fromCharCode(parseInt(o, 8) & 0xff);
        }
        return n;
    }
  }

  /** At "$": a variable reference, or null when no name follows (a literal "$"). */
  parseVar(): Part | null {
    const s = this.src;
    let p = this.pos + 1;
    if (s[p] === "{") {
      const end = s.indexOf("}", p + 1);
      if (end < 0) throw this.err("missing close-brace for variable name");
      this.pos = end + 1;
      return { k: "v", name: s.slice(p + 1, end) };
    }
    const start = p;
    while (p < s.length) {
      const c = s[p];
      if (/[A-Za-z0-9_]/.test(c)) p++;
      else if (c === ":" && s[p + 1] === ":") {
        p += 2;
        while (s[p] === ":") p++;
      } else break;
    }
    if (p === start) return null;
    const name = s.slice(start, p);
    this.pos = p;
    if (s[this.pos] === "(") {
      const open = this.pos;
      this.pos++;
      const index = this.parseParts((ch) => ch === ")");
      if (this.pos >= s.length) throw this.err("missing )", open);
      this.pos++;
      return { k: "v", name, index };
    }
    return { k: "v", name };
  }
}

// ---------- lists ----------

/** The elements of a Tcl list. */
export function parseList(text: string): string[] {
  const out: string[] = [];
  const s = text;
  let i = 0;
  const space = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v";
  while (i < s.length) {
    while (space(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === "{") {
      let depth = 1, j = i + 1;
      while (j < s.length && depth) {
        if (s[j] === "\\") j++;
        else if (s[j] === "{") depth++;
        else if (s[j] === "}") depth--;
        j++;
      }
      if (depth) throw new TclError("unmatched open brace in list");
      out.push(s.slice(i + 1, j - 1).replace(/\\\n[ \t]*/g, " "));
      if (j < s.length && !space(s[j])) throw new TclError(`list element in braces followed by "${s.slice(j, j + 10).split(/\s/)[0]}" instead of space`);
      i = j;
    } else if (s[i] === '"') {
      const p = new Parser(s);
      p.pos = i + 1;
      let val = "";
      while (p.pos < s.length && s[p.pos] !== '"') {
        if (s[p.pos] === "\\") val += p.backslash();
        else val += s[p.pos++];
      }
      if (p.pos >= s.length) throw new TclError("unmatched open quote in list");
      p.pos++;
      if (p.pos < s.length && !space(s[p.pos])) throw new TclError(`list element in quotes followed by "${s.slice(p.pos, p.pos + 10).split(/\s/)[0]}" instead of space`);
      out.push(val);
      i = p.pos;
    } else {
      const p = new Parser(s);
      p.pos = i;
      let val = "";
      while (p.pos < s.length && !space(s[p.pos])) {
        if (s[p.pos] === "\\") val += p.backslash();
        else val += s[p.pos++];
      }
      out.push(val);
      i = p.pos;
    }
  }
  return out;
}

const SPECIAL = /[\s{}[\]$"\\;]/;

/** One list element, quoted so that `parseList` gives it back. */
export function listElement(e: string): string {
  if (e === "") return "{}";
  if (!SPECIAL.test(e) && e[0] !== "#") return e;
  let depth = 0, ok = true;
  for (let i = 0; i < e.length; i++) {
    const c = e[i];
    if (c === "\\") {
      if (i === e.length - 1) ok = false;
      i++;
    } else if (c === "{") depth++;
    else if (c === "}" && --depth < 0) {
      ok = false;
      break;
    }
  }
  if (ok && depth === 0) return `{${e}}`;
  return e.replace(/[\s{}[\]$"\\;]/g, (c) => (c === "\n" ? "\\n" : c === "\t" ? "\\t" : c === "\r" ? "\\r" : c === "\f" ? "\\f" : c === "\v" ? "\\v" : `\\${c}`)).replace(/^#/, "\\#");
}

export const formatList = (items: string[]) => items.map(listElement).join(" ");

// ---------- numbers ----------

type Val = { t: "i"; v: number } | { t: "d"; v: number } | { t: "s"; v: string };

const INT_RE = /^\s*([+-]?)(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|\d+)\s*$/;
const DBL_RE = /^\s*[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|inf(?:inity)?|nan)\s*$/i;

function parseIntStr(s: string): number | null {
  const m = INT_RE.exec(s);
  if (!m) return null;
  const body = m[2];
  const lower = body.toLowerCase();
  const v = lower.startsWith("0x") ? parseInt(body.slice(2), 16) : lower.startsWith("0b") ? parseInt(body.slice(2), 2) : lower.startsWith("0o") ? parseInt(body.slice(2), 8) : parseInt(body, 10);
  return m[1] === "-" ? -v : v;
}

/** A string as an expr operand: an integer, a double, or the string itself. */
function numeric(s: string): Val {
  const i = parseIntStr(s);
  if (i !== null) return { t: "i", v: i };
  if (DBL_RE.test(s)) {
    const t = s.trim().toLowerCase().replace(/^\+/, "");
    const v = /inf/.test(t) ? (t.startsWith("-") ? -Infinity : Infinity) : /nan/.test(t) ? NaN : Number(t);
    return { t: "d", v };
  }
  return { t: "s", v: s };
}

/** A double as Tcl prints it (shortest form that reads back; "1.0", "1e+20", "1.5e-07"). */
export function formatDouble(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (!Number.isFinite(v)) return v > 0 ? "Inf" : "-Inf";
  if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
  const exp = Math.floor(Math.log10(Math.abs(v)));
  let s: string;
  if (exp < -4 || exp > 16) {
    s = v.toExponential();
    s = s.replace(/e([+-])(\d)$/, "e$10$2");
  } else {
    s = String(v);
    if (/e/.test(s)) s = v.toFixed(Math.max(0, -exp + 16)).replace(/0+$/, "");
    if (!/[.e]/.test(s)) s += ".0";
    if (s.endsWith(".")) s += "0";
  }
  return s;
}

const valStr = (x: Val): string => (x.t === "i" ? String(x.v) : x.t === "d" ? formatDouble(x.v) : x.v);

const TRUE_WORDS = new Set(["1", "true", "yes", "on", "t", "tr", "tru", "y", "ye", "o"]);
const FALSE_WORDS = new Set(["0", "false", "no", "off", "f", "fa", "fal", "fals", "n", "of"]);

/** Tcl's boolean of a string: a number (non-zero is true) or true/false/yes/no/on/off. */
export function tclBool(s: string): boolean {
  const n = numeric(s);
  if (n.t !== "s") return n.v !== 0;
  const w = s.trim().toLowerCase();
  if (w !== "o" && TRUE_WORDS.has(w)) return true;
  if (FALSE_WORDS.has(w)) return false;
  throw new TclError(`expected boolean value but got "${s}"`);
}

function toInt(s: string): number {
  const i = parseIntStr(s);
  if (i === null) throw new TclError(`expected integer but got "${s}"`);
  return i;
}

function toNumber(s: string): number {
  const n = numeric(s);
  if (n.t === "s") throw new TclError(`expected floating-point number but got "${s}"`);
  return n.v;
}

/** An index into a list or string: N, end, end-N, end+N, N+M, N-M. */
function parseIndex(s: string, len: number): number {
  const t = s.trim();
  let m = /^end(?:([+-])(\d+))?$/.exec(t);
  if (m) return len - 1 + (m[1] ? (m[1] === "-" ? -1 : 1) * Number(m[2]) : 0);
  m = /^([+-]?\d+)(?:([+-])(\d+))?$/.exec(t);
  if (m) return Number(m[1]) + (m[2] ? (m[2] === "-" ? -1 : 1) * Number(m[3]) : 0);
  throw new TclError(`bad index "${s}": must be integer?[+-]integer? or end?[+-]integer?`);
}

// ---------- glob ----------

const globCache = new Map<string, RegExp>();
export function globMatch(pattern: string, s: string, nocase = false): boolean {
  const key = (nocase ? "i:" : "c:") + pattern;
  let re = globCache.get(key);
  if (!re) {
    let r = "^";
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern[i];
      if (c === "*") r += "[\\s\\S]*";
      else if (c === "?") r += "[\\s\\S]";
      else if (c === "\\" && i + 1 < pattern.length) r += pattern[++i].replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
      else if (c === "[") {
        const end = pattern.indexOf("]", i + 1);
        if (end < 0) {
          r += "\\[";
          continue;
        }
        const body = pattern.slice(i + 1, end).replace(/[\\\]^]/g, "\\$&");
        r += `[${body}]`;
        i = end;
      } else r += c.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
    }
    re = new RegExp(r + "$", nocase ? "i" : "");
    if (globCache.size > 500) globCache.clear();
    globCache.set(key, re);
  }
  return re.test(s);
}

// ---------- format ----------

function padTo(s: string, width: number, left: boolean, zero: boolean): string {
  if (s.length >= width) return s;
  if (left) return s + " ".repeat(width - s.length);
  if (zero) {
    const sign = /^[+\- ]/.test(s) ? s[0] : "";
    const body = sign ? s.slice(1) : s;
    const pre = /^0[xX]/.test(body) ? body.slice(0, 2) : "";
    return sign + pre + "0".repeat(width - s.length) + body.slice(pre.length);
  }
  return " ".repeat(width - s.length) + s;
}

function expFix(s: string): string {
  return s.replace(/e([+-])(\d)$/, "e$10$2");
}

function formatG(v: number, prec: number, alt: boolean, upper: boolean): string {
  if (!Number.isFinite(v)) return Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf";
  const P = prec === 0 ? 1 : prec;
  if (v === 0) return alt ? (0).toFixed(P - 1) : "0";
  const X = Number(v.toExponential(P - 1).split("e")[1]);
  let s: string;
  if (P > X && X >= -4) {
    s = v.toFixed(P - 1 - X);
    if (!alt && s.includes(".")) s = s.replace(/\.?0+$/, "");
  } else {
    s = v.toExponential(P - 1);
    if (!alt) s = s.replace(/\.?0+e/, "e");
    s = expFix(s);
  }
  return upper ? s.toUpperCase() : s;
}

/** Tcl's `format`: %d %i %u %x %X %o %c %s %f %e %E %g %G %%, with flags, width and precision (and *). */
export function tclFormat(fmt: string, args: string[]): string {
  let ai = 0;
  const next = () => {
    if (ai >= args.length) throw new TclError("not enough arguments for all format specifiers");
    return args[ai++];
  };
  return fmt.replace(/%(?:(\d+)\$)?([-+ 0#]*)(\d+|\*)?(?:\.(\d+|\*)?)?(?:ll|l|h|z|t|j|q|L)?([diouxXcsfeEgGbaA%])?/g, (m, pos: string | undefined, flags: string, w: string | undefined, p: string | undefined, conv: string | undefined) => {
    if (!conv) throw new TclError(`format string ended in middle of field specifier`);
    if (conv === "%") return "%";
    if (pos) ai = Number(pos) - 1;
    const width = w === "*" ? toInt(next()) : w ? Number(w) : 0;
    const precRaw = p === "*" ? String(toInt(next())) : p;
    const prec = precRaw !== undefined ? Number(precRaw || 0) : m.includes(".") ? 0 : undefined;
    const left = flags.includes("-") || width < 0;
    const zero = flags.includes("0") && !left;
    const plus = flags.includes("+"), space = flags.includes(" "), alt = flags.includes("#");
    const sign = (v: number, s: string) => (v < 0 || Object.is(v, -0) ? s : plus ? "+" + s : space ? " " + s : s);
    const arg = next();
    let out: string;
    switch (conv) {
      case "d": case "i": {
        const n = numeric(arg);
        if (n.t !== "i") throw new TclError(`expected integer but got "${arg}"`);
        out = sign(n.v, String(n.v));
        break;
      }
      case "u": {
        const n = toInt(arg);
        out = n < 0 ? BigInt.asUintN(64, BigInt(n)).toString() : String(n);
        break;
      }
      case "x": case "X": case "o": case "b": {
        const n = toInt(arg);
        const base = conv === "o" ? 8 : conv === "b" ? 2 : 16;
        out = (n < 0 ? BigInt.asUintN(64, BigInt(n)) : BigInt(n)).toString(base);
        if (conv === "X") out = out.toUpperCase();
        if (alt && n !== 0) out = (conv === "o" ? "0" : conv === "b" ? "0b" : conv === "X" ? "0X" : "0x") + out;
        break;
      }
      case "c": out = String.fromCodePoint(toInt(arg)); break;
      case "s": out = prec !== undefined ? arg.slice(0, prec) : arg; break;
      case "f": {
        const v = toNumber(arg);
        out = Number.isFinite(v) ? sign(v, Math.abs(v).toFixed(prec ?? 6).replace(/^/, v < 0 ? "-" : "")) : String(v);
        if (alt && !out.includes(".")) out += ".";
        break;
      }
      case "e": case "E": {
        const v = toNumber(arg);
        out = sign(v, expFix(v.toExponential(prec ?? 6)));
        if (conv === "E") out = out.toUpperCase();
        break;
      }
      case "g": case "G": {
        const v = toNumber(arg);
        out = sign(v, formatG(v, prec ?? 6, alt, conv === "G"));
        break;
      }
      case "a": case "A": out = String(toNumber(arg)); break;
      default: out = m;
    }
    return padTo(out, Math.abs(width), left, zero && conv !== "s" && conv !== "c");
  });
}

// ---------- expr ----------

type Node =
  | { t: "lit"; v: Val }
  | { t: "sub"; parts: Part[]; quoted: boolean }
  | { t: "un"; op: string; a: Node }
  | { t: "bin"; op: string; a: Node; b: Node }
  | { t: "tern"; c: Node; a: Node; b: Node }
  | { t: "fn"; name: string; args: Node[] };

const BIN_PREC: Record<string, number> = {
  "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5,
  "==": 6, "!=": 6, eq: 6, ne: 6, in: 6, ni: 6,
  "<": 7, ">": 7, "<=": 7, ">=": 7, lt: 7, gt: 7, le: 7, ge: 7,
  "<<": 8, ">>": 8, "+": 9, "-": 9, "*": 10, "/": 10, "%": 10, "**": 12,
};
const OPS = ["**", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "+", "-", "*", "/", "%", "<", ">", "&", "|", "^", "!", "~", "?", ":", "(", ")", ","];

class ExprParser {
  p: Parser;
  src: string;
  constructor(src: string) {
    this.src = src;
    this.p = new Parser(src);
  }
  get s() {
    return this.src;
  }
  err(msg: string): TclError {
    return new TclError(`${msg} in expression "${this.src.length > 60 ? this.src.slice(0, 60) + "..." : this.src}"`);
  }
  skip() {
    while (this.p.pos < this.s.length && /\s/.test(this.s[this.p.pos])) this.p.pos++;
  }
  peekOp(): string | null {
    this.skip();
    const s = this.s, i = this.p.pos;
    for (const w of ["eq", "ne", "in", "ni", "lt", "gt", "le", "ge"]) if (s.startsWith(w, i) && !/[A-Za-z0-9_]/.test(s[i + 2] ?? "")) return w;
    for (const o of OPS) if (s.startsWith(o, i)) return o;
    return null;
  }
  parse(): Node {
    const n = this.ternary();
    this.skip();
    if (this.p.pos < this.s.length) throw this.err(`syntax error: unexpected "${this.s.slice(this.p.pos, this.p.pos + 10)}"`);
    return n;
  }
  ternary(): Node {
    const c = this.binary(1);
    if (this.peekOp() === "?") {
      this.p.pos++;
      const a = this.ternary();
      if (this.peekOp() !== ":") throw this.err('missing ":" in ternary');
      this.p.pos++;
      const b = this.ternary();
      return { t: "tern", c, a, b };
    }
    return c;
  }
  binary(min: number): Node {
    let a = this.unary();
    for (;;) {
      const op = this.peekOp();
      const prec = op ? BIN_PREC[op] : undefined;
      if (!op || prec === undefined || prec < min) return a;
      this.p.pos += op.length;
      const b = op === "**" ? this.binary(prec) : this.binary(prec + 1);
      a = { t: "bin", op, a, b };
    }
  }
  unary(): Node {
    const op = this.peekOp();
    if (op === "-" || op === "+" || op === "!" || op === "~") {
      this.p.pos++;
      return { t: "un", op, a: this.unary() };
    }
    return this.primary();
  }
  primary(): Node {
    this.skip();
    const s = this.s;
    const c = s[this.p.pos];
    if (c === undefined) throw this.err("missing operand");
    if (c === "(") {
      this.p.pos++;
      const n = this.ternary();
      if (this.peekOp() !== ")") throw this.err('missing ")"');
      this.p.pos++;
      return n;
    }
    if (c === "$") {
      const v = this.p.parseVar();
      if (!v) throw this.err('syntax error: "$" without a variable name');
      return { t: "sub", parts: [v], quoted: false };
    }
    if (c === "[") {
      this.p.pos++;
      return { t: "sub", parts: [{ k: "c", script: this.p.parseScript(true) }], quoted: false };
    }
    if (c === '"') {
      this.p.pos++;
      const parts = this.p.parseParts((ch) => ch === '"');
      if (this.p.pos >= s.length) throw this.err('missing "');
      this.p.pos++;
      return { t: "sub", parts, quoted: true };
    }
    if (c === "{") {
      const text = this.p.parseBraced();
      return { t: "lit", v: { t: "s", v: text } };
    }
    const num = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(s.slice(this.p.pos));
    if (num) {
      this.p.pos += num[0].length;
      return { t: "lit", v: numeric(num[0]) };
    }
    const id = /^[A-Za-z_][A-Za-z0-9_:]*/.exec(s.slice(this.p.pos));
    if (id) {
      this.p.pos += id[0].length;
      this.skip();
      if (s[this.p.pos] === "(") {
        this.p.pos++;
        const args: Node[] = [];
        if (this.peekOp() === ")") this.p.pos++;
        else
          for (;;) {
            args.push(this.ternary());
            const o = this.peekOp();
            if (o === ",") this.p.pos++;
            else if (o === ")") {
              this.p.pos++;
              break;
            } else throw this.err(`missing ")" after the arguments of ${id[0]}`);
          }
        return { t: "fn", name: id[0], args };
      }
      const w = id[0].toLowerCase();
      if (["true", "yes", "on"].includes(w)) return { t: "lit", v: { t: "s", v: id[0] } };
      if (["false", "no", "off"].includes(w)) return { t: "lit", v: { t: "s", v: id[0] } };
      if (w === "inf" || w === "nan") return { t: "lit", v: numeric(w) };
      throw this.err(`invalid bareword "${id[0]}"`);
    }
    throw this.err(`syntax error: unexpected "${c}"`);
  }
}

const isNum = (x: Val): x is { t: "i" | "d"; v: number } => x.t !== "s";

// ---------- variables and frames ----------

interface Var {
  value?: string;
  arr?: Map<string, string>;
}

class Frame {
  vars = new Map<string, Var>();
  name: string | null;
  level: number;
  constructor(name: string | null, level: number) {
    this.name = name;
    this.level = level;
  }
}

interface Proc {
  params: [string, string | undefined][];
  body: string;
  bodyLine?: number;
}

const short = (s: string) => (s.length > 150 ? s.slice(0, 150) + "..." : s);

// ---------- the interpreter ----------

export class Tcl {
  commands = new Map<string, TclCommand>();
  procs = new Map<string, Proc>();
  globals = new Frame(null, 0);
  frame: Frame = this.globals;
  host: TclHost;
  private steps = 0;
  private depth = 0;
  private cache = new Map<string, Cmd[]>();
  private exprCache = new Map<string, Node>();
  private cur: { cmd: Cmd; base?: number } | null = null;
  /** The file the outermost script came from (for messages). */
  file?: string;

  constructor(host: TclHost = {}) {
    this.host = host;
    registerBuiltins(this);
  }

  register(name: string, fn: TclCommand) {
    this.commands.set(name, fn);
  }

  /** Writes to the host's output, as `puts` does. */
  puts(text: string, stream: "stdout" | "stderr" = "stdout", newline = true) {
    this.host.out?.(text, stream, newline);
  }

  get fs(): TclFs {
    if (!this.host.fs) throw new TclError("This Tcl has no file access here. Run the script from the command line (node tools/cli.ts script) to read and write files.");
    return this.host.fs;
  }

  /** Runs a script; throws a TclError with the line it failed on. `exit` ends it early. */
  eval(script: string, opts: { file?: string } = {}): string {
    this.file = opts.file ?? this.file;
    this.steps = 0;
    try {
      return this.evalSrc(script, 1, opts.file ? `file "${opts.file}"` : undefined);
    } catch (e) {
      if (e instanceof Exit) return "";
      if (e instanceof Control) {
        if (e.code === RETURN) return e.value;
        throw new TclError(`invoked "${e.code === BREAK ? "break" : "continue"}" outside of a loop`);
      }
      if (e instanceof TclError) {
        if (opts.file && !e.file) e.file = opts.file;
        throw e;
      }
      throw e;
    }
  }

  /** Runs a script and reports instead of throwing. */
  run(script: string, opts: { file?: string } = {}): { ok: true; result: string } | { ok: false; error: string; line?: number; errorInfo: string } {
    try {
      return { ok: true, result: this.eval(script, opts) };
    } catch (e) {
      if (e instanceof TclError) return { ok: false, error: e.message, ...(e.line !== undefined ? { line: e.line } : {}), errorInfo: e.errorInfo };
      const err = e as Error;
      return { ok: false, error: err.message, errorInfo: err.stack ?? err.message };
    }
  }

  parse(src: string): Cmd[] {
    let c = this.cache.get(src);
    if (!c) {
      c = new Parser(src).parseScript(false);
      if (this.cache.size > 2000) this.cache.clear();
      this.cache.set(src, c);
    }
    return c;
  }

  /** Evaluates script text; `base` is the line of the outer script its first line is on, when known. */
  evalSrc(src: string, base?: number, ctx?: string): string {
    let cmds: Cmd[];
    try {
      cmds = this.parse(src);
    } catch (e) {
      if (e instanceof TclError && e.line !== undefined) {
        const rel = e.line;
        e.trace.push(`    (${ctx ?? "script"} line ${rel})`);
        e.line = base !== undefined ? base + rel - 1 : undefined;
        e.traced = true;
      }
      throw e;
    }
    return this.evalCmds(cmds, base, ctx);
  }

  private evalCmds(cmds: Cmd[], base?: number, ctx?: string): string {
    let result = "";
    for (const cmd of cmds) {
      try {
        const argv: string[] = [];
        for (const w of cmd.words) {
          const v = w.braced !== undefined ? w.braced : this.subst(w.parts, base);
          if (w.expand) argv.push(...parseList(v));
          else argv.push(v);
        }
        if (!argv.length) continue;
        this.cur = { cmd, base };
        result = this.invoke(argv);
      } catch (e) {
        if (e instanceof TclError) {
          e.trace.push(e.traced ? `    invoked from within\n"${short(cmd.src)}"` : `    while executing\n"${short(cmd.src)}"`);
          e.traced = true;
          if (ctx) e.trace.push(`    (${ctx} line ${cmd.line})`);
          if (e.line === undefined && base !== undefined) e.line = base + cmd.line - 1;
        }
        throw e;
      }
    }
    return result;
  }

  /** Backslash, variable and command substitution over a whole string (`subst`). */
  substText(s: string): string {
    return this.subst(new Parser(s).parseParts(() => false));
  }

  private subst(parts: Part[], base?: number): string {
    if (parts.length === 1) return this.part(parts[0], base);
    let s = "";
    for (const p of parts) s += this.part(p, base);
    return s;
  }

  private part(p: Part, base?: number): string {
    if (p.k === "t") return p.s;
    if (p.k === "v") return this.getVar(p.name, p.index ? this.subst(p.index, base) : undefined);
    return this.evalCmds(p.script, base);
  }

  /** The line in the outer script of each argument of the command now running (braced words only). */
  argLines(): (number | undefined)[] {
    const c = this.cur;
    if (!c || c.base === undefined || c.cmd.words.some((w) => w.expand)) return [];
    return c.cmd.words.map((w) => (w.braced !== undefined ? c.base! + w.line - 1 : undefined));
  }

  /** Counts one step (a command, or a loop's round); stops a script that never ends. */
  tick() {
    const max = this.host.maxSteps ?? 5_000_000;
    if (++this.steps > max) throw new TclError(`The script ran more than ${max.toLocaleString("en")} commands and was stopped. Check its loops for one that never ends, then run it again.`);
  }

  invoke(argv: string[]): string {
    const name = argv[0].startsWith("::") ? argv[0].slice(2) : argv[0];
    const fn = this.commands.get(name);
    if (!fn) {
      const unknown = this.commands.get("unknown");
      if (unknown) return unknown(["unknown", ...argv], this);
      throw new TclError(`invalid command name "${argv[0]}"`);
    }
    this.tick();
    if (this.depth > 400) throw new TclError("too many nested evaluations (infinite loop?)");
    this.depth++;
    try {
      return fn(argv, this);
    } catch (e) {
      if (e instanceof RangeError) throw new TclError("too many nested evaluations (infinite loop?)");
      throw e;
    } finally {
      this.depth--;
    }
  }

  // ----- variables -----

  private resolve(name: string, create: boolean): Var | undefined {
    let frame = this.frame;
    let n = name;
    if (n.startsWith("::")) {
      frame = this.globals;
      n = n.replace(/^:+/, "");
    }
    let v = frame.vars.get(n);
    if (!v && create) {
      v = {};
      frame.vars.set(n, v);
    }
    return v;
  }

  /** Splits "a(b)" into the array and element names. */
  private static split(name: string, index?: string): [string, string | undefined] {
    if (index !== undefined) return [name, index];
    const m = /^([^(]*)\((.*)\)$/s.exec(name);
    return m ? [m[1], m[2]] : [name, undefined];
  }

  getVar(name: string, index?: string): string {
    const [n, i] = Tcl.split(name, index);
    const v = this.resolve(n, false);
    const shown = i !== undefined ? `${n}(${i})` : n;
    if (i !== undefined) {
      if (!v || (!v.arr && v.value === undefined)) throw new TclError(`can't read "${shown}": no such variable`);
      if (!v.arr) throw new TclError(`can't read "${shown}": variable isn't array`);
      const x = v.arr.get(i);
      if (x === undefined) throw new TclError(`can't read "${shown}": no such element in array`);
      return x;
    }
    if (!v || (v.value === undefined && !v.arr)) throw new TclError(`can't read "${shown}": no such variable`);
    if (v.arr) throw new TclError(`can't read "${shown}": variable is array`);
    return v.value!;
  }

  hasVar(name: string): boolean {
    const [n, i] = Tcl.split(name);
    const v = this.resolve(n, false);
    if (!v) return false;
    if (i !== undefined) return !!v.arr?.has(i);
    return v.value !== undefined || !!v.arr;
  }

  setVar(name: string, value: string, index?: string): string {
    const [n, i] = Tcl.split(name, index);
    const v = this.resolve(n, true)!;
    if (i !== undefined) {
      if (v.value !== undefined) throw new TclError(`can't set "${n}(${i})": variable isn't array`);
      (v.arr ??= new Map()).set(i, value);
    } else {
      if (v.arr) throw new TclError(`can't set "${n}": variable is array`);
      v.value = value;
    }
    return value;
  }

  unsetVar(name: string, quiet = false) {
    const [n, i] = Tcl.split(name);
    const v = this.resolve(n, false);
    if (!v || (v.value === undefined && !v.arr) || (i !== undefined && !v.arr?.has(i))) {
      if (quiet) return;
      throw new TclError(`can't unset "${name}": no such ${i !== undefined && v?.arr ? "element in array" : "variable"}`);
    }
    if (i !== undefined) v.arr!.delete(i);
    else {
      v.value = undefined;
      v.arr = undefined;
    }
  }

  /** The array of a variable (created when missing), for `array set`. */
  arrayOf(name: string, create: boolean): Map<string, string> | undefined {
    const v = this.resolve(name, create);
    if (!v) return undefined;
    if (v.value !== undefined) {
      if (create) throw new TclError(`can't array set "${name}": variable isn't array`);
      return undefined;
    }
    if (!v.arr && create) v.arr = new Map();
    return v.arr;
  }

  /** Makes `local` in this frame the same variable as `other` in `frame` (upvar / global). */
  link(frame: Frame, other: string, local: string) {
    let n = other, f = frame;
    if (n.startsWith("::")) {
      f = this.globals;
      n = n.replace(/^:+/, "");
    }
    let v = f.vars.get(n);
    if (!v) {
      v = {};
      f.vars.set(n, v);
    }
    if (f === this.frame && n === local) return;
    this.frame.vars.set(local, v);
  }

  /** The frame `level` names (as upvar and uplevel take it: 1, #0, ...). */
  frameAt(level: string): Frame {
    const stack = this.stack;
    let target: number;
    if (level.startsWith("#")) target = Number(level.slice(1));
    else target = this.frame.level - Number(level);
    if (!Number.isInteger(target) || target < 0 || target > this.frame.level) throw new TclError(`bad level "${level}"`);
    return stack[target];
  }

  stack: Frame[] = [this.globals];

  callProc(name: string, p: Proc, argv: string[]): string {
    const frame = new Frame(name, this.stack.length);
    const args = argv.slice(1);
    const usage = () => new TclError(`wrong # args: should be "${[name, ...p.params.map(([n, d]) => (n === "args" ? "?arg ...?" : d !== undefined ? `?${n}?` : n))].join(" ")}"`);
    for (let i = 0; i < p.params.length; i++) {
      const [pn, def] = p.params[i];
      if (pn === "args" && i === p.params.length - 1) {
        frame.vars.set("args", { value: formatList(args.slice(i)) });
        args.length = Math.min(args.length, i);
        break;
      }
      if (i < args.length) frame.vars.set(pn, { value: args[i] });
      else if (def !== undefined) frame.vars.set(pn, { value: def });
      else throw usage();
    }
    if (args.length > p.params.length && !(p.params.length && p.params[p.params.length - 1][0] === "args")) throw usage();
    const saved = this.frame;
    this.stack.push(frame);
    this.frame = frame;
    try {
      return this.evalSrc(p.body, p.bodyLine, `procedure "${name}"`);
    } catch (e) {
      if (e instanceof Control) {
        if (e.code === RETURN) {
          if (e.level > 1) throw new Control(e.code, e.value, e.level - 1);
          return e.value;
        }
        throw new TclError(`invoked "${e.code === BREAK ? "break" : "continue"}" outside of a loop`);
      }
      throw e;
    } finally {
      this.stack.pop();
      this.frame = saved;
    }
  }

  /** Runs `script` in frame `f` (uplevel). */
  inFrame<T>(f: Frame, fn: () => T): T {
    const saved = this.frame, savedStack = this.stack;
    this.frame = f;
    this.stack = savedStack.slice(0, f.level + 1);
    try {
      return fn();
    } finally {
      this.frame = saved;
      this.stack = savedStack;
    }
  }

  // ----- expr -----

  expr(src: string): string {
    return valStr(this.exprVal(src));
  }

  exprBool(src: string): boolean {
    const v = this.exprVal(src);
    return isNum(v) ? v.v !== 0 : tclBool(v.v);
  }

  private exprVal(src: string): Val {
    let n = this.exprCache.get(src);
    if (!n) {
      n = new ExprParser(src).parse();
      if (this.exprCache.size > 2000) this.exprCache.clear();
      this.exprCache.set(src, n);
    }
    return this.evalNode(n);
  }

  private operand(x: Val, op: string): { t: "i" | "d"; v: number } {
    if (isNum(x)) return x;
    const n = numeric(x.v);
    if (isNum(n)) return n;
    throw new TclError(`can't use ${x.v === "" ? "empty string" : `non-numeric string "${x.v}"`} as operand of "${op}"`);
  }

  private boolOf(x: Val): boolean {
    if (isNum(x)) return x.v !== 0;
    return tclBool(x.v);
  }

  private evalNode(n: Node): Val {
    switch (n.t) {
      case "lit":
        return n.v;
      case "sub": {
        const s = this.subst(n.parts);
        return numeric(s);
      }
      case "un": {
        const a = this.evalNode(n.a);
        if (n.op === "!") return { t: "i", v: this.boolOf(a) ? 0 : 1 };
        const x = this.operand(a, n.op);
        if (n.op === "-") return { t: x.t, v: -x.v } as Val;
        if (n.op === "+") return x;
        if (x.t !== "i") throw new TclError(`can't use floating-point value as operand of "~"`);
        return { t: "i", v: ~x.v };
      }
      case "tern":
        return this.boolOf(this.evalNode(n.c)) ? this.evalNode(n.a) : this.evalNode(n.b);
      case "fn":
        return this.callFn(n.name, n.args.map((a) => this.evalNode(a)));
      case "bin": {
        const op = n.op;
        if (op === "&&") return { t: "i", v: this.boolOf(this.evalNode(n.a)) && this.boolOf(this.evalNode(n.b)) ? 1 : 0 };
        if (op === "||") return { t: "i", v: this.boolOf(this.evalNode(n.a)) || this.boolOf(this.evalNode(n.b)) ? 1 : 0 };
        const a = this.evalNode(n.a), b = this.evalNode(n.b);
        const bool = (v: boolean): Val => ({ t: "i", v: v ? 1 : 0 });
        switch (op) {
          case "eq": return bool(valStr(a) === valStr(b));
          case "ne": return bool(valStr(a) !== valStr(b));
          case "lt": return bool(valStr(a) < valStr(b));
          case "gt": return bool(valStr(a) > valStr(b));
          case "le": return bool(valStr(a) <= valStr(b));
          case "ge": return bool(valStr(a) >= valStr(b));
          case "in": return bool(parseList(valStr(b)).includes(valStr(a)));
          case "ni": return bool(!parseList(valStr(b)).includes(valStr(a)));
          case "==": case "!=": case "<": case ">": case "<=": case ">=": {
            const na = isNum(a) ? a : numeric(a.v), nb = isNum(b) ? b : numeric(b.v);
            let c: number;
            if (isNum(na) && isNum(nb)) c = na.v < nb.v ? -1 : na.v > nb.v ? 1 : na.v === nb.v ? 0 : NaN;
            else {
              const sa = valStr(a), sb = valStr(b);
              c = sa < sb ? -1 : sa > sb ? 1 : 0;
            }
            return bool(op === "==" ? c === 0 : op === "!=" ? c !== 0 : op === "<" ? c < 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0 : c >= 0);
          }
        }
        const x = this.operand(a, op), y = this.operand(b, op);
        const ints = x.t === "i" && y.t === "i";
        switch (op) {
          case "+": return { t: ints ? "i" : "d", v: x.v + y.v } as Val;
          case "-": return { t: ints ? "i" : "d", v: x.v - y.v } as Val;
          case "*": return { t: ints ? "i" : "d", v: x.v * y.v } as Val;
          case "/":
            if (ints) {
              if (y.v === 0) throw new TclError("divide by zero");
              return { t: "i", v: Math.floor(x.v / y.v) };
            }
            return { t: "d", v: x.v / y.v };
          case "%": {
            if (!ints) throw new TclError(`can't use floating-point value as operand of "%"`);
            if (y.v === 0) throw new TclError("divide by zero");
            const r = x.v % y.v;
            return { t: "i", v: r !== 0 && (r < 0) !== (y.v < 0) ? r + y.v : r };
          }
          case "**": {
            if (ints) {
              if (y.v < 0) {
                if (x.v === 0) throw new TclError("exponentiation of zero by negative power");
                return { t: "i", v: x.v === 1 ? 1 : x.v === -1 ? (y.v % 2 ? -1 : 1) : 0 };
              }
              return { t: "i", v: x.v ** y.v };
            }
            return { t: "d", v: x.v ** y.v };
          }
        }
        if (!ints) throw new TclError(`can't use floating-point value as operand of "${op}"`);
        switch (op) {
          case "&": return { t: "i", v: Number(BigInt(x.v) & BigInt(y.v)) };
          case "|": return { t: "i", v: Number(BigInt(x.v) | BigInt(y.v)) };
          case "^": return { t: "i", v: Number(BigInt(x.v) ^ BigInt(y.v)) };
          case "<<": return { t: "i", v: Number(BigInt(x.v) << BigInt(y.v)) };
          case ">>": return { t: "i", v: Number(BigInt(x.v) >> BigInt(y.v)) };
        }
        throw new TclError(`unknown operator "${op}"`);
      }
    }
  }

  private callFn(name: string, args: Val[]): Val {
    const nums = (k: number) => {
      if (args.length !== k) throw new TclError(`${args.length < k ? "too few" : "too many"} arguments for math function "${name}"`);
      return args.map((a) => this.operand(a, name));
    };
    const d = (v: number): Val => ({ t: "d", v });
    const f1 = (fn: (x: number) => number) => d(fn(nums(1)[0].v));
    switch (name) {
      case "abs": {
        const [x] = nums(1);
        return { t: x.t, v: Math.abs(x.v) } as Val;
      }
      case "int": case "wide": case "entier": return { t: "i", v: Math.trunc(nums(1)[0].v) };
      case "double": return d(nums(1)[0].v);
      case "round": {
        const v = nums(1)[0].v;
        return { t: "i", v: v < 0 ? -Math.round(-v) : Math.round(v) };
      }
      case "ceil": return f1(Math.ceil);
      case "floor": return f1(Math.floor);
      case "sqrt": return f1(Math.sqrt);
      case "exp": return f1(Math.exp);
      case "log": return f1(Math.log);
      case "log10": return f1(Math.log10);
      case "sin": return f1(Math.sin);
      case "cos": return f1(Math.cos);
      case "tan": return f1(Math.tan);
      case "asin": return f1(Math.asin);
      case "acos": return f1(Math.acos);
      case "atan": return f1(Math.atan);
      case "sinh": return f1(Math.sinh);
      case "cosh": return f1(Math.cosh);
      case "tanh": return f1(Math.tanh);
      case "isqrt": return { t: "i", v: Math.floor(Math.sqrt(nums(1)[0].v)) };
      case "bool": return { t: "i", v: this.boolOf(args[0] ?? { t: "s", v: "" }) ? 1 : 0 };
      case "pow": {
        const [x, y] = nums(2);
        return d(x.v ** y.v);
      }
      case "atan2": {
        const [y, x] = nums(2);
        return d(Math.atan2(y.v, x.v));
      }
      case "hypot": {
        const [x, y] = nums(2);
        return d(Math.hypot(x.v, y.v));
      }
      case "fmod": {
        const [x, y] = nums(2);
        return d(x.v % y.v);
      }
      case "min": case "max": {
        if (!args.length) throw new TclError(`too few arguments for math function "${name}"`);
        const xs = args.map((a) => this.operand(a, name));
        let best = xs[0];
        for (const x of xs.slice(1)) if (name === "min" ? x.v < best.v : x.v > best.v) best = x;
        return best;
      }
      case "rand": return d(Math.random());
    }
    throw new TclError(`invalid command name "tcl::mathfunc::${name}"`);
  }

  // ----- procs -----

  defineProc(name: string, params: string, body: string, bodyLine?: number) {
    const ps = parseList(params).map((p): [string, string | undefined] => {
      const l = parseList(p);
      if (l.length === 0 || l.length > 2) throw new TclError(`too many fields in argument specifier "${p}"`);
      return [l[0], l[1]];
    });
    const proc: Proc = { params: ps, body, ...(bodyLine !== undefined ? { bodyLine } : {}) };
    const n = name.replace(/^::/, "");
    this.procs.set(n, proc);
    this.commands.set(n, (argv) => this.callProc(n, proc, argv));
  }

  /** Runs a loop body: true when the loop must stop (break). */
  loopBody(body: string, line: number | undefined, ctx: string): boolean {
    this.tick();
    try {
      this.evalSrc(body, line, ctx);
    } catch (e) {
      if (e instanceof Control) {
        if (e.code === BREAK) return true;
        if (e.code === CONTINUE) return false;
      }
      throw e;
    }
    return false;
  }

  /** Throws Tcl's return/break/continue (for the built-ins). */
  static control(code: number, value = "", level = 1): never {
    throw new Control(code, value, level);
  }
  static exit(status = 0): never {
    throw new Exit(status);
  }
  static isControl(e: unknown): e is { code: number; value: string } {
    return e instanceof Control;
  }
}

// ---------- built-in commands ----------

/** `wrong # args` with the usage. */
export function wrongArgs(usage: string): TclError {
  return new TclError(`wrong # args: should be "${usage}"`);
}

function registerBuiltins(t: Tcl) {
  const reg = (name: string, fn: TclCommand) => t.register(name, fn);

  reg("set", (a, i) => {
    if (a.length === 2) return i.getVar(a[1]);
    if (a.length === 3) return i.setVar(a[1], a[2]);
    throw wrongArgs("set varName ?newValue?");
  });
  reg("unset", (a, i) => {
    let k = 1, quiet = false;
    while (k < a.length && a[k].startsWith("-")) {
      if (a[k] === "-nocomplain") quiet = true;
      else if (a[k] === "--") {
        k++;
        break;
      } else break;
      k++;
    }
    for (; k < a.length; k++) i.unsetVar(a[k], quiet);
    return "";
  });
  reg("incr", (a, i) => {
    if (a.length < 2 || a.length > 3) throw wrongArgs("incr varName ?increment?");
    const by = a.length === 3 ? toInt(a[2]) : 1;
    const cur = i.hasVar(a[1]) ? toInt(i.getVar(a[1])) : 0;
    return i.setVar(a[1], String(cur + by));
  });
  reg("append", (a, i) => {
    if (a.length < 2) throw wrongArgs("append varName ?value ...?");
    const cur = i.hasVar(a[1]) ? i.getVar(a[1]) : "";
    return i.setVar(a[1], cur + a.slice(2).join(""));
  });
  reg("lappend", (a, i) => {
    if (a.length < 2) throw wrongArgs("lappend varName ?value ...?");
    const cur = i.hasVar(a[1]) ? i.getVar(a[1]) : "";
    const add = formatList(a.slice(2));
    if (!cur.trim()) return i.setVar(a[1], add);
    parseList(cur);
    return i.setVar(a[1], add ? `${cur} ${add}` : cur);
  });
  reg("list", (a) => formatList(a.slice(1)));
  reg("llength", (a) => {
    if (a.length !== 2) throw wrongArgs("llength list");
    return String(parseList(a[1]).length);
  });
  reg("lindex", (a) => {
    if (a.length < 2) throw wrongArgs("lindex list ?index ...?");
    let v = a[1];
    const idx = a.length === 3 ? parseList(a[2]) : a.slice(2);
    for (const ix of idx) {
      const l = parseList(v);
      const k = parseIndex(ix, l.length);
      v = l[k] ?? "";
      if (k < 0 || k >= l.length) return "";
    }
    return v;
  });
  reg("lrange", (a) => {
    if (a.length !== 4) throw wrongArgs("lrange list first last");
    const l = parseList(a[1]);
    const f = Math.max(0, parseIndex(a[2], l.length)), e = Math.min(l.length - 1, parseIndex(a[3], l.length));
    return formatList(f > e ? [] : l.slice(f, e + 1));
  });
  reg("linsert", (a) => {
    if (a.length < 3) throw wrongArgs("linsert list index ?element ...?");
    const l = parseList(a[1]);
    let k = a[2].startsWith("end") ? parseIndex(a[2], l.length) + 1 : parseIndex(a[2], l.length);
    k = Math.max(0, Math.min(l.length, k));
    l.splice(k, 0, ...a.slice(3));
    return formatList(l);
  });
  reg("lreplace", (a) => {
    if (a.length < 4) throw wrongArgs("lreplace list first last ?element ...?");
    const l = parseList(a[1]);
    const f = Math.max(0, parseIndex(a[2], l.length));
    const e = parseIndex(a[3], l.length);
    const n = e < f ? 0 : Math.min(l.length, e + 1) - f;
    l.splice(Math.min(f, l.length), Math.max(0, n), ...a.slice(4));
    return formatList(l);
  });
  reg("lset", (a, i) => {
    if (a.length < 3) throw wrongArgs("lset listVar ?index? ?index ...? value");
    const idx = a.length === 4 ? parseList(a[2]) : a.slice(2, -1);
    const value = a[a.length - 1];
    const setIn = (list: string, ks: string[]): string => {
      if (!ks.length) return value;
      const l = parseList(list);
      const k = parseIndex(ks[0], l.length);
      if (k < 0 || k > l.length) throw new TclError("list index out of range");
      l[k] = setIn(l[k] ?? "", ks.slice(1));
      return formatList(l);
    };
    return i.setVar(a[1], setIn(i.getVar(a[1]), idx));
  });
  reg("lassign", (a, i) => {
    if (a.length < 2) throw wrongArgs("lassign list ?varName ...?");
    const l = parseList(a[1]);
    a.slice(2).forEach((n, k) => i.setVar(n, l[k] ?? ""));
    return formatList(l.slice(a.length - 2));
  });
  reg("lrepeat", (a) => {
    if (a.length < 2) throw wrongArgs("lrepeat count ?value ...?");
    const n = toInt(a[1]);
    if (n < 0) throw new TclError(`bad count "${a[1]}": must be integer >= 0`);
    // Bounded as a loop is: nothing to repeat is the empty list, and a list past a million items is refused.
    if (a.length === 2 || n === 0) return "";
    if (n * (a.length - 2) > 1_000_000) throw new TclError(`lrepeat ${a[1]} would make a list of ${n * (a.length - 2)} items (at most 1000000): repeat fewer times.`);
    const out: string[] = [];
    for (let k = 0; k < n; k++) out.push(...a.slice(2));
    return formatList(out);
  });
  reg("lreverse", (a) => {
    if (a.length !== 2) throw wrongArgs("lreverse list");
    return formatList(parseList(a[1]).reverse());
  });
  reg("lsearch", (a) => {
    let mode: "glob" | "exact" | "regexp" = "glob", all = false, inline = false, nocase = false, not = false, k = 1;
    for (; k < a.length - 2 && a[k].startsWith("-"); k++) {
      const o = a[k];
      if (o === "-exact") mode = "exact";
      else if (o === "-glob") mode = "glob";
      else if (o === "-regexp") mode = "regexp";
      else if (o === "-all") all = true;
      else if (o === "-inline") inline = true;
      else if (o === "-nocase") nocase = true;
      else if (o === "-not") not = true;
      else throw new TclError(`bad option "${o}": must be -all, -exact, -glob, -inline, -nocase, -not or -regexp`);
    }
    if (a.length - k !== 2) throw wrongArgs("lsearch ?-option ...? list pattern");
    const l = parseList(a[k]), pat = a[k + 1];
    const re = mode === "regexp" ? compileRegex(pat, nocase ? "i" : "") : null;
    const hit = (e: string) => (mode === "exact" ? (nocase ? e.toLowerCase() === pat.toLowerCase() : e === pat) : mode === "glob" ? globMatch(pat, e, nocase) : re!.test(e)) !== not;
    const found: number[] = [];
    for (let j = 0; j < l.length; j++)
      if (hit(l[j])) {
        found.push(j);
        if (!all) break;
      }
    if (inline) return all ? formatList(found.map((j) => l[j])) : found.length ? l[found[0]] : "";
    return all ? formatList(found.map(String)) : String(found[0] ?? -1);
  });
  reg("lsort", (a) => {
    let kind: "ascii" | "integer" | "real" | "dictionary" = "ascii", dec = false, unique = false, nocase = false, index: string | null = null, k = 1;
    for (; k < a.length - 1; k++) {
      const o = a[k];
      if (o === "-ascii") kind = "ascii";
      else if (o === "-integer") kind = "integer";
      else if (o === "-real") kind = "real";
      else if (o === "-dictionary") kind = "dictionary";
      else if (o === "-decreasing") dec = true;
      else if (o === "-increasing") dec = false;
      else if (o === "-unique") unique = true;
      else if (o === "-nocase") nocase = true;
      else if (o === "-index") index = a[++k];
      else throw new TclError(`bad option "${o}": must be -ascii, -decreasing, -dictionary, -increasing, -index, -integer, -nocase, -real or -unique`);
    }
    if (k !== a.length - 1) throw wrongArgs("lsort ?-option value ...? list");
    const key = (e: string) => (index !== null ? parseList(e)[parseIndex(index, parseList(e).length)] ?? "" : e);
    const dict = (x: string, y: string) => {
      const re = /(\d+)|(\D+)/g;
      const xa = x.match(re) ?? [], ya = y.match(re) ?? [];
      for (let j = 0; j < Math.min(xa.length, ya.length); j++) {
        const p = xa[j], q = ya[j];
        if (/^\d/.test(p) && /^\d/.test(q)) {
          if (Number(p) !== Number(q)) return Number(p) - Number(q);
        } else {
          const c = p.toLowerCase().localeCompare(q.toLowerCase());
          if (c) return c;
        }
      }
      return xa.length - ya.length || (x < y ? -1 : x > y ? 1 : 0);
    };
    const cmp = (x: string, y: string): number => {
      const p = key(x), q = key(y);
      if (kind === "integer") return toInt(p) - toInt(q);
      if (kind === "real") return toNumber(p) - toNumber(q);
      if (kind === "dictionary") return dict(p, q);
      const s1 = nocase ? p.toLowerCase() : p, s2 = nocase ? q.toLowerCase() : q;
      return s1 < s2 ? -1 : s1 > s2 ? 1 : 0;
    };
    let l = parseList(a[k]).map((v, n) => ({ v, n })).sort((x, y) => (dec ? -cmp(x.v, y.v) : cmp(x.v, y.v)) || x.n - y.n).map((x) => x.v);
    if (unique) l = l.filter((v, n) => n === l.length - 1 || cmp(v, l[n + 1]) !== 0);
    return formatList(l);
  });
  reg("concat", (a) => a.slice(1).map((s) => s.trim()).filter(Boolean).join(" "));
  reg("join", (a) => {
    if (a.length < 2 || a.length > 3) throw wrongArgs("join list ?joinString?");
    return parseList(a[1]).join(a.length === 3 ? a[2] : " ");
  });
  reg("split", (a) => {
    if (a.length < 2 || a.length > 3) throw wrongArgs("split string ?splitChars?");
    const s = a[1];
    const chars = a.length === 3 ? a[2] : " \t\n\r";
    if (chars === "") return formatList([...s]);
    const out: string[] = [];
    let cur = "";
    for (const c of s) {
      if (chars.includes(c)) {
        out.push(cur);
        cur = "";
      } else cur += c;
    }
    out.push(cur);
    return formatList(out);
  });
  reg("string", stringCmd);
  reg("expr", (a, i) => {
    if (a.length < 2) throw wrongArgs("expr arg ?arg ...?");
    return i.expr(a.slice(1).join(" "));
  });
  reg("if", (a, i) => {
    const lines = i.argLines();
    let k = 1;
    for (;;) {
      if (k >= a.length) throw new TclError(`wrong # args: no expression after "${a[k - 1]}" argument`);
      const cond = i.exprBool(a[k++]);
      if (a[k] === "then") k++;
      if (k >= a.length) throw new TclError(`wrong # args: no script following "${a[k - 1]}" argument`);
      if (cond) return i.evalSrc(a[k], lines[k], '"if" then script');
      k++;
      if (k >= a.length) return "";
      if (a[k] === "elseif") {
        k++;
        continue;
      }
      if (a[k] === "else") k++;
      if (k !== a.length - 1) throw new TclError(k >= a.length ? `wrong # args: no script following "else" argument` : `wrong # args: extra words after "else" clause in "if" command`);
      return i.evalSrc(a[k], lines[k], '"if" else script');
    }
  });
  reg("while", (a, i) => {
    if (a.length !== 3) throw wrongArgs("while test command");
    const line = i.argLines()[2];
    while (i.exprBool(a[1])) if (i.loopBody(a[2], line, '"while" body')) break;
    return "";
  });
  reg("for", (a, i) => {
    if (a.length !== 5) throw wrongArgs("for start test next command");
    const lines = i.argLines();
    i.evalSrc(a[1], lines[1]);
    while (i.exprBool(a[2])) {
      if (i.loopBody(a[4], lines[4], '"for" body')) break;
      i.evalSrc(a[3], lines[3]);
    }
    return "";
  });
  reg("foreach", (a, i) => {
    if (a.length < 4 || a.length % 2) throw wrongArgs("foreach varList list ?varList list ...? command");
    const line = i.argLines()[a.length - 1];
    const groups: { vars: string[]; list: string[] }[] = [];
    for (let k = 1; k < a.length - 1; k += 2) {
      const vars = parseList(a[k]);
      if (!vars.length) throw new TclError("foreach varlist is empty");
      groups.push({ vars, list: parseList(a[k + 1]) });
    }
    const rounds = Math.max(...groups.map((g) => Math.ceil(g.list.length / g.vars.length)));
    for (let r = 0; r < rounds; r++) {
      for (const g of groups) g.vars.forEach((v, j) => i.setVar(v, g.list[r * g.vars.length + j] ?? ""));
      if (i.loopBody(a[a.length - 1], line, '"foreach" body')) break;
    }
    return "";
  });
  reg("break", (a) => {
    if (a.length !== 1) throw wrongArgs("break");
    Tcl.control(BREAK);
  });
  reg("continue", (a) => {
    if (a.length !== 1) throw wrongArgs("continue");
    Tcl.control(CONTINUE);
  });
  reg("proc", (a, i) => {
    if (a.length !== 4) throw wrongArgs("proc name args body");
    i.defineProc(a[1], a[2], a[3], i.argLines()[3]);
    return "";
  });
  reg("return", (a) => {
    let k = 1, code = RETURN, level = 1;
    while (k < a.length - 1 && a[k].startsWith("-")) {
      const o = a[k], v = a[k + 1];
      if (o === "-code") {
        const named: Record<string, number> = { ok: OK, error: ERROR, return: RETURN, break: BREAK, continue: CONTINUE };
        const c = named[v] ?? parseIntStr(v);
        if (c === null || c === undefined) throw new TclError(`bad completion code "${v}": must be ok, error, return, break, continue, or an integer`);
        code = c === OK ? RETURN : c;
      } else if (o === "-level") level = toInt(v);
      else if (o !== "-errorinfo" && o !== "-errorcode" && o !== "-options") break;
      k += 2;
    }
    const value = a[k] ?? "";
    if (code === ERROR) throw new TclError(value);
    if (code === RETURN && level === 0) return value;
    Tcl.control(code, value, level);
  });
  reg("global", (a, i) => {
    if (i.frame !== i.globals) for (const n of a.slice(1)) i.link(i.globals, n, n.replace(/^.*::/, ""));
    return "";
  });
  reg("upvar", (a, i) => {
    let k = 1, level = "1";
    if (a.length % 2 === 0 && a.length >= 4) level = a[k++];
    else if (a.length >= 2 && (/^#\d+$/.test(a[1]) || (/^\d+$/.test(a[1]) && a.length % 2 === 0))) level = a[k++];
    if ((a.length - k) % 2 || a.length - k < 2) throw wrongArgs("upvar ?level? otherVar localVar ?otherVar localVar ...?");
    const f = i.frameAt(level);
    for (; k < a.length; k += 2) i.link(f, a[k], a[k + 1]);
    return "";
  });
  reg("uplevel", (a, i) => {
    if (a.length < 2) throw wrongArgs("uplevel ?level? command ?arg ...?");
    let k = 1, level = "1";
    if (a.length > 2 && /^(#?\d+)$/.test(a[1])) level = a[k++];
    const f = i.frameAt(level);
    const script = a.length - k === 1 ? a[k] : a.slice(k).map((s) => s.trim()).join(" ");
    return i.inFrame(f, () => i.evalSrc(script));
  });
  reg("eval", (a, i) => {
    if (a.length < 2) throw wrongArgs("eval arg ?arg ...?");
    return i.evalSrc(a.length === 2 ? a[1] : a.slice(1).map((s) => s.trim()).filter(Boolean).join(" "), a.length === 2 ? i.argLines()[1] : undefined);
  });
  reg("catch", (a, i) => {
    if (a.length < 2 || a.length > 4) throw wrongArgs("catch script ?resultVarName? ?optionVarName?");
    let code = OK, result = "", info = "", line: number | undefined;
    try {
      result = i.evalSrc(a[1], i.argLines()[1]);
    } catch (e) {
      if (e instanceof TclError) {
        code = ERROR;
        result = e.message;
        info = e.errorInfo;
        line = e.line;
        i.setVar("::errorInfo", info);
      } else if (Tcl.isControl(e)) {
        code = e.code;
        result = e.value;
      } else throw e;
    }
    if (a.length >= 3) i.setVar(a[2], result);
    if (a.length === 4) i.setVar(a[3], formatList(["-code", String(code), "-level", "0", ...(code === ERROR ? ["-errorinfo", info, ...(line !== undefined ? ["-errorline", String(line)] : [])] : [])]));
    return String(code);
  });
  reg("error", (a) => {
    if (a.length < 2 || a.length > 4) throw wrongArgs("error message ?errorInfo? ?errorCode?");
    throw new TclError(a[1]);
  });
  reg("puts", (a, i) => {
    let k = 1, nl = true;
    if (a[k] === "-nonewline") {
      nl = false;
      k++;
    }
    let stream: "stdout" | "stderr" = "stdout";
    if (a.length - k === 2) {
      if (a[k] === "stderr") stream = "stderr";
      else if (a[k] !== "stdout") throw new TclError(`can not find channel named "${a[k]}"`);
      k++;
    }
    if (a.length - k !== 1) throw wrongArgs("puts ?-nonewline? ?channelId? string");
    i.puts(a[k], stream, nl);
    return "";
  });
  reg("format", (a) => {
    if (a.length < 2) throw wrongArgs("format formatString ?arg ...?");
    return tclFormat(a[1], a.slice(2));
  });
  reg("subst", (a, i) => {
    if (a.length < 2) throw wrongArgs("subst ?-nobackslashes? ?-nocommands? ?-novariables? string");
    return i.substText(a[a.length - 1]);
  });
  reg("switch", (a, i) => {
    let k = 1, mode: "exact" | "glob" | "regexp" = "exact", nocase = false;
    while (k < a.length && a[k].startsWith("-")) {
      const o = a[k++];
      if (o === "--") break;
      if (o === "-exact") mode = "exact";
      else if (o === "-glob") mode = "glob";
      else if (o === "-regexp") mode = "regexp";
      else if (o === "-nocase") nocase = true;
      else throw new TclError(`bad option "${o}": must be -exact, -glob, -nocase, -regexp or --`);
    }
    const value = a[k++];
    if (value === undefined) throw wrongArgs("switch ?-option ...? string ?pattern body ...? ?default body?");
    let pairs = a.slice(k);
    let lines: (number | undefined)[] = i.argLines().slice(k);
    if (pairs.length === 1) {
      pairs = parseList(pairs[0]);
      lines = [];
    }
    if (pairs.length % 2) throw new TclError("extra switch pattern with no body");
    for (let j = 0; j < pairs.length; j += 2) {
      const pat = pairs[j];
      const hit = (j === pairs.length - 2 && pat === "default") || (mode === "exact" ? (nocase ? pat.toLowerCase() === value.toLowerCase() : pat === value) : mode === "glob" ? globMatch(pat, value, nocase) : compileRegex(pat, nocase ? "i" : "").test(value));
      if (!hit) continue;
      let b = j + 1;
      while (pairs[b] === "-" && b < pairs.length - 1) b += 2;
      if (pairs[b] === "-") throw new TclError(`no body specified for pattern "${pat}"`);
      return i.evalSrc(pairs[b], lines[b], `"${pat}" arm`);
    }
    return "";
  });
  reg("info", (a, i) => {
    const sub = a[1];
    switch (sub) {
      case "exists":
        if (a.length !== 3) throw wrongArgs("info exists varName");
        return i.hasVar(a[2]) ? "1" : "0";
      case "commands":
        return formatList([...i.commands.keys()].filter((n) => a.length < 3 || globMatch(a[2], n)).sort());
      case "procs":
        return formatList([...i.procs.keys()].filter((n) => a.length < 3 || globMatch(a[2], n)).sort());
      case "vars": case "locals":
        return formatList([...i.frame.vars.entries()].filter(([n, v]) => (v.value !== undefined || v.arr) && (a.length < 3 || globMatch(a[2], n))).map(([n]) => n));
      case "globals":
        return formatList([...i.globals.vars.entries()].filter(([n, v]) => (v.value !== undefined || v.arr) && (a.length < 3 || globMatch(a[2], n))).map(([n]) => n));
      case "args": case "body": {
        const p = i.procs.get(a[2] ?? "");
        if (!p) throw new TclError(`"${a[2]}" isn't a procedure`);
        return sub === "body" ? p.body : formatList(p.params.map(([n]) => n));
      }
      case "level":
        if (a.length === 2) return String(i.frame.level);
        return formatList(parseList(String(i.stack[toInt(a[2])]?.name ?? "")));
      case "script":
        return i.file ?? "";
      case "tclversion":
        return "8.6";
    }
    throw new TclError(`unknown or ambiguous subcommand "${sub ?? ""}": must be args, body, commands, exists, globals, level, locals, procs, script, tclversion or vars`);
  });
  reg("rename", (a, i) => {
    if (a.length !== 3) throw wrongArgs("rename oldName newName");
    const fn = i.commands.get(a[1]);
    if (!fn) throw new TclError(`can't rename "${a[1]}": command doesn't exist`);
    i.commands.delete(a[1]);
    const p = i.procs.get(a[1]);
    i.procs.delete(a[1]);
    if (a[2]) {
      i.commands.set(a[2], fn);
      if (p) i.procs.set(a[2], p);
    }
    return "";
  });
  reg("array", (a, i) => {
    const sub = a[1], name = a[2];
    if (!sub || name === undefined) throw wrongArgs("array subcommand arrayName ?arg ...?");
    switch (sub) {
      case "set": {
        const l = parseList(a[3] ?? "");
        if (l.length % 2) throw new TclError("list must have an even number of elements");
        const m = i.arrayOf(name, true)!;
        for (let k = 0; k < l.length; k += 2) m.set(l[k], l[k + 1]);
        return "";
      }
      case "get": {
        const m = i.arrayOf(name, false);
        return formatList([...(m ?? [])].filter(([k]) => a.length < 4 || globMatch(a[3], k)).flat());
      }
      case "names":
        return formatList([...(i.arrayOf(name, false)?.keys() ?? [])].filter((k) => a.length < 4 || globMatch(a[3], k)));
      case "exists":
        return i.arrayOf(name, false) ? "1" : "0";
      case "size":
        return String(i.arrayOf(name, false)?.size ?? 0);
      case "unset": {
        const m = i.arrayOf(name, false);
        if (!m) return "";
        if (a.length === 4) {
          for (const k of [...m.keys()]) if (globMatch(a[3], k)) m.delete(k);
        } else i.unsetVar(name, true);
        return "";
      }
    }
    throw new TclError(`unknown or ambiguous subcommand "${sub}": must be exists, get, names, set, size or unset`);
  });
  reg("regexp", (a, i) => {
    let k = 1, nocase = false, all = false, inline = false;
    while (k < a.length && a[k].startsWith("-")) {
      const o = a[k++];
      if (o === "--") break;
      if (o === "-nocase") nocase = true;
      else if (o === "-all") all = true;
      else if (o === "-inline") inline = true;
      else throw new TclError(`bad option "${o}": must be -all, -inline, -nocase or --`);
    }
    if (a.length - k < 2) throw wrongArgs("regexp ?-option ...? exp string ?matchVar? ?subMatchVar ...?");
    const re = compileRegex(a[k], (nocase ? "i" : "") + (all ? "g" : ""));
    const s = a[k + 1];
    const vars = a.slice(k + 2);
    if (all) {
      const ms = [...s.matchAll(re)];
      if (inline) return formatList(ms.flatMap((m) => [...m].map((x) => x ?? "")));
      if (ms.length && vars.length) [...ms[ms.length - 1]].forEach((x, j) => vars[j] !== undefined && i.setVar(vars[j], x ?? ""));
      return String(ms.length);
    }
    const m = re.exec(s);
    if (inline) return m ? formatList([...m].map((x) => x ?? "")) : "";
    if (m) vars.forEach((v, j) => i.setVar(v, m[j] ?? ""));
    return m ? "1" : "0";
  });
  reg("regsub", (a, i) => {
    let k = 1, nocase = false, all = false;
    while (k < a.length && a[k].startsWith("-")) {
      const o = a[k++];
      if (o === "--") break;
      if (o === "-nocase") nocase = true;
      else if (o === "-all") all = true;
      else throw new TclError(`bad option "${o}": must be -all, -nocase or --`);
    }
    if (a.length - k < 3 || a.length - k > 4) throw wrongArgs("regsub ?-option ...? exp string subSpec ?varName?");
    const re = compileRegex(a[k], (nocase ? "i" : "") + (all ? "g" : ""));
    const spec = a[k + 2].replace(/\$/g, "$$$$").replace(/\\(\d)|&|\\&|\\\\/g, (m, d: string | undefined) => (d !== undefined ? `$${d}` : m === "&" ? "$&" : m === "\\&" ? "&" : "\\"));
    let n = 0;
    const out = a[k + 1].replace(re, (...m) => {
      n++;
      const groups = m.slice(0, -2) as string[];
      return spec.replace(/\$(\$|&|\d)/g, (_, g: string) => (g === "$" ? "$" : g === "&" ? groups[0] : groups[Number(g)] ?? ""));
    });
    if (a.length - k === 4) {
      i.setVar(a[k + 3], out);
      return String(n);
    }
    return out;
  });
  reg("source", (a, i) => {
    if (a.length !== 2) throw wrongArgs("source fileName");
    const text = i.fs.readText(a[1]);
    return i.evalSrc(text, undefined, `file "${a[1]}"`);
  });
  reg("pwd", (_a, i) => i.fs.cwd);
  reg("file", (a, i) => {
    const sub = a[1];
    const path = a[2] ?? "";
    switch (sub) {
      case "mkdir":
        for (const p of a.slice(2)) i.fs.mkdir(p);
        return "";
      case "exists":
        return i.fs.exists(path) ? "1" : "0";
      case "isdirectory":
        return i.fs.isDirectory?.(path) ? "1" : "0";
      case "isfile":
        return i.fs.exists(path) && !i.fs.isDirectory?.(path) ? "1" : "0";
      case "join": {
        let out = "";
        for (const p of a.slice(2)) out = p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || !out ? p : out.replace(/\/+$/, "") + "/" + p;
        return out;
      }
      case "tail":
        return path.replace(/\/+$/, "").split("/").pop() ?? "";
      case "dirname": {
        const t = path.replace(/\/+$/, "");
        const k = t.lastIndexOf("/");
        return k < 0 ? "." : k === 0 ? "/" : t.slice(0, k);
      }
      case "rootname": {
        const m = /^(.*?)(\.[^./]*)?$/.exec(path)!;
        return m[2] && m[1] && !m[1].endsWith("/") ? m[1] : path;
      }
      case "extension": {
        const m = /(\.[^./]*)$/.exec(path);
        return m && !/(^|\/)\.[^./]*$/.test(path) ? m[1] : "";
      }
      case "split":
        return formatList(path.split("/").filter((x, k) => x || k === 0).map((x) => x || "/"));
    }
    throw new TclError(`unknown or ambiguous subcommand "${sub ?? ""}": must be dirname, exists, extension, isdirectory, isfile, join, mkdir, rootname, split or tail`);
  });
  const exit: TclCommand = (a) => Tcl.exit(a[1] && /^-?\d+$/.test(a[1]) ? Number(a[1]) : 0);
  reg("exit", exit);
}

function compileRegex(pattern: string, flags: string): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch (e) {
    throw new TclError(`couldn't compile regular expression pattern: ${(e as Error).message}`);
  }
}

function stringCmd(a: string[], _i: Tcl): string {
  const sub = a[1];
  const need = (n: number, usage: string) => {
    if (a.length !== n) throw wrongArgs(`string ${usage}`);
  };
  switch (sub) {
    case "length":
      need(3, "length string");
      return String([...a[2]].length);
    case "index": {
      need(4, "index string charIndex");
      const cs = [...a[2]];
      return cs[parseIndex(a[3], cs.length)] ?? "";
    }
    case "range": {
      need(5, "range string first last");
      const cs = [...a[2]];
      const f = Math.max(0, parseIndex(a[3], cs.length)), e = Math.min(cs.length - 1, parseIndex(a[4], cs.length));
      return f > e ? "" : cs.slice(f, e + 1).join("");
    }
    case "tolower": return a[2]?.toLowerCase() ?? "";
    case "toupper": return a[2]?.toUpperCase() ?? "";
    case "totitle": return a[2] ? a[2][0].toUpperCase() + a[2].slice(1).toLowerCase() : "";
    case "trim": case "trimleft": case "trimright": {
      if (a.length < 3 || a.length > 4) throw wrongArgs(`string ${sub} string ?chars?`);
      const chars = a[3] ?? " \t\n\r\f\v\0";
      let s = a[2];
      if (sub !== "trimright") while (s && chars.includes(s[0])) s = s.slice(1);
      if (sub !== "trimleft") while (s && chars.includes(s[s.length - 1])) s = s.slice(0, -1);
      return s;
    }
    case "equal": case "compare": {
      let k = 2, nocase = false, len = -1;
      while (k < a.length - 2) {
        if (a[k] === "-nocase") nocase = true;
        else if (a[k] === "-length") len = toInt(a[++k]);
        else throw new TclError(`bad option "${a[k]}": must be -nocase or -length`);
        k++;
      }
      if (a.length - k !== 2) throw wrongArgs(`string ${sub} ?-nocase? ?-length int? string1 string2`);
      let x = a[k], y = a[k + 1];
      if (nocase) {
        x = x.toLowerCase();
        y = y.toLowerCase();
      }
      if (len >= 0) {
        x = x.slice(0, len);
        y = y.slice(0, len);
      }
      if (sub === "equal") return x === y ? "1" : "0";
      return x < y ? "-1" : x > y ? "1" : "0";
    }
    case "first": {
      if (a.length < 4 || a.length > 5) throw wrongArgs("string first needleString haystackString ?startIndex?");
      const start = a[4] !== undefined ? Math.max(0, parseIndex(a[4], a[3].length)) : 0;
      return String(a[3].indexOf(a[2], start));
    }
    case "last": {
      if (a.length < 4 || a.length > 5) throw wrongArgs("string last needleString haystackString ?lastIndex?");
      const last = a[4] !== undefined ? parseIndex(a[4], a[3].length) : a[3].length;
      if (last < 0) return "-1";
      return String(a[3].lastIndexOf(a[2], last));
    }
    case "match": {
      const nocase = a[2] === "-nocase";
      const k = nocase ? 3 : 2;
      if (a.length !== k + 2) throw wrongArgs("string match ?-nocase? pattern string");
      return globMatch(a[k], a[k + 1], nocase) ? "1" : "0";
    }
    case "map": {
      const nocase = a[2] === "-nocase";
      const k = nocase ? 3 : 2;
      if (a.length !== k + 2) throw wrongArgs("string map ?-nocase? charMap string");
      const m = parseList(a[k]);
      if (m.length % 2) throw new TclError("char map list unbalanced");
      const s = a[k + 1];
      let out = "";
      for (let p = 0; p < s.length; ) {
        let hit = false;
        for (let j = 0; j < m.length; j += 2) {
          const key = m[j];
          if (!key) continue;
          const seg = s.slice(p, p + key.length);
          if (nocase ? seg.toLowerCase() === key.toLowerCase() : seg === key) {
            out += m[j + 1];
            p += key.length;
            hit = true;
            break;
          }
        }
        if (!hit) out += s[p++];
      }
      return out;
    }
    case "repeat":
      need(4, "repeat string count");
      return a[2].repeat(Math.max(0, toInt(a[3])));
    case "reverse":
      need(3, "reverse string");
      return [...a[2]].reverse().join("");
    case "replace": {
      if (a.length < 5 || a.length > 6) throw wrongArgs("string replace string first last ?string?");
      const cs = [...a[2]];
      const f = parseIndex(a[3], cs.length), e = parseIndex(a[4], cs.length);
      if (e < f || e < 0 || f >= cs.length) return a[2];
      const lo = Math.max(0, f);
      return cs.slice(0, lo).join("") + (a[5] ?? "") + cs.slice(Math.min(cs.length, e + 1)).join("");
    }
    case "cat":
      return a.slice(2).join("");
    case "is": {
      const strict = a[3] === "-strict";
      const s = a[a.length - 1];
      if (a.length < 4) throw wrongArgs("string is class ?-strict? ?-failindex var? str");
      if (s === "") return strict ? "0" : "1";
      const cls = a[2];
      const t = (re: RegExp) => (re.test(s) ? "1" : "0");
      switch (cls) {
        case "integer": case "wide": case "entier": return parseIntStr(s) !== null ? "1" : "0";
        case "double": return numeric(s).t !== "s" ? "1" : "0";
        case "digit": return t(/^\d+$/);
        case "alpha": return t(/^[\p{L}]+$/u);
        case "alnum": return t(/^[\p{L}\p{N}]+$/u);
        case "space": return t(/^\s+$/);
        case "upper": return t(/^[\p{Lu}]+$/u);
        case "lower": return t(/^[\p{Ll}]+$/u);
        case "xdigit": return t(/^[0-9a-fA-F]+$/);
        case "wordchar": return t(/^[\p{L}\p{N}_]+$/u);
        case "boolean": case "true": case "false":
          try {
            const b = tclBool(s);
            return cls === "boolean" || (cls === "true") === b ? "1" : "0";
          } catch {
            return "0";
          }
        case "list":
          try {
            parseList(s);
            return "1";
          } catch {
            return "0";
          }
      }
      throw new TclError(`bad class "${cls}": must be alnum, alpha, boolean, digit, double, entier, false, integer, list, lower, space, true, upper, wide, wordchar or xdigit`);
    }
  }
  throw new TclError(`unknown or ambiguous subcommand "${sub ?? ""}": must be cat, compare, equal, first, index, is, last, length, map, match, range, repeat, replace, reverse, tolower, totitle, toupper, trim, trimleft or trimright`);
}
