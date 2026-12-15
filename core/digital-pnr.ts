// Engine-agnostic place and route for the foundry digital flow (docs/digital-foundry-flow.md,
// "Placement, clock tree and repair"): the Yosys JSON reader, the floorplan with its I/O pins and
// rule-based power grid (rails, straps, vias, taps and end caps by the package's tap policy), a
// deterministic fixed-outline placer (quadratic barycentre attraction with bin-capped recursive
// spreading, then Abacus legalisation onto sites with the pin-access patterns chosen per row), a
// balanced clock tree, wire RC estimates from placement, slew / capacitance / fanout repair and
// setup-driven gate sizing within drive-strength families, margin-driven hold repair, filler and
// decap cells, DEF 5.8 out and routed DEF in, the powered CDL of every placed instance, and a
// structural equivalence proof of the placed netlist against the synthesised one (with the Yosys
// script that proves it formally from the Liberty models).
//
// Pure: no Node or DOM imports, no PDK names; everything process-specific comes from
// `layout.stdCells`. Deterministic: integer nm, a fixed-seed generator, every sort broken by
// name, no clocks, no random numbers, no locale.
//
// This is the entry every importer uses; it holds no code of its own. The code lives in:
//   digital-pnr-types.ts      the design model, the seeded generator, shared step helpers
//                             (masters, pin points, nets, pin access, ECO placement)
//   digital-pnr-floorplan.ts  the Yosys JSON reader, the floorplan and the power grid
//   digital-pnr-place.ts      the placer, its checks, fillers and decaps
//   digital-pnr-cts.ts        the clock tree and its fixed trunks
//   digital-pnr-timing.ts     wire RC, net RC estimates and timing a placed design
//   digital-pnr-repair.ts     pre-route repair, gate sizing, the ECO insertion
//   digital-pnr-io.ts         DEF out and in, the powered CDL, structural Verilog
//   digital-pnr-equiv.ts      the structural equivalence proof and the Yosys equivalence script

export {
  createRng,
  type PnrInstanceSource,
  type PnrInstance,
  type PnrRow,
  type PnrTrack,
  type PnrSide,
  type PnrIoPin,
  type PnrShape,
  type PnrViaRect,
  type PnrViaDef,
  type PnrViaInstance,
  type PnrPowerGrid,
  type PnrRouteSegment,
  type PnrFixedRoute,
  type PnrFloorplan,
  type PnrClockTreeInfo,
  type PnrDesign,
  type PnrContext,
} from "./digital-pnr-types.ts";
export { parseYosysJsonNetlist, planFloorplan, buildPowerGrid, powerStrapLayersUpTo, type YosysJson, type PnrPinConstraint, type FloorplanOptions } from "./digital-pnr-floorplan.ts";
export {
  totalHpwlUm,
  placeStandardCells,
  measureBinDensity,
  checkPlacementLegal,
  insertFillersAndDecaps,
  removeFillersAndDecaps,
  type PlaceOptions,
  type BinDensity,
  type PlacementResult,
} from "./digital-pnr-place.ts";
export { synthesizeClockTree, clockBufferFanoutLimit, type ClockTreeOptions, type ClockTreeSink, type ClockTreeResult } from "./digital-pnr-cts.ts";
export { wireRcModel, estimateNetRcs, timePlacedDesign, type WireRcModel, type PnrTiming } from "./digital-pnr-timing.ts";
export {
  repairPreRoute,
  driveStrengthFamilies,
  sizeGatesForSetup,
  ecoInsertCells,
  type RepairOptions,
  type HoldRepairEndpoint,
  type RepairResult,
  type GateResize,
  type SizingOptions,
  type SizingResult,
  type EcoCellRequest,
  type EcoInsertResult,
} from "./digital-pnr-repair.ts";
export { emitDef, parseDefRoutes, parseCdlSubcktPins, emitPoweredCdl, layoutStdCellCdl, emitStructuralVerilog, type RoutedWire, type RoutedNet, type PoweredCdlOptions } from "./digital-pnr-io.ts";
export { checkStructuralEquivalence, buildYosysEquivScript, type EquivalenceResult, type YosysEquivOptions } from "./digital-pnr-equiv.ts";
