// Verilog for the code editor (ui/VerilogEditor.tsx): tokens per line for the highlighting, the
// line an error message points at, and the indentation of Tab, Shift+Tab and Enter. Pure: no
// DOM, so the unit tests (test/verilog-editor.test.ts) read it directly.

export type VerilogTokenKind = "keyword" | "comment" | "number" | "string" | "directive" | "system" | "identifier" | "operator" | "punctuation" | "space";

export interface VerilogToken {
  kind: VerilogTokenKind;
  text: string;
}

export interface VerilogLine {
  tokens: VerilogToken[];
  /** The line ends inside a block comment, so the next one starts in it. */
  inBlockComment: boolean;
}

/** Verilog-2005 and the SystemVerilog words RTL uses. */
export const VERILOG_KEYWORDS: ReadonlySet<string> = new Set([
  "always", "always_comb", "always_ff", "always_latch", "and", "assign", "automatic", "begin", "bit", "buf", "case", "casex", "casez",
  "default", "defparam", "disable", "else", "end", "endcase", "endfunction", "endgenerate", "endmodule", "endtask", "enum", "event",
  "for", "forever", "fork", "function", "generate", "genvar", "if", "initial", "inout", "input", "int", "integer", "join", "localparam",
  "logic", "module", "nand", "negedge", "nor", "not", "or", "output", "parameter", "posedge", "real", "reg", "repeat", "signed", "supply0",
  "supply1", "task", "time", "tri", "typedef", "unique", "unsigned", "wait", "while", "wire", "xnor", "xor",
]);

