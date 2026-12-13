// Physical layout: a PDK-agnostic data model on a small set of layout layers, a
// generate-from-source PCell engine with an auto channel router, interactive edits, and
// re-exports of the spatial, extraction, DRC, LVS, and GDS/OASIS engines.
// Pure: runs in the UI, in Node and in Tauri. Nothing here names a specific PDK.
//
// This is the entry every importer uses; the code lives in:
//   layout-pcell.ts          the PCell builder (units, contacts, vias, taps) and well/substrate ties
//   layout-mos.ts            MOS transistor strips, matched pairs, guard rings
//   layout-passives.ts       resistors, capacitors (plate and MIM), diodes, bipolars
//   layout-foundry-place.ts  a fixed foundry cell placed as a device, with its risers
//   layout-via-stack.ts      DRC-clean via stacks between any two layers
//   layout-generate.ts       generateLayoutFromCell: placement, channel router, pins
//   layout-supply-pins.ts    supply and ground nets and their pins
//   layout-instance.ts       move, turn and mirror an instance; shared editing helpers
//   layout-route.ts          routed segments, deleting shapes and net routing, the ruler
//   layout-modgen.ts         modgens: matched MOS strips and rows, folded devices, unit orders
//   layout-constraints.ts    matched groups, symmetry, net and device constraints, checked
//   layout-eco.ts            schematic-to-layout sync in place (ECO) and abutment
//   layout-compose.ts        a cell of blocks in rows, routed (routeOpenNets) and pinned
//   layout-router.ts         DRD halos and snap, the A* assisted router, diff pairs, buses,
//                            symmetric routes and shields
//   layout-autofix.ts        the deterministic local DRC autofixer
//   layout-diff.ts           visual layout diffs: semantic changes, per-layer XOR, hunks, scorecard, SVG

export * from "./layout-types.ts";
export {
  bboxOf,
  refPoint,
  refBoxOf,
  refBounds,
  refNet,
  flattenLayout,
  layoutLibrary,
  boxOfPoints,
  isManhattan,
  mapPoints,
  pointInPolygon,
  polygonSignedArea,
  polygonSlabs,
  rectilinearView,
  sourceShapeId,
  withMappedPoints,
  type FlattenOptions,
  type PolyPoints,
} from "./layout-spatial.ts";
export * from "./layout-extract.ts";
export * from "./layout-drc.ts";
export * from "./layout-lvs.ts";
export * from "./layout-gds.ts";
export * from "./foundry-cells.ts";

export { TIE_REACH_USE, tieShapes } from "./layout-pcell.ts";
export { buildUnits, floorplanOf, generateLayoutFromCell, splitModgen, type Floorplan, type GenerateOptions, type PinEdge, type Wiring } from "./layout-generate.ts";
export { modgenOrder, modgenRows, mosFolded, mosModgen, mosModgenProblem, mosRows } from "./layout-modgen.ts";
export * from "./layout-constraints.ts";
export { abutInstances, deviceAccesses, diffLayoutAgainstSource, regenerateDevice, updateLayoutFromSource, type EcoDiff, type EcoNetChange, type EcoOptions, type EcoParamChange, type EcoSummary } from "./layout-eco.ts";
export { addSupplyPins, supplyNets } from "./layout-supply-pins.ts";
export { flipLayoutInstance, moveLayoutInstance, rotateLayoutInstance } from "./layout-instance.ts";
export { addRouteSegment, defaultRouteWidth, deleteLayoutShape, deleteNetRoutes, measureRuler, type RouteSegmentOptions } from "./layout-route.ts";
export * from "./layout-router.ts";
export { blockRoutingLayers, composeBlockRows, routeOpenNets, type BlockPlacement, type ComposeOptions, type RouteOpenOptions, type RouteOpenResult } from "./layout-compose.ts";
export * from "./layout-diff.ts";
export * from "./layout-octo.ts";
export * from "./layout-rf.ts";
export { AUTOFIX_RULES, autofixLayoutDrc, isAutofixEditable, type AutofixAction, type AutofixKind, type AutofixOptions, type AutofixResult, type AutofixRule, type AutofixSkip, type FoundryFinding } from "./layout-autofix.ts";

// Building blocks for the editing operations in layout-edit.ts.
export { cutBox } from "./layout-types.ts";
export { instanceGroup, withUpdatedBounds } from "./layout-instance.ts";
export { cutBetween, cutsAcross, layerIndexInStack, pushViaStack, type ViaStackOptions } from "./layout-via-stack.ts";
