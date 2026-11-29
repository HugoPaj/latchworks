// Comprehensive tests for Track 2: Virtuoso XL ergonomics, interactive layout editing,
// ratsnest, rulers, cross-probing, and Xschem schematic auto-beautify.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addRouteSegment,
  computeRatsnest,
  deleteLayoutShape,
  deleteNetRoutes,
  extractLayout,
  flipLayoutInstance,
  generateLayoutFromCell,
  measureRuler,
  moveLayoutInstance,
  rotateLayoutInstance,
  runDrc,
  runLvs,
  type LayoutCell,
} from "../core/layout.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk, PdkDevice } from "../core/pdk.ts";
import { toCircuit } from "../app/src/model/circuit.ts";
import { connectivity } from "../app/src/model/connectivity.ts";
import {
  clearHighlight,
  getCrossProbeState,
  highlightDevice,
  highlightNet,
  highlightNetAndDevice,
  isDeviceHighlighted,
  isNetHighlighted,
  onProbeSignal,
  parseTraceTarget,
  requestPlotSignal,
  subscribeCrossProbe,
  toggleSplitLayout,
} from "../app/src/model/crossprobe.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { defaultSim, type Cell, type Project } from "../app/src/model/types.ts";
import { beautifySchematic, importXschem, importXschemSchematic } from "../app/src/model/xschem.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));
const pdk: Pdk = PDKS[0];

const pinOf = (d: PdkDevice, role: string) => d.pins.find((p) => p.role === role)!.name;
const byKind = (p: Pdk, kind: string) => p.devices.find((d) => d.id === p.defaultDevices[kind]) ?? p.devices.find((d) => d.kind === kind)!;

function inverterCircuit(p: Pdk): Circuit {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: p.id, version: p.version }, corner: p.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(p);
  project.cells.push(cell);
  return toCircuit(cell, { pdk: p, project }).circuit;
}

function singleMosCircuit(p: Pdk): Circuit {
  const n = byKind(p, "nmos");
  return {
    format: "latchworks.circuit/0",
    name: "single_nmos",
    ground: "0",
    instances: [
      {
        id: "M1",
        device: n.id,
        conn: {
          [pinOf(n, "drain")]: "out",
          [pinOf(n, "gate")]: "in",
          [pinOf(n, "source")]: "src",
          [pinOf(n, "bulk")]: "0",
        },
        params: { w: 2 },
      },
    ],
    analyses: [],
  };
}

// ---------- Interactive layout instance transforms ----------

test("moveLayoutInstance snaps to grid and preserves DRC, LVS and connectivity", () => {
  const circuit = singleMosCircuit(pdk);
  const base = generateLayoutFromCell(circuit, { pdk }, { route: false });
  assert.equal(runDrc(base).length, 0);
  assert.equal(runLvs(circuit, base, { pdk }).clean, true);

  const beforeBox = base.devices[0].bbox;
  // Off-grid delta (123 nm, -47 nm) snaps to 5 nm grid -> (125, -45)
  const moved = moveLayoutInstance(base, "M1", 123, -47);
  assert.notEqual(moved, base, "pure function returns a new LayoutCell");
  assert.deepEqual(base.devices[0].bbox, beforeBox, "original layout is not mutated");
  assert.equal(moved.devices[0].bbox.x1, beforeBox.x1 + 125);
  assert.equal(moved.devices[0].bbox.y1, beforeBox.y1 - 45);
  assert.equal(moved.devices[0].bbox.x2, beforeBox.x2 + 125);
  assert.equal(moved.devices[0].bbox.y2, beforeBox.y2 - 45);

  // Custom gridUm (0.02 µm = 20 nm) snaps (53, -31) -> (60, -40)
  const moved20 = moveLayoutInstance(base, "M1", 53, -31, { gridUm: 0.02 });
  assert.equal(moved20.devices[0].bbox.x1, beforeBox.x1 + 60);
  assert.equal(moved20.devices[0].bbox.y1, beforeBox.y1 - 40);

  // Moved instance remains DRC clean and LVS clean
  assert.deepEqual(runDrc(moved), []);
  const lvs = runLvs(circuit, moved, { pdk });
  assert.equal(lvs.clean, true, lvs.summary);
});

