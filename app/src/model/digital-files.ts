// The digital workspace's RTL as files: `Project.digital.files` (flat names such as "ctr.v",
// "spi_rx.sv", "defs.vh" and "constraints.sdc"), saved as <project>/rtl/<name> (model/files.ts)
// and read back from there, so edits made in another editor load with the project. A project
// saved before files existed keeps its one `digital.source`, shown as one file until it is edited.
// Pure: no DOM, no backend; shared by the workspace, the CLI and the harden request.

import type { DigitalSettings } from "../../../core/model/types.ts";

/** The folder of a project the RTL files are saved in. */
export const RTL_DIR = "rtl";

/** The largest RTL file read from rtl/ or carried by a harden request. */
export const MAX_RTL_FILE_BYTES = 8 * 1024 * 1024;

export type RtlFileKind = "verilog" | "systemverilog" | "header" | "sdc";

const KIND_BY_EXT: Record<string, RtlFileKind> = { v: "verilog", sv: "systemverilog", vh: "header", svh: "header", sdc: "sdc" };

/** What the workspace calls each kind of file. */
export const RTL_KIND_LABEL: Record<RtlFileKind, string> = { verilog: "Verilog", systemverilog: "SystemVerilog", header: "Header", sdc: "SDC" };

/**
 * A plain file name the RTL folder may hold: letters, digits, `_`, `-` and `.`, starting with a
 * letter, digit or `_` (no dotfiles), no slashes or `..`, ending in .v, .sv, .vh, .svh or .sdc.
 */
export function isSafeRtlFileName(name: unknown): name is string {
  if (typeof name !== "string" || name.length < 3 || name.length > 96) return false;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) || name.includes("..")) return false;
  return rtlFileKind(name) !== null;
}

/** The kind of an RTL file by its extension, or null when it is none of them. */
export function rtlFileKind(name: string): RtlFileKind | null {
  const m = /\.([A-Za-z]+)$/.exec(name);
  return (m && KIND_BY_EXT[m[1].toLowerCase()]) || null;
}

/** A Verilog or SystemVerilog source (not a header, not constraints). */
export const isRtlSource = (name: string): boolean => {
  const k = rtlFileKind(name);
  return k === "verilog" || k === "systemverilog";
};

/** Any Verilog file, headers included. */
export const isVerilogFile = (name: string): boolean => {
  const k = rtlFileKind(name);
  return k !== null && k !== "sdc";
};

