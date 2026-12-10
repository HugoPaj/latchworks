// The schematic's hover logic: pill placement, cursors, the net, pin and issue pills, and the Probe
// action shared by the hover pill and the click.
//   node --test test/schematic-hover.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hitIssueMarker,
  hoverCursor,
  issuePill,
  nearWireEnd,
  netPill,
  pillText,
  pinCurrentSignal,
  pinPill,
  placeHoverPill,
  probeNetAction,
  probePinAction,
  type CursorInput,
  type ProbeContext,
} from "../src/canvas/schematic-hover.ts";

const net = (name: string, extra: Partial<{ isGround: boolean; width: number; clashes: string[]; pins: unknown[] }> = {}) => ({
  name,
  isGround: false,
  width: 1,
  clashes: [] as string[],
  pins: [{}, {}] as unknown[],
  ...extra,
});

test("a pill sits below and right of the pointer, flips near the right and bottom edges, and stays on the sheet", () => {
  assert.deepEqual(placeHoverPill(100, 100, 80, 20, 800, 600), { x: 112, y: 112 });
  assert.deepEqual(placeHoverPill(790, 590, 80, 20, 800, 600), { x: 698, y: 558 }, "flipped left and above");
  assert.deepEqual(placeHoverPill(2, 2, 80, 20, 800, 600), { x: 14, y: 14 });
  assert.deepEqual(placeHoverPill(50, 300, 80, 20, 100, 600), { x: 6, y: 312 }, "no room either side: kept at the left margin");
  assert.deepEqual(placeHoverPill(50, 50, 500, 20, 100, 600), { x: 6, y: 62 }, "wider than the sheet: starts at the margin");
  for (const [mx, my] of [[0, 0], [799, 0], [0, 599], [799, 599], [400, 300]]) {
    const p = placeHoverPill(mx, my, 120, 20, 800, 600);
    assert.ok(p.x >= 6 && p.x + 120 <= 794 && p.y >= 6 && p.y + 20 <= 594, `inside at ${mx},${my}`);
  }
});

const cur = (c: Partial<CursorInput>): string =>
  hoverCursor({ mode: "idle", tool: "select", spaceDown: false, overPin: false, overPart: false, wire: null, at: { x: 0, y: 0 }, zoom: 1, ...c });

test("the cursor follows the tool, the mode and what is under the pointer", () => {
  assert.equal(cur({ mode: "pan" }), "grabbing");
  assert.equal(cur({ spaceDown: true }), "grab");
  assert.equal(cur({ tool: "zoombox" }), "zoom-in");
  assert.equal(cur({ tool: "place" }), "crosshair");
  assert.equal(cur({ tool: "wire" }), "crosshair");
  assert.equal(cur({ mode: "wire" }), "crosshair");
  assert.equal(cur({ overPin: true }), "crosshair");
  assert.equal(cur({ tool: "probe" }), "cell");
  assert.equal(cur({ tool: "probe", overPin: true }), "crosshair");
  assert.equal(cur({}), "default");
  assert.equal(cur({ overPart: true }), "grab");
  assert.equal(cur({ mode: "drag" }), "grabbing");
  assert.equal(cur({ mode: "box" }), "default");
});

