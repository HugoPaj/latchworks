// Device operating points: the values of the last operating-point run, kept apart from the
// simulation results so that showing them never touches how simulations are run.
// They come from the op analysis of a Simulate when it kept device values, otherwise
// from a short run of their own at the same corner and temperature (runAnalyses).

import { create } from "zustand";
import type { OpValues } from "../../core/oppoint.ts";
import { usedCells } from "../../core/model/circuit.ts";
import { friendlyError } from "./model/errors.ts";
import { annotateMode, instancePaths, netKey, opSnapshot, type AnnotateMode, type OpSnapshot } from "./model/oppoint.ts";
import { runAnalyses } from "./model/run.ts";
import type { Cell, Part, Project, SimSettings } from "../../core/model/types.ts";
import { actions, derived, useApp } from "./store.ts";

interface OpState {
  status: "idle" | "running" | "done" | "error";
  /** The schematic the run was made on. */
  rootId: string | null;
  snapshot: OpSnapshot | null;
  /** The schematics the values were computed from, as they were then. */
  basis: Cell[];
  corner: string;
  /** °C */
  temperature: number;
  error: string | null;
  /** For a schematic used as a block several times: which use is shown (cell id -> prefix such as "X2/"). */
  instance: Record<string, string>;
}

const empty: OpState = { status: "idle", rootId: null, snapshot: null, basis: [], corner: "", temperature: 27, error: null, instance: {} };

export const useOp = create<OpState>(() => empty);

/** The operating-point analysis alone, with the cell's own temperature and simulator options. */
function opOnly(sim: SimSettings): SimSettings {
  return { tran: false, stop: sim.stop, step: sim.step, op: true, ...(sim.temperature !== undefined ? { temperature: sim.temperature } : {}), ...(sim.options ? { options: sim.options } : {}) };
}

function keep(root: Cell, project: Project, snapshot: OpSnapshot, temperature: number) {
  const d = derived();
  const used = d ? usedCells(root, d.env) : [];
  useOp.setState({ status: "done", rootId: root.id, snapshot, basis: [root, ...used], corner: project.corner, temperature, error: null });
}

export const opActions = {
  /** Computes the operating point of the open schematic and shows it. */
  async run(quiet = false) {
    const app = useApp.getState();
    const d = derived(app);
    if (!d || !app.project || useOp.getState().status === "running") return;
    const blocking = d.issues.filter((i) => i.severity === "error" || i.stopsSimulation);
    if (blocking.length) {
      if (!quiet) {
        useApp.setState({ bottomTab: "checks", bottomOpen: true });
        actions.toast(blocking.length === 1 ? "Fix the problem listed below, then compute the operating point." : `Fix the ${blocking.length} problems listed below, then compute the operating point.`);
      }
      return;
    }
    const project = app.project;
    const root = d.cell;
    const temperature = root.sim.temperature ?? d.env.pdk.simulator.ngspice.temperature.default;
    useOp.setState({ status: "running", error: null });
    const out = await runAnalyses(root, d.env, { corner: project.corner, sim: opOnly(root.sim) });
    if (!out.ok) {
      const text = out.log ? friendlyError(out.message, out.log).title : out.message;
      useOp.setState({ ...empty, instance: useOp.getState().instance, status: "error", rootId: root.id, error: text });
      if (!quiet) actions.toast(`Operating point: ${text}`);
      return;
    }
    const snapshot = opSnapshot(root, d.env, out.plots);
    if (!snapshot) {
      useOp.setState({ ...empty, instance: useOp.getState().instance, status: "error", rootId: root.id, error: "The simulator returned no operating point." });
      return;
    }
    keep(root, project, snapshot, temperature);
  },

  /** Chooses what is written beside the devices; kept with the project. */
  setMode(mode: AnnotateMode) {
    const app = useApp.getState();
    if (!app.project || annotateMode(app.project) === mode) return;
    actions.setAnnotate(mode);
    // Turning it on with nothing to show yet: compute it.
    if (mode !== "off" && !opView()) void opActions.run();
  },

  /** Computes the operating point; turns the annotation on when it was off. */
  compute() {
    const app = useApp.getState();
    if (app.project && annotateMode(app.project) === "off") actions.setAnnotate("key");
    void opActions.run();
  },

  showTable() {
    useApp.setState({ bottomTab: "op", bottomOpen: true });
  },

  pickInstance(cellId: string, prefix: string) {
    useOp.setState((s) => ({ instance: { ...s.instance, [cellId]: prefix } }));
  },

  clear() {
    useOp.setState(empty);
  },
};

