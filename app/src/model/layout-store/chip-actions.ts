// Chip finishing actions: dummy fill and the die, the pad ring and seal ring, the shuttle
// harness, the RF probe frame and RF devices.
// Composed into `layoutActions` in model/layout-store.ts; import them from there, never from this file.

import { addSupplyPins, dieSizeProblem, supplyNets } from "../../../../core/layout.ts";
import { placementBeside, placeSubcell } from "../../../../core/layout-hierarchy.ts";
import { dieAround } from "../../../../core/density.ts";
import { addFill as addFillCore, removeFill as removeFillCore } from "../../../../core/fill.ts";
import { harnessCore, placeInHarness as placeInHarnessCore, type HarnessOptions } from "../../../../core/harness.ts";
import { generatePadRing as generatePadRingCore, removePadRing as removePadRingCore, generateRfProbeFrame as generateRfProbeFrameCore, removeRfProbeFrame as removeRfProbeFrameCore, type PadRingOptions, type RfProbeFrameOptions } from "../../../../core/pad-ring.ts";
import { defaultChipMode } from "../../ui/pad-ring-view.ts";
import { buildRfCell, type RfCellRequest } from "../rf-layout.ts";
import { actions, currentCell } from "../../store.ts";
import { get, set } from "./state.ts";
import { currentLayout } from "./project-sync.ts";
import { applyEdit, fail, putLayout, schematicCircuit } from "./helpers.ts";
import { layoutActions } from "../layout-store.ts";
import { coreForWrapper } from "../../../../core/layout-core.ts";

