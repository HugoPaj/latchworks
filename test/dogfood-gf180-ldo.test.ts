// Dogfood round: a GF180MCU LDO from the template, its ideal op-amp replaced by a five-transistor
// OTA, the divider realised in poly, a Miller capacitor, load steps, a PVT matrix and the layout
// through KLayout's decks. What it turned up in the tool: a patch renaming several automatic nets
// renamed the wrong ones once the first rename renumbered the rest; after layout, a divider
// resistor extracted the other way round had its far pin moved onto the loop break's port, which
// shorted the divider; a loop gain that is positive feedback at DC (the pass device's current
// sharing a supply wire with the mirror) read a bare 0° of phase margin; and a width rule given to
// fix that, which the risers between devices could not meet, was said only by the check afterwards.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchSchematic } from "../core/agent-ops.ts";
import { templateProject } from "../core/model/templates.ts";
import { toCircuit, type Circuit, type DeviceInstance } from "../core/model/circuit.ts";
import { connectivity as buildConnectivity } from "../core/model/connectivity.ts";
import { generateLayoutFromCell } from "../core/layout.ts";
import { checkLayoutConstraints, narrowWires } from "../core/layout-constraints.ts";
import { backAnnotatePorts, extractParasiticSubckt } from "../core/pex.ts";
import { bode, stbMeasures } from "../core/measure.ts";
import { measureAll } from "../app/src/model/specs.ts";
import type { ResultSet } from "../app/src/model/results.ts";
import { loadPdk } from "../core/pdk-node.ts";

const pdk = loadPdk("gf180mcu");

test("a patch renames automatic nets by the names they had before it, however the renames renumber the rest", () => {
  const project = templateProject("ldo", pdk);
  const cell = project.cells[0];
  const env = { pdk, project };
  const netOf = (c: typeof cell, part: string, pin: string) => buildConnectivity(c, env as never).byPin.get(`${c.parts.find((p) => p.name === part)!.id}.${pin}`)?.name;
  // The template's op-amp: n1 its output, n2 its + input (the divider's tap), n3 its − input (the reference).
  const before = { out: netOf(cell, "U1", "out"), inp: netOf(cell, "U1", "inp"), inn: netOf(cell, "U1", "inn") };
  assert.ok([before.out, before.inp, before.inn].every((n) => /^n\d+$/.test(n ?? "")), JSON.stringify(before));
  const r = patchSchematic(cell, [
    { op: "rename_net", from: before.inp!, to: "fb" },
    { op: "rename_net", from: before.inn!, to: "ref" },
    { op: "rename_net", from: before.out!, to: "gate" },
  ] as never, env as never);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(netOf(r.cell, "U1", "inp"), "fb");
  assert.equal(netOf(r.cell, "U1", "inn"), "ref");
  assert.equal(netOf(r.cell, "U1", "out"), "gate");
  // A net the patch removed earlier is said to be gone, named by the pins it had.
  const gone = patchSchematic(cell, [{ op: "remove_part", name: "VREF" }, { op: "remove_part", name: "U1" }, { op: "rename_net", from: before.inn!, to: "ref" }] as never, env as never);
  assert.ok(!gone.ok);
  assert.match(JSON.stringify(gone), /before this patch\) is no longer in the schematic/);
});

test("a loop break moves the pin that is on the probe's net, also when the layout draws the resistor the other way round", () => {
  const project = templateProject("ldo", pdk);
  const cell = project.cells[0];
  const base = toCircuit(cell, { pdk, project }).circuit;
  const probe = base.instances.find((i) => "probe" in i)!;
  const [outNet, side] = [probe.conn.p, probe.conn.n];
  const tap = (base.instances.find((i) => i.id === "R1") as { conn: Record<string, string> }).conn.n;
  const r = (id: string, p: string, n: string) => ({ id, device: "ppolyf_u_3k", conn: { p, n, b: "0" }, params: { w: 1, l: 30, m: 1 } }) as unknown as DeviceInstance;
  // The divider in poly, R1's plus on the probe's side, drawn mirrored (as the placer may draw it
  // for shorter tracks): the extraction finds R1 the other way round, its plus on the tap.
  const circuit = { ...base, instances: base.instances.map((i) => (i.id === "R1" ? r("R1", side, tap) : i.id === "R2" ? r("R2", tap, "0") : i)) } as Circuit;
  const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: [{ id: "D1", kind: "device", device: "R1", orientation: "MY" }] as never });
  assert.equal(layout.devices.find((d) => d.id === "R1")?.orientation, "MY");
  const ports = backAnnotatePorts(circuit);
  assert.ok(ports.includes(side), ports.join(", "));
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports });
  assert.equal(pex.loopBreaks?.[0].probe, probe.id);
  const r1 = pex.subckt.instances.find((i) => i.id.toUpperCase() === "R1") as { conn: Record<string, string> };
  const nets = Object.values(r1.conn).map((n) => n.toLowerCase());
  // One pin on the break's port, the other still on the divider's tap (not both on the port).
  assert.ok(nets.includes(side.toLowerCase()), JSON.stringify(r1.conn));
  assert.ok(nets.some((n) => n.startsWith(tap.toLowerCase())), JSON.stringify(r1.conn));
  assert.ok(!nets.some((n) => n.startsWith(outNet.toLowerCase())), `the wire side keeps no R1 pin: ${JSON.stringify(r1.conn)}`);
  // The result and the netlist's comment name the pin that moved.
  const moved = Object.entries(r1.conn).find(([, n]) => n.toLowerCase() === side.toLowerCase())![0];
  assert.equal(moved, "n", "R1 is extracted mirrored: its plus on the tap");
  assert.deepEqual(pex.loopBreaks![0].terminals, [{ device: "R1", pin: moved }]);
  assert.match(pex.spice, new RegExp(`kept as a break: R1\\.${moved} on port ${side}`));
});

