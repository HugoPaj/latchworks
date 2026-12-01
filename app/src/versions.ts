// Earlier versions of a schematic, to compare against and to go back to.
// Three kinds: how the project was when it was opened (kept in memory), versions kept in
// the project folder (.latchworks/history, written automatically and on request), and the
// git history when the project folder is inside a git repository.

import { backend, type Versions } from "./bridge.ts";
import { parseCellFile } from "../../core/model/diff.ts";
import { fromFiles, toFiles } from "./model/files.ts";
import { defaultSim, type Cell, type Project } from "../../core/model/types.ts";
import { actions, useApp } from "./store.ts";

/** Versions kept per schematic; the oldest are dropped. */
const KEEP = 40;
/** At most one automatic version per schematic in this time. */
const EVERY_MS = 5 * 60 * 1000;

let opened: { dir: string; project: Project } | null = null;
const lastKept = new Map<string, number>();

/** The file a cell is saved in, relative to the project folder, and its contents. */
export function cellFile(project: Project, cell: Cell): { file: string; text: string } {
  const files = toFiles({ ...project, cells: [cell] });
  const file = Object.keys(files).find((f) => f !== "project.json")!;
  return { file, text: files[file] };
}

async function keep(dir: string, project: Project, force: boolean): Promise<number> {
  const b = await backend();
  const now = Date.now();
  let written = 0;
  for (const cell of project.cells) {
    const key = `${dir}\n${cell.id}`;
    if (!force && now - (lastKept.get(key) ?? 0) < EVERY_MS) continue;
    lastKept.set(key, now);
    if (await b.snapshot(dir, cell.id, cellFile(project, cell).text, KEEP)) written++;
  }
  return written;
}

// Keep a version when a project is opened (so the state before this session survives), and
// then every few minutes as changes are saved.
useApp.subscribe((s, prev) => {
  if (s.dir !== prev.dir || (s.project && !prev.project)) {
    opened = s.dir && s.project ? { dir: s.dir, project: s.project } : null;
    if (s.dir && s.project) void keep(s.dir, s.project, true).catch(() => {});
    return;
  }
  if (s.saveState === "saved" && prev.saveState !== "saved" && s.dir && s.project) void keep(s.dir, s.project, false).catch(() => {});
});

/** "Keep version": record the current state of every schematic now. */
export async function keepVersionNow() {
  const { dir, project } = useApp.getState();
  if (!dir || !project) return;
  try {
    const n = await keep(dir, project, true);
    actions.toast(n ? "Version kept. Compare with it from Edit → Compare." : "This version is already kept.");
  } catch (e) {
    actions.toast(`Could not keep a version: ${(e as Error).message}`);
  }
}

export type Source =
  | { type: "opened" }
  | { type: "disk" }
  | { type: "snapshot"; name: string; at: number }
  | { type: "commit"; sha: string; path: string; at: string; subject: string; author: string }
  | { type: "file"; name: string; text: string }
  | { type: "folder"; dir: string; cell?: string };

export interface Loaded {
  cell: Cell;
  /** The project the old version belongs to (for the blocks it uses). */
  project: Project;
  /** Schematics to choose from, when the source is another project. */
  choices?: { id: string; name: string }[];
}

export const when = (at: number | string) =>
  new Date(at).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function sourceLabel(s: Source): string {
  switch (s.type) {
    case "opened":
      return "When the project was opened";
    case "disk":
      return "Last saved file";
    case "snapshot":
      return `Kept version, ${when(s.at)}`;
    case "commit":
      return `${s.sha.slice(0, 7)} ${s.subject}`;
    case "file":
      return s.name;
    case "folder":
      return `Project in ${s.dir}`;
  }
}

export async function listVersions(cell: Cell): Promise<Versions> {
  const { dir, project } = useApp.getState();
  if (!dir || !project) return { snapshots: [], commits: null };
  return (await backend()).listVersions(dir, cellFile(project, cell).file, cell.id);
}

/** Loads the version of `cell` that `source` points at. Throws with a plain message when it cannot. */
export async function load(source: Source, cell: Cell): Promise<Loaded> {
  const { dir, project } = useApp.getState();
  if (!dir || !project) throw new Error("No project is open.");
  const b = await backend();
  const withCell = (old: Cell): Loaded => ({ cell: old, project: { ...project, cells: project.cells.map((c) => (c.id === cell.id ? old : c)) } });
  const fromText = (text: string) => withCell({ ...parseCellFile(text, defaultSim()), id: cell.id });
  switch (source.type) {
    case "opened": {
      const old = opened?.dir === dir ? opened.project.cells.find((c) => c.id === cell.id) : undefined;
      if (!old) throw new Error("This schematic did not exist when the project was opened.");
      return { cell: old, project: opened!.project };
    }
    case "disk": {
      const files = await b.readProject(dir);
      const saved = files ? fromFiles(files) : null;
      const old = saved?.cells.find((c) => c.id === cell.id);
      if (!saved || !old) throw new Error("This schematic has not been saved yet.");
      return { cell: old, project: saved };
    }
    case "snapshot":
      return fromText(await b.readVersion(dir, cell.id, { snapshot: source.name }));
    case "commit":
      return fromText(await b.readVersion(dir, cell.id, { commit: source.sha, path: source.path }));
    case "file":
      return fromText(source.text);
    case "folder": {
      const files = await b.readProject(source.dir);
      if (!files) throw new Error("That folder does not contain a Latchworks project (no project.json).");
      const other = fromFiles(files);
      if (other.pdk.id !== project.pdk.id) throw new Error(`That project uses another PDK (${other.pdk.id}), so its devices cannot be drawn here.`);
      const old = other.cells.find((c) => c.id === source.cell) ?? other.cells.find((c) => c.id === cell.id) ?? other.cells.find((c) => c.name === cell.name) ?? other.cells[0];
      if (!old) throw new Error("That project has no schematics.");
      return { cell: old, project: other, choices: other.cells.map((c) => ({ id: c.id, name: c.name })) };
    }
  }
}

/** Replaces the open schematic's drawing with an earlier version. Undoable; the current state is kept first. */
export async function restore(old: Cell) {
  const { dir, project } = useApp.getState();
  if (dir && project) await keep(dir, project, true).catch(() => {});
  actions.edit((c) => ({ ...c, parts: old.parts, wires: old.wires, sim: old.sim }));
  actions.select([], []);
  actions.toast("Restored. Undo brings the newer version back.");
}
