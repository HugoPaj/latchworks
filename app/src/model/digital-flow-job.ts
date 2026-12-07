// The digital flow as one job: RTL -> gates -> placed and routed layout -> GDSII, then the
// shuttle's tapeout precheck. Plain data in and out, so it runs the same in digital.worker.ts
// and, where there is no worker, on the main thread (digital-worker.ts).

import { runDigitalFlow, runTapeoutPrecheck, type DigitalFlowResult, type PrecheckResult } from "../../../core/digital-flow.ts";
import type { Pdk } from "../../../core/pdk.ts";

export interface DigitalFlowRequest {
  source: string;
  pdk: Pdk;
  /** A shuttle template's id (SHUTTLE_TEMPLATES): the id travels, not the template. */
  templateId: string;
  clockHz: number;
}

export interface DigitalFlowAnswer {
  result: DigitalFlowResult;
  precheck: PrecheckResult;
}

/** Runs the flow and the precheck; throws the flow's error (a Verilog problem, a cell that does not fit). */
export function computeDigitalFlow(req: DigitalFlowRequest): DigitalFlowAnswer {
  const result = runDigitalFlow(req.source, req.pdk, { template: req.templateId, clockHz: req.clockHz });
  const precheck = runTapeoutPrecheck({
    template: req.templateId,
    layout: result.layout,
    gds: result.gds,
    drc: result.drc,
    lvs: result.connectivity,
    designPorts: result.netlist.ports.flatMap((p) => p.bits),
  });
  return { result, precheck };
}