// Each pattern is tried at the current position, in this order.
const NUMBER = /^(?:\d[\d_]*)?\s*'[sS]?[bBoOdDhH]\s*[0-9a-fA-F_xXzZ?]+|^'[01xXzZ]|^\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?/;
const IDENT = /^[A-Za-z_][\w$]*|^\\\S+/;
const DIRECTIVE = /^`[A-Za-z_]\w*/;
const SYSTEM = /^\$[A-Za-z_][\w$]*/;
const OPERATOR = /^(?:<<<|>>>|===|!==|<=|>=|==|!=|&&|\|\||<<|>>|~&|~\||~\^|\^~|\*\*|->|[-+*/%<>=!~&|^?:])/;
const SPACE = /^[ \t]+/;

/** The tokens of one line, starting inside a block comment when `inBlockComment`. */
export function tokenizeVerilogLine(line: string, inBlockComment: boolean): VerilogLine {
  const tokens: VerilogToken[] = [];
  const push = (kind: VerilogTokenKind, text: string) => {
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind && (kind === "space" || kind === "comment" || kind === "punctuation")) last.text += text;
    else tokens.push({ kind, text });
  };
  let i = 0;
  let inBlock = inBlockComment;
  while (i < line.length) {
    if (inBlock) {
      const close = line.indexOf("*/", i);
      if (close < 0) {
        push("comment", line.slice(i));
        i = line.length;
      } else {
        push("comment", line.slice(i, close + 2));
        i = close + 2;
        inBlock = false;
      }
      continue;
    }
    const rest = line.slice(i);
    if (rest.startsWith("//")) {
      push("comment", rest);
      break;
    }
    if (rest.startsWith("/*")) {
      inBlock = true;
      push("comment", "/*");
      i += 2;
      continue;
    }
    if (rest[0] === '"') {
      let j = 1;
      while (j < rest.length && rest[j] !== '"') j += rest[j] === "\\" ? 2 : 1;
      const text = rest.slice(0, Math.min(j + 1, rest.length));
      push("string", text);
      i += text.length;
      continue;
    }
    const m =
      (SPACE.exec(rest) && { kind: "space" as const, text: SPACE.exec(rest)![0] }) ||
      (DIRECTIVE.exec(rest) && { kind: "directive" as const, text: DIRECTIVE.exec(rest)![0] }) ||
      (SYSTEM.exec(rest) && { kind: "system" as const, text: SYSTEM.exec(rest)![0] }) ||
      (NUMBER.exec(rest) && { kind: "number" as const, text: NUMBER.exec(rest)![0] }) ||
      (IDENT.exec(rest) && { kind: "identifier" as const, text: IDENT.exec(rest)![0] }) ||
      (OPERATOR.exec(rest) && { kind: "operator" as const, text: OPERATOR.exec(rest)![0] }) ||
      { kind: "punctuation" as const, text: rest[0] };
    push(m.kind === "identifier" && VERILOG_KEYWORDS.has(m.text) ? "keyword" : m.kind, m.text);
    i += m.text.length;
  }
  return { tokens, inBlockComment: inBlock };
}

/** The tokens of every line of `source`, block comments carried from line to line. */
export function tokenizeVerilog(source: string): VerilogToken[][] {
  let inBlock = false;
  return source.split("\n").map((line) => {
    const r = tokenizeVerilogLine(line, inBlock);
    inBlock = r.inBlockComment;
    return r.tokens;
  });
}

const lineAt = (source: string, index: number) => source.slice(0, index).split("\n").length;

/**
 * The 1-based line of `source` an error message points at: an explicit line number ("line 12",
 * "file.v:12:3", "(12)"), else the line where the quoted snippet of `near "…"` (then any other
 * quoted text longer than a symbol) appears. Null when nothing places it.
 */
export function extractVerilogErrorLine(error: string | null | undefined, source: string): number | null {
  if (!error) return null;
  const lines = source.split("\n").length;
  const valid = (n: number) => (Number.isInteger(n) && n >= 1 && n <= lines ? n : null);
  const explicit = /\bline\s+(\d+)/i.exec(error) ?? /:(\d+)(?::\d+)?:/.exec(error) ?? /\((\d+)\)/.exec(error);
  if (explicit) {
    const n = valid(Number(explicit[1]));
    if (n) return n;
  }
  const quoted = [...error.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const near = /near\s+"([^"]+)"/i.exec(error)?.[1];
  const candidates = [...(near ? [near] : []), ...quoted.filter((q) => q !== near && q.trim().length > 1 && q !== "EOF")];
  for (const snippet of candidates) {
    const words = snippet.trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    // Whitespace (line breaks included) may differ: the parser reads the source with comments stripped.
    const flexible = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"));
    const m = flexible.exec(source);
    if (m) return lineAt(source, m.index);
  }
  return null;
}

export interface TextEdit {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

const INDENT = "  ";

/**
 * Tab and Shift+Tab: indents (or outdents) every line the selection touches by two spaces. A
 * caret with nothing selected gets two spaces typed at it (Tab) or its line outdented (Shift+Tab).
 */
export function indentVerilogSelection(value: string, start: number, end: number, outdent: boolean): TextEdit {
  if (start === end && !outdent) return { value: value.slice(0, start) + INDENT + value.slice(end), selectionStart: start + INDENT.length, selectionEnd: start + INDENT.length };
  const first = value.lastIndexOf("\n", start - 1) + 1;
  // A selection that ends at the start of a line leaves that line alone.
  const lastEnd = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const nl = value.indexOf("\n", lastEnd);
  const blockEnd = nl < 0 ? value.length : nl;
  const lines = value.slice(first, blockEnd).split("\n");
  let startShift = 0;
  let total = 0;
  const out = lines.map((line, i) => {
    if (!outdent) {
      if (i === 0) startShift = INDENT.length;
      total += INDENT.length;
      return INDENT + line;
    }
    const remove = line.startsWith("\t") ? 1 : Math.min(INDENT.length, line.length - line.trimStart().length);
    if (i === 0) startShift = -Math.min(remove, start - first);
    total -= remove;
    return line.slice(remove);
  });
  const next = value.slice(0, first) + out.join("\n") + value.slice(blockEnd);
  const selectionStart = Math.max(first, start + startShift);
  const selectionEnd = start === end ? selectionStart : Math.max(selectionStart, end + total);
  return { value: next, selectionStart, selectionEnd };
}

/**
 * Enter: a line break that keeps the line's indentation, one step deeper after `begin`, an open
 * bracket, or a line that opens a module, case, generate, function or task.
 */
export function newlineWithIndent(value: string, pos: number, end = pos): TextEdit {
  const lineStart = value.lastIndexOf("\n", pos - 1) + 1;
  const before = value.slice(lineStart, pos);
  const indent = /^[ \t]*/.exec(before)![0];
  const opens = /\b(begin|fork)\s*(\/\/.*)?$/.test(before) || /[({]\s*$/.test(before) || /^\s*(module|case[xz]?|generate|function|task)\b/.test(before);
  const insert = "\n" + indent + (opens ? INDENT : "");
  const at = pos + insert.length;
  return { value: value.slice(0, pos) + insert + value.slice(end), selectionStart: at, selectionEnd: at };
}