test("a mirrored transistor on a loop break moves its pin on the probe's net, though its gate is on that net too", () => {
  const project = templateProject("ldo", pdk);
  const base = toCircuit(project.cells[0], { pdk, project }).circuit;
  const probe = base.instances.find((i) => "probe" in i)!;
  const [outNet, side] = [probe.conn.p, probe.conn.n];
  // The probe's side reaches an NMOS whose gate is on the wiring's side; drawn mirrored, its
  // drain and source are extracted the other way round.
  const m9 = { id: "M9", device: "nfet_03v3", conn: { d: side, g: outNet, s: "0", b: "0" }, params: { w: 2, l: 1, nf: 1, m: 1 } } as unknown as DeviceInstance;
  const circuit = { ...base, instances: [...base.instances.filter((i) => i.id !== "R1"), m9] } as Circuit;
  const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: [{ id: "D1", kind: "device", device: "M9", orientation: "MY" }] as never });
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: backAnnotatePorts(circuit) });
  const conn = (pex.subckt.instances.find((i) => i.id === "M9") as { conn: Record<string, string> }).conn;
  assert.equal(conn.s, side, JSON.stringify(conn));
  assert.match(conn.d, /^0/, `the drain stays on ground: ${JSON.stringify(conn)}`);
  assert.match(conn.g, new RegExp(`^${outNet}`), `the gate stays on the wiring: ${JSON.stringify(conn)}`);
  assert.deepEqual(pex.loopBreaks![0].terminals, [{ device: "M9", pin: "s" }]);
});

test("in one patch, a name an earlier op gave wins over the automatic name it had, and a renamed net is not reached by its old one", () => {
  const project = templateProject("ldo", pdk);
  const cell = project.cells[0];
  const env = { pdk, project };
  const netOf = (c: typeof cell, part: string, pin: string) => buildConnectivity(c, env as never).byPin.get(`${c.parts.find((p) => p.name === part)!.id}.${pin}`)?.name;
  const out = netOf(cell, "U1", "out")!, inp = netOf(cell, "U1", "inp")!;
  // n1 → gate, then n2 named "n1" explicitly, then "n1" is that explicit net.
  const r = patchSchematic(cell, [
    { op: "rename_net", from: out, to: "gate" },
    { op: "rename_net", from: inp, to: out },
    { op: "rename_net", from: out, to: "fb" },
  ] as never, env as never);
  assert.ok(r.ok, JSON.stringify(r.errors));
  assert.equal(netOf(r.cell, "U1", "out"), "gate");
  assert.equal(netOf(r.cell, "U1", "inp"), "fb");
  // Renamed in the patch, the old automatic name is refused with the new one.
  const again = patchSchematic(cell, [{ op: "rename_net", from: inp, to: "fb" }, { op: "rename_net", from: inp, to: "tap" }] as never, env as never);
  assert.ok(!again.ok);
  assert.match(JSON.stringify(again.errors), /is named fb now/);
  // Wiring to an automatic name whose number an earlier rename shifted is still refused.
  const autos = [...new Set(cell.parts.flatMap((p) => ["p", "n", "out", "inp", "inn", "d", "g", "s"].map((pin) => buildConnectivity(cell, env as never).byPin.get(`${p.id}.${pin}`)?.name)))].filter((n): n is string => /^n\d+$/.test(n ?? "")).sort((a, b) => +a.slice(1) - +b.slice(1));
  const last = autos[autos.length - 1];
  const wired = patchSchematic(cell, [{ op: "rename_net", from: autos[0], to: "first" }, { op: "add_part", kind: "cap", name: "CT", props: { value: "1p" }, connections: { p: last, n: "0" } }] as never, env as never);
  assert.ok(!wired.ok, `${last} after renaming ${autos[0]}`);
  assert.match(JSON.stringify(wired.errors), new RegExp(`${last} is the automatic name of the net`));
});

