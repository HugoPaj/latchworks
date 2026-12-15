// Verification and export actions: the live DRC, the built-in LVS, the foundry decks as jobs,
// PEX into a cell view, post-layout specs and the net ranking, and GDSII and OASIS export.
// Composed into `layoutActions` in model/layout-store.ts; import them from there, never from this file.

import { exportGds, exportOasis, runLvs, type LvsReport } from "../../../../core/layout.ts";
import { hasLayoutWorker, NoWorker, runInWorker } from "../layout-worker.ts";
import { finishJob, patchJob, queueJobs, cancelJob, wasCancelled } from "../../jobs-store.ts";
import { uid } from "../../../../core/model/types.ts";
import { buildSignoffJob, readSignoffRun, signoffAbstractLef, signoffChecks, signoffGdsShare, type SignoffCheck } from "../../../../core/signoff.ts";
import { backAnnotate, comparePrePost, parsePexStats, rankParasiticNets, specDirections, specLimits, specScales, type PexOptions } from "../../../../core/pex.ts";
import { backend } from "../../bridge.ts";
import { padNetlistFiles } from "../../../../core/pad-ring.ts";
import { actions, currentCell, derived, useApp } from "../../store.ts";
import { cellPorts } from "../../../../core/model/symbols.ts";
import { layoutGeometryHash } from "../../../../core/model/cell-views.ts";
import type { CellView } from "../../../../core/model/types.ts";
import { get, set } from "./state.ts";
import { currentLayout, loadFoundryCells } from "./project-sync.ts";
import { extractPex, runDrcNow } from "./worker-sync.ts";
import { clean, fail, pexName, postLayoutPrep, schematicCircuit, specMetrics } from "./helpers.ts";
import { layoutActions } from "../layout-store.ts";

/** The job (jobs-store.ts) of each foundry deck running or waiting, for its Cancel button. */
const signoffJobs = new Map<SignoffCheck, string>();

/**
 * How many foundry decks run at once: half the cores, at most three (a deck takes one core or,
 * KLayout's, several, and up to about 2 GB on a pad ring), at least one.
 */
function signoffLanes(): number {
  const cores = typeof navigator === "undefined" ? 2 : navigator.hardwareConcurrency || 2;
  return Math.max(1, Math.min(3, Math.floor(cores / 2)));
}