test("rotateLayoutInstance and flipLayoutInstance stay on grid and preserve DRC + LVS", () => {
  const circuit = singleMosCircuit(pdk);
  const base = generateLayoutFromCell(circuit, { pdk }, { route: false });
  const before = base.devices[0].bbox;
  const origW = before.x2 - before.x1;
  const origH = before.y2 - before.y1;

  // 90° rotation swaps width and height, stays on 5 nm grid, passes DRC and LVS
  const rot1 = rotateLayoutInstance(base, "M1");
  const rb = rot1.devices[0].bbox;
  assert.equal(rb.x2 - rb.x1, origH, "rotated width equals original height");
  assert.equal(rb.y2 - rb.y1, origW, "rotated height equals original width");
  for (const s of rot1.shapes) {
    assert.equal(Math.abs(s.x1 % 5), 0);
    assert.equal(Math.abs(s.y1 % 5), 0);
    assert.equal(Math.abs(s.x2 % 5), 0);
    assert.equal(Math.abs(s.y2 % 5), 0);
  }
  assert.deepEqual(runDrc(rot1).map((v) => v.message), []);
  assert.equal(runLvs(circuit, rot1, { pdk }).clean, true, "90° rotated MOS still passes LVS");

  // 4 consecutive 90° rotations restore original width & height and stay DRC + LVS clean
  const rot4 = rotateLayoutInstance(rotateLayoutInstance(rotateLayoutInstance(rot1, "M1"), "M1"), "M1");
  assert.equal(rot4.devices[0].bbox.x2 - rot4.devices[0].bbox.x1, origW);
  assert.equal(rot4.devices[0].bbox.y2 - rot4.devices[0].bbox.y1, origH);
  assert.deepEqual(runDrc(rot4).map((v) => v.message), []);
  assert.equal(runLvs(circuit, rot4, { pdk }).clean, true);

  // Flip X and Flip Y preserve DRC and LVS
  const flipX = flipLayoutInstance(base, "M1", "x");
  assert.deepEqual(runDrc(flipX).map((v) => v.message), []);
  assert.equal(runLvs(circuit, flipX, { pdk }).clean, true, "X-flipped MOS passes LVS");
  const flipX2 = flipLayoutInstance(flipX, "M1", "x");
  assert.deepEqual(flipX2.devices[0].bbox, before);

  const flipY = flipLayoutInstance(base, "M1", "y");
  assert.deepEqual(runDrc(flipY).map((v) => v.message), []);
  assert.equal(runLvs(circuit, flipY, { pdk }).clean, true, "Y-flipped MOS passes LVS");
});

// ---------- Routing, via stacks, ratsnest, delete, ruler ----------

