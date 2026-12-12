// RF-aware routing on every PDK package: a net with a minimum-width rule (an LNA's emitter
// degeneration, an RF input) is generated wide (its channel track over as many track rows as it
// needs, risers as wide as the neighbours allow, cut arrays where its metals meet), and the
// assisted router draws a wide wire from a minimum-width terminal by tapering: narrow at the pin,
// wide once clear of the device. Checked with the built-in DRC and LVS, the layout constraints and
// the extracted resistance. No simulator needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import { applyRouteSegments, assistRoute, checkLayoutConstraints, computeRatsnest, deleteNetRoutes, extractLayout, flattenLayout, generateLayoutFromCell, pinOfRole, routeOpenNets, runDrc, runLvs, type LayoutCell, type LayoutConstraint } from "../core/layout.ts";
import { computeFastNetParasitics } from "../core/pex-budget.ts";
import { effectiveNetResistance, type ParasiticTech } from "../core/pex.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { createMcpServer, handleJsonRpc, type McpServer } from "../tools/mcp-server.ts";
import { passives } from "./layout-fixtures.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));
const WIDE = 2000;
const rule: LayoutConstraint[] = [{ id: "NET1", kind: "net", net: "e", minWidthNm: WIDE }];
const drcOf = (l: LayoutCell) => runDrc(l).map((v) => `${v.rule} ${v.layer}: ${v.message}`);
const techOf = (pdk: Pdk) => pdk.layout?.parasitics as ParasiticTech | undefined;
const empty = (pdk: Pdk): Project => ({ format: "latchworks.project/0", name: "rf", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

function circuitOf(pdk: Pdk, ops: PatchOp[]): Circuit {
  const r = patchProject(empty(pdk), "rf", ops, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const cell = r.project.cells.find((c) => c.name === "rf")!;
  return toCircuit(cell, { pdk, project: r.project }).circuit;
}

/** A resistor's connections: plus, minus, and its substrate (when it has one) on ground. */
function resistorConn(pdk: Pdk, plus: string, minus: string): Record<string, string> {
  const { res } = passives(pdk);
  const sub = pinOfRole(res, "substrate");
  return { [pinOfRole(res, "plus")!]: plus, [pinOfRole(res, "minus")!]: minus, ...(sub ? { [sub]: "0" } : {}) };
}

/**
 * A degenerated stage: M1's source (net e) runs past a wide transistor M3 to the degeneration
 * resistor R1, so the net's channel track is long.
 */
function stage(pdk: Pdk): Circuit {
  const fk = ["nf", "ng", "fingers", "nfing"].find((k) => k in pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!.params);
  const fingers = (n: number) => (fk ? { [fk]: n } : {});
  return circuitOf(pdk, [
    { op: "add_device", name: "M1", device: "nmos", params: { w: 4, ...fingers(2) }, connections: { d: "out", g: "in", s: "e", b: "0" } },
    { op: "add_device", name: "M3", device: "nmos", params: { w: 8, ...fingers(8) }, connections: { d: "out", g: "bias", s: "0", b: "0" } },
    { op: "add_device", name: "R1", device: passives(pdk).res.id, params: { w: 2, l: 4 }, connections: resistorConn(pdk, "e", "0") },
    { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
    { op: "add_part", kind: "pin", name: "bias", props: { dir: "in" } },
  ]);
}

/** The resistance of a net's routing alone (its routed wires and their cuts) between its device terminals (Ω). */
function routingR(l: LayoutCell, net: string, pdk: Pdk): number {
  const wires = l.shapes.filter((s) => s.net === net && s.role === "route");
  const cuts = l.shapes.filter((s) => s.net === net && s.role === "via" && !s.device && s.layer.startsWith("VIA"));
  return effectiveNetResistance(
    wires.map((s) => ({ shape: s.id, layer: s.layer, box: s })),
    cuts.map((s) => ({ shape: s.id, layer: s.layer, box: s })),
    l.terminals.filter((t) => t.net === net).map((t) => ({ x: t.x, y: t.y, layer: t.layer })),
    techOf(pdk),
  );
}

/** The height of a net's channel track (its longest metal-3 wire; a column's landing on metal 3 is short). */
const trackHeight = (l: LayoutCell, net: string) => {
  const m3 = l.shapes.filter((s) => s.net === net && s.role === "route" && s.layer === "MET3");
  const track = m3.reduce((a, s) => (s.x2 - s.x1 > a.x2 - a.x1 ? s : a), m3[0]);
  return track.y2 - track.y1;
};

for (const pdk of PDKS) {
  const circuit = stage(pdk);
  const opts = { name: "rf", placement: "schematic" as const };

  test(`${pdk.id}: a net with a minimum-width rule is generated that wide, DRC-, LVS- and constraint-clean, with less resistance`, () => {
    const plain = generateLayoutFromCell(circuit, { pdk }, opts);
    const wide = generateLayoutFromCell(circuit, { pdk }, { ...opts, layoutConstraints: rule });
    // Without the rule the net is routed at the channel's width, which the check flags.
    assert.ok(checkLayoutConstraints(plain, rule).some((f) => f.constraint === "NET1"), "the plain layout breaks the rule");
    for (const [what, l] of [["plain", plain], ["wide", wide]] as const) {
      assert.deepEqual(drcOf(l), [], what);
      const lvs = runLvs(circuit, l, { pdk });
      assert.ok(lvs.clean, `${what}: ${lvs.summary}`);
    }
    assert.deepEqual(checkLayoutConstraints(wide, rule).map((f) => f.message), []);
    // The track (metal 3) is the rule's width; the risers too where the neighbours leave room.
    assert.ok(trackHeight(wide, "e") >= WIDE, `track ${trackHeight(wide, "e")} nm`);
    const risers = wide.shapes.filter((s) => s.net === "e" && s.role === "route" && s.layer === "MET2");
    assert.ok(risers.length >= 2 && risers.some((s) => s.x2 - s.x1 >= WIDE), `risers ${risers.map((s) => s.x2 - s.x1).join(", ")} nm`);
    // Where a riser meets the track: an array of cuts, not one.
    for (const r of risers) {
      const cuts = wide.shapes.filter((s) => s.layer === "VIA2" && s.net === "e" && s.x1 >= r.x1 && s.x2 <= r.x2 && s.y1 >= r.y1 && s.y2 <= r.y2);
      assert.ok(cuts.length >= (r.x2 - r.x1 >= WIDE ? 4 : 2), `riser ${r.x2 - r.x1} nm wide: ${cuts.length} cuts`);
    }
    // Less resistance: the routing alone several times less, and the extracted net (with the devices' own metal) clearly less.
    const r0 = routingR(plain, "e", pdk), r1 = routingR(wide, "e", pdk);
    assert.ok(r1 < r0 / 4, `routing ${r0.toFixed(2)} Ω -> ${r1.toFixed(2)} Ω`);
    const p0 = computeFastNetParasitics(plain, techOf(pdk)).nets.e.r, p1 = computeFastNetParasitics(wide, techOf(pdk)).nets.e.r;
    assert.ok(p1 < p0 - 5, `extracted ${p0.toFixed(2)} Ω -> ${p1.toFixed(2)} Ω`);
    // Other nets are untouched by the rule: the same tracks as without it.
    const tracks = (l: LayoutCell) => l.shapes.filter((s) => s.layer === "MET3" && s.role === "route" && s.net !== "e").map((s) => `${s.net}:${s.y2 - s.y1}`).sort();
    assert.deepEqual(tracks(wide), tracks(plain));
  });

  test(`${pdk.id}: two-row and symmetric floorplans, dummies and guard rings keep a wide net clean`, () => {
    const ota = circuitOf(pdk, [
      { op: "add_device", name: "M1", device: "nmos", params: { w: 2 }, connections: { d: "x", g: "inp", s: "tail", b: "0" } },
      { op: "add_device", name: "M2", device: "nmos", params: { w: 2 }, connections: { d: "out", g: "inn", s: "tail", b: "0" } },
      { op: "add_device", name: "M3", device: "pmos", params: { w: 2 }, connections: { d: "x", g: "x", s: "vdd", b: "vdd" } },
      { op: "add_device", name: "M4", device: "pmos", params: { w: 2 }, connections: { d: "out", g: "x", s: "vdd", b: "vdd" } },
      { op: "add_device", name: "M5", device: "nmos", params: { w: 2 }, connections: { d: "tail", g: "bias", s: "0", b: "0" } },
      { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
      { op: "add_part", kind: "pin", name: "inp", props: { dir: "in" } },
      { op: "add_part", kind: "pin", name: "inn", props: { dir: "in" } },
      { op: "add_part", kind: "pin", name: "bias", props: { dir: "in" } },
    ]);
    const sym: LayoutConstraint = { id: "SYM1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"]] };
    for (const net of ["out", "tail"])
      for (const floorplan of ["row", "2d-rows", "symmetric"] as const)
        for (const extra of [{}, { addDummies: true, guardRings: true }]) {
          const cons: LayoutConstraint[] = [{ id: "NETW", kind: "net", net, minWidthNm: 1000 }, sym];
          const l = generateLayoutFromCell(ota, { pdk }, { name: "ota", floorplan, layoutConstraints: cons, ...extra });
          const what = `${net} ${floorplan} ${JSON.stringify(extra)}`;
          assert.deepEqual(drcOf(l), [], what);
          assert.ok(runLvs(ota, l, { pdk }).clean, what);
          assert.ok(trackHeight(l, net) >= 1000, `${what}: track`);
          assert.deepEqual(checkLayoutConstraints(l, cons).filter((f) => f.constraint === "NETW").map((f) => f.message), [], what);
        }
  });

  test(`${pdk.id}: an assisted wide route from a minimum-width terminal tapers, DRC- and LVS-clean`, () => {
    // The plain layout with net e's routing taken out: its terminals are the columns' metal 2, narrower than the rule.
    let l = deleteNetRoutes(generateLayoutFromCell(circuit, { pdk }, opts), "e");
    const open = computeRatsnest(l).filter((r) => r.net === "e");
    assert.ok(open.length >= 1);
    const route = { net: "e", from: open[0].from, to: open[0].to, startLayer: "MET2" as const, endLayer: "MET2" as const, width: WIDE };
    const flat = assistRoute(l, route);
    assert.equal(flat.ok, false, "at full width the wire cannot leave the terminal");
    const r = assistRoute(l, { ...route, taper: true });
    assert.ok(r.ok, r.message);
    assert.ok(r.tapers && r.tapers.length >= 1, "it tapers");
    for (const t of r.tapers!) {
      assert.ok(Math.min(t.fromWidthNm, t.toWidthNm) < WIDE && Math.max(t.fromWidthNm, t.toWidthNm) === WIDE, JSON.stringify(t));
      // The taper is short: within twice the width (at least 2 µm) of its end.
      const end = t.end === "start" ? route.from : route.to;
      assert.ok(Math.abs(t.at.x - end.x) + Math.abs(t.at.y - end.y) <= Math.max(2 * WIDE, 2000), JSON.stringify(t));
    }
    assert.match(r.message, /Tapered/);
    assert.ok(r.segments.some((s) => s.width === WIDE), "the run between the tapers is wide");
    l = applyRouteSegments(l, r.segments);
    assert.deepEqual(computeRatsnest(l).filter((x) => x.net === "e"), []);
    assert.deepEqual(drcOf(l), []);
    assert.ok(runLvs(circuit, l, { pdk }).clean);
    // The rule's check takes the taper at the terminal as the pin's access, and nothing else narrower.
    assert.deepEqual(checkLayoutConstraints(l, rule).map((f) => f.message), []);
  });

  test(`${pdk.id}: route_open routes a net at its rule's width, tapering at the terminals`, () => {
    const l = { ...deleteNetRoutes(generateLayoutFromCell(circuit, { pdk }, opts), "e"), layoutConstraints: rule };
    const r = routeOpenNets(l, { nets: ["e"] });
    assert.deepEqual(r.failed, []);
    assert.ok(r.routed.length >= 1 && r.routed.every((x) => x.widthNm === WIDE), JSON.stringify(r.routed));
    assert.deepEqual(drcOf(r.layout), []);
    assert.ok(runLvs(circuit, r.layout, { pdk }).clean);
    assert.deepEqual(checkLayoutConstraints(r.layout, rule).map((f) => f.message), []);
    // Without the rule (or a width) it routes at the routing width, as before.
    const narrow = routeOpenNets({ ...l, layoutConstraints: [] }, { nets: ["e"] });
    assert.ok(narrow.routed.every((x) => x.widthNm === undefined));
    assert.ok(checkLayoutConstraints(narrow.layout, rule).length > 0);
  });
}

// ---------- a bipolar's emitter: the device's own risers and via landings carry the rule too ----------

// Each package's foundry bipolar (placed as the foundry's cell, its pins reached by vias and risers the unit draws).
const BIPOLAR: Record<string, string> = { sky130: "npn_05v5_W1p00L1p00", gf180mcu: "npn_05p00x05p00", "ihp-sg13g2": "npn13G2" };

for (const pdk of PDKS) {
  const bjt = BIPOLAR[pdk.id];
  if (!bjt || !pdk.devices.some((d) => d.id === bjt)) continue;
  test(`${pdk.id}: a bipolar's emitter and a resistor's head on a wide net land on cut arrays, with far less resistance`, (t) => {
    // An emitter-degenerated stage: two copies of the bipolar and the degeneration resistor on net e.
    const lna = circuitOf(pdk, [
      { op: "add_device", name: "Q1", device: bjt, params: { m: 2 }, connections: { c: "out", b: "in", e: "e", s: "0" } },
      { op: "add_device", name: "R1", device: passives(pdk).res.id, params: { w: 2, l: 4 }, connections: resistorConn(pdk, "e", "0") },
      { op: "add_device", name: "R2", device: passives(pdk).res.id, params: { w: 1, l: 8 }, connections: resistorConn(pdk, "out", "vdd") },
      { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
      { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
    ]);
    const plain = generateLayoutFromCell(lna, { pdk }, { name: "lna" });
    const wide = generateLayoutFromCell(lna, { pdk }, { name: "lna", layoutConstraints: rule });
    for (const [what, l] of [["plain", plain], ["wide", wide]] as const) {
      assert.deepEqual(drcOf(l), [], what);
      const lvs = runLvs(lna, l, { pdk });
      assert.ok(lvs.clean, `${what}: ${lvs.summary}`);
    }
    assert.deepEqual(checkLayoutConstraints(wide, rule).map((f) => f.message), []);
    // Every via landing the devices draw on net e (a single cut without the rule) is an array with it:
    // the cut on the foundry pin, the riser-to-riser cut, the resistor head's.
    const devCuts = (l: LayoutCell) => l.shapes.filter((s) => s.net === "e" && !!s.device && s.layer.startsWith("VIA"));
    const landings = devCuts(plain);
    assert.ok(landings.length >= 3, `${landings.length} landings`);
    const counts = landings.map((c) => {
      const cx = (c.x1 + c.x2) / 2, cy = (c.y1 + c.y2) / 2;
      return devCuts(wide).filter((k) => k.layer === c.layer && k.device === c.device && Math.abs((k.x1 + k.x2) / 2 - cx) <= WIDE / 2 && Math.abs((k.y1 + k.y2) / 2 - cy) <= WIDE / 2).length;
    });
    assert.ok(counts.every((n) => n >= 2), `cuts per landing: ${counts.join(", ")}`);
    // The device's riser above a foundry cell's keep-out (on metal 3 and up) is wider than the cell drew it.
    const risers = (l: LayoutCell) => l.shapes.filter((s) => s.net === "e" && s.device === "Q1" && s.role === "riser" && s.layer !== "MET2").map((s) => Math.min(s.x2 - s.x1, s.y2 - s.y1));
    if (risers(plain).length) assert.ok(Math.min(...risers(wide)) > Math.max(...risers(plain)), `risers ${risers(plain).join(", ")} -> ${risers(wide).join(", ")} nm`);
    // The extracted net (the devices' own metal and cuts included) several times less resistive.
    const r0 = computeFastNetParasitics(plain, techOf(pdk), { stateless: true }).nets.e.r;
    const r1 = computeFastNetParasitics(wide, techOf(pdk), { stateless: true }).nets.e.r;
    t.diagnostic(`R(e) ${r0.toFixed(2)} Ω -> ${r1.toFixed(2)} Ω; cuts per landing ${counts.join(", ")}`);
    assert.ok(r1 < r0 / 4, `extracted ${r0.toFixed(2)} Ω -> ${r1.toFixed(2)} Ω`);
    // The other nets' device-level metal and cuts are untouched (their tracks sit higher over the
    // wide one's rows, so a device riser that runs straight into its track ends higher: its top aside).
    const others = (l: LayoutCell) => l.shapes.filter((s) => s.net !== "e" && !!s.device).map(({ id: _id, ...s }) => JSON.stringify(s.role === "riser" && s.layer === "MET3" ? { ...s, y2: 0 } : s)).sort();
    assert.deepEqual(others(wide), others(plain));
    // The resistor's heads hold a row of contacts each (the foundry's convention), under one metal-1 strap,
    // and the extracted resistor keeps its drawn size.
    for (const l of [plain, wide]) {
      const heads = l.shapes.filter((s) => s.device === "R1" && s.layer === "POLY" && s.role === "head");
      assert.equal(heads.length, 2);
      for (const h of heads) {
        const inside = (s: LayoutCell["shapes"][number]) => s.x1 >= h.x1 && s.x2 <= h.x2 && s.y1 >= h.y1 && s.y2 <= h.y2;
        const conts = l.shapes.filter((s) => s.layer === "CONT" && s.device === "R1" && inside(s));
        assert.ok(conts.length >= 2, `${conts.length} contacts on a ${(Math.min(h.x2 - h.x1, h.y2 - h.y1) / 1000).toFixed(2)} µm head`);
        const cb = { x1: Math.min(...conts.map((k) => k.x1)), y1: Math.min(...conts.map((k) => k.y1)), x2: Math.max(...conts.map((k) => k.x2)), y2: Math.max(...conts.map((k) => k.y2)) };
        assert.ok(l.shapes.some((s) => s.layer === "MET1" && s.device === "R1" && s.x1 <= cb.x1 && s.x2 >= cb.x2 && s.y1 <= cb.y1 && s.y2 >= cb.y2), "one metal-1 strap over the row");
      }
      const r = extractLayout(flattenLayout(l)).devices.find((d) => d.id === "R1");
      assert.deepEqual([r?.w, r?.l], [2, 4]);
    }
    // The bipolar's metal-3 risers (where the cell keeps metals 1 and 2) run straight into the
    // metal-3 track: no drop to metal 2 and climb back for the channel.
    const m3 = (l: LayoutCell, net: string) => l.shapes.filter((s) => s.net === net && s.device === "Q1" && s.role === "riser" && s.layer === "MET3");
    const onTrack = (l: LayoutCell, s: LayoutCell["shapes"][number]) => l.shapes.some((k) => k.layer === "MET3" && k.net === s.net && k.role === "route" && !k.device && k.x1 < s.x2 && k.x2 > s.x1 && k.y1 < s.y2 && k.y2 >= s.y2);
    if (m3(wide, "e").length) {
      assert.ok(m3(wide, "e").every((s) => onTrack(wide, s)), "every emitter riser on its track");
      assert.ok(m3(plain, "e").some((s) => onTrack(plain, s)), "an emitter riser on its track without the rule too");
      // Where it is joined, the channel draws no metal-2 riser and via 2 for that column.
      for (const s of m3(wide, "e")) assert.ok(!wide.shapes.some((k) => k.net === "e" && !k.device && (k.layer === "MET2" || k.layer === "VIA2") && k.x1 < s.x2 && k.x2 > s.x1 && k.y1 >= s.y1), "no channel metal-2 riser over the joined column");
    }
  });
}

// ---------- the dogfood case: an HBT LNA's emitter on IHP SG13G2, through MCP ----------

let nextId = 1;
async function call(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })) as { result?: any; error?: unknown };
  assert.ok(r.result, JSON.stringify(r.error));
  return r.result as { structuredContent?: any; isError?: boolean; content: { text?: string }[] };
}

test("ihp-sg13g2: an HBT's emitter degeneration generated and re-routed wide through MCP, the tapers reported", async () => {
  const pdk = loadPdk("ihp-sg13g2");
  const ops: PatchOp[] = [
    { op: "add_device", name: "Q1", device: "npn13G2", params: { nx: 1, m: 2 }, connections: { c: "out", b: "in", e: "e", s: "0" } },
    { op: "add_device", name: "R1", device: passives(pdk).res.id, params: { w: 2, l: 4 }, connections: resistorConn(pdk, "e", "0") },
    { op: "add_device", name: "R2", device: passives(pdk).res.id, params: { w: 1, l: 8 }, connections: resistorConn(pdk, "out", "vdd") },
    { op: "add_part", kind: "pin", name: "in", props: { dir: "in" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
  ];
  const r = patchProject(empty(pdk), "lna", ops, pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const server = await createMcpServer({ project: r.project, log: () => {} });
  const set = (await call(server, "set_layout_constraints", { cell: "lna", action: "add", constraints: [{ kind: "net", net: "e", minWidthUm: 2 }] })).structuredContent;
  assert.equal(set.valid, true, JSON.stringify(set));
  const gen = (await call(server, "generate_and_verify_layout", { cell: "lna", save: true })).structuredContent;
  assert.equal(gen.drc.clean, true, JSON.stringify(gen.drc.first));
  assert.equal(gen.lvs.clean, true, gen.lvs.summary);
  assert.equal(gen.constraints.passing, gen.constraints.total, JSON.stringify(gen.constraints.findings));
  const live = () => server.runtime.get("live:lna")!.layout!;
  const generated = live();
  assert.ok(trackHeight(generated, "e") >= WIDE);
  // Route the emitter again by hand: assist_route takes the width from the rule and tapers at the HBT's terminals.
  const patch = (await call(server, "patch_layout", { cell: "lna", ops: [{ op: "delete_net_routes", net: "e" }, { op: "assist_route", net: "e", layers: ["MET2", "MET3", "MET4"] }] })).structuredContent;
  assert.equal(patch.committed, true, JSON.stringify(patch));
  const routed = patch.ops[1];
  assert.equal(routed.widthUm, 2);
  assert.ok(routed.tapers.length >= 1, JSON.stringify(routed));
  for (const t of routed.tapers) assert.ok(Array.isArray(t.atUm) && t.atUm.length === 2 && Math.min(t.fromWidthUm, t.toWidthUm) < 2 && Math.max(t.fromWidthUm, t.toWidthUm) === 2, JSON.stringify(t));
  assert.match(routed.message, /Tapered at/);
  assert.equal(patch.after.drc, 0, JSON.stringify(patch.drc));
  assert.equal(patch.after.lvsClean, true);
  assert.deepEqual(checkLayoutConstraints(live(), [{ id: "N", kind: "net", net: "e", minWidthNm: WIDE }]).map((f) => f.message), []);
});
