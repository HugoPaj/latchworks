// Static timing analysis for the foundry digital flow (docs/digital-foundry-flow.md, "Timing"):
// an SDC reader built on the Tcl interpreter (`core/tcl.ts`), a multi-corner graph-based STA
// over a mapped gate netlist and the foundry's Liberty (`parseLiberty` in `core/macro-char.ts`),
// Elmore wire delay and slew degradation on an RC net model, setup / hold / recovery / removal at
// every corner, design-rule (slew, capacitance, fanout) checks, power, and an IEEE 1481 SPEF
// writer so OpenSTA can time the same parasitics and constraints for correlation, and an IEEE 1497
// SDF 3.0 writer (`emitSdf`) with the cell and wire delays as FF:TT:SS triplets.
//
// Units: time ns, capacitance pF, resistance kΩ (kΩ·pF = ns), power µW. Liberty tables are read
// in the library's own units and converted. SDC values are taken in ns and pF.
//
// The Phase 1 envelope (anything else is refused with what to do): edge-triggered flops only (a
// cell with a `latch` group is refused, except an integrated clock-gating cell); clocks defined on
// input ports (or virtual), propagated through buffers, inverters and integrated clock-gating cells
// (whose enable gets clock-gating setup and hold checks); generated clocks (divided, multiplied,
// inverted) from a port or pin, with the master's latency up to their source; an optional OCV clock
// derate with clock reconvergence pessimism removal; set_input_delay / set_output_delay against a clock; false paths
// from or to ports and between clocks; asynchronous clock groups; one supply domain. Every
// signal port is declared synchronous (an I/O delay) or asynchronous (a false path or
// `asyncPorts`).
//
// Pure and deterministic: no Node or DOM imports, no PDK names, no clocks or random numbers;
// iteration follows the netlist's order.
//
// This is the entry every importer uses; it holds no code of its own. The code lives in:
//   digital-sta-types.ts   netlist, parasitics, corner, SDC, path and result types; Liberty units,
//                          arc predicates, the RC tree and its Elmore delays, arrival records
//   digital-sdc.ts         the SDC reader (one registrar per command group)
//   digital-sta-engine.ts  the envelope checks, the timing graph, generated clocks, clock
//                          relations, the result; `insertBuffer`
//   digital-sta-corner.ts  one corner: wires, clock and data propagation, checks with CRPR,
//                          worst paths, design rules, power, SDF values
//   digital-timing-io.ts   SPEF and SDF writers

export {
  generatedWaveform,
  emptySdc,
  type Transition,
  type StaPort,
  type StaInstance,
  type StaNetlist,
  type StaRcSegment,
  type StaNetRc,
  type StaCorner,
  type SdcGeneratedClock,
  type SdcClock,
  type SdcPortDelay,
  type SdcFalsePath,
  type SdcDrivingCell,
  type SdcConstraints,
  type StaCheck,
  type StaStage,
  type StaPath,
  type StaCheckSummary,
  type StaPower,
  type StaSlewViolation,
  type StaCapViolation,
  type StaFanoutViolation,
  type StaRangeViolation,
  type StaCornerReport,
  type StaWorst,
  type StaResult,
  type StaOptions,
} from "./digital-sta-types.ts";
export { parseSdc, type SdcParseOptions } from "./digital-sdc.ts";
export { runSta, insertBuffer } from "./digital-sta-engine.ts";
export { emitSpef, emitSdf, type SpefOptions, type SdfOptions } from "./digital-timing-io.ts";