// ---------- what the open sheet shows ----------

export interface OpView {
  /** Path of the open schematic inside the one that was run: "" or "X1/". */
  prefix: string;
  /** Every place the open schematic is used in the run. */
  prefixes: string[];
  /** The drawing or the corner changed since the values were computed. */
  stale: boolean;
  corner: string;
  temperature: number;
  rootName: string;
  of(part: Part): OpValues | undefined;
  /** Voltage of a net of the open schematic. */
  net(name: string): number | undefined;
  all: OpValues[];
}

let viewCache: { app: Project; cellId: string; op: OpState; view: OpView | null } | null = null;

/** The operating point as it applies to the open schematic, or null when there is none for it. */
export function opView(app = useApp.getState(), op: OpState = useOp.getState()): OpView | null {
  const project = app.project;
  if (!project || !op.snapshot || !op.rootId) return null;
  if (viewCache && viewCache.app === project && viewCache.cellId === app.cellId && viewCache.op === op) return viewCache.view;
  const root = project.cells.find((c) => c.id === op.rootId);
  const cell = project.cells.find((c) => c.id === app.cellId);
  let view: OpView | null = null;
  if (root && cell) {
    const prefixes = instancePaths(root, cell, project);
    if (prefixes.length) {
      const chosen = op.instance[cell.id];
      const prefix = chosen !== undefined && prefixes.includes(chosen) ? chosen : prefixes[0];
      const snapshot = op.snapshot;
      const scope = prefix.slice(0, -1);
      view = {
        prefix,
        prefixes,
        stale: project.corner !== op.corner || op.basis.some((b) => project.cells.find((c) => c.id === b.id) !== b),
        corner: op.corner,
        temperature: op.temperature,
        rootName: root.name,
        of: (part) => snapshot.devices.get(prefix + part.name),
        net: (name) => snapshot.nets.get(netKey(scope, name)),
        all: [...snapshot.devices.values()],
      };
    }
  }
  viewCache = { app: project, cellId: app.cellId, op, view };
  return view;
}

// ---------- keeping it up to date ----------

useApp.subscribe((s, prev) => {
  // Another project: the values belong to the old one.
  if (s.dir !== prev.dir || !s.project || (prev.project && s.project.pdk.id !== prev.project.pdk.id)) {
    if (useOp.getState() !== empty) useOp.setState(empty);
    return;
  }
  // Looking inside a block: show the block that was opened, when it is used more than once.
  if (s.cellId !== prev.cellId && prev.project) {
    const from = prev.project.cells.find((c) => c.id === prev.cellId);
    const through = from?.parts.filter((p) => prev.selection.parts.includes(p.id) && p.kind === "block" && p.cell === s.cellId) ?? [];
    const before = opView(prev);
    if (through.length === 1 && before) opActions.pickInstance(s.cellId, `${before.prefix}${through[0].name}/`);
  }
  // A Simulate just finished: bring the annotation up to date with it.
  if (s.sim !== prev.sim && s.sim.status === "done" && prev.sim.status === "running" && !s.sim.stale && annotateMode(s.project) !== "off") {
    const d = derived(s);
    const root = s.project.cells.find((c) => c.id === s.sim.cellId);
    if (!d || !root) return;
    const ran = s.sim.ran;
    // An operating-point run without sweeps already holds the device values.
    const snapshot = ran?.op && !ran.tran && !s.sim.sweep ? opSnapshot(root, d.env, s.sim.plots) : null;
    if (snapshot) keep(root, s.project, snapshot, root.sim.temperature ?? d.env.pdk.simulator.ngspice.temperature.default);
    else if (root.id === s.cellId) void opActions.run(true);
  }
});