test("a width rule the generator could not meet everywhere is noted, as the constraint check flags it", () => {
  const project = templateProject("ldo", pdk);
  const base = toCircuit(project.cells[0], { pdk, project }).circuit;
  // The round's LDO: a five-transistor OTA driving the pass device, whose mirror's vdd risers stand
  // between other devices' columns.
  const dev = (id: string, device: string, conn: Record<string, string>, params: Record<string, number>) => ({ id, device, conn, params }) as unknown as DeviceInstance;
  const ota = [
    dev("M1", "nfet_03v3", { d: "mir", g: "fb", s: "tail", b: "0" }, { w: 10, l: 1, nf: 1, m: 1 }),
    dev("M2", "nfet_03v3", { d: "gate", g: "ref", s: "tail", b: "0" }, { w: 10, l: 1, nf: 1, m: 1 }),
    dev("M3", "pfet_03v3", { d: "mir", g: "mir", s: "vdd", b: "vdd" }, { w: 5, l: 1, nf: 1, m: 1 }),
    dev("M4", "pfet_03v3", { d: "gate", g: "mir", s: "vdd", b: "vdd" }, { w: 5, l: 1, nf: 1, m: 1 }),
    dev("M5", "nfet_03v3", { d: "tail", g: "nb", s: "0", b: "0" }, { w: 10, l: 2, nf: 1, m: 1 }),
    dev("M6", "nfet_03v3", { d: "nb", g: "nb", s: "0", b: "0" }, { w: 10, l: 2, nf: 1, m: 1 }),
    dev("MP", "pfet_03v3", { d: "vout", g: "gate", s: "vdd", b: "vdd" }, { w: 10, l: 0.28, nf: 1, m: 40 }),
    dev("R1", "ppolyf_u_3k", { p: "r1_p", n: "fb", b: "0" }, { w: 1, l: 31.73, m: 1 }),
    dev("R2", "ppolyf_u_3k", { p: "fb", n: "0", b: "0" }, { w: 1, l: 31.73, m: 1 }),
    dev("CC", "cap_mim_2f0_m4m5_noshield", { p: "gate", n: "vout" }, { w: 31.44, l: 31.48, m: 1 }),
  ];
  const keep = (i: Circuit["instances"][number]) => !("opamp" in i) && !["MP", "R1", "R2"].includes(i.id);
  const circuit = { ...base, instances: [...base.instances.filter(keep).map((i) => ("probe" in i ? { ...i, conn: { p: "vout", n: "r1_p" } } : i)), ...ota] } as Circuit;
  const rule = { id: "NET1", kind: "net", net: "vdd", role: "supply", minWidthNm: 4000 } as const;
  const out = { id: "NET2", kind: "net", net: "vout", minWidthNm: 4000 } as const;
  const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: [rule, out] as never });
  const thin = narrowWires(layout, "vdd", rule.minWidthNm);
  assert.ok(thin.length > 0, "the mirror's risers cannot widen to 4 µm");
  assert.ok(layout.notes.some((n) => n.startsWith(`vdd: ${thin.length} wire`) && /under its 4\.000 µm width/.test(n)), layout.notes.join("\n"));
  assert.ok(checkLayoutConstraints(layout, [rule] as never).some((f) => f.constraint === "NET1" && f.severity === "error"));
  // A rule met everywhere gets no note.
  const easy = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: [{ ...rule, minWidthNm: 500 }] as never });
  assert.ok(!easy.notes.some((n) => /under its .* width/.test(n)), easy.notes.join("\n"));
});

test("a loop gain that is positive feedback at DC says why its margins read 0", () => {
  // T = −1000 / (1 + s/ω): the loop's other loop wins at DC.
  const n = 81, x = new Float64Array(n), re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const f = 10 ** (i / 10), u = f / 1e3, d = 1 + u * u;
    x[i] = f;
    re[i] = -1000 / d;
    im[i] = (1000 * u) / d;
  }
  const { db, phase } = bode(re, im);
  assert.equal(stbMeasures(x, db, phase)!.positiveAtDc, true);
  const set: ResultSet = { kind: "stb", x: { name: "frequency", unit: "Hz", log: true }, familyName: null, variables: ["loop_gain"], families: [{ label: "", value: null, x, columns: new Map([["loop_gain", { re, im }]]) }] } as never;
  const got = measureAll([{ id: "pm", name: "PM", analysis: "stb", kind: "pm", signal: "loop_gain" } as never], { sets: [set], op: null, sources: {} });
  assert.match(got.pm.note ?? "", /positive feedback at DC.*width rule/);
  // A loop that is negative feedback at DC has no such note.
  const neg = measureAll([{ id: "pm", name: "PM", analysis: "stb", kind: "pm", signal: "loop_gain" } as never], { sets: [{ ...set, families: [{ label: "", value: null, x, columns: new Map([["loop_gain", { re: re.map((v) => -v), im: im.map((v) => -v) }]]) }] } as never], op: null, sources: {} });
  assert.ok(Number.isFinite(neg.pm.value) && neg.pm.value! > 0, JSON.stringify(neg.pm));
  assert.equal(neg.pm.note, undefined);
});
