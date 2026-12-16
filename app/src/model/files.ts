// Project <-> files in the project folder. Readable JSON, one file per cell.

import { readComments } from "./comments.ts";
import { readTestbenches, savedCell } from "./testbenches.ts";
import { defaultSim, type Cell, type Project } from "../../../core/model/types.ts";
import { readProjectMacros } from "../../../core/digital-macro.ts";
import { readDrcWaivers } from "../../../core/drc-waivers.ts";
import { withEvaluatedLiterals } from "../../../core/model/expr-literals.ts";
import { isSafeRtlFileName, readRtlFiles, RTL_DIR, rtlFilesFromFolder } from "./digital-files.ts";
import { currentCellFormat, currentProjectFormatVersion, migrateProjectFiles, projectBackupFiles, type ProjectMigration } from "../../../core/model/project-format.ts";
import { readPins } from "../../../core/version-pins.ts";

/**
 * Each cell's file, from its name: letters, digits, `_` and `-`, at most 80 of them, and apart from
 * every other cell's file however a file system compares names (`a b` and `a_b`, `Amp` and `amp` on
 * macOS and Windows), the later cell numbered (`a_b_2`). A cell keeps its file while no earlier cell
 * takes its name; readers follow `project.json`'s `file`, whatever it is.
 */
function cellFileNames(cells: Cell[]): Map<Cell, string> {
  const out = new Map<Cell, string>();
  const used = new Set<string>();
  for (const cell of cells) {
    const base = cell.name.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 80) || "cell";
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}_${n}`;
    used.add(name.toLowerCase());
    out.set(cell, `cells/${name}.cell.json`);
  }
  return out;
}

const LAYOUT_MULTILINE_ARRAYS = new Set(["shapes", "devices", "pins", "refs", "labels", "terminals", "markers", "notes", "opaque"]);

function layoutJson(layout: unknown, indent = "  "): string {
  if (typeof layout !== "object" || layout === null || Array.isArray(layout)) return JSON.stringify(layout);
  const rec = layout as Record<string, unknown>;
  const entries = Object.entries(rec).filter(([, v]) => v !== undefined);
  if (!entries.length) return "{}";
  const inner = indent + "  ";
  const lines = entries.map(([k, v]) => {
    if (LAYOUT_MULTILINE_ARRAYS.has(k) && Array.isArray(v)) {
      if (v.length === 0) return `${inner}${JSON.stringify(k)}: []`;
      return `${inner}${JSON.stringify(k)}: [\n${v.map((item) => `${inner}  ${JSON.stringify(item)}`).join(",\n")}\n${inner}]`;
    }
    if (k === "library" && typeof v === "object" && v !== null && !Array.isArray(v)) {
      const libEntries = Object.entries(v as Record<string, unknown>).filter(([, lv]) => lv !== undefined);
      if (!libEntries.length) return `${inner}"library": {}`;
      const libInner = inner + "  ";
      const libLines = libEntries.map(([lk, lv]) => `${libInner}${JSON.stringify(lk)}: ${layoutJson(lv, libInner)}`);
      return `${inner}"library": {\n${libLines.join(",\n")}\n${inner}}`;
    }
    return `${inner}${JSON.stringify(k)}: ${JSON.stringify(v)}`;
  });
  return `{\n${lines.join(",\n")}\n${indent}}`;
}

/** Compact but diff-friendly: one part or wire per line. The active testbench is not saved (model/testbenches.ts). */
function cellJson(view: Cell): string {
  const cell = savedCell(view);
  const rows = (items: unknown[]) => (items.length ? `[\n${items.map((i) => `    ${JSON.stringify(i)}`).join(",\n")}\n  ]` : "[]");
  return [
    "{",
    `  "format": ${JSON.stringify(currentCellFormat())},`,
    `  "id": ${JSON.stringify(cell.id)},`,
    `  "name": ${JSON.stringify(cell.name)},`,
    ...(cell.sim ? [`  "sim": ${JSON.stringify(cell.sim)},`] : []),
    ...(cell.specs ? [`  "specs": ${JSON.stringify(cell.specs)},`] : []),
    // The one testbench's view configuration (several testbenches keep theirs in "testbenches"); left out when empty.
    ...(cell.viewConfig && Object.keys(cell.viewConfig).length ? [`  "viewConfig": ${JSON.stringify(cell.viewConfig)},`] : []),
    ...(cell.params && Object.keys(cell.params).length ? [`  "params": ${JSON.stringify(cell.params)},`] : []),
    ...(cell.symbol ? [`  "symbol": ${JSON.stringify(cell.symbol)},`] : []),
    ...(cell.views?.length ? [`  "views": ${JSON.stringify(cell.views)},`] : []),
    // Several testbenches (or one renamed): all of them, in their fixed order, in place of "sim" / "specs".
    ...(cell.testbenches?.length ? [`  "testbenches": [\n${cell.testbenches.map((t) => `    ${JSON.stringify(t)}`).join(",\n")}\n  ],`] : []),
    ...(cell.layoutConstraints?.length ? [`  "layoutConstraints": ${JSON.stringify(cell.layoutConstraints)},`] : []),
    ...(cell.drcWaivers?.length ? [`  "drcWaivers": [\n${cell.drcWaivers.map((w) => `    ${JSON.stringify(w)}`).join(",\n")}\n  ],`] : []),
    ...(cell.layout ? [`  "layout": ${layoutJson(cell.layout)},`] : []),
    `  "parts": ${rows(cell.parts)},`,
    `  "wires": ${rows(cell.wires)}`,
    "}",
    "",
  ].join("\n");
}

/**
 * The digital settings project.json keeps, or undefined when none is set. The RTL files themselves
 * are saved as rtl/<name> (`rtlFiles`), so project.json carries only the open file and the top;
 * a legacy one-file `source` stays in project.json until the RTL is saved as files.
 */
function digitalJson(d: Project["digital"] | undefined): Project["digital"] | undefined {
  if (!d || typeof d !== "object") return undefined;
  const out: NonNullable<Project["digital"]> = {};
  const files = readRtlFiles(d.files);
  if (typeof d.templateId === "string" && d.templateId) out.templateId = d.templateId;
  if (typeof d.source === "string" && !files) out.source = d.source;
  if (typeof d.clockMHz === "number" && Number.isFinite(d.clockMHz) && d.clockMHz > 0) out.clockMHz = d.clockMHz;
  if (isSafeRtlFileName(d.activeFile)) out.activeFile = d.activeFile;
  if (typeof d.top === "string" && /^[A-Za-z_][A-Za-z0-9_$]*$/.test(d.top)) out.top = d.top;
  return Object.keys(out).length ? out : undefined;
}

/** The project's RTL files as they go into its folder: rtl/<name>. */
function rtlFiles(d: Project["digital"] | undefined): Record<string, string> {
  const files = readRtlFiles(d?.files);
  return files ? Object.fromEntries(Object.entries(files).map(([n, t]) => [`${RTL_DIR}/${n}`, t])) : {};
}

/** project.json's digital settings with the folder's rtl/ files (which win over any listed in project.json). */
function readDigital(saved: unknown, files: Record<string, string>): Project["digital"] | undefined {
  const base = digitalJson(saved as Project["digital"]);
  const inline = readRtlFiles((saved as Project["digital"] | undefined)?.files);
  const onDisk = rtlFilesFromFolder(files);
  const rtl = onDisk || inline ? { ...inline, ...onDisk } : null;
  if (!rtl) return base;
  const { source: _legacy, ...rest } = base ?? {};
  const out: NonNullable<Project["digital"]> = { ...rest, files: rtl };
  if (out.activeFile && !(out.activeFile in rtl)) delete out.activeFile;
  return out;
}

export function toFiles(drawn: Project): Record<string, string> {
  // The number beside each design-variable expression is saved as the expression gives it, so
  // the file never carries a stale size (core/model/expr-literals.ts).
  const project = withEvaluatedLiterals(drawn);
  const files: Record<string, string> = {};
  const fileOf = cellFileNames(project.cells);
  const index = {
    // A save is always in this build's format (an older project read in is migrated, core/model/project-format.ts).
    format: `latchworks.project/${currentProjectFormatVersion()}`,
    name: project.name,
    pdk: project.pdk,
    corner: project.corner,
    ...(project.annotate && project.annotate !== "off" ? { annotate: project.annotate } : {}),
    ...(project.params && Object.keys(project.params).length ? { params: project.params } : {}),
    ...(project.libraries?.length ? { libraries: project.libraries } : {}),
    cells: project.cells.map((c) => ({ id: c.id, name: c.name, file: fileOf.get(c)! })),
    // Review comments (model/comments.ts); left out when there are none, so older projects save unchanged.
    ...(project.comments?.length ? { comments: project.comments } : {}),
    // The digital workspace's RTL and settings; left out until it is used.
    ...(digitalJson(project.digital) ? { digital: digitalJson(project.digital) } : {}),
    // The macros' manifests and placement abstracts (never their files, which stay in macros/<cell>/).
    ...(readProjectMacros(project.macros) ? { macros: readProjectMacros(project.macros) } : {}),
    // The versions the project is pinned to (core/version-pins.ts); left out until frozen.
    ...(readPins(project.pins) ? { pins: readPins(project.pins) } : {}),
  };
  files["project.json"] = JSON.stringify(index, null, 2) + "\n";
  for (const cell of project.cells) files[fileOf.get(cell)!] = cellJson(cell);
  // The RTL and constraints as real files, so any editor can open them; a whole-project save
  // removes the rtl/ files no longer in the project (prune_stale_rtl in main.rs).
  Object.assign(files, rtlFiles(project.digital));
  return files;
}

/** The testbench fields of a saved cell; a hand-edited list that cannot be read stops the load with the reason. */
function testbenchFields(c: { sim?: unknown; specs?: unknown; testbench?: unknown; testbenches?: unknown }, cellName: string) {
  const { warnings, ...fields } = readTestbenches(c, defaultSim);
  if (warnings.length) throw new Error(`${cellName}: ${warnings[0]}`);
  return fields;
}

/** A project read from its folder's files, with how it was brought to this build's format. */
export interface ReadProject {
  project: Project;
  /** Set when the folder was saved in an older format and migrated in memory. */
  migration: ProjectMigration | null;
  /**
   * With `migration`: the files the first save writes beside the project's (the old files under
   * `.latchworks/backup/<version>/`), then forgets; core/model/project-format.ts `projectBackupFiles`.
   */
  backup: Record<string, string> | null;
}

/**
 * Reads a project folder's files (every reader: the app, the CLI, the MCP server). An older format
 * is migrated in memory (`migration`, `backup` for the first save); a newer one is refused with the
 * version it needs.
 */
export function readProjectFiles(files: Record<string, string>): ReadProject {
  const migration = migrateProjectFiles(files);
  const migrated = migration.from < migration.to;
  return { project: parseProjectFiles(migration.files), migration: migrated ? migration : null, backup: migrated ? projectBackupFiles(files, migration.from, migration.to) : null };
}

/** A project from its folder's files (see readProjectFiles). */
export function fromFiles(files: Record<string, string>): Project {
  return readProjectFiles(files).project;
}

function parseProjectFiles(files: Record<string, string>): Project {
  const index = JSON.parse(files["project.json"]);
  const cells: Cell[] = index.cells.map((entry: { id: string; name: string; file: string }) => {
    const text = files[entry.file];
    if (!text) throw new Error(`The project lists "${entry.name}" but ${entry.file} is missing.`);
    const c = JSON.parse(text);
    return {
      id: c.id,
      name: c.name,
      parts: c.parts ?? [],
      wires: c.wires ?? [],
      ...(c.params ? { params: c.params } : {}),
      ...(c.symbol ? { symbol: c.symbol } : {}),
      ...(c.views ? { views: c.views } : {}),
      ...(Array.isArray(c.layoutConstraints) && c.layoutConstraints.length ? { layoutConstraints: c.layoutConstraints } : {}),
      ...(readDrcWaivers(c.drcWaivers) ? { drcWaivers: readDrcWaivers(c.drcWaivers) } : {}),
      ...(c.layout ? { layout: c.layout } : {}),
      ...testbenchFields(c, entry.name),
    };
  });
  const read = readComments(index.comments);
  const comments = read.comments.length ? { comments: read.comments } : {};
  const annotate = ["region", "key", "all"].includes(index.annotate) ? { annotate: index.annotate as Project["annotate"] } : {};
  // A file saved before the numbers were kept up to date may carry stale ones beside its expressions.
  return withEvaluatedLiterals({
    format: index.format,
    name: index.name,
    pdk: index.pdk,
    corner: index.corner,
    ...annotate,
    ...(index.params ? { params: index.params } : {}),
    ...(index.libraries ? { libraries: index.libraries } : {}),
    cells,
    ...comments,
    ...(readDigital(index.digital, files) ? { digital: readDigital(index.digital, files) } : {}),
    ...(readProjectMacros(index.macros) ? { macros: readProjectMacros(index.macros) } : {}),
    ...(readPins(index.pins) ? { pins: readPins(index.pins) } : {}),
  });
}