/** Verilog with its comments blanked (lines kept, so line numbers stay). Strings are left alone. */
export function stripVerilogComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (c === '"') {
      const end = text.indexOf('"', i + 1);
      const stop = end < 0 ? text.length : end + 1;
      out += text.slice(i, stop);
      i = stop;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const MODULE_RE = /\b(?:module|macromodule)\s+(?:automatic\s+|static\s+)?([A-Za-z_][A-Za-z0-9_$]*)/g;

/** The modules a Verilog text declares, in order. */
export function modulesIn(text: string): string[] {
  const out: string[] = [];
  for (const m of stripVerilogComments(text).matchAll(MODULE_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** The modules the Verilog files (.v, .sv, .vh, .svh) declare, in file order, each once; comments ignored. */
export function extractModuleNames(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const name of sortedFileNames(files)) {
    if (!isVerilogFile(name)) continue;
    for (const m of modulesIn(files[name])) if (!out.includes(m)) out.push(m);
  }
  return out;
}

/** The modules another module instantiates (`name [#(...)] inst (`), among `known`. */
function instantiated(files: Record<string, string>, known: string[]): Set<string> {
  const used = new Set<string>();
  const set = new Set(known);
  for (const name of Object.keys(files)) {
    if (!isVerilogFile(name)) continue;
    for (const ref of instantiationsIn(stripVerilogComments(files[name]), set)) used.add(ref.module);
  }
  return used;
}

const INST_SKIP_NAMES = new Set(["module", "macromodule", "function", "task", "if", "for", "while", "case", "casex", "casez", "begin", "end", "assign", "wire", "reg", "logic", "input", "output", "inout", "parameter", "localparam", "genvar", "generate"]);

/** Walks balanced `(...)` starting at `open`, returning the index after `)` (or -1 if unbalanced). */
function skipParens(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

/** Instantiations of `known` modules (`mod [#(...)] inst [[range]] (`) inside comment-stripped Verilog. */
function instantiationsIn(text: string, known: Set<string>): { module: string; instance: string }[] {
  const out: { module: string; instance: string }[] = [];
  const ident = /[A-Za-z_][A-Za-z0-9_$]*/g;
  const ws = /\s*/y;
  const word = /[A-Za-z_][A-Za-z0-9_$]*/y;
  let m: RegExpExecArray | null;
  while ((m = ident.exec(text))) {
    const mod = m[0];
    if (!known.has(mod)) continue;
    // Skip identifiers preceded by `.` (named port/hierarchical ref) or `` ` `` (macro).
    const prev = m.index > 0 ? text[m.index - 1] : "";
    if (prev === "." || prev === "`") continue;
    let p = m.index + mod.length;
    ws.lastIndex = p;
    ws.exec(text);
    p = ws.lastIndex;
    if (text[p] === "#") {
      p++;
      ws.lastIndex = p;
      ws.exec(text);
      p = ws.lastIndex;
      if (text[p] !== "(") continue;
      const after = skipParens(text, p);
      if (after < 0) continue;
      p = after;
      ws.lastIndex = p;
      ws.exec(text);
      p = ws.lastIndex;
    }
    word.lastIndex = p;
    const instM = word.exec(text);
    if (!instM || INST_SKIP_NAMES.has(instM[0])) continue;
    p = word.lastIndex;
    ws.lastIndex = p;
    ws.exec(text);
    p = ws.lastIndex;
    if (text[p] === "[") {
      const close = text.indexOf("]", p + 1);
      if (close < 0) continue;
      p = close + 1;
      ws.lastIndex = p;
      ws.exec(text);
      p = ws.lastIndex;
    }
    if (text[p] !== "(") continue;
    out.push({ module: mod, instance: instM[0] });
  }
  return out;
}

export interface DesignHierarchyNode {
  /** Unique branch key (e.g. "ctr" or "ctr/u_inc:inc4"). */
  key: string;
  /** Declared module name. */
  module: string;
  /** Instance name in its parent module, or null for a root module. */
  instance: string | null;
  /** File defining this module. */
  file: string;
  /** True on the root node of the active top module. */
  isTop: boolean;
  /** Child module instantiations inside this module, in source order. */
  children: DesignHierarchyNode[];
}

export interface DesignHierarchy {
  /** Module trees under Design Sources (the active top first, then any unreached root modules). */
  roots: DesignHierarchyNode[];
  /** Header files (.vh, .svh) and source files declaring no module yet. */
  extraFiles: string[];
  /** Constraint files (.sdc). */
  constraints: string[];
}

/**
 * Builds a Vivado-style Sources hierarchy from the project's RTL files:
 * - Design Sources: module instantiation tree rooted at `top`, followed by any other
 *   uninstantiated/unreached modules, plus headers and module-less source files.
 * - Constraints: every `.sdc` file.
 */
export function buildDesignHierarchy(files: Record<string, string>, top: string | null): DesignHierarchy {
  const names = sortedFileNames(files);
  const constraints: string[] = [];
  const extraFiles: string[] = [];
  const modFile = new Map<string, string>();
  const modBody = new Map<string, string>();
  const modOrder: string[] = [];

  for (const name of names) {
    const kind = rtlFileKind(name);
    if (kind === "sdc") {
      constraints.push(name);
      continue;
    }
    if (kind === "header") {
      extraFiles.push(name);
      continue;
    }
    const clean = stripVerilogComments(files[name]);
    const decls = [...clean.matchAll(MODULE_RE)];
    if (!decls.length) {
      extraFiles.push(name);
      continue;
    }
    for (let i = 0; i < decls.length; i++) {
      const mod = decls[i][1];
      if (modFile.has(mod)) continue;
      const start = decls[i].index! + decls[i][0].length;
      const limit = i + 1 < decls.length ? decls[i + 1].index! : clean.length;
      const slice = clean.slice(start, limit);
      const endM = /\bendmodule\b/.exec(slice);
      const block = endM ? slice.slice(0, endM.index) : slice;
      const semi = block.indexOf(";");
      modFile.set(mod, name);
      modBody.set(mod, semi >= 0 ? block.slice(semi + 1) : block);
      modOrder.push(mod);
    }
  }

  const known = new Set(modOrder);
  const childrenOf = new Map<string, { module: string; instance: string }[]>();
  const instantiatedMods = new Set<string>();
  for (const mod of modOrder) {
    const refs = instantiationsIn(modBody.get(mod) ?? "", known).filter((r) => r.module !== mod);
    childrenOf.set(mod, refs);
    for (const r of refs) instantiatedMods.add(r.module);
  }

  const reached = new Set<string>();
  const buildNode = (mod: string, instance: string | null, key: string, isTop: boolean, stack: Set<string>): DesignHierarchyNode => {
    reached.add(mod);
    const nextStack = new Set(stack);
    nextStack.add(mod);
    const children: DesignHierarchyNode[] = [];
    const seenKeys = new Map<string, number>();
    for (const ref of childrenOf.get(mod) ?? []) {
      if (nextStack.has(ref.module)) continue;
      const base = `${ref.instance}:${ref.module}`;
      const n = (seenKeys.get(base) ?? 0) + 1;
      seenKeys.set(base, n);
      const instKey = n === 1 ? ref.instance : `${ref.instance}#${n}`;
      children.push(buildNode(ref.module, ref.instance, `${key}/${instKey}:${ref.module}`, false, nextStack));
    }
    return { key, module: mod, instance, file: modFile.get(mod)!, isTop, children };
  };

  const roots: DesignHierarchyNode[] = [];
  if (top && known.has(top)) roots.push(buildNode(top, null, top, true, new Set()));
  // Uninstantiated sibling modules not reached from `top` (e.g. a parent when a submodule was set as Top, or a new unreferenced module).
  for (const mod of modOrder) {
    if (!reached.has(mod) && !instantiatedMods.has(mod)) roots.push(buildNode(mod, null, mod, false, new Set()));
  }
  // Any remaining cycle-only modules so no declared module is ever hidden from the tree.
  for (const mod of modOrder) {
    if (!reached.has(mod)) roots.push(buildNode(mod, null, mod, false, new Set()));
  }
  return { roots, extraFiles, constraints };
}

/**
 * The top module when none is chosen: the first module (in file order) no other module
 * instantiates, else the first module. Null when the files declare none.
 */
export function detectTopModule(files: Record<string, string>): string | null {
  const mods = extractModuleNames(files);
  if (!mods.length) return null;
  const used = instantiated(files, mods);
  return mods.find((m) => !used.has(m)) ?? mods[0];
}

/** File names in the order the workspace lists them: Verilog sources, headers, then constraints, each alphabetical. */
export function sortedFileNames(files: Record<string, string>): string[] {
  const rank = (n: string) => ({ verilog: 0, systemverilog: 0, header: 1, sdc: 2 })[rtlFileKind(n) ?? "sdc"];
  return Object.keys(files).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Only the entries with a safe name and text; null when none is left. */
export function readRtlFiles(v: unknown): Record<string, string> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, t] of Object.entries(v as Record<string, unknown>)) if (isSafeRtlFileName(k) && typeof t === "string") out[k] = t;
  return Object.keys(out).length ? out : null;
}

/** The file a legacy one-file `source` is shown as: named after its first module. */
export function legacyFileName(source: string): string {
  const m = modulesIn(source)[0];
  const name = m ? `${m}.v` : "top.v";
  return isSafeRtlFileName(name) ? name : "top.v";
}

export interface DigitalFiles {
  /** Every file, name → text. */
  files: Record<string, string>;
  /** The names, sorted as listed (sources, headers, constraints). */
  fileList: string[];
  /** The file open in the editor. */
  activeFile: string;
  activeText: string;
  /** The Verilog files (.v, .sv, .vh, .svh). */
  verilogFiles: Record<string, string>;
  /** The constraints: every .sdc file, joined; null when there is none. */
  sdcText: string | null;
  /** The modules the Verilog declares. */
  moduleNames: string[];
  /** The top module: the chosen one while it is still declared, else the detected one. */
  top: string | null;
  /** The top was chosen (not detected). */
  topChosen: boolean;
  /** The files came from a legacy one-file `source` (or the shuttle's example): not saved as files yet. */
  legacy: boolean;
}

/**
 * The project's RTL as files, whichever way it is saved: `files`, else the legacy `source` (or the
 * fallback, the shuttle's example) as one file.
 */
export function normalizeDigitalFiles(digital: DigitalSettings | undefined, fallbackSource: string): DigitalFiles {
  const saved = readRtlFiles(digital?.files);
  const legacy = !saved;
  const source = typeof digital?.source === "string" ? digital.source : fallbackSource;
  const files = saved ?? { [legacyFileName(source)]: source };
  const fileList = sortedFileNames(files);
  const activeFile = digital?.activeFile && digital.activeFile in files ? digital.activeFile : (fileList.find(isRtlSource) ?? fileList[0]);
  const verilogFiles: Record<string, string> = {};
  const sdc: string[] = [];
  for (const n of fileList) {
    if (isVerilogFile(n)) verilogFiles[n] = files[n];
    else sdc.push(files[n]);
  }
  const moduleNames = extractModuleNames(verilogFiles);
  const topChosen = !!digital?.top && moduleNames.includes(digital.top);
  const top = topChosen ? digital!.top! : detectTopModule(verilogFiles);
  return { files, fileList, activeFile, activeText: files[activeFile] ?? "", verilogFiles, sdcText: sdc.length ? sdc.join("\n") : null, moduleNames, top, topChosen, legacy };
}

/** The settings with the files written as files (a legacy `source` dropped), keeping the rest. */
export function withDigitalFiles(digital: DigitalSettings | undefined, files: Record<string, string>, activeFile?: string): DigitalSettings {
  const { source: _source, ...rest } = digital ?? {};
  const next: DigitalSettings = { ...rest, files };
  if (activeFile !== undefined) next.activeFile = activeFile;
  if (next.activeFile && !(next.activeFile in files)) delete next.activeFile;
  return next;
}

/** A new file's name: `base.ext`, numbered when taken. */
export function uniqueRtlFileName(files: Record<string, string>, base: string, ext: "v" | "sv" | "vh" | "svh" | "sdc"): string {
  const stem = base.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^[-.]+/, "") || "untitled";
  for (let i = 1; ; i++) {
    const name = `${stem}${i > 1 ? `_${i}` : ""}.${ext}`;
    if (!(name in files)) return name;
  }
}

/** Why a name cannot be given to a new or renamed file, or null when it can. */
export function rtlFileNameProblem(name: string, files: Record<string, string>): string | null {
  if (!name.trim()) return "Type a file name, such as spi_rx.v or constraints.sdc.";
  if (!rtlFileKind(name)) return "End the name in .v, .sv, .vh, .svh or .sdc.";
  if (!isSafeRtlFileName(name)) return "Use letters, digits, _ , - and . only, with no folders.";
  if (name in files) return `${name} already exists. Pick another name.`;
  return null;
}

/** What a new file starts with. */
export function newRtlFileText(name: string): string {
  const kind = rtlFileKind(name);
  const stem = name.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1");
  if (kind === "sdc") return "# Timing constraints (SDC) for the hardened block.\ncreate_clock -name clk -period 20 [get_ports clk]\n";
  if (kind === "header") return `// Shared definitions; include with \`include "${name}"\n`;
  return `module ${stem} (\n  input  wire clk,\n  input  wire rst_n\n);\n\nendmodule\n`;
}

/** The Verilog sources with each `include "x.vh"` of a file in the set replaced by its text (headers left out as files). */
export function inlineIncludes(verilog: Record<string, string>): Record<string, string> {
  const expand = (text: string, seen: string[]): string =>
    text.replace(/^[ \t]*`include\s+"([^"]+)"[^\n]*$/gm, (line, inc: string) => {
      const base = inc.split(/[\\/]/).pop()!;
      if (!(base in verilog) || seen.includes(base)) return line;
      return expand(verilog[base], [...seen, base]);
    });
  const out: Record<string, string> = {};
  for (const name of sortedFileNames(verilog)) if (isRtlSource(name)) out[name] = expand(verilog[name], [name]);
  return out;
}

/** What a harden takes from the files: every source (headers inlined), the constraints and the top. */
export function hardenSources(d: DigitalFiles): { verilogFiles: Record<string, string>; sdc?: string; top?: string } {
  return { verilogFiles: d.verilogFiles, ...(d.sdcText?.trim() ? { sdc: d.sdcText } : {}), ...(d.top ? { top: d.top } : {}) };
}

/**
 * The one module text the Instant Preview reads (it maps a single module): the open file when it
 * is a source, else the file declaring the top, else every source joined.
 */
export function previewSource(d: DigitalFiles): string {
  const sources = inlineIncludes(d.verilogFiles);
  if (d.activeFile in sources) return sources[d.activeFile];
  const topFile = d.top ? Object.keys(sources).find((n) => modulesIn(sources[n]).includes(d.top!)) : undefined;
  if (topFile) return sources[topFile];
  return Object.values(sources).join("\n");
}

/** The rtl/<name> entries of a project's files (as read from its folder), or null when there are none. */
export function rtlFilesFromFolder(files: Record<string, string>): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [path, text] of Object.entries(files)) {
    const m = /^rtl\/([^/]+)$/.exec(path);
    if (m && isSafeRtlFileName(m[1])) out[m[1]] = text;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * What Yosys reads: the sources with their headers inlined (a header alone is not compiled), and
 * the constraints and top passed on. Null when the files hold no source with a module.
 */
export function hardenInput(verilogFiles: Record<string, string>, opts: { sdc?: string | null; top?: string | null } = {}): { verilog: Record<string, string>; sdc?: string; top?: string } | null {
  const verilog = inlineIncludes(verilogFiles);
  if (!Object.values(verilog).some((t) => modulesIn(t).length)) return null;
  const top = opts.top ?? detectTopModule(verilogFiles);
  return { verilog, ...(opts.sdc?.trim() ? { sdc: opts.sdc } : {}), ...(top ? { top } : {}) };
}

/** A project's saved RTL as `hardenInput` (files, else the legacy source); null when it has none. */
export function projectHardenInput(digital: DigitalSettings | undefined): ReturnType<typeof hardenInput> {
  if (!readRtlFiles(digital?.files) && !digital?.source?.trim()) return null;
  const d = normalizeDigitalFiles(digital, "");
  return hardenInput(d.verilogFiles, { sdc: d.sdcText, top: d.top });
}
