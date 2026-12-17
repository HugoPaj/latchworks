// `cli plugin check <dir>`: a plug-in folder checked before it is published or installed. It
// extends `pdk check`: the manifest's form (core/plugins.ts), every file it names, and each kind
// read as Latchworks reads it: a PDK package through `checkPdkPackage` (with its data, when the
// plug-in ships it in data/ or it is installed), symbols against the devices they draw, a tool's
// description, a skill's SKILL.md and a script's Tcl. Each finding has a severity, a path, a
// message and a fix. The installer runs the same check on what it fetched before anything moves
// into place (core/plugins-node.ts).

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { safeEntryPath } from "./addons.ts";
import { appVersion } from "./app-version-node.ts";
import { symbolProblems, symbolsFromFiles } from "./model/pdk-symbol.ts";
import type { Pdk } from "./pdk.ts";
import { checkPdkPackage } from "./pdk-check-node.ts";
import { listPdkIds, loadPdk } from "./pdk-node.ts";
import { insidePlugin, resolvePluginFiles, skillHeader } from "./plugins-installed.ts";
import { isPluginId, manifestFindings, PLUGIN_API_VERSION, PLUGIN_MANIFEST, pluginFit, pluginTreeDigestText, type PluginFinding, type PluginManifest } from "./plugins.ts";
import { Tcl } from "./tcl.ts";

export interface PluginCheckReport {
  dir: string;
  id: string | null;
  name: string | null;
  version: string | null;
  /** The SHA-256 a marketplace pins for this folder as a git or folder source. */
  sha256: string;
  ok: boolean;
  errors: number;
  warnings: number;
  findings: PluginFinding[];
}

export function listFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (r === ".git") continue;
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

function links(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (r === ".git") continue;
    if (e.isSymbolicLink()) out.push(r);
    else if (e.isDirectory()) out.push(...links(dir, r));
  }
  return out;
}

/** The SHA-256 a marketplace pins for a git or folder source: of `pluginTreeDigestText` over its files. */
export function pluginTreeSha256(dir: string): string {
  const files = listFiles(dir).map((path) => ({ path, sha256: createHash("sha256").update(readFileSync(join(dir, path))).digest("hex") }));
  return createHash("sha256").update(pluginTreeDigestText(files)).digest("hex");
}

const err = (path: string, message: string, fix: string): PluginFinding => ({ severity: "error", path, message, fix });
const warn = (path: string, message: string, fix: string): PluginFinding => ({ severity: "warning", path, message, fix });
const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);

/** A symbols folder's files, as the loaders read them. */
function symbolFiles(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isFile() && /\.(json|sym)$/.test(e.name)) files[e.name] = readFileSync(join(dir, e.name), "utf8");
  return files;
}

function toolFindings(dir: string, rel: string, at: string, m: PluginManifest, installing: boolean): PluginFinding[] {
  const file = insidePlugin(dir, rel);
  if (!file) return [err(at, `${rel} is outside the plug-in.`, "Give a path inside the plug-in's folder.")];
  if (!existsSync(file)) {
    // A tool.json may come in the platform's archive with its program (the Xyce plug-in's does).
    if (m.archives && Object.keys(m.archives).length && !installing) return [warn(at, `${rel} is not in the folder; it should come from the plug-in's archive.`, "Check that every archive unpacks it at that path.")];
    return [err(at, `${rel} is missing.`, "Add the tool.json, or remove it from provides.tools.")];
  }
  let spec: Record<string, unknown>;
  try {
    spec = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [err(at, `${rel} does not read as JSON.`, "Write the tool.json as the add-ons' (docs/plugins.md, Tools).")];
  }
  const out: PluginFinding[] = [];
  if (!spec || typeof spec !== "object") return [err(at, `${rel} is not a JSON object.`, "Write the tool.json as the add-ons'.")];
  if (!isPluginId(spec.tool)) out.push(err(`${at}: tool`, `${rel} names no tool id.`, `Give "tool": the id Latchworks looks for, such as "xyce" or "openems".`));
  if (typeof spec.version !== "string" || !spec.version) out.push(warn(`${at}: version`, `${rel} gives no version.`, `Give "version", so runs record which build ran.`));
  const prog = spec.program ?? spec.wasm;
  if (typeof prog !== "string" || safeEntryPath(prog) === null) out.push(err(`${at}: program`, `${rel} names no program inside the plug-in.`, `Give "program" (or "wasm"), relative to the tool.json's folder.`));
  else {
    const full = insidePlugin(dirname(file), prog);
    if (!full || !existsSync(full)) {
      if (m.archives && Object.keys(m.archives).length && !installing) out.push(warn(`${at}: program`, `${prog} is not in the folder; it should come from the plug-in's archive.`, "Check that every archive unpacks it at that path."));
      else out.push(err(`${at}: program`, `${prog} is missing.`, "Add the program, or an archive that brings it."));
    }
  }
  if (spec.args !== undefined && !(Array.isArray(spec.args) && spec.args.every((a) => typeof a === "string"))) out.push(err(`${at}: args`, "args is not a list of strings.", "Give the leading arguments as strings, or leave them out."));
  if (spec.env !== undefined && !(spec.env && typeof spec.env === "object" && !Array.isArray(spec.env) && Object.values(spec.env).every((v) => typeof v === "string"))) out.push(err(`${at}: env`, "env is not an object of strings.", "Give the variables as strings, or leave them out."));
  return out;
}

