// Parasitic-aware layout tools of the PEX drawer, kept apart from the layout store: the
// extraction mode (lumped or distributed), IR-drop and electromigration heatmaps from an
// operating point, the foundry extraction with Magic (and adopting its netlist as a view),
// the hierarchy's view configuration, and pre- vs post-layout specs across the spec corners
// with the waveforms of the two runs overlaid. The physics is in core/ (em-check, ir-drop,
// pex, pex-corners, signoff-pex, model/view-config); this file only runs it and holds results.

import { create } from "zustand";
import { lintInputFromPlots } from "../../../core/analog-lint.ts";
import { emCheck, opDeviceCurrents, type EmReport } from "../../../core/em-check.ts";
import type { IrDropReport } from "../../../core/ir-drop.ts";
import type { Box, LayoutCell } from "../../../core/layout.ts";
import { backAnnotate, backAnnotatePorts } from "../../../core/pex.ts";
import { comparePrePostCorners, type MultiCornerPrePost } from "../../../core/pex-corners.ts";
import { buildMagicPexJob, magicPexUnavailableReason, readMagicPexRun, signoffCellName, SIGNOFF_PEX_VIEW, type SignoffPex, type SignoffReport } from "../../../core/signoff.ts";
import { applyViewConfig, type ViewChoice, type ViewConfig } from "../../../core/model/view-config.ts";
import { toCircuit } from "../../../core/model/circuit.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import type { Cell, CellView } from "../../../core/model/types.ts";
import type { Circuit } from "../../../core/netlist.ts";
import { backend, type PlotData } from "../bridge.ts";
import { actions, derived, useApp } from "../store.ts";
import { emptySim } from "../store/state.ts";
import { currentLayout, extractPex, layoutActions, loadFoundryCells, useLayout } from "./layout-store.ts";
import { runAnalyses, type RunOutcome } from "./run.ts";
import { contextOf, measureAll, resolveMatrix, sourcesOf } from "./specs.ts";

export type OverlayMode = "none" | "ir" | "em" | "impact";
export type PexMode = "lumped" | "distributed";
export type PexTab = "extract" | "impact" | "power" | "rf";

type RunOk = Extract<RunOutcome, { ok: true }>;

export interface PexToolsState {
  /** What the layout canvas paints over the shapes. */
  overlay: OverlayMode;
  /** Active sub-tab in the PEX drawer. */
  pexTab: PexTab;
  /** How "Extract" and the post-layout runs model the wiring. */
  mode: PexMode;
  /** IR drop and electromigration of the supply nets, with the layout they were solved on. */
  heat: { cellId: string; layout: LayoutCell; ir: IrDropReport; em: EmReport; at: number } | null;
  heatBusy: boolean;
  /** The last foundry extraction (Magic) and its netlist, when it ran. */
  signoffPex: { cellId: string; layout: LayoutCell; report: SignoffReport; pex: SignoffPex | null } | null;
  signoffPexBusy: boolean;
  /** View configuration per cell (core/model/view-config.ts). */
  viewConfig: Record<string, ViewConfig>;
  /** Run the specs with parasitics at every spec corner, not only the project's. */
  allCorners: boolean;
  corners: { cellId: string; result: MultiCornerPrePost; nominal: string } | null;
  cornersBusy: { done: number; total: number } | null;
  /** The nominal corner's two runs, for overlaying their waveforms. */
  waves: { cellId: string; corner: string; label: string; pre: RunOk; post: RunOk } | null;
}

export const usePexTools = create<PexToolsState>(() => ({
  overlay: "none",
  pexTab: "extract",
  mode: "lumped",
  heat: null,
  heatBusy: false,
  signoffPex: null,
  signoffPexBusy: false,
  viewConfig: {},
  allCorners: true,
  corners: null,
  cornersBusy: null,
  waves: null,
}));

const get = usePexTools.getState;
const set = usePexTools.setState;

const pexName = (cell: Cell) => `${cell.name.replace(/[^A-Za-z0-9_]/g, "_")}_pex`;
const fail = (e: unknown) => actions.toast(e instanceof Error ? e.message : String(e));
const clean = (m: Record<string, number | null>) => Object.fromEntries(Object.entries(m).filter(([, v]) => typeof v === "number" && Number.isFinite(v))) as Record<string, number>;

/** The current cell with its view configuration applied, and the environment to netlist it in. */
function configured() {
  const d = derived();
  if (!d) throw new Error("Open a schematic first.");
  const cfg = get().viewConfig[d.cell.id] ?? {};
  const applied = applyViewConfig(d.cell, d.env.project, cfg);
  const env = { ...d.env, project: applied.project };
  return { cell: applied.cell, env, circuit: toCircuit(applied.cell, env).circuit as Circuit, missing: applied.missing };
}

