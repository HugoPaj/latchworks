// Project <-> files in the project folder. Readable JSON, one file per cell.

import { readComments } from "./comments.ts";
import { readTestbenches, savedCell } from "./testbenches.ts";
import { defaultSim, type Cell, type Project } from "../../../core/model/types.ts";

const fileName = (cell: Cell) => `cells/${cell.name.replace(/[^A-Za-z0-9_-]+/g, "_")}.cell.json`;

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
    `  "format": "latchworks.cell/0",`,
    `  "id": ${JSON.stringify(cell.id)},`,
    `  "name": ${JSON.stringify(cell.name)},`,
    ...(cell.sim ? [`  "sim": ${JSON.stringify(cell.sim)},`] : []),
    ...(cell.specs ? [`  "specs": ${JSON.stringify(cell.specs)},`] : []),
    ...(cell.params && Object.keys(cell.params).length ? [`  "params": ${JSON.stringify(cell.params)},`] : []),
    ...(cell.symbol ? [`  "symbol": ${JSON.stringify(cell.symbol)},`] : []),
    ...(cell.views?.length ? [`  "views": ${JSON.stringify(cell.views)},`] : []),
    // Several testbenches (or one renamed): all of them, in their fixed order, in place of "sim" / "specs".
    ...(cell.testbenches?.length ? [`  "testbenches": [\n${cell.testbenches.map((t) => `    ${JSON.stringify(t)}`).join(",\n")}\n  ],`] : []),
    ...(cell.layoutConstraints?.length ? [`  "layoutConstraints": ${JSON.stringify(cell.layoutConstraints)},`] : []),
    ...(cell.layout ? [`  "layout": ${layoutJson(cell.layout)},`] : []),
    `  "parts": ${rows(cell.parts)},`,
    `  "wires": ${rows(cell.wires)}`,
    "}",
    "",
  ].join("\n");
}

/** The digital settings worth saving, or undefined when none is set. */
function digitalJson(d: Project["digital"] | undefined): Project["digital"] | undefined {
  if (!d || typeof d !== "object") return undefined;
  const out: NonNullable<Project["digital"]> = {};
  if (typeof d.templateId === "string" && d.templateId) out.templateId = d.templateId;
  if (typeof d.source === "string") out.source = d.source;
  if (typeof d.clockMHz === "number" && Number.isFinite(d.clockMHz) && d.clockMHz > 0) out.clockMHz = d.clockMHz;
  return Object.keys(out).length ? out : undefined;
}

export function toFiles(project: Project): Record<string, string> {
  const files: Record<string, string> = {};
  const index = {
    format: project.format,
    name: project.name,
    pdk: project.pdk,
    corner: project.corner,
    ...(project.annotate && project.annotate !== "off" ? { annotate: project.annotate } : {}),
    ...(project.params && Object.keys(project.params).length ? { params: project.params } : {}),
    ...(project.libraries?.length ? { libraries: project.libraries } : {}),
    cells: project.cells.map((c) => ({ id: c.id, name: c.name, file: fileName(c) })),
    // Review comments (model/comments.ts); left out when there are none, so older projects save unchanged.
    ...(project.comments?.length ? { comments: project.comments } : {}),
    // The digital workspace's RTL and settings; left out until it is used.
    ...(digitalJson(project.digital) ? { digital: digitalJson(project.digital) } : {}),
  };
  files["project.json"] = JSON.stringify(index, null, 2) + "\n";
  for (const cell of project.cells) files[fileName(cell)] = cellJson(cell);
  return files;
}

/** The testbench fields of a saved cell; a hand-edited list that cannot be read stops the load with the reason. */
function testbenchFields(c: { sim?: unknown; specs?: unknown; testbench?: unknown; testbenches?: unknown }, cellName: string) {
  const { warnings, ...fields } = readTestbenches(c, defaultSim);
  if (warnings.length) throw new Error(`${cellName}: ${warnings[0]}`);
  return fields;
}

export function fromFiles(files: Record<string, string>): Project {
  const index = JSON.parse(files["project.json"]);
  if (index.format !== "latchworks.project/0") throw new Error("This folder was saved by a newer version of Latchworks.");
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
      ...(c.layout ? { layout: c.layout } : {}),
      ...testbenchFields(c, entry.name),
    };
  });
  const read = readComments(index.comments);
  const comments = read.comments.length ? { comments: read.comments } : {};
  const annotate = ["region", "key", "all"].includes(index.annotate) ? { annotate: index.annotate as Project["annotate"] } : {};
  return {
    format: index.format,
    name: index.name,
    pdk: index.pdk,
    corner: index.corner,
    ...annotate,
    ...(index.params ? { params: index.params } : {}),
    ...(index.libraries ? { libraries: index.libraries } : {}),
    cells,
    ...comments,
    ...(digitalJson(index.digital) ? { digital: digitalJson(index.digital) } : {}),
  };
}