test("addRouteSegment builds Manhattan routes with automatic PDK via stacks across metal layers", () => {
  const circuit = singleMosCircuit(pdk);
  const base = generateLayoutFromCell(circuit, { pdk }, { route: false });
  const lam = base.lambda;
  const y0 = base.bbox.y2 + 20 * lam;

  // Route from MET1 -> MET2 -> MET3 in a single multi-layer segment (startLayer=MET1, layer=MET2, endLayer=MET3)
  const routed = addRouteSegment(base, {
    net: "sig_test",
    layer: "MET2",
    startLayer: "MET1",
    endLayer: "MET3",
    points: [
      { x: 0, y: y0 },
      { x: 40 * lam, y: y0 + 20 * lam }, // diagonal input auto-splits into Manhattan L-bend!
    ],
  });

  const added = routed.shapes.slice(base.shapes.length);
  assert.ok(added.some((s) => s.layer === "MET2" && s.role === "route"), "added MET2 route rectangles");
  assert.ok(added.some((s) => s.layer === "VIA1" && s.role === "via"), "auto-inserted VIA1 for MET1 -> MET2");
  assert.ok(added.some((s) => s.layer === "VIA2" && s.role === "via"), "auto-inserted VIA2 for MET2 -> MET3");
  assert.ok(added.some((s) => s.layer === "MET1" && s.role === "via"), "added MET1 via landing pad");
  assert.ok(added.some((s) => s.layer === "MET3" && s.role === "via"), "added MET3 via landing pad");

  // Multi-hop stack: MET1 -> MET3 directly at startLayer inserts BOTH VIA1 and VIA2!
  const multiHop = addRouteSegment(base, {
    net: "hop_net",
    layer: "MET3",
    startLayer: "MET1",
    points: [
      { x: 100 * lam, y: y0 },
      { x: 140 * lam, y: y0 },
    ],
  });
  const hopAdded = multiHop.shapes.slice(base.shapes.length);
  assert.ok(hopAdded.some((s) => s.layer === "VIA1"), "multi-hop MET1->MET3 inserted VIA1");
  assert.ok(hopAdded.some((s) => s.layer === "VIA2"), "multi-hop MET1->MET3 inserted VIA2");

  // Both routes + automatic via stacks are 100% DRC clean!
  assert.deepEqual(runDrc(routed).map((v) => v.message), []);
  assert.deepEqual(runDrc(multiHop).map((v) => v.message), []);

  // Verify extraction sees MET1, MET2, MET3 pads connected through VIA1 + VIA2 as one net
  const ex = extractLayout(routed);
  const m1Pad = added.find((s) => s.layer === "MET1")!;
  const m3Pad = added.find((s) => s.layer === "MET3")!;
  assert.equal(ex.netOfShape.get(m1Pad.id), ex.netOfShape.get(m3Pad.id), "MET1 and MET3 are electrically connected through via stack");

  // deleteLayoutShape removes a single shape by id or index (never removes BOUNDARY)
  const afterDelOne = deleteLayoutShape(routed, m3Pad.id);
  assert.equal(afterDelOne.shapes.length, routed.shapes.length - 1);
  assert.ok(!afterDelOne.shapes.some((s) => s.id === m3Pad.id));

  // deleteNetRoutes removes all route/via shapes for sig_test while keeping all device shapes intact
  const afterDelNet = deleteNetRoutes(routed, "sig_test");
  assert.equal(afterDelNet.shapes.length, base.shapes.length);
});

test("computeRatsnest detects unrouted flylines and drops to 0 once routed with addRouteSegment", () => {
  const circuit = inverterCircuit(pdk);
  const open = generateLayoutFromCell(circuit, { pdk }, { route: false });
  const initialRats = computeRatsnest(open);
  assert.ok(initialRats.length >= 2, `expected unrouted flylines, got ${initialRats.length}`);
  assert.ok(initialRats.some((r) => r.net === "in"));
  assert.ok(initialRats.some((r) => r.net === "out"));

  // Manually route every flyline on MET3 tracks with automatic VIA2 down to MET2 terminals!
  let routed: LayoutCell = open;
  const lam = open.lambda;
  let trackY = open.bbox.y2 + 10 * lam;
  const seenNets = [...new Set(initialRats.map((r) => r.net))];
  for (const net of seenNets) {
    const netTerms = routed.terminals.filter((t) => t.net === net);
    if (netTerms.length < 2) continue;
    // Drop MET2 risers up to trackY, then bridge on MET3 with automatic VIA2 at each terminal
    for (const t of netTerms) {
      routed = addRouteSegment(routed, {
        net,
        layer: "MET2",
        points: [
          { x: t.x, y: t.y },
          { x: t.x, y: trackY },
        ],
      });
    }
    const xs = netTerms.map((t) => t.x).sort((a, b) => a - b);
    routed = addRouteSegment(routed, {
      net,
      layer: "MET3",
      startLayer: "MET2",
      endLayer: "MET2",
      points: [
        { x: xs[0], y: trackY },
        { x: xs[xs.length - 1], y: trackY },
      ],
    });
    // Connect any middle terminals along the track too
    for (let i = 1; i < xs.length - 1; i++) {
      routed = addRouteSegment(routed, {
        net,
        layer: "MET3",
        startLayer: "MET2",
        points: [{ x: xs[i], y: trackY }],
      });
    }
    trackY += 8 * lam;
  }

  const remaining = computeRatsnest(routed);
  assert.equal(remaining.length, 0, `expected 0 ratsnest flylines after routing, got ${JSON.stringify(remaining)}`);
  assert.equal(runLvs(circuit, routed, { pdk }).clean, true, "manually routed inverter passes LVS");
  assert.deepEqual(runDrc(routed).map((v) => v.message), [], "manually routed inverter passes DRC");
});