export const signoffPexActions = {
  /** The live DRC (worker-sync.ts). */
  runDrcNow,

  /** The built-in LVS of the open layout, in the worker when there is one (resolves when the result is in `lvs`). */
  async runLvsNow(): Promise<void> {
    const layout = currentLayout();
    if (!layout) return;
    let prep: ReturnType<typeof schematicCircuit>;
    try {
      prep = schematicCircuit();
    } catch (e) {
      fail(e);
      return;
    }
    const { circuit, env } = prep;
    const show = (lvs: LvsReport) => {
      set({ lvs, drawer: "lvs", drawerOpen: true });
      actions.toast(lvs.summary);
    };
    const onMain = () => {
      try {
        show(runLvs(circuit, layout, { pdk: env.pdk }));
      } catch (e) {
        fail(e);
      }
    };
    if (!hasLayoutWorker()) {
      onMain();
      return;
    }
    set({ lvsBusy: true });
    try {
      const lvs = await runInWorker("lvs", layout, { circuit, pdk: env.pdk });
      // An edit made meanwhile cleared the result: this one is for a layout no longer shown.
      if (currentLayout() === layout) show(lvs);
    } catch (e) {
      if (e instanceof NoWorker) onMain();
      else fail(e);
    } finally {
      set({ lvsBusy: false });
    }
  },

  /**
   * Runs the PDK's own decks on the layout: one check, every DRC deck ("drc"), every LVS deck ("lvs"), or all of
   * them. Results join the built-in DRC list; LVS results show in the LVS panel.
   */
  async runSignoff(which: SignoffCheck | "drc" | "lvs" | "finish" | "all" = "all") {
    const layout = currentLayout();
    if (!layout) {
      actions.toast("Generate the layout first (Layout tab, Generate), then run the sign-off checks.");
      return;
    }
    let job: { circuit: ReturnType<typeof schematicCircuit>["circuit"]; pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"] };
    try {
      const { circuit, env } = schematicCircuit();
      job = { circuit, pdk: env.pdk };
    } catch (e) {
      fail(e);
      return;
    }
    const all = signoffChecks(job.pdk);
    // "all" leaves out density: its limits are the whole chip's, so a cell alone always fails it (Density drawer, after Fill).
    const checks = all.filter((c) => (which === "all" ? c.kind !== "density" : false) || (which === "drc" || which === "lvs" ? c.kind === which : which === "finish" ? c.kind === "antenna" || c.kind === "density" : c.check === which));
    if (!checks.length) {
      actions.toast(
        all.length
          ? `The ${job.pdk.manifest.name} package has no deck for that check. Its sign-off checks are: ${all.map((c) => c.title).join(", ")}.`
          : `The ${job.pdk.manifest.name} package declares no sign-off decks. Use the built-in DRC and LVS, or add a "layout.signoff" section to its pdk.json.`,
      );
      return;
    }
    const cellId = useApp.getState().cellId;
    set({ drawer: checks.every((c) => c.kind === "lvs") ? "lvs" : checks.every((c) => c.kind === "antenna" || c.kind === "density") ? "finish" : "drc", drawerOpen: true });
    const api = await backend();
    try {
      // A chip's foundry LVS also needs the pad cells' netlist from the package.
      // and Netgen's black-box LVS the pad library's abstract views (LEF).
      const lvs = checks.some((c) => c.kind === "lvs");
      const netlists = lvs ? padNetlistFiles(job.pdk, layout) : [];
      // Magic DRC of a library it reads as abstract views needs the LEF too.
      const lef = lvs || checks.some((c) => c.check === "drc-magic") ? signoffAbstractLef(job.pdk, layout, checks.map((c) => c.check)) : null;
      await loadFoundryCells(layout, job.pdk.id, [...netlists, lef].filter((f): f is string => !!f));
    } catch (e) {
      fail(e);
      return;
    }
    // One job per deck in the Jobs tab, each in its own folder; up to `signoffLanes()` run at
    // once (a pad ring's five decks in about the time of the slowest), the rest wait. Cancel
    // stops one running (the backend kills its program) or takes a waiting one off the queue.
    const todo = checks.filter((c) => !get().signoffBusy.includes(c.check));
    if (!todo.length) return;
    set({ signoffBusy: [...get().signoffBusy, ...todo.map((c) => c.check)] });
    const runs = todo.map((c) => ({ c, name: uid("signoff") }));
    // The decks of this run share one export of the layout's GDS per set of export options.
    const share = signoffGdsShare();
    const jobIds = queueJobs(runs.map(({ c, name }) => ({ kind: "signoff" as const, label: `${c.title} ${layout.name}`, cellId, cancel: () => void api.cancel([name]) })));
    runs.forEach(({ c }, i) => signoffJobs.set(c.check, jobIds[i]));
    const runOne = async (i: number) => {
      const { c, name } = runs[i];
      const jobId = jobIds[i];
      try {
        if (wasCancelled(jobId)) {
          actions.toast(`${c.title}: cancelled before it ran. Run it again from Verify when you want its result.`);
          return;
        }
        patchJob(jobId, { status: "running" });
        const built = { ...buildSignoffJob(c.check, { pdk: job.pdk, layout, circuit: job.circuit, share }), job: name };
        const report = readSignoffRun(built, await api.runSignoff(built));
        set({ signoff: { ...get().signoff, [c.check]: { report, cellId, layout } } });
        const message = report.fix ? `${report.summary} ${report.fix}` : report.summary;
        finishJob(jobId, report.status === "cancelled" ? "cancelled" : report.status === "ran" ? "done" : "failed", { log: report.log, message });
        actions.toast(message);
      } catch (e) {
        finishJob(jobId, "failed", { message: `${e instanceof Error ? e.message : String(e)} Run the check again; if it fails again, export the GDS and run the deck by hand.` });
        fail(e);
      } finally {
        if (signoffJobs.get(c.check) === jobId) signoffJobs.delete(c.check);
        set({ signoffBusy: get().signoffBusy.filter((x) => x !== c.check) });
      }
    };
    let next = 0;
    const lane = async () => {
      while (next < runs.length) await runOne(next++);
    };
    await Promise.all(Array.from({ length: Math.min(signoffLanes(), runs.length) }, lane));
  },

  /** Stops a foundry deck that is running or waiting (its job in the Jobs tab, the same). */
  cancelSignoff(check: SignoffCheck) {
    const id = signoffJobs.get(check);
    if (id) cancelJob(id);
  },

  clearSignoff() {
    set({ signoff: {} });
  },

  /**
   * Extracts parasitics, lumped or as an RC network per net (the PEX drawer's mode), and stores
   * the result as the cell's "extracted" view.
   */
  async extractPexToCellView(mode: PexOptions["mode"] = "lumped"): Promise<void> {
    const layout = currentLayout();
    if (!layout) {
      actions.toast("Generate or draw this cell's layout first (Layout, Generate), then extract.");
      return;
    }
    try {
      const { circuit, cell, env } = schematicCircuit();
      const ports = cellPorts(cell).map((p) => p.name);
      const pex = await extractPex(circuit, layout, env.pdk, { ports: ports.length ? ports : undefined, name: pexName(cell), mode });
      if (useApp.getState().cellId !== cell.id) return;
      const view: CellView = { id: "extracted", name: "Extracted (PEX)", kind: "extracted", code: pex.spice, subckt: pex.name, layoutHash: layoutGeometryHash(layout) };
      const views = [...(cell.views ?? []).filter((v) => v.id !== "extracted"), view];
      actions.setCellViews(views);
      set({ pex, drawer: "pex", drawerOpen: true });
      actions.toast(`Extracted ${pex.stats.resistors} R and ${pex.stats.capacitors} C (${pex.mode === "distributed" ? "distributed RC" : "lumped"}) into the "${view.name}" view.`);
    } catch (e) {
      fail(e);
    }
  },

  /**
   * Runs the cell's specs on the schematic and again with the extracted layout in place of its
   * devices (back-annotated), and shows the two side by side.
   */
  async runSpecsPostLayout(mode: PexOptions["mode"] = "lumped") {
    const prep = await postLayoutPrep(mode);
    if (!prep) return;
    set({ postLayoutBusy: true });
    try {
      const pre = clean(await prep.measure(null));
      const post = clean(await prep.measure(backAnnotate(prep.circuit, prep.pex)));
      layoutActions.setMetrics(pre, post);
      set({ drawer: "pex", drawerOpen: true });
      actions.toast(get().prePost?.summary ?? "Post-layout specs measured.");
    } catch (e) {
      fail(e);
    } finally {
      set({ postLayoutBusy: false });
    }
  },

  /** Ranks the nets by how much their parasitics alone move the specs (one run per net). */
  async rankPexNets(limit = 6) {
    const prep = await postLayoutPrep();
    if (!prep) return;
    const cellId = prep.cell.id;
    set({ pexRank: { cellId, running: true, done: 0, total: Math.min(limit, prep.pex.nets.length) + 2, pre: {}, rows: [] } });
    try {
      const r = await rankParasiticNets({
        circuit: prep.circuit,
        pex: prep.pex,
        pdk: prep.env.pdk,
        limit,
        higherIsBetter: specDirections(prep.cell.specs?.measurements),
        scales: specScales(prep.cell.specs?.measurements),
        measure: (c) => prep.measure(c),
        cancelled: () => get().pexRank?.cellId !== cellId || !get().pexRank?.running,
        onProgress: (done, total) => set((s) => ({ pexRank: s.pexRank && s.pexRank.cellId === cellId ? { ...s.pexRank, done, total } : s.pexRank })),
      });
      set({ pexRank: { cellId, running: false, done: r.rows.length + 2, total: r.rows.length + 2, pre: r.pre, devices: r.devices, rows: r.rows } });
    } catch (e) {
      set({ pexRank: null });
      fail(e);
    }
  },

  stopPexRank() {
    const r = get().pexRank;
    if (r?.running) set({ pexRank: { ...r, running: false } });
  },

  /** Reads an external PEX SPICE file (Magic, KLayout, ...) and reports its parasitics. */
  async importPexSpice() {
    const s = useApp.getState();
    const file = await (await backend()).pickTextFile("Import a post-layout SPICE netlist", s.dir ?? undefined);
    if (!file) return;
    set({ pexImported: { name: file.name, stats: parsePexStats(file.text) }, drawer: "pex", drawerOpen: true });
  },

  /** Store the current spec results (nominal run) as the pre- or post-layout figures. */
  captureMetrics(which: "pre" | "post") {
    const m = specMetrics();
    if (!m) {
      actions.toast("Run the specs first: the nominal run's measurements are used.");
      return;
    }
    set(which === "pre" ? { preMetrics: m } : { postMetrics: m });
    const s = get();
    if (s.preMetrics && s.postMetrics) set({ prePost: comparePrePost(s.preMetrics, s.postMetrics, { higherIsBetter: specDirections(currentCell()?.specs?.measurements), limits: specLimits(currentCell()?.specs?.measurements) }) });
  },

  setMetrics(pre: Record<string, number> | null, post: Record<string, number> | null) {
    set({ preMetrics: pre, postMetrics: post, prePost: pre && post ? comparePrePost(pre, post, { higherIsBetter: specDirections(currentCell()?.specs?.measurements), limits: specLimits(currentCell()?.specs?.measurements) }) : null });
  },

  exportGdsBytes(): Uint8Array | null {
    const layout = currentLayout();
    // The PDK's real mask layers and datatypes; generic numbers only when the package has no layer map.
    return layout ? exportGds(layout, { pdk: derived()?.env.pdk }) : null;
  },

  async downloadGds() {
    const layout = currentLayout();
    if (!layout) return;
    let bytes: Uint8Array | null;
    try {
      await loadFoundryCells(layout, derived()?.env.pdk.id);
      bytes = layoutActions.exportGdsBytes();
    } catch (e) {
      actions.toast(`${(e as Error).message}`);
      return;
    }
    if (!bytes) return;
    const s = useApp.getState();
    if (await (await backend()).saveFile(`${layout.name}.gds`, bytes, s.dir ?? undefined)) actions.toast(`Saved ${layout.name}.gds (${(bytes.length / 1024).toFixed(1)} KiB).`);
  },

  /** The layout as OASIS: the same cells, mask layers and placements as the GDSII, smaller. */
  async downloadOasis() {
    const layout = currentLayout();
    if (!layout) return;
    let bytes: Uint8Array;
    try {
      await loadFoundryCells(layout, derived()?.env.pdk.id);
      bytes = exportOasis(layout, { pdk: derived()?.env.pdk });
    } catch (e) {
      actions.toast(`${(e as Error).message}`);
      return;
    }
    const s = useApp.getState();
    if (await (await backend()).saveFile(`${layout.name}.oas`, bytes, s.dir ?? undefined)) actions.toast(`Saved ${layout.name}.oas (${(bytes.length / 1024).toFixed(1)} KiB).`);
  },
};
