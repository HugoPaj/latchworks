// The RF device dialog of the layout workspace: a spiral or symmetric inductor, a transformer
// balun, a CPW or microstrip line or a MOM capacitor (core/layout-rf.ts), with its first-order
// numbers recomputed as the fields change; Insert places it in the cell's layout as one undo step
// (or makes it the layout of a cell that has none).

import { useMemo, useState } from "react";
import type { Pdk } from "../../../core/pdk.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { buildRfCell, RF_CELL_KINDS, type RfCellKind, type RfCellRequest } from "../model/rf-layout.ts";
import { useDialogDrag } from "./PadRing.tsx";
import { Select } from "./Select.tsx";

type Fields = Record<string, string | boolean>;

const DEFAULTS: Record<RfCellKind, Fields> = {
  inductor: { topology: "single", turns: "3", innerDiameterUm: "", widthUm: "6", spacingUm: "2", pgs: false, guardRing: false, freqGhz: "5" },
  transformer: { topology: "interleaved", turnsPrimary: "2", turnsSecondary: "2", innerDiameterUm: "", widthUm: "6", spacingUm: "2", ctP: false, ctS: false, freqGhz: "5" },
  line: { kind: "cpw", lengthUm: "200", widthUm: "10", gapUm: "6", groundWidthUm: "20", viaFence: false, bend: false, freqGhz: "10" },
  momcap: { fingers: "10", lengthUm: "10", widthUm: "", spacingUm: "" },
};

const num = (v: string | boolean | undefined) => (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** The dialog's fields as a request for core/layout-rf.ts (blank fields take the generator's defaults). */
export function rfRequestOf(kind: RfCellKind, f: Fields): RfCellRequest {
  const drop = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  if (kind === "inductor") return { kind, inductor: drop({ topology: f.topology as "single" | "symmetric", turns: num(f.turns), innerDiameterUm: num(f.innerDiameterUm), widthUm: num(f.widthUm), spacingUm: num(f.spacingUm), pgs: !!f.pgs, guardRing: !!f.guardRing, freqGhz: num(f.freqGhz) }) };
  if (kind === "transformer") return { kind, transformer: drop({ topology: f.topology as "interleaved" | "stacked", turnsPrimary: num(f.turnsPrimary), turnsSecondary: num(f.turnsSecondary), innerDiameterUm: num(f.innerDiameterUm), widthUm: num(f.widthUm), spacingUm: num(f.spacingUm), ctP: !!f.ctP, ctS: !!f.ctS, freqGhz: num(f.freqGhz) }) };
  if (kind === "line") return { kind, line: drop({ kind: f.kind as "cpw" | "microstrip", lengthUm: num(f.lengthUm), widthUm: num(f.widthUm), gapUm: num(f.gapUm), groundWidthUm: num(f.groundWidthUm), viaFence: !!f.viaFence, bend: !!f.bend, freqGhz: num(f.freqGhz) }) };
  return { kind, momcap: drop({ fingers: num(f.fingers), lengthUm: num(f.lengthUm), widthUm: num(f.widthUm), spacingUm: num(f.spacingUm) }) };
}