test("a wire's ends grab; its body resizes across its run; a diagonal moves", () => {
  const horiz = { x1: 0, y1: 0, x2: 100, y2: 0 };
  const vert = { x1: 0, y1: 0, x2: 0, y2: 100 };
  const diag = { x1: 0, y1: 0, x2: 100, y2: 100 };
  assert.equal(cur({ wire: horiz, at: { x: 50, y: 1 } }), "ns-resize");
  assert.equal(cur({ wire: vert, at: { x: 1, y: 50 } }), "ew-resize");
  assert.equal(cur({ wire: diag, at: { x: 50, y: 50 } }), "move");
  assert.equal(cur({ wire: horiz, at: { x: 3, y: 0 } }), "grab", "near the start");
  assert.equal(cur({ wire: horiz, at: { x: 97, y: 0 } }), "grab", "near the end");
  // Seven screen pixels: zoomed in 4x, 3 sheet units is 12 px, off the end.
  assert.equal(cur({ wire: horiz, at: { x: 3, y: 0 }, zoom: 4 }), "ns-resize");
  assert.ok(nearWireEnd(horiz, { x: 1.5, y: 0 }, 4));
  assert.equal(cur({ wire: horiz, overPart: true }), "grab", "a part wins over a wire");
  assert.equal(cur({ overWireEnd: true }), "grab", "a wire-end handle grabs even outside wire-body tolerance");
});

test("the net pill: name, bus width, voltage, trace and clash", () => {
  assert.equal(pillText(netPill(net("out"), [])), "OUT");
  assert.equal(pillText(netPill(net("0", { isGround: true }), [], 0)), "ground", "no voltage on ground");
  assert.equal(pillText(netPill(net("data[7:0]", { width: 8 }), [])), "DATA[7:0] · 8b");
  assert.equal(pillText(netPill(net("out"), [], 0.91234)), "OUT · 0.912 V");
  assert.equal(pillText(netPill(net("out"), [], Number.NaN)), "OUT");
  const clash = netPill(net("a", { clashes: ["a", "b"] }), []);
  assert.equal(pillText(clash), "A · clash");
  assert.equal(clash.segments[1].tone, "warn");
  assert.deepEqual(clash.dot, { tone: "warn" });
  assert.deepEqual(netPill(net("out"), ["in", "out"]).dot, { trace: 1 });
  assert.equal(netPill(net("out"), ["in"]).dot, null);
});

test("the pin pill names the pin and its net, says when it is open, and leaves net-only symbols to the net pill", () => {
  assert.equal(pillText(pinPill({ kind: "device", name: "M1" }, "G", net("in") as never)!), "M1.G · IN");
  assert.equal(pillText(pinPill({ kind: "block", name: "X1" }, "vout", net("0", { isGround: true }) as never)!), "X1.vout · ground");
  const open = pinPill({ kind: "device", name: "M1" }, "G", net("n1", { pins: [{}] }) as never)!;
  assert.equal(pillText(open), "Open pin: M1.G");
  assert.deepEqual(open.dot, { tone: "error" });
  assert.equal(pillText(pinPill({ kind: "res", name: "R1" }, "p", undefined)!), "Open pin: R1.p");
  for (const kind of ["gnd", "vdd", "label", "pin", "noconn"] as const) assert.equal(pinPill({ kind, name: "x" }, "p", net("x") as never), null, kind);
});

test("issue markers: the nearest within reach, never the open-pin ones, with a dot of their severity", () => {
  const issues = [
    { id: "a", at: { x: 0, y: 0 }, title: "Short", severity: "error" as const },
    { id: "b", at: { x: 5, y: 0 }, title: "Odd", severity: "warning" as const },
    { id: "float-M1.G", at: { x: 20, y: 0 }, title: "Open", severity: "error" as const },
    { id: "c", at: null, title: "Nowhere", severity: "error" as const },
  ];
  assert.equal(hitIssueMarker(issues, { x: 1, y: 0 }, 8)?.id, "a");
  assert.equal(hitIssueMarker(issues, { x: 4, y: 0 }, 8)?.id, "b");
  assert.equal(hitIssueMarker(issues, { x: 20, y: 0 }, 8), null, "open pins have their own square");
  assert.equal(hitIssueMarker(issues, { x: 50, y: 50 }, 8), null);
  assert.deepEqual(issuePill(issues[0]), { segments: [{ text: "Short", tone: "ink" }], dot: { tone: "error" } });
  assert.deepEqual(issuePill(issues[1]).dot, { tone: "warn" });
});