/**
 * Checks the plug-in in `dir`. `installing`: the folder is what the installer fetched, its
 * archive already unpacked into it, so a tool's program must be there.
 */
export function checkPlugin(dir: string, opts: { installing?: boolean; app?: string } = {}): PluginCheckReport {
  const findings: PluginFinding[] = [];
  const report = (m: Partial<PluginManifest> | null): PluginCheckReport => {
    const errors = findings.filter((f) => f.severity === "error").length;
    let sha256 = "";
    try {
      sha256 = pluginTreeSha256(dir);
    } catch {}
    return { dir, id: typeof m?.id === "string" ? m.id : null, name: typeof m?.name === "string" ? m.name : null, version: typeof m?.version === "string" ? m.version : null, sha256, ok: errors === 0, errors, warnings: findings.length - errors, findings };
  };
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    findings.push(err("", `${dir} is not a folder.`, "Give the plug-in's folder."));
    return report(null);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, PLUGIN_MANIFEST), "utf8"));
  } catch (e) {
    findings.push(err(PLUGIN_MANIFEST, existsSync(join(dir, PLUGIN_MANIFEST)) ? `${PLUGIN_MANIFEST} does not read as JSON: ${(e as Error).message}` : `The folder has no ${PLUGIN_MANIFEST}.`, "Write the manifest as docs/plugins.md shows."));
    return report(null);
  }
  findings.push(...manifestFindings(raw));
  if (findings.some((f) => f.severity === "error")) return report(raw as Partial<PluginManifest>);
  const m = raw as PluginManifest;
  const fit = pluginFit(m, { app: opts.app ?? appVersion(), api: PLUGIN_API_VERSION });
  if (fit) findings.push(warn("requires", `${fit.reason} It would be off here.`, fit.fix));
  const p = m.provides;
  const ownPdks: Pdk[] = [];
  /** The symbols/ folders beside the plug-in's own pdk.json files, which checkPdkPackage has read with them. */
  const readWith = new Set<string>();
  // PDK packages: the package checks of `pdk check`, each finding under the manifest's entry.
  (p.pdks ?? []).forEach((rel, i) => {
    const at = `provides.pdks[${i}]`;
    const file = insidePlugin(dir, rel);
    if (!file || !existsSync(file)) {
      findings.push(err(at, `${rel} is missing.`, "Add the package's pdk.json, or remove it from provides.pdks."));
      return;
    }
    try {
      const r = checkPdkPackage(file);
      for (const f of r.findings) findings.push({ ...f, path: f.path ? `${rel}: ${f.path}` : rel });
      ownPdks.push(JSON.parse(readFileSync(file, "utf8")) as Pdk);
      readWith.add(resolve(dirname(file), "symbols"));
    } catch (e) {
      findings.push(err(at, `${rel} could not be read: ${(e as Error).message}`, "Correct the package."));
    }
  });
  // Symbols: against the plug-in's own packages, or the installed package they name.
  (p.symbols ?? []).forEach((s, i) => {
    const at = `provides.symbols[${i}]`;
    const rel = typeof s === "string" ? s : s.path;
    const d = insidePlugin(dir, rel);
    if (!d || !existsSync(d) || !statSync(d).isDirectory()) {
      findings.push(err(at, `${rel} is missing.`, "Add the folder, or remove it from provides.symbols."));
      return;
    }
    const files = symbolFiles(d);
    if (!Object.keys(files).length) findings.push(warn(at, `${rel} holds no .json or .sym symbol.`, "Add the symbols, or remove the entry."));
    let targets: Pdk[] = [];
    if (typeof s === "string") {
      // A folder beside the package's pdk.json was checked with it (pdk check reads it).
      targets = readWith.has(resolve(d)) && ownPdks.length === 1 ? [] : ownPdks;
      if (!ownPdks.length) findings.push(err(at, `${rel} is for the plug-in's own PDKs, and it provides none.`, `Name the PDK it is for: {"pdk": "<id>", "path": "${rel}"}.`));
    } else if (listPdkIds().includes(s.pdk)) {
      try {
        targets = [loadPdk(s.pdk)];
      } catch {}
    } else findings.push(warn(at, `The PDK ${s.pdk} is not installed here, so its devices were not checked against these symbols.`, `Install ${s.pdk} and check again.`));
    for (const pdk of targets) {
      const symbols = symbolsFromFiles(files, pdk.symbols);
      const devices = (pdk.devices ?? []).filter((dv) => dv && typeof dv.id === "string" && Array.isArray(dv.pins));
      for (const f of symbolProblems({ symbols, devices })) {
        // Only what these files change: a symbol of theirs, or a device that now draws with one.
        const name = /^symbols\.(.+)$/.exec(f.path)?.[1] ?? /^devices\[(\d+)\]/.exec(f.path)?.[1];
        const touches = f.path.startsWith("symbols.") ? Object.keys(files).some((x) => x.replace(/\.(json|sym)$/, "") === name) : true;
        if (touches) findings.push({ ...f, path: `${rel} (${pdk.id}): ${f.path}` });
      }
    }
  });
  (p.tools ?? []).forEach((rel, i) => findings.push(...toolFindings(dir, rel, `provides.tools[${i}]`, m, !!opts.installing)));
  // Skills: a SKILL.md whose front matter names it and says when to use it.
  (p.skills ?? []).forEach((rel, i) => {
    const at = `provides.skills[${i}]`;
    const d = insidePlugin(dir, rel);
    const f = d ? join(d, "SKILL.md") : "";
    if (!f || !existsSync(f)) {
      findings.push(err(at, `${rel} has no SKILL.md.`, "Add SKILL.md, or remove the entry."));
      return;
    }
    const text = readFileSync(f, "utf8");
    if (!/^---\r?\n[\s\S]*?\r?\n---/.test(text)) {
      findings.push(warn(at, `${rel}SKILL.md has no front matter.`, "Start it with ---, name: and description:, then ---."));
      return;
    }
    const h = skillHeader(text, rel);
    if (!/^name:/m.test(text)) findings.push(warn(at, `${rel}'s SKILL.md gives no name.`, "Add name: to its front matter."));
    if (!h.description) findings.push(warn(at, `${rel}'s SKILL.md gives no description.`, "Add description: saying when an agent should use it."));
  });
  // Scripts: each file found, and read as Tcl (syntax only; nothing runs).
  const { files: found, missing } = resolvePluginFiles(dir, m);
  for (const miss of missing) {
    if (!/match|script/.test(miss) || !(p.scripts ?? []).some((s) => miss.startsWith(s))) continue;
    findings.push(err(`provides.scripts`, sentence(miss[0].toUpperCase() + miss.slice(1)), "Add the scripts, or correct the path."));
  }
  for (const s of found.scripts) {
    try {
      new Tcl().parse(readFileSync(s.file, "utf8"));
    } catch (e) {
      const line = (e as { line?: number }).line;
      findings.push(err(s.rel, `${s.rel}${line ? ` line ${line}` : ""}: ${sentence((e as Error).message)}`, "Correct the script's Tcl."));
    }
  }
  // A symbolic link is refused on install (it could point out of the folder).
  // (An archive's links, unpacked by the installer, are checked as they are unpacked.)
  if (!opts.installing) for (const rel of links(dir)) findings.push(err(rel, `${rel} is a symbolic link, which a plug-in may not hold.`, "Replace it with the file itself."));
  return report(m);
}
