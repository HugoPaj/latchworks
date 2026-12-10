// Named testbenches of a cell: each has its own analyses (sim) and specs.
//
// In the editor (a "view" of the cell) the testbench being worked on is in `cell.sim` /
// `cell.specs`, so everything that runs or edits a cell keeps working; `cell.testbench` names
// it and `cell.testbenches` lists every testbench in its fixed order (the entry of the active
// one is refreshed from `sim` / `specs` whenever it is read). Which one is active is the
// user's own view state: it is not saved and not shared.
//
// Each testbench also keeps its view configuration (`viewConfig`: which view each block is
// simulated with), projected onto `cell.viewConfig` for the active one like `sim` / `specs`;
// it is left out wherever it sets nothing, so cells without one save exactly as before.
//
// Saved (files and the live-session document, `savedCell`): a cell with one testbench called
// "default" is exactly as before testbenches existed (`sim`, `specs`, `viewConfig`); otherwise every
// testbench is in `testbenches`, in a fixed order, and there is no top-level `sim` / `specs`.
// A cell from before testbenches has one, called "default".
//
// Pure: used by the editor, the files layer, the shared document, the CLI and the MCP server.

import type { Cell, Measurement, Project, SimSettings, SpecSettings, Testbench } from "../../../core/model/types.ts";
import { isEmptyViewConfig, sanitizeViewConfig } from "../../../core/model/view-config.ts";

export type { Testbench };

export const DEFAULT_TESTBENCH = "default";

/** The name of the testbench being worked on. */
export const activeTestbench = (cell: Pick<Cell, "testbench">) => cell.testbench ?? DEFAULT_TESTBENCH;

/** Every testbench of the cell in its fixed order, the active one with its current settings. */
export function listTestbenches(cell: Cell): Testbench[] {
  const active = activeTestbench(cell);
  const current: Testbench = { name: active, sim: cell.sim, ...(cell.specs ? { specs: cell.specs } : {}), ...(isEmptyViewConfig(cell.viewConfig) ? {} : { viewConfig: cell.viewConfig }) };
  const list = cell.testbenches ?? [];
  // A list without the active one (as kept before the order was fixed): the active one first.
  if (!list.some((t) => t.name === active)) return [current, ...list];
  return list.map((t) => (t.name === active ? current : t));
}

/** The cell viewed with `active` (or the first) as the testbench being worked on. */
function viewOf<C extends Omit<Cell, "sim">>(cell: C, list: Testbench[], active?: string): Cell {
  const { testbench: _a, testbenches: _l, specs: _s, sim: _m, viewConfig: _v, ...rest } = cell as C & { sim?: SimSettings; viewConfig?: Cell["viewConfig"] };
  const tb = list.find((t) => t.name === active) ?? list[0];
  const out = { ...rest, sim: tb.sim, ...(tb.specs ? { specs: tb.specs } : {}), ...(isEmptyViewConfig(tb.viewConfig) ? {} : { viewConfig: tb.viewConfig }) } as Cell;
  if (list.length === 1 && tb.name === DEFAULT_TESTBENCH) return out;
  return { ...out, testbench: tb.name, testbenches: list };
}

/** A cell as files and the shared document hold it: no active testbench (see the top of this file). */
export type SavedCell = Omit<Cell, "sim" | "specs" | "testbench" | "viewConfig"> & { sim?: SimSettings; specs?: SpecSettings; viewConfig?: Cell["viewConfig"] };

const saved = new WeakMap<Cell, SavedCell>();

/** The cell as it is saved and shared (the same object for the same cell). */
export function savedCell(cell: Cell): SavedCell {
  if (cell.testbench === undefined && cell.testbenches === undefined && (cell.viewConfig === undefined || !isEmptyViewConfig(cell.viewConfig))) return cell;
  let out = saved.get(cell);
  if (!out) {
    const all = listTestbenches(cell);
    const { testbench: _a, testbenches: _l, sim, specs, viewConfig, ...rest } = cell;
    out = all.length === 1 && all[0].name === DEFAULT_TESTBENCH ? { ...rest, sim, ...(specs ? { specs } : {}), ...(isEmptyViewConfig(viewConfig) ? {} : { viewConfig }) } : { ...rest, testbenches: all };
    saved.set(cell, out);
  }
  return out;
}