/** A small box around a point, for the canvas to zoom to. */
const around = (x: number, y: number, r = 2000): Box => ({ x1: x - r, y1: y - r, x2: x + r, y2: y + r });

export const pexTools = {
  setOverlay(overlay: OverlayMode) {
    set({ overlay });
    if ((overlay === "ir" || overlay === "em") && !get().heat && !get().heatBusy) void pexTools.computeHeatmaps();
    if (overlay === "impact" && !useLayout.getState().pexRank?.rows.length) actions.toast("Rank the nets by spec impact first (PEX drawer, Rank nets by spec impact); the overlay then colours each net's wiring by how far it moves the specs.");
  },

  setMode(mode: PexMode) {
    set({ mode });
  },

  setPexTab(pexTab: PexTab) {
    set({ pexTab });
  },

  /** Extracts with the chosen mode into the cell's "extracted" view (as the layout store's Extract does, lumped). */
  async extract(): Promise<void> {
    const layout = currentLayout();
    if (!layout) {
      actions.toast("Generate or draw this cell's layout first (Layout, Generate), then extract.");
      return;
    }
    try {
      const d = derived();
      if (!d) throw new Error("Open a schematic first.");
      const { circuit } = toCircuit(d.cell, d.env);
      const ports = cellPorts(d.cell).map((p) => p.name);
      const pex = await extractPex(circuit, layout, d.env.pdk, { ports: ports.length ? ports : undefined, name: pexName(d.cell), mode: get().mode });
      if (useApp.getState().cellId !== d.cell.id) return;
      const view: CellView = { id: "extracted", name: "Extracted (PEX)", kind: "extracted", code: pex.spice, subckt: pex.name };
      actions.setCellViews([...(d.cell.views ?? []).filter((v) => v.id !== "extracted"), view]);
      useLayout.setState({ pex, drawer: "pex", drawerOpen: true });
      actions.toast(`Extracted ${pex.stats.resistors} R and ${pex.stats.capacitors} C (${pex.mode === "distributed" ? "distributed RC" : "lumped"}) into the "${view.name}" view.`);
    } catch (e) {
      fail(e);
    }
  },

  /**
   * Solves IR drop and electromigration on the supply nets with the devices' operating-point
   * currents (a fresh operating-point run of the cell), for the heatmaps and the hotspot list.
   */
  async computeHeatmaps() {
    const layout = currentLayout();
    const d = derived();
    if (!layout || !d) {
      actions.toast("Generate or draw this cell's layout first (Layout, Generate), then compute IR drop and EM.");
      return;
    }
    set({ heatBusy: true, pexTab: "power" });
    try {
      const { cell, env } = d;
      const { circuit } = toCircuit(cell, env);
      const op = await runAnalyses(cell, env, { corner: env.project.corner, sim: { ...cell.sim, op: true, tran: false, dc: undefined, ac: undefined, noise: undefined, stb: undefined, sp: undefined, hb: undefined, pz: undefined, tranNoise: undefined, sweep: undefined, mc: undefined } });
      if (!op.ok) throw new Error(`The operating point did not run: ${op.message} Fix the simulation (Simulate), then compute IR drop and EM again.`);
      const deviceCurrents = opDeviceCurrents(lintInputFromPlots(circuit, env.pdk, op.plots).op);
      if (!Object.keys(deviceCurrents).length) throw new Error("The operating point gave no device currents. Check that the cell has a DC supply (a voltage source or a supply pin), then compute again.");
      const r = emCheck(circuit, layout, { pdk: env.pdk }, { deviceCurrents });
      set({ heat: { cellId: cell.id, layout, ir: r.ir, em: r, at: Date.now() }, overlay: get().overlay === "none" ? "ir" : get().overlay });
      useLayout.setState({ drawer: "pex", drawerOpen: true });
      actions.toast(`${r.ir.summary} ${r.summary}`);
    } catch (e) {
      fail(e);
    } finally {
      set({ heatBusy: false });
    }
  },

  /** Zooms the layout canvas to a point (a hotspot). */
  zoomTo(x: number, y: number) {
    const s = useLayout.getState();
    useLayout.setState({ zoomRequest: { n: s.zoomRequest.n + 1, box: around(x, y) } });
  },

  /** Zooms to the worst IR drop or EM hotspot of the last solve. */
  zoomWorst(which: "ir" | "em") {
    const h = get().heat;
    if (!h) return;
    if (which === "em" && h.em.worst) {
      pexTools.zoomTo(h.em.worst.x, h.em.worst.y);
      set({ overlay: "em" });
    } else if (which === "ir") {
      const n = [...h.ir.nets].sort((a, b) => b.worstDrop / b.limit - a.worstDrop / a.limit)[0];
      if (n) {
        pexTools.zoomTo(n.worstAt.x, n.worstAt.y);
        set({ overlay: "ir" });
      }
    }
  },

  /** Runs the package's Magic extraction deck on the layout. */
  async runSignoffPex() {
    const layout = currentLayout();
    const d = derived();
    if (!layout || !d) {
      actions.toast("Generate or draw this cell's layout first (Layout, Generate), then run the foundry extraction.");
      return;
    }
    const why = magicPexUnavailableReason(d.env.pdk);
    if (why) {
      actions.toast(why);
      return;
    }
    set({ signoffPexBusy: true });
    try {
      await loadFoundryCells(layout, d.env.pdk.id);
      const job = buildMagicPexJob({ pdk: d.env.pdk, layout });
      const run = await (await backend()).runSignoff(job);
      const { report, pex } = readMagicPexRun(job, run, d.env.pdk, signoffCellName(layout));
      set({ signoffPex: { cellId: d.cell.id, layout, report, pex } });
      actions.toast(report.fix ? `${report.summary} ${report.fix}` : report.summary);
    } catch (e) {
      fail(e);
    } finally {
      set({ signoffPexBusy: false });
    }
  },

  /** Stores the foundry extraction as the cell's "Extracted (sign-off)" view. */
  adoptSignoffPex() {
    const s = get().signoffPex;
    const d = derived();
    if (!s?.pex || !d || s.cellId !== d.cell.id) {
      actions.toast("Run the foundry extraction on this cell first (PEX drawer, Run Magic PEX).");
      return;
    }
    const view: CellView = { id: SIGNOFF_PEX_VIEW, name: "Extracted (sign-off)", kind: "extracted", code: s.pex.spice, subckt: s.pex.name };
    actions.setCellViews([...(d.cell.views ?? []).filter((v) => v.id !== SIGNOFF_PEX_VIEW), view]);
    actions.toast(`Stored Magic's extraction as the "${view.name}" view. Pick it per block in the view configuration, or on a block instance (Properties, View).`);
  },

  /** Sets (or clears, with null) one entry of the current cell's view configuration. */
  setViewChoice(key: string, choice: ViewChoice | null) {
    const id = useApp.getState().cellId;
    if (!id) return;
    const cur = { ...(get().viewConfig[id] ?? {}) };
    if (choice) cur[key] = choice;
    else delete cur[key];
    set({ viewConfig: { ...get().viewConfig, [id]: cur } });
  },

  clearViewConfig() {
    const id = useApp.getState().cellId;
    if (!id) return;
    const { [id]: _gone, ...rest } = get().viewConfig;
    set({ viewConfig: rest });
  },

  /** Writes the configuration into the schematic (each block part's View), as one undo step. */
  applyViewConfigToSchematic() {
    const d = derived();
    if (!d) return;
    const cfg = get().viewConfig[d.cell.id];
    if (!cfg || !Object.keys(cfg).length) {
      actions.toast("The view configuration is empty: choose a view for a block first.");
      return;
    }
    const applied = applyViewConfig(d.cell, d.env.project, cfg);
    actions.editProject(() => applied.project);
    pexTools.clearViewConfig();
    actions.toast(applied.missing.length ? `Applied; ${applied.missing.map((m) => `${m.instance} has no ${m.choice} view`).join(", ")}, so it keeps its own.` : "Applied the view configuration to the schematic's blocks.");
  },

  setAllCorners(allCorners: boolean) {
    set({ allCorners });
  },

  /**
   * Runs the cell's specs on the schematic and with the extracted layout back-annotated, at
   * each spec corner (or the project's), with the view configuration applied, and compares them.
   */
  async runSpecsPostLayoutCorners() {
    const layout = currentLayout();
    if (!layout) {
      actions.toast("Generate or draw this cell's layout first (Layout, Generate), then run the specs with its parasitics.");
      return;
    }
    let prep;
    try {
      prep = configured();
    } catch (e) {
      fail(e);
      return;
    }
    const { cell, env, circuit } = prep;
    const ms = cell.specs?.measurements ?? [];
    if (!ms.length) {
      actions.toast("This cell has no specs to measure. Add measurements in the Specs panel, then run them with the parasitics.");
      return;
    }
    if (prep.missing.length) actions.toast(`${prep.missing.map((m) => `${m.instance} has no ${m.choice} view`).join(", ")}; simulating its own view there.`);
    let pex;
    try {
      pex = await extractPex(circuit, layout, env.pdk, { ports: backAnnotatePorts(circuit), name: pexName(cell), mode: get().mode });
      useLayout.setState({ pex });
    } catch (e) {
      fail(e);
      return;
    }
    const post = backAnnotate(circuit, pex);
    const nominal = env.project.corner;
    const all = get().allCorners ? resolveMatrix(cell.specs?.matrix, env.pdk, cell).corners : [];
    const corners = [nominal, ...all.filter((c) => c !== nominal)];
    const label = (c: string) => env.pdk.simulator.ngspice.corners[c]?.label ?? c;
    const measure = async (c: Circuit | null, corner: string) => {
      const out = await runAnalyses(cell, env, { corner, ...(c ? { transform: () => c } : {}) });
      if (!out.ok) throw new Error(`${label(corner)}: ${out.message}`);
      const m = measureAll(ms, contextOf(out.plots, cell.sim, sourcesOf(cell, env)));
      return { values: clean(Object.fromEntries(ms.map((x) => [x.name, m[x.id]?.value ?? null]))), out };
    };
    set({ pexTab: "impact", cornersBusy: { done: 0, total: corners.length * 2 } });
    useLayout.setState({ postLayoutBusy: true });
    try {
      const runs = [];
      let done = 0;
      for (const corner of corners) {
        const a = await measure(null, corner);
        set({ cornersBusy: { done: ++done, total: corners.length * 2 } });
        const b = await measure(post, corner);
        set({ cornersBusy: { done: ++done, total: corners.length * 2 } });
        runs.push({ corner, label: label(corner), pre: a.values, post: b.values });
        if (corner === nominal) {
          layoutActions.setMetrics(a.values, b.values);
          set({ waves: { cellId: cell.id, corner, label: label(corner), pre: a.out, post: b.out } });
        }
      }
      const result = comparePrePostCorners(runs);
      set({ corners: { cellId: cell.id, result, nominal } });
      useLayout.setState({ drawer: "pex", drawerOpen: true });
      actions.toast(result.summary);
    } catch (e) {
      fail(e);
    } finally {
      set({ cornersBusy: null });
      useLayout.setState({ postLayoutBusy: false });
    }
  },

  /**
   * Shows the post-layout run in the waveform viewer with the pre-layout run overlaid (kept in
   * the run history as "Pre-layout · <corner>").
   */
  async overlayPrePostWaves() {
    const w = get().waves;
    const app = useApp.getState();
    if (!w || w.cellId !== app.cellId || !app.project) {
      actions.toast("Run the specs with parasitics first (PEX drawer); the nominal corner's two runs are then overlaid.");
      return;
    }
    const runs = await import("../run-history-store.ts");
    const pre = runs.recordWaveRun({ cellId: w.cellId, plots: w.pre.plots, sweep: w.pre.sweep, ran: null, seconds: w.pre.seconds, project: app.project });
    runs.rename("waves", pre.id, `Pre-layout · ${w.label}`);
    const names = new Set(w.post.plots.flatMap((p: PlotData) => p.vars.map((v) => v.name)));
    const keep = app.traces.filter((t) => t.startsWith("=") || names.has(t) || names.has(`v(${t})`));
    const cell = derived()?.cell;
    const pins = (cell?.parts ?? []).filter((p) => p.kind === "pin" && p.name && names.has(`v(${p.name})`)).map((p) => p.name);
    useApp.setState({
      sim: { ...emptySim, status: "done", cellId: w.cellId, plots: w.post.plots, netlist: w.post.netlist, log: w.post.log, seconds: w.post.seconds, sweep: w.post.sweep, ran: null, progress: null },
      traces: keep.length ? keep : pins,
      bottomTab: "waves",
      bottomOpen: true,
    });
    runs.setOverlay(w.cellId, pre.id);
    actions.toast(`Post-layout waveforms with the pre-layout run (${w.label}) overlaid.`);
  },
};

/** The heatmap results of the cell shown now, and whether the layout changed since they were solved. */
export function currentHeat(s: PexToolsState = get(), layout: LayoutCell | null = currentLayout(), cellId = useApp.getState().cellId) {
  return s.heat && s.heat.cellId === cellId ? { ...s.heat, stale: s.heat.layout !== layout } : null;
}