export function RfLayoutDialog({ pdk }: { pdk: Pdk }) {
  const [kind, setKind] = useState<RfCellKind>("inductor");
  const [fields, setFields] = useState<Record<RfCellKind, Fields>>(DEFAULTS);
  const f = fields[kind];
  const set = (k: string, v: string | boolean) => setFields((all) => ({ ...all, [kind]: { ...all[kind], [k]: v } }));
  const error = useLayout((s) => s.error);
  const req = useMemo(() => rfRequestOf(kind, f), [kind, f]);
  const preview = useMemo(() => {
    try {
      return { ok: true as const, ...buildRfCell(pdk, req) };
    } catch (e) {
      return { ok: false as const, message: e instanceof Error ? e.message : String(e) };
    }
  }, [pdk, req]);
  const drag = useDialogDrag();
  const close = () => layoutActions.setRfOpen(false);
  const text = (k: string, label: string, placeholder = "") => (
    <label key={k}>{label} <input type="number" min={0} step="any" value={String(f[k] ?? "")} placeholder={placeholder} data-field={k} onChange={(e) => set(k, e.target.value)} /></label>
  );
  const check = (k: string, label: string, title = "") => (
    <label key={k} className="si-check" title={title}><input type="checkbox" checked={!!f[k]} data-field={k} onChange={(e) => set(k, e.target.checked)} /> {label}</label>
  );
  const choice = (k: string, label: string, opts: [string, string][]) => (
    <label key={k}>{label} <Select value={String(f[k])} data-field={k} onChange={(e) => set(k, e.target.value)}>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></label>
  );
  return (
    <div className="si-dialog si-rf-dialog" style={drag.style} data-layout="rf-dialog" onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="si-group-head" {...drag.headProps}>RF device</div>
      <div className="si-form">
        <label>Device <Select value={kind} data-field="rf-kind" onChange={(e) => setKind(e.target.value as RfCellKind)}>{RF_CELL_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</Select></label>
      </div>
      <div className="si-form">
        {kind === "inductor" && [
          choice("topology", "Topology", [["single", "Single-ended spiral"], ["symmetric", "Symmetric, centre tap"]]),
          text("turns", "Turns"),
          text("innerDiameterUm", "Inner diameter (µm)", f.topology === "symmetric" ? "120" : "80"),
          text("widthUm", "Width (µm)"),
          text("spacingUm", "Spacing (µm)"),
          text("freqGhz", "Q at (GHz)"),
          check("pgs", "Patterned ground shield", "Slotted poly or lowest-metal shield under the coil: less substrate loss"),
          check("guardRing", "Guard ring", "A substrate tie ring around the keep-out"),
        ]}
        {kind === "transformer" && [
          choice("topology", "Topology", [["interleaved", "Interleaved (same metal)"], ["stacked", "Stacked (metal over metal)"]]),
          text("turnsPrimary", "Primary turns"),
          text("turnsSecondary", "Secondary turns"),
          text("innerDiameterUm", "Inner diameter (µm)", f.topology === "stacked" ? "120" : "80"),
          text("widthUm", "Width (µm)"),
          text("spacingUm", "Spacing (µm)"),
          check("ctP", "Primary centre tap"),
          check("ctS", "Secondary centre tap"),
        ]}
        {kind === "line" && [
          choice("kind", "Line", [["cpw", "Coplanar waveguide"], ["microstrip", "Microstrip"]]),
          text("lengthUm", "Length (µm)"),
          text("widthUm", "Signal width (µm)"),
          ...(f.kind === "cpw" ? [text("gapUm", "Gap (µm)"), text("groundWidthUm", "Ground width (µm)"), check("viaFence", "Via fence", "Stitch the grounds to the metal below with via arrays")] : []),
          check("bend", "90° bend (45° chamfer)"),
          text("freqGhz", "Loss at (GHz)"),
        ]}
        {kind === "momcap" && [text("fingers", "Fingers"), text("lengthUm", "Finger length (µm)"), text("widthUm", "Finger width (µm)", "minimum"), text("spacingUm", "Spacing (µm)", "minimum")]}
      </div>
      <div className="si-rf-readout small" data-rf="readout">
        {preview.ok ? <><b>{preview.title}</b>: {preview.readout}{preview.notes.length ? <span className="muted"> · {preview.notes.join(" ")}</span> : null}</> : <span className="si-bad" data-rf="error">{preview.message}</span>}
      </div>
      {error ? <p className="si-bad small">{error}</p> : null}
      <div className="si-bar">
        <button className="primary small" data-rf="insert" disabled={!preview.ok} onClick={() => layoutActions.insertRfCell(req)}>Insert</button>
        <button className="ghost small" onClick={close}>Cancel</button>
      </div>
    </div>
  );
}