/** A saved cell viewed with `active` (or its first testbench) being worked on. */
export function viewCell(cell: SavedCell, active?: string): Cell {
  if (!cell.testbenches?.length) return cell as Cell;
  return viewOf(cell, cell.testbenches, active);
}

/** `project` with each cell's active testbench taken from `from` where that testbench exists (a reload keeps what the user looks at). */
export function keepActiveTestbenches(project: Project, from: Project | null | undefined): Project {
  if (!from) return project;
  let changed = false;
  const cells = project.cells.map((c) => {
    const was = from.cells.find((f) => f.id === c.id);
    if (!was || activeTestbench(was) === activeTestbench(c) || !listTestbenches(c).some((t) => t.name === activeTestbench(was))) return c;
    changed = true;
    return switchTestbench(c, activeTestbench(was));
  });
  return changed ? { ...project, cells } : project;
}

/** A testbench name the cell does not use yet, from `base`. */
export function freeTestbenchName(cell: Cell, base = "tb"): string {
  const taken = new Set(listTestbenches(cell).map((t) => t.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}${i}`.toLowerCase())) return `${base}${i}`;
}

function checkName(cell: Cell, name: string, except?: string): string {
  const n = name.trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(n)) throw new Error(`"${name}" cannot name a testbench: start with a letter and use letters, digits, - and _ (48 at most).`);
  if (listTestbenches(cell).some((t) => t.name.toLowerCase() === n.toLowerCase() && t.name !== except)) throw new Error(`The cell already has a testbench called ${n}. Choose another name.`);
  return n;
}

/** The cell with `name` as the testbench being worked on; the order stays as it is. */
export function switchTestbench(cell: Cell, name: string): Cell {
  if (name === activeTestbench(cell)) return cell;
  const all = listTestbenches(cell);
  if (!all.some((t) => t.name === name)) throw new Error(`${cell.name} has no testbench called ${name}. Its testbenches: ${all.map((t) => t.name).join(", ")}.`);
  return viewOf(cell, all, name);
}

/** Adds a testbench at the end (a copy of the active one's analyses, conditions and view configuration, without its specs unless `copySpecs`) and makes it active. */
export function addTestbench(cell: Cell, name: string, opts: { copySpecs?: boolean } = {}): Cell {
  const n = checkName(cell, name);
  const specs: SpecSettings | undefined = cell.specs ? { matrix: structuredClone(cell.specs.matrix), measurements: opts.copySpecs ? structuredClone(cell.specs.measurements) : [] } : undefined;
  const viewConfig = isEmptyViewConfig(cell.viewConfig) ? {} : { viewConfig: { ...cell.viewConfig } };
  return viewOf(cell, [...listTestbenches(cell), { name: n, sim: structuredClone(cell.sim), ...(specs ? { specs } : {}), ...viewConfig }], n);
}

export function renameTestbench(cell: Cell, from: string, to: string): Cell {
  const n = checkName(cell, to, from);
  const all = listTestbenches(cell);
  if (!all.some((t) => t.name === from)) throw new Error(`${cell.name} has no testbench called ${from}. Its testbenches: ${all.map((t) => t.name).join(", ")}.`);
  const active = activeTestbench(cell);
  return viewOf(cell, all.map((t) => (t.name === from ? { ...t, name: n } : t)), active === from ? n : active);
}

/** Removes a testbench; removing the active one makes the next one (or the one before) active. The last one cannot go. */
export function removeTestbench(cell: Cell, name: string): Cell {
  const all = listTestbenches(cell);
  if (all.length === 1) throw new Error("A cell keeps at least one testbench. Clear its analyses and specs instead.");
  const at = all.findIndex((t) => t.name === name);
  if (at < 0) throw new Error(`${cell.name} has no testbench called ${name}. Its testbenches: ${all.map((t) => t.name).join(", ")}.`);
  const left = all.filter((t) => t.name !== name);
  const active = activeTestbench(cell);
  return viewOf(cell, left, name === active ? (left[at] ?? left[at - 1]).name : active);
}

/** The cell as each of its testbenches would run it: one copy per testbench, that one active. */
export function cellPerTestbench(cell: Cell): { name: string; cell: Cell }[] {
  return listTestbenches(cell).map((t) => ({ name: t.name, cell: switchTestbench(cell, t.name) }));
}

/** The fields a saved cell's testbenches give its view: `sim`, `specs`, and with several testbenches `testbench` and `testbenches`. */
export interface ReadTestbenches {
  sim: SimSettings;
  specs?: SpecSettings;
  viewConfig?: Cell["viewConfig"];
  testbench?: string;
  testbenches?: Testbench[];
  /** Entries that could not be used, with what to do. */
  warnings: string[];
}

/**
 * Reads the testbenches of a saved cell, viewed with the first one active. Reads every way a
 * cell has been saved: from before testbenches (`sim`, `specs`: one called "default"); the
 * current way (several in `testbenches`, no top-level `sim`); and the interim one (the active
 * testbench in `sim` / `specs` named by `testbench`, the others in `testbenches`), which
 * becomes the list with that one first.
 */
export function readTestbenches(saved: { sim?: unknown; specs?: unknown; viewConfig?: unknown; testbench?: unknown; testbenches?: unknown }, defaults: () => SimSettings): ReadTestbenches {
  const warnings: string[] = [];
  const list: Testbench[] = [];
  const seen = new Set<string>();
  const take = (name: unknown, sim: unknown, specs: unknown, viewConfig: unknown) => {
    if (typeof name !== "string" || !name || seen.has(name.toLowerCase())) {
      warnings.push(`its file lists a testbench without a name of its own (${JSON.stringify(name ?? null)}). Give it a unique name in the cell file, or remove that entry.`);
      return;
    }
    seen.add(name.toLowerCase());
    const config = sanitizeViewConfig(viewConfig);
    list.push({ name, sim: { ...defaults(), ...((sim as object) ?? {}) }, ...(specs ? { specs: specs as SpecSettings } : {}), ...(config ? { viewConfig: config } : {}) });
  };
  const listed = Array.isArray(saved.testbenches) ? (saved.testbenches as ({ name?: unknown; sim?: unknown; specs?: unknown; viewConfig?: unknown } | null)[]) : [];
  if (saved.sim !== undefined || !listed.length) take(typeof saved.testbench === "string" && saved.testbench ? saved.testbench : DEFAULT_TESTBENCH, saved.sim, saved.specs, saved.viewConfig);
  for (const t of listed) take(t?.name, t?.sim, t?.specs, t?.viewConfig);
  const { id: _i, name: _n, parts: _p, wires: _w, ...view } = viewOf({ id: "", name: "", parts: [], wires: [] }, list);
  return { ...(view as Omit<ReadTestbenches, "warnings">), warnings };
}

/**
 * Puts imported measurements into the testbenches they name (`byTestbench`: measurement id ->
 * name), making any testbench that does not exist yet (a copy of the active one's analyses);
 * measurements without a name go to the active one. The active testbench stays active.
 */
export function placeMeasurements(cell: Cell, measurements: Measurement[], byTestbench: Record<string, string> = {}): { cell: Cell; created: string[] } {
  const active = activeTestbench(cell);
  const known = new Map(listTestbenches(cell).map((t) => [t.name.toLowerCase(), t.name]));
  const created: string[] = [];
  let next = cell;
  for (const m of measurements) {
    const wanted = byTestbench[m.id];
    let name = wanted ? known.get(wanted.toLowerCase()) : active;
    if (!name) {
      try {
        next = switchTestbench(addTestbench(next, wanted!), active);
        name = wanted!;
      } catch {
        // A template file name that cannot name a testbench: keep the spec on the active one.
        name = active;
      }
      if (name !== active) {
        known.set(name.toLowerCase(), name);
        created.push(name);
      }
    }
    const add = (specs: SpecSettings | undefined): SpecSettings => ({ matrix: specs?.matrix ?? {}, measurements: [...(specs?.measurements ?? []), m] });
    next = name === active ? { ...next, specs: add(next.specs) } : { ...next, testbenches: (next.testbenches ?? []).map((t) => (t.name === name ? { ...t, specs: add(t.specs) } : t)) };
  }
  return { cell: next, created };
}