test("pin currents: sources, passives and PDK devices, only when the run saved them", () => {
  const vars = new Set(["i(vin)", "@rload[i]", "i(@cfb[i])", "i(xm1:2)"]);
  assert.equal(pinCurrentSignal({ kind: "vsource", name: "IN" }, "p", vars, undefined), "i(vin)");
  assert.equal(pinCurrentSignal({ kind: "vsource", name: "B" }, "p", vars, undefined), null);
  assert.equal(pinCurrentSignal({ kind: "res", name: "load" }, "p", vars, undefined), "@rload[i]");
  assert.equal(pinCurrentSignal({ kind: "cap", name: "fb" }, "n", vars, undefined), "i(@cfb[i])");
  assert.equal(pinCurrentSignal({ kind: "device", name: "M1" }, "G", vars, ["D", "G", "S", "B"]), "i(xm1:2)");
  assert.equal(pinCurrentSignal({ kind: "device", name: "M1" }, "D", vars, ["D", "G", "S", "B"]), null);
  assert.equal(pinCurrentSignal({ kind: "device", name: "M1" }, "X", vars, ["D", "G", "S", "B"]), null);
});

const probe = (c: Partial<ProbeContext> = {}): ProbeContext => ({ simDone: true, vars: new Set(), pinCurrents: false, traces: [], ...c });

test("a Probe click and its hover pill agree: current when saved, else the net's voltage, with a hint", () => {
  const m1 = { kind: "device" as const, name: "M1" };
  const pins = ["D", "G", "S", "B"];
  const current = probePinAction(m1, "D", net("out"), pins, probe({ vars: new Set(["i(xm1:1)"]), pinCurrents: true }));
  assert.equal(current.kind, "current");
  if (current.kind === "current") {
    assert.equal(current.signal, "i(xm1:1)");
    assert.equal(current.device, "M1");
    assert.equal(pillText(current.pill), "→ I(M1.D)");
  }

  const hinted = probePinAction(m1, "D", net("out"), pins, probe());
  assert.equal(hinted.kind, "net");
  if (hinted.kind === "net") {
    assert.equal(hinted.net, "out");
    assert.equal(hinted.hint, "I(M1.D) — enable pin currents in Options");
    assert.equal(pillText(hinted.pill), "Plot V(OUT) · I(M1.D) — enable pin currents in Options");
  }

  // Pin currents on but not in this run (or no run yet): just the voltage.
  assert.equal(pillText((probePinAction(m1, "D", net("out"), pins, probe({ pinCurrents: true })) as { pill: never }).pill), "Plot V(OUT)");
  assert.equal(pillText((probePinAction(m1, "D", net("out"), pins, probe({ simDone: false, vars: new Set(["i(xm1:1)"]) })) as { pill: never }).pill), "Plot V(OUT)");

  // A passive has no pin-current option to hint at.
  const r = probePinAction({ kind: "res", name: "R1" }, "p", net("out"), undefined, probe());
  assert.equal(r.kind === "net" && r.hint, null);

  assert.deepEqual(probePinAction(m1, "S", net("0", { isGround: true }), pins, probe()), { kind: "none" });
});

test("a Probe on a wire plots its net, or removes it when it is plotted, with its trace colour", () => {
  const plot = probeNetAction(net("out"), ["in"]);
  assert.equal(plot.kind === "net" && pillText(plot.pill), "Plot V(OUT)");
  assert.equal(plot.kind === "net" && plot.plotted, false);
  const remove = probeNetAction(net("out"), ["in", "out"]);
  assert.equal(remove.kind === "net" && pillText(remove.pill), "Remove V(OUT)");
  assert.deepEqual(remove.kind === "net" && remove.pill.dot, { trace: 1 });
  assert.deepEqual(probeNetAction(undefined, []), { kind: "none" });
  assert.deepEqual(probeNetAction(net("0", { isGround: true }), []), { kind: "none" });
});
