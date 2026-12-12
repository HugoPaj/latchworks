// The foundry digital flow's router (docs/digital-foundry-flow.md, "Routing"): a two-level gridded
// router in TypeScript. Level 1 (`globalRouteCorridors`) routes every net over coarse GCells whose
// edges carry the free tracks of each direction (power straps, rails, cell obstructions and the
// clock tree's FIXED wires taken off) with negotiated congestion, and hands each net a corridor.
// Level 2 (`routeDesign`) builds one track lattice over the package's routing layers up to
// `maxRouteLayer` (never the pin-access layer), rasterises every obstruction once into O(1)
// per-node masks with the foundry's spacing (wide-metal spacing included), and runs the detailed
// router: `runDetailedRouteKernel`, which speaks only flat typed buffers (`Int32Array`,
// `Uint8Array`, `Float64Array`), so a WebAssembly port of it is a drop-in swap. The kernel routes
// every net as a Steiner tree by multi-source A* over a binary heap held in typed arrays (no
// object per expansion), negotiates shorts and spacing with PathFinder (present and history
// costs, rip-up and reroute), merges same-net gaps below the spacing, patches islands below the
// layer's minimum area along their track, and breaks any same-layer run longer than the antenna
// limit by forcing a hop through the next metal. `onlyNets` routes a subset with every other
// routed net frozen as an obstruction, their geometry left byte for byte as it was.
//
// Pure: no Node or DOM imports, no PDK names; everything process-specific comes from
// `layout.stdCells` and the package's rules. Deterministic: integer nm, every order by index or
// name, every heap tie broken by node index.
//
// This is the entry every importer uses; it holds no code of its own. The code lives in:
//   digital-router-types.ts        the kernel's buffers, the router's layers, cuts, vias and
//                                  results, the typed heap, `routerStack`, routed geometry
//   digital-router-kernel-grid.ts  the kernel's working state, node arithmetic and claims
//   digital-router-kernel-runs.ts  a routed net's runs: gaps, antenna walls, minimum area, notches
//   digital-router-kernel.ts       `runDetailedRouteKernel`: A*, trees, PathFinder
//   digital-router-global.ts       `globalRouteCorridors`: GCell capacity and corridors
//   digital-router-design.ts       `routeDesign` and `routeAntennaViolations` on a placed design

export {
  routedNetShapes,
  routerStack,
  fixedRouteGeometry,
  fixedRoutePieces,
  type RouteGridKernelInput,
  type RouteGridKernelOutput,
  type RouterLayer,
  type RouterCut,
  type RouterVia,
  type RoutedPin,
  type RoutedNetGeometry,
  type RouteProblem,
  type RouteResult,
  type RouteOptions,
} from "./digital-router-types.ts";
export { runDetailedRouteKernel } from "./digital-router-kernel.ts";
export { globalRouteCorridors, type GlobalRouteInput, type GlobalRouteResult } from "./digital-router-global.ts";
export { routeDesign, routeAntennaViolations } from "./digital-router-design.ts";