export const chipActions = {
  /**
   * Dummy fill on the open layout until each layer meets the package's density limits, as one
   * undoable step; `dieUm` fills a square die of that side around the cell (the chip area).
   */
  addFill(dieUm?: number) {
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      pdk = schematicCircuit().env.pdk;
    } catch (e) {
      fail(e);
      return;
    }
    let message = "";
    applyEdit((l) => {
      const r = addFillCore(l, pdk, dieUm && dieUm > 0 ? { area: dieAround(l, Math.round(dieUm * 1000)) } : {});
      message = [r.summary, ...r.notes].join(" ");
      return r.layout;
    }, { select: "keep" });
    set({ drawer: "finish", drawerOpen: true });
    if (message) actions.toast(message);
  },

  setDieUm(dieUm: number) {
    // A die past a reticle is refused with why, and the last one kept.
    if (Number.isFinite(dieUm) && dieUm > 0 && dieSizeProblem(Math.round(dieUm * 1000))) return void actions.toast(dieSizeProblem(Math.round(dieUm * 1000))!);
    set({ dieUm: Number.isFinite(dieUm) && dieUm > 0 ? dieUm : 0 });
  },

  /** Removes the dummy fill (one undoable step). */
  removeFill() {
    const layout = currentLayout();
    const n = layout?.shapes.filter((s) => s.role === "fill").length ?? 0;
    if (!n) {
      actions.toast("This layout has no dummy fill. Use Fill to add it.");
      return;
    }
    if (applyEdit((l) => removeFillCore(l), { select: "keep" })) actions.toast(`Removed ${n} dummy fill shape${n === 1 ? "" : "s"}. Run Fill again before checking the density.`);
  },

  setPadRingOpen(open: boolean, mode?: "io" | "rf" | "harness") {
    if (open && !currentLayout()) {
      actions.toast("Generate or draw this cell's layout first (Layout, Generate), then put the pad ring around it.");
      return;
    }
    if (!open) {
      set({ padRingOpen: false });
      return;
    }
    // No form asked for: the one the layout already is, else what the package offers.
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"] | null = null;
    try {
      pdk = schematicCircuit().env.pdk;
    } catch {
      pdk = null;
    }
    set({ padRingOpen: true, padRingMode: mode ?? defaultChipMode(currentLayout(), pdk) });
  },

  /**
   * Puts the package's I/O pad ring (and seal ring) around this cell's core layout as one
   * undoable step: the chip becomes the cell's layout. Again on a chip regenerates it around its core.
   */
  generatePadRing(opts: PadRingOptions) {
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      pdk = schematicCircuit().env.pdk;
    } catch (e) {
      fail(e);
      return false;
    }
    let message = "";
    const ok = applyEdit((l) => {
      const core = coreForWrapper(l, "pad ring");
      if (!core) throw new Error(`This layout is placed in the ${l.harness?.label ?? "harness"}. Take the core out first (Pad Ring, Shuttle Harness, Remove), then put the pad ring around it.`);
      const r = generatePadRingCore(core, pdk, opts);
      const d = r.die;
      message = [`Pad ring: ${(d.x2 - d.x1) / 1000} × ${(d.y2 - d.y1) / 1000} µm die, ${r.layout.chip?.pads.length ?? 0} pads${r.layout.chip?.sealRing ? " and a seal ring" : ""}. Run DRC and LVS (Verify), then the foundry decks.`, ...r.notes].join(" ");
      return r.layout;
    }, { select: "keep" });
    if (!ok) return false;
    set({ padRingOpen: false, selected: [], selectedInstance: null, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    actions.toast(message);
    return true;
  },

  /** Removes the pad ring and seal ring: the core is the cell's layout again (undoable). */
  removePadRing() {
    const l = currentLayout();
    if (!l?.chip) {
      actions.toast("This layout has no pad ring. Use Pad Ring to add one.");
      return;
    }
    if (applyEdit((x) => removePadRingCore(x), { select: "keep" })) {
      set({ padRingOpen: false, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      actions.toast("Removed the pad ring and seal ring; the core is this cell's layout again. Undo puts them back.");
    }
  },

  /**
   * Places this cell's core in a shuttle's user area the package declares (core/harness.ts) as
   * one undoable step: the area with its pin frame, the wiring and the core becomes the cell's
   * layout. Again on a harnessed layout places its core afresh.
   */
  placeInHarness(opts: HarnessOptions) {
    let circuit: ReturnType<typeof schematicCircuit>["circuit"];
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      ({ circuit, env: { pdk } } = schematicCircuit());
    } catch (e) {
      fail(e);
      return false;
    }
    let message = "";
    const ok = applyEdit((l) => {
      const inner = coreForWrapper(l, "harness");
      if (!inner) throw new Error("This layout has a pad ring, and the shuttle provides the pads. Remove the pad ring first (Pad Ring, Remove), then place the core in the harness.");
      const core = addSupplyPins(inner, supplyNets(circuit)).layout;
      const r = placeInHarnessCore(core, pdk, opts);
      const h = r.layout.harness!;
      const n = Object.keys(h.connections).length;
      // The notes (the template, unwired pins, the shuttle's own rules) are long; the toast keeps what to do next.
      message = `${h.label}: ${n} pin${n === 1 ? "" : "s"} wired to the core, supplies brought out as ${h.stripes?.length ? `${h.stripes.map((s) => s.net).join(" and ")} stripes` : Object.keys(h.power).join(" and ") || "nothing (choose them in the form)"}${h.tied?.length ? `, ${h.tied.length} unused outputs tied off` : ""}. ${h.stripes?.length ? "" : "Draw the power stripes the shuttle asks for, then "}Run DRC and LVS (Verify) and the foundry decks, then export the tapeout bundle and run the shuttle's own precheck on it.`;
      void r.notes;
      return r.layout;
    }, { select: "keep" });
    if (!ok) return false;
    set({ padRingOpen: false, selected: [], selectedInstance: null, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    actions.toast(message);
    return true;
  },

  /** Takes the core out of its harness: the core is the cell's layout again (undoable). */
  removeHarness() {
    const l = currentLayout();
    if (!l?.harness) {
      actions.toast("This layout is not placed in a harness. Use Pad Ring, Shuttle Harness to place it.");
      return;
    }
    if (applyEdit((x) => harnessCore(x), { select: "keep" })) {
      set({ padRingOpen: false, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      actions.toast("Took the core out of the harness; it is this cell's layout again. Undo puts it back.");
    }
  },

  /**
   * Puts RF probe pads (GSG or GSGSG) around this cell's core layout as one undoable step: the
   * frame with the core placed in it becomes the cell's layout. Again on a frame redraws it.
   */
  generateRfProbeFrame(opts: RfProbeFrameOptions) {
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      pdk = schematicCircuit().env.pdk;
    } catch (e) {
      fail(e);
      return false;
    }
    let message = "";
    const ok = applyEdit((l) => {
      const core = coreForWrapper(l, "RF probe frame");
      if (!core && l.chip) throw new Error("This layout has an I/O pad ring. Remove it first (Pad Ring, Remove), then put the RF probe frame around the core.");
      if (!core) throw new Error(`This layout is placed in the ${l.harness?.label ?? "harness"}. Take the core out first (Pad Ring, Shuttle Harness, Remove), then put the RF probe frame around it.`);
      const r = generateRfProbeFrameCore(core, pdk, opts);
      const f = r.layout.rfProbe!;
      message = [`RF probe frame: ${f.pattern}, ${f.pads.length} pads at ${f.pitch / 1000} µm pitch. Run DRC and LVS (Verify).`, ...r.notes].join(" ");
      return r.layout;
    }, { select: "keep" });
    if (!ok) return false;
    set({ padRingOpen: false, selected: [], selectedInstance: null, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    actions.toast(message);
    return true;
  },

  /** Removes the RF probe frame: the core is the cell's layout again (undoable). */
  removeRfProbeFrame() {
    const l = currentLayout();
    if (!l?.rfProbe) {
      actions.toast("This layout has no RF probe frame. Use Pad Ring → RF Probe Frame to add one.");
      return;
    }
    if (applyEdit((x) => removeRfProbeFrameCore(x), { select: "keep" })) {
      set({ padRingOpen: false, selectedRef: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      actions.toast("Removed the RF probe frame; the core is this cell's layout again. Undo puts it back.");
    }
  },

  setRfOpen(open: boolean) {
    set({ rfOpen: open });
  },

  /**
   * Draws an RF device (spiral or symmetric inductor, transformer balun, CPW or microstrip line,
   * MOM capacitor) and places it in this cell's layout to the right of what is there, as one
   * undoable step; in a cell with no layout yet, the device becomes its layout.
   */
  insertRfCell(req: RfCellRequest) {
    let pdk: ReturnType<typeof schematicCircuit>["env"]["pdk"];
    try {
      pdk = schematicCircuit().env.pdk;
    } catch (e) {
      fail(e);
      return false;
    }
    let built: ReturnType<typeof buildRfCell>;
    try {
      built = buildRfCell(pdk, req);
    } catch (e) {
      fail(e);
      return false;
    }
    const cell = currentCell();
    const here = currentLayout();
    if (!here || (!here.shapes.length && !here.refs?.length && !here.devices.length)) {
      if (!cell) return false;
      putLayout({ ...built.layout, name: cell.name });
      set({ rfOpen: false, selected: [], selectedInstance: null, selectedRef: null, lvs: null, error: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      if (get().liveDrc) layoutActions.runDrcNow();
      actions.toast(`${built.title} is this cell's layout: ${built.readout}. Its pins are ${built.layout.ports.join(", ")}.`);
      return true;
    }
    let placed = "";
    const ok = applyEdit((l) => {
      const taken = new Set([...(l.refs ?? []).map((r) => r.cell), ...Object.keys(l.library ?? {})]);
      let name = built.layout.name;
      for (let i = 2; taken.has(name) && JSON.stringify(l.library?.[name]) !== JSON.stringify(built.layout); i++) name = `${built.layout.name}_${i}`;
      const r = placeSubcell(l, { ...built.layout, name }, placementBeside(l, built.layout, 20 * l.lambda));
      placed = r.id;
      return r.layout;
    });
    if (!ok) return false;
    set({ rfOpen: false, selectedRef: placed, selected: [], selectedInstance: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    actions.toast(`Placed ${built.title} as ${placed}: ${built.readout}. Its pins join the nets of the same name; rename them in the placement (Inspector) and route to them.`);
    return true;
  },
};
