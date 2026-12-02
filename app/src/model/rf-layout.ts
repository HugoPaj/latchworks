// RF devices for the layout workspace: which generator in core/layout-rf.ts a request means,
// and the one-line readout (L, Q, k, Z0, C) the dialog shows live and the toast repeats.
// Pure: no React, no store, so tests and the dialog share it.

import {
  cpwLineCell,
  momCapCell,
  spiralInductorCell,
  transformerBalunCell,
  type LineOptions,
  type MomCapOptions,
  type SpiralInductorOptions,
  type TransformerOptions,
} from "../../../core/layout-rf.ts";
import type { LayoutCell } from "../../../core/layout-types.ts";
import type { Pdk } from "../../../core/pdk.ts";

export type RfCellKind = "inductor" | "transformer" | "line" | "momcap";

export const RF_CELL_KINDS: { id: RfCellKind; label: string; note: string }[] = [
  { id: "inductor", label: "Spiral inductor", note: "Octagonal spiral on the top metal, single-ended or symmetric with a centre tap; optional patterned ground shield and guard ring." },
  { id: "transformer", label: "Transformer / balun", note: "Interleaved or stacked windings with optional centre taps." },
  { id: "line", label: "CPW / microstrip line", note: "Coplanar waveguide with an optional via fence, or microstrip over a ground plane; an optional 45° chamfered bend." },
  { id: "momcap", label: "MOM capacitor", note: "Interdigitated fingers on stacked metals." },
];

export interface RfCellRequest {
  kind: RfCellKind;
  inductor?: SpiralInductorOptions;
  transformer?: TransformerOptions;
  line?: LineOptions;
  momcap?: MomCapOptions;
}

export interface BuiltRfCell {
  layout: LayoutCell;
  title: string;
  /** The device's first-order numbers in one line. */
  readout: string;
  notes: string[];
}

const f = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "–");

/** Draws the requested RF device and says what it is. Throws with what to change when it cannot. */
export function buildRfCell(pdk: Pdk, req: RfCellRequest): BuiltRfCell {
  if (req.kind === "inductor") {
    const r = spiralInductorCell(pdk, req.inductor ?? {});
    const e = r.estimate;
    return {
      layout: r.layout,
      title: `${req.inductor?.topology === "symmetric" ? "Symmetric inductor" : "Spiral inductor"} ${r.layout.name}`,
      readout: `L ≈ ${f(e.lNh, 3)} nH, R(dc) ${f(e.rDcOhm)} Ω, Q ≈ ${f(e.qEst, 1)} at ${e.fGhz} GHz, SRF ≈ ${f(e.srfGhz, 1)} GHz, ${f(e.outerDiameterUm, 0)} µm across`,
      notes: r.layout.notes ?? [],
    };
  }
  if (req.kind === "transformer") {
    const r = transformerBalunCell(pdk, req.transformer ?? {});
    const e = r.estimate;
    return {
      layout: r.layout,
      title: `Transformer ${r.layout.name}`,
      readout: `Lp ≈ ${f(e.lpNh, 3)} nH, Ls ≈ ${f(e.lsNh, 3)} nH, k ≈ ${f(e.kEst)}, ${f(e.outerDiameterUm, 0)} µm across`,
      notes: r.layout.notes ?? [],
    };
  }
  if (req.kind === "line") {
    const r = cpwLineCell(pdk, req.line ?? {});
    const e = r.estimate;
    return {
      layout: r.layout,
      title: `${req.line?.kind === "microstrip" ? "Microstrip" : "CPW"} line ${r.layout.name}`,
      readout: `Z0 ≈ ${f(e.z0Ohm, 1)} Ω, εeff ${f(e.epsEff)}, ${f(e.delayPs)} ps over ${f(e.lengthUm, 0)} µm, ${f(e.lossDbPerMm, 3)} dB/mm at ${e.fGhz} GHz`,
      notes: r.layout.notes ?? [],
    };
  }
  const r = momCapCell(pdk, req.momcap ?? {});
  return { layout: r.layout, title: `MOM capacitor ${r.layout.name}`, readout: `C ≈ ${f(r.estimate.cFf, 1)} fF on ${f(r.estimate.areaUm2, 0)} µm²`, notes: r.layout.notes ?? [] };
}