test("measureRuler computes dx, dy and Euclidean distance in µm", () => {
  const m = measureRuler({ x: 1000, y: -500 }, { x: 4000, y: 3500 });
  assert.equal(m.dx, 3);
  assert.equal(m.dy, 4);
  assert.equal(m.dist, 5);
  const zero = measureRuler({ x: 250, y: 250 }, { x: 250, y: 250 });
  assert.deepEqual(zero, { dx: 0, dy: 0, dist: 0 });
});

// ---------- Cross-probe pub/sub ----------

test("crossprobe pub/sub tracks highlights, split layout, signal probes and trace target parsing", () => {
  clearHighlight();
  toggleSplitLayout(false);

  let changes = 0;
  const unsub = subscribeCrossProbe(() => changes++);

  highlightDevice("M1");
  assert.equal(isDeviceHighlighted(getCrossProbeState(), "M1"), true);
  assert.equal(isDeviceHighlighted(getCrossProbeState(), "m1"), true, "case-insensitive device lookup");
  assert.equal(getCrossProbeState().highlightedNets.size, 0);

  highlightNet("OUT");
  assert.equal(isNetHighlighted(getCrossProbeState(), "out"), true, "case-insensitive net lookup");
  assert.equal(getCrossProbeState().highlightedDevices.size, 0);

  highlightNetAndDevice("vdd", "M2");
  assert.equal(isNetHighlighted(getCrossProbeState(), "VDD"), true);
  assert.equal(isDeviceHighlighted(getCrossProbeState(), "M2"), true);

  clearHighlight();
  assert.equal(getCrossProbeState().highlightedDevices.size, 0);
  assert.equal(getCrossProbeState().highlightedNets.size, 0);

  assert.equal(toggleSplitLayout(), true);
  assert.equal(getCrossProbeState().splitLayout, true);
  assert.equal(toggleSplitLayout(false), false);
  assert.equal(getCrossProbeState().splitLayout, false);
  assert.ok(changes >= 5);
  unsub();

  // Signal probe event bus
  const probed: string[] = [];
  const unsubProbe = onProbeSignal((sig) => probed.push(sig));
  requestPlotSignal("v(out)");
  requestPlotSignal("i(xm1:1)");
  assert.deepEqual(probed, ["v(out)", "i(xm1:1)"]);
  unsubProbe();
  requestPlotSignal("v(ignored)");
  assert.deepEqual(probed, ["v(out)", "i(xm1:1)"]);

  // Trace name -> schematic/layout target parsing
  assert.deepEqual(parseTraceTarget("v(out)"), { net: "out" });
  assert.deepEqual(parseTraceTarget("out"), { net: "out" });
  assert.deepEqual(parseTraceTarget("i(M1:d)"), { device: "M1" });
  assert.deepEqual(parseTraceTarget("i(xm1:1)"), { device: "m1" });
  assert.deepEqual(parseTraceTarget("i(vvdd)"), { device: "vdd" });
  assert.deepEqual(parseTraceTarget("i(Vdd)"), { device: "Vdd" });
  assert.deepEqual(parseTraceTarget("i(@r1[i])"), { device: "r1" });
  assert.deepEqual(parseTraceTarget("i(@rr1[i])"), { device: "r1" });
});

// ---------- beautifySchematic & Xschem auto-beautify ----------

test("beautifySchematic snaps to grid, merges colinear wires and aligns floating labels outside part boxes", () => {
  const messy: Cell = {
    id: "c1",
    name: "messy",
    sim: defaultSim(),
    parts: [
      { id: "p1", kind: "res", x: 103, y: 97, rot: 0, flip: false, name: "R1", value: 1000 },
      // Floating label near wire (off by 14px) and sitting near R1's body
      { id: "l1", kind: "label", x: 104, y: 103, rot: 0, flip: false, name: "mid" },
      // Floating label slightly off a wire far from parts
      { id: "l2", kind: "label", x: 253, y: 114, rot: 0, flip: false, name: "out" },
    ],
    wires: [
      // Three colinear touching horizontal segments on y ≈ 100 (should merge into 1 segment 100..300)
      { id: "w1", x1: 101, y1: 99, x2: 162, y2: 101 },
      { id: "w2", x1: 160, y1: 102, x2: 221, y2: 98 },
      { id: "w3", x1: 219, y1: 100, x2: 298, y2: 100 },
      // Two overlapping vertical segments on x ≈ 300 (should merge into 1 segment 100..220)
      { id: "w4", x1: 302, y1: 100, x2: 299, y2: 170 },
      { id: "w5", x1: 300, y1: 150, x2: 301, y2: 222 },
      // Zero-length degenerate wire (should be dropped)
      { id: "w6", x1: 52, y1: 53, x2: 49, y2: 48 },
    ],
  };

  const proj: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: "tt", cells: [messy] };
  const clean = beautifySchematic(messy, { env: { pdk, project: proj } });

  // All parts & wires are snapped to 10-unit grid
  for (const p of clean.parts) {
    assert.equal(p.x % 10, 0, `part ${p.name} x=${p.x} on grid`);
    assert.equal(p.y % 10, 0, `part ${p.name} y=${p.y} on grid`);
  }
  for (const w of clean.wires) {
    assert.equal(w.x1 % 10, 0);
    assert.equal(w.y1 % 10, 0);
    assert.equal(w.x2 % 10, 0);
    assert.equal(w.y2 % 10, 0);
  }

  // 3 horizontal + 2 vertical + 1 zero-length -> merged down to 2 clean segments!
  assert.equal(clean.wires.length, 2, `expected 2 merged wires, got ${clean.wires.length}`);
  const hWire = clean.wires.find((w) => w.y1 === w.y2)!;
  const vWire = clean.wires.find((w) => w.x1 === w.x2)!;
  assert.deepEqual([hWire.x1, hWire.y1, hWire.x2, hWire.y2], [100, 100, 300, 100]);
  assert.deepEqual([vWire.x1, vWire.y1, vWire.x2, vWire.y2], [300, 100, 300, 220]);

  // Floating label l2 snapped onto the horizontal wire at (250, 100)
  const l2 = clean.parts.find((p) => p.id === "l2")!;
  assert.deepEqual([l2.x, l2.y], [250, 100]);

  // Label l1 moved out of R1's bounding box onto the horizontal wire (still connected!)
  const l1 = clean.parts.find((p) => p.id === "l1")!;
  assert.equal(l1.y, 100, "aligned onto horizontal wire");
  assert.ok(l1.x !== 100, "shifted out of R1's center bounding box");

  // Connectivity still connects l1 and l2 onto the merged wire
  const conn = connectivity(clean, { pdk, project: { ...proj, cells: [clean] } });
  assert.ok(conn.byWire.get(hWire.id)?.named);
});

test("importXschem / importXschemSchematic runs beautifySchematic by default and supports opting out", () => {
  const sch = `v {xschem version=3.4.5 file_version=1.2}
G {}
K {}
V {}
S {}
E {}
N 100 100 180 100 {}
N 180 100 260 100 {}
C {devices/lab_pin.sym} 200 112 0 0 {name=l1 lab=sig_a}
`;
  const auto = importXschemSchematic({ "auto.sch": sch }, pdk);
  assert.equal(auto.cells[0].wires.length, 1, "colinear xschem wires merged automatically");
  const lab = auto.cells[0].parts.find((p) => p.kind === "label")!;
  assert.deepEqual([lab.x, lab.y], [200, 100], "floating xschem label snapped onto wire");

  const raw = importXschem({ "raw.sch": sch }, pdk, { beautify: false });
  assert.equal(raw.cells[0].wires.length, 2, "beautify: false preserves raw wire segments");
});
