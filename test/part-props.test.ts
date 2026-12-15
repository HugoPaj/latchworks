// Every prop of every part kind, generated from the table add_part and set_params read
// (PART_PROPS in core/agent-ops.ts): each one is taken by both ops and changes the part, a prop
// the kind lacks is refused by both (never dropped), and every field the netlist builder and the
// checks read on a part of that kind can be set by some prop. A field the netlister reads that no
// prop sets (a port's reactance, an op-amp's clamps) was a silent gap the dogfood rounds kept
// finding one at a time; this closes the class.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PART_PROPS, patchProject, tunablePartKeys, type PatchOp } from "../core/agent-ops.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { runChecks } from "../core/model/checks.ts";
import { canBeOffChip, type Part, type PartKind, type Project } from "../core/model/types.ts";
import { loadPdk } from "../core/pdk-node.ts";

const pdk = loadPdk("sky130");
const otherSupply = Object.keys(pdk.supplies).find((k) => k !== pdk.defaultSupply)!;
const S2P = (a: number) => `# Hz S RI R 50\n1e9 ${a} 0 0.9 0 0.9 0 ${a} 0\n2e9 ${a} 0 0.8 0 0.8 0 ${a} 0\n`;
const VLOG = (op: string) => `module inv(input a, output y);\n  assign y = ${op}a;\nendmodule\n`;

// [value given to add_part, value given to set_params]: each differs from the kind's default.
const WAVES: Record<string, [unknown, unknown]> = {
  dc: [0.5, 0.6],
  ac: [1, { mag: 2, phase: 90 }],
  pulse: [{ v1: 0, v2: 1, period: "10n" }, { v1: 0.1, v2: 0.5 }],
  sine: [{ amplitude: 0.1, freq: "1M" }, { amplitude: 0.2, freq: "2M" }],
  pwl: [[[0, 0], [1e-9, 1]], [[0, 0], [2e-9, 1]]],
  wave: [{ type: "dc", v: 0.3 }, { type: "dc", v: 0.4 }],
};
const SAMPLES: Partial<Record<PartKind, Record<string, [unknown, unknown]>>> = {
  res: { value: ["1k", "2k"], r: ["1k", "2k"], resistance: ["1k", "2k"] },
  cap: { value: ["1p", "2p"], c: ["1p", "2p"], capacitance: ["1p", "2p"] },
  ind: { value: ["1n", "2n"], l: ["1n", "2n"], inductance: ["1n", "2n"] },
  vsource: WAVES,
  isource: WAVES,
  port: {
    ...WAVES,
    portNum: [3, 4],
    port: [3, 4],
    z0: [75, 100],
    x0: [10, 20],
    gamma: [{ mag: 0.3, angleDeg: 0 }, { mag: 0.5, angleDeg: 45 }],
    powerDbm: [-10, -20],
    freq: ["1G", "2G"],
    phase: [30, 60],
    power2Dbm: [-12, -22],
    freq2: ["1.1G", "2.1G"],
  },
  vcvs: { gain: [2, 3] },
  vccs: { gain: [2, 3] },
  ccvs: { gain: [2, 3] },
  cccs: { gain: [2, 3] },
  bsource: { expr: ["V(a)", "V(a)*2"], behavKind: ["current", "voltage"], type: ["current", "voltage"] },
  vswitch: { vt: [0.5, 0.6], vh: [0.1, 0.2], ron: [10, 20], roff: ["1G", "2G"] },
  opamp: { gain: [1e3, 1e4], gbw: ["1M", "2M"], vhigh: [1, 1.1], vlow: [0.1, 0.2] },
  tline: { z0: [75, 100], td: ["2n", "3n"] },
  balun: { ratio: [2, 3] },
  sparam: { touchstone: [S2P(0.2), S2P(0.3)], touchstoneName: ["g.s2p", "h.s2p"], ports: [3, 4], sparamFitOrder: [4, 5], enforcePassivity: [false, false] },
  mutual: { l1: ["L3", "L3"], l2: ["L3", "L3"], k: [0.5, 0.6] },
  verilog: { verilog: [VLOG("!"), VLOG("~~~")], vdd: [1.0, 1.1] },
  vdd: { supply: [otherSupply, otherSupply], value: [otherSupply, otherSupply], localSupply: [true, true] },
  pin: { dir: ["out", "inout"], name: ["n2", "n3"] },
  label: { name: ["n2", "n3"] },
  block: { cell: ["child", "child"], view: ["v1", "v1"], params: [{ wn: "2" }, { wn: "3" }] },
  gnd: {},
  iprobe: {},
  noconn: {},
};
// What a part of the kind needs to exist at all, and the props only add_part takes (a placed part
// keeps its cell and its name; a block's variables are set_params' own keys).
const BASE: Partial<Record<PartKind, Record<string, unknown>>> = {
  mutual: { l1: "L1", l2: "L2" },
  sparam: { touchstone: S2P(0.1), touchstoneName: "f.s2p" },
  verilog: { verilog: VLOG("~") },
  pin: { name: "n1" },
  label: { name: "n1" },
  block: { cell: "child" },
};
const ADD_ONLY: Record<string, string[]> = { pin: ["name"], label: ["name"], block: ["cell", "params"] };
// Fields every part has, or that the builder reads on any part to tell kinds apart (not props).
// valueExpr and dcExpr are read on every part (the builder scans each expression for variables);
// the test below sets them where a kind has them.
const STRUCTURAL = new Set(["id", "kind", "x", "y", "rot", "flip", "name", "device", "params", "paramExprs", "cell", "subcktId", "valueExpr", "dcExpr"]);

const empty = (): Project => ({ format: "latchworks.project/0", name: "props", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

/** A project with the child cell a block places (a pin, a variable and a SPICE view) and the inductors a coupling names. */
function startProject(): Project {
  const child = patchProject(empty(), "child", [
    { op: "add_part", kind: "pin", name: "a", connections: { p: "a" } },
    { op: "add_part", kind: "res", name: "R1", props: { value: "wn" }, connections: { p: "a", n: "0" } },
    { op: "set_vars", vars: { wn: "1" } },
    { op: "set_view", id: "v1", name: "v1", kind: "spice", code: ".subckt child a\nR1 a 0 1k\n.ends child" },
  ], pdk);
  assert.equal(child.ok, true, child.errors.join("; "));
  const top = patchProject(child.project, "top", [
    { op: "add_part", kind: "ind", name: "L1", props: { value: "1n" }, connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "ind", name: "L2", props: { value: "1n" }, connections: { p: "b", n: "0" } },
    { op: "add_part", kind: "ind", name: "L3", props: { value: "1n" }, connections: { p: "c", n: "0" } },
  ], pdk);
  assert.equal(top.ok, true, top.errors.join("; "));
  return top.project;
}
const START = startProject();
const NAME = "P9";

function add(kind: PartKind, props: Record<string, unknown>) {
  const named = kind === "pin" || kind === "label" ? {} : { name: NAME };
  return patchProject(START, "top", [{ op: "add_part", kind, ...named, props } as PatchOp], pdk, { allowErrors: true });
}
const placed = (project: Project): Part => {
  const top = project.cells.find((c) => c.name === "top")!;
  return top.parts.find((p) => !START.cells.find((c) => c.name === "top")!.parts.some((q) => q.id === p.id))!;
};
const fieldsOf = (p: Part) => {
  const { id: _i, x: _x, y: _y, ...rest } = p;
  return rest as Record<string, unknown>;
};
const changed = (a: Part, b: Part) => {
  const fa = fieldsOf(a);
  const fb = fieldsOf(b);
  return [...new Set([...Object.keys(fa), ...Object.keys(fb)])].filter((k) => JSON.stringify(fa[k]) !== JSON.stringify(fb[k]));
};

const kinds = Object.keys(PART_PROPS) as PartKind[];

test("the table and the samples name the same props for every kind", () => {
  for (const kind of kinds) assert.deepEqual(Object.keys(SAMPLES[kind] ?? {}).sort(), [...(PART_PROPS[kind] ?? [])].sort(), kind);
});

for (const kind of kinds) {
  test(`${kind}: every prop is taken by add_part and set_params and changes the part; others are refused`, () => {
    const base = BASE[kind] ?? {};
    const made = add(kind, base);
    assert.equal(made.ok, true, `${kind} base: ${made.errors.join("; ")}`);
    const basePart = placed(made.project);
    const ref = basePart.name;
    const props = [...Object.entries(SAMPLES[kind] ?? {}), ...(canBeOffChip(kind) ? [["offChip", [true, true]] as [string, [unknown, unknown]]] : [])];
    for (const [key, [a, b]] of props) {
      const viaAdd = add(kind, { ...base, [key]: a });
      assert.equal(viaAdd.ok, true, `add_part ${kind} ${key}: ${viaAdd.errors.join("; ")}`);
      if (!(key in base) || JSON.stringify(base[key]) !== JSON.stringify(a)) assert.ok(changed(basePart, placed(viaAdd.project)).length, `add_part ${kind} props.${key} changed nothing`);
      if (ADD_ONLY[kind]?.includes(key)) {
        const refused = patchProject(made.project, "top", [{ op: "set_params", name: ref, params: { [key]: b } } as PatchOp], pdk);
        assert.equal(refused.ok, false, `set_params ${kind} ${key} should be refused`);
        continue;
      }
      const viaSet = patchProject(made.project, "top", [{ op: "set_params", name: ref, params: { [key]: b } } as PatchOp], pdk, { allowErrors: true });
      assert.equal(viaSet.ok, true, `set_params ${kind} ${key}: ${viaSet.errors.join("; ")}`);
      const after = viaSet.project.cells.find((c) => c.name === "top")!.parts.find((p) => p.id === basePart.id)!;
      assert.ok(changed(basePart, after).length, `set_params ${kind} params.${key} changed nothing`);
    }
    // A prop no kind has, and one of another kind, are refused by both ops, naming what the kind takes.
    const foreign = kind === "opamp" || kind.startsWith("vc") || kind.startsWith("cc") ? "ratio" : "gain";
    // offChip where it means nothing (a supply symbol, a pin, a coupling) is refused the same way.
    for (const bad of ["zzbogus", foreign, ...(canBeOffChip(kind) ? [] : ["offChip"])]) {
      const r1 = add(kind, { ...base, [bad]: bad === "offChip" ? true : 1 });
      assert.equal(r1.ok, false, `add_part ${kind} took ${bad}`);
      assert.match(r1.errors.join(" "), new RegExp(`does not take props\\.${bad}`));
      if (kind === "block") continue; // a block's params are its cell's variables, refused by checkBlockParams
      const r2 = patchProject(made.project, "top", [{ op: "set_params", name: ref, params: { [bad]: bad === "offChip" ? true : 1 } } as PatchOp], pdk);
      assert.equal(r2.ok, false, `set_params ${kind} took ${bad}`);
      assert.match(r2.errors.join(" "), new RegExp(`does not take params\\.${bad}`));
    }
  });
}

test("a block's params are its cell's variables: another name is refused by add_part and set_params", () => {
  const r1 = add("block", { cell: "child", params: { wp: "2" } });
  assert.equal(r1.ok, false);
  assert.match(r1.errors.join(" "), /wp, which child has no variable of.*\(wn\)/);
  const made = add("block", { cell: "child" });
  const r2 = patchProject(made.project, "top", [{ op: "set_params", name: NAME, params: { WN: "3" } } as PatchOp], pdk);
  assert.match(r2.errors.join(" "), /WN \(did you mean wn\?\)/);
});

test("a value or a DC level may be an expression of design variables, by add_part and set_params", () => {
  for (const [kind, key, field] of [["res", "value", "valueExpr"], ["cap", "c", "valueExpr"], ["vsource", "dc", "dcExpr"], ["isource", "dc", "dcExpr"]] as const) {
    const made = add(kind, { [key]: "2*wx" });
    assert.equal(made.ok, true, made.errors.join("; "));
    assert.equal((placed(made.project) as unknown as Record<string, unknown>)[field], "2*wx");
    const set = patchProject(made.project, "top", [{ op: "set_params", name: NAME, params: { [key]: "3*wx" } } as PatchOp], pdk, { allowErrors: true });
    assert.equal((set.project.cells.find((c) => c.name === "top")!.parts.find((p) => p.name === NAME) as unknown as Record<string, unknown>)[field], "3*wx");
  }
});

test("a bad value is refused, not dropped", () => {
  for (const [kind, props, re] of [
    ["opamp", { gain: "lots" }, /props\.gain is a number/],
    ["pin", { name: "n1", dir: "sideways" }, /"sideways" is not a pin direction/],
    ["vdd", { supply: "nope" }, /"nope" is not a supply/],
    ["port", { gamma: { mag: 1.2 } }, /props\.gamma is the port's reflection coefficient/],
    ["mutual", { l1: "L1", l2: "L2", k: 2 }, /coupling coefficient from -1 to 1/],
    ["res", { value: true }, /value is a number/],
    ["vsource", { pulse: "fast" }, /props\.pulse is an object of its fields/],
    ["vsource", { pulse: { v1: 0, v2: 1, rise: "quick" } }, /pulse\.rise is a number/],
    ["vsource", { sine: { amplitude: 0.1, freq: "fast" } }, /sine\.freq is a number/],
    ["vsource", { pwl: [[0, 0], [1e-9]] }, /props\.pwl is a list of \[time, value\] points/],
    ["vsource", { pwl: [[2e-9, 0], [1e-9, 1]] }, /times go forward/],
    ["vsource", { ac: { mag: 1, phse: 90 } }, /props\.ac is \{mag, phase\}/],
    ["vsource", { ac: { mag: "big" } }, /ac\.mag is a number/],
    ["vsource", { wave: 3 }, /props\.wave is a waveform object/],
    ["port", { x0: 10, gamma: { mag: 0.3 } }, /z0 \+ j·x0 or gamma/],
    ["port", { gamma: { mag: 0.3, angle: 10 } }, /props\.gamma is the port's reflection coefficient/],
    ["vsource", { wave: {} }, /props\.wave's type is dc, pulse, sine or pwl/],
    ["vsource", { wave: { type: "bogus" } }, /props\.wave's type is dc, pulse, sine or pwl/],
    ["vsource", { wave: { type: "dc", level: 1 } }, /does not take level/],
    ["vsource", { wave: { type: "pulse", v1: 0, v2: 1, rise: "quick" } }, /pulse\.rise is a number/],
    ["vsource", { wave: { type: "dc", v: { supply: "nope" } } }, /"nope"\} is not a supply/],
  ] as [PartKind, Record<string, unknown>, RegExp][]) {
    const r = add(kind, props);
    assert.equal(r.ok, false, `${kind} ${JSON.stringify(props)}`);
    assert.match(r.errors.join(" "), re);
  }
});

test("a port's load is z0 + j·x0 or gamma: setting one drops the other", () => {
  const made = add("port", { gamma: { mag: 0.3, angleDeg: 10 } });
  const r = patchProject(made.project, "top", [{ op: "set_params", name: NAME, params: { x0: 25 } } as PatchOp], pdk, { allowErrors: true });
  const p = r.project.cells.find((c) => c.name === "top")!.parts.find((q) => q.name === NAME)!;
  assert.equal(p.x0, 25);
  assert.equal(p.gamma, undefined);
});

test("set_params on a sparam with new data alone keeps the port count its file name gives", () => {
  const made = add("sparam", { touchstone: S2P(0.1), touchstoneName: "f.s2p" });
  const r = patchProject(made.project, "top", [{ op: "set_params", name: NAME, params: { touchstone: S2P(0.4) } } as PatchOp], pdk, { allowErrors: true });
  assert.equal(r.ok, true, r.errors.join("; "));
  assert.equal(r.project.cells.find((c) => c.name === "top")!.parts.find((q) => q.name === NAME)!.ports, 2);
});

test("add_part refuses a kind it has no props table for, and a PDK device is not off chip", () => {
  const r = patchProject(START, "top", [{ op: "add_part", kind: "widget", name: "W1" } as unknown as PatchOp], pdk);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(" "), /no kind "widget"/);
  const dev = patchProject(START, "top", [{ op: "add_device", name: "M1", device: "nmos", connections: { d: "a", g: "b", s: "0", b: "0" } } as PatchOp, { op: "set_params", name: "M1", params: { offChip: true } } as unknown as PatchOp], pdk);
  assert.equal(dev.ok, false);
  assert.match(dev.errors.join(" "), /M1 is a PDK device/);
});

test("a pin or label is the net it names: name, props.name and its connection agree, any one names it", () => {
  // An agent named the pin part PIN_IN and its net in (props.name and connections): the pin went on
  // net pin_in and the refusal blamed its stub for touching another pin.
  const gate: PatchOp = { op: "add_device", name: "M1", device: "nmos", connections: { d: "out", g: "in", s: "0", b: "0" } } as PatchOp;
  const add = (op: Record<string, unknown>) => patchProject(START, "top", [gate, { op: "add_part", ...op } as unknown as PatchOp], pdk, { allowErrors: true });
  const pins = (r: ReturnType<typeof add>) => r.project.cells.find((c) => c.name === "top")!.parts.filter((p) => p.kind === "pin").map((p) => p.name);
  for (const op of [
    { kind: "pin", name: "PIN_IN", props: { dir: "in", name: "in" }, connections: { p: "in" } },
    { kind: "pin", name: "PIN_IN", props: { dir: "in" }, connections: { p: "in" } },
  ]) {
    const r = add(op);
    assert.equal(r.ok, false);
    assert.match(r.errors.join(" "), /name says pin_in.*the net in connections says in\. A pin is the net it names, so give that net once \(name: "in"; props\.name and connections may be left out\)\. Nothing was changed\./);
    assert.doesNotMatch(r.errors.join(" "), /stub/);
  }
  const label = add({ kind: "label", name: "a", connections: { p: "b" } });
  assert.match(label.errors.join(" "), /A label is the net it names.*name: "b"/);
  // A ground connection is not offered as the pin's name.
  assert.match(add({ kind: "pin", name: "vss", props: { dir: "ground" }, connections: { p: "0" } }).errors.join(" "), /name: "vss"/);
  // Any one of them names it; the same net in another case, or a supply's other name, agrees.
  for (const [op, net] of [
    [{ kind: "pin", props: { dir: "in" }, connections: { p: "in" } }, "in"],
    [{ kind: "pin", props: { dir: "in", name: "in" } }, "in"],
    [{ kind: "pin", name: "in", props: { dir: "in", name: "IN" }, connections: { p: "In" } }, "in"],
    [{ kind: "pin", name: "vdd", props: { dir: "power" }, connections: { p: "avdd" } }, "vdd"],
    [{ kind: "pin", name: "gnd", props: { dir: "ground" }, connections: { p: "0" } }, "gnd"],
  ] as const) {
    const r = add(op);
    assert.equal(r.ok, true, `${JSON.stringify(op)}: ${r.errors.join(" ")}`);
    assert.deepEqual(pins(r), [net]);
  }
  assert.match(add({ kind: "pin", props: { dir: "in" } }).errors.join(" "), /needs a name \(the net it names\)/);
  // A source that names nothing (blank, null, only punctuation) neither names the pin nor disagrees,
  // and a refusal never offers an empty or "null" name.
  for (const op of [
    { kind: "pin", name: "in", props: { dir: "in" }, connections: { p: "!!!" } },
    { kind: "pin", name: "   ", props: { dir: "in" }, connections: { p: "in" } },
    { kind: "pin", name: "in", props: { dir: "in" }, connections: { p: null } },
  ]) {
    const r = add(op);
    assert.doesNotMatch(r.errors.join(" "), /name: ""|name: "null"|says ,|says \./, JSON.stringify(op));
    assert.doesNotMatch(r.errors.join(" "), /is the net it names/, JSON.stringify(op));
  }
  const blank = add({ kind: "pin", name: "   ", props: { dir: "in" }, connections: { p: "in" } });
  assert.equal(blank.ok, true, blank.errors.join(" "));
  assert.deepEqual(pins(blank), ["in"]);
});

test("an op without the field it needs names that field, never failing inside", () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ op: "add_part" }, /add_part needs kind/],
    [{ op: "add_device" }, /add_device needs device: .*get_pdk_devices.*"resistor" or "capacitor" with a value/],
    [{ op: "add_device", device: "  " }, /add_device needs device/],
    [{ op: "remove_part" }, /remove_part needs name/],
    [{ op: "set_params", params: { w: 1 } }, /set_params needs name/],
    [{ op: "set_vars", vars: ["a"] }, /set_vars needs vars/],
    [{ op: "connect", net: "a", pins: [] }, /connect needs pins/],
    [{ op: "rename_net", from: "a" }, /rename_net needs to/],
    [{ op: "set_view", code: ".subckt top a\n.ends" }, /set_view needs kind: spice, extracted or behavioral/],
    [{ op: "remove_view" }, /remove_view needs id/],
  ];
  for (const [op, why] of cases) {
    const r = patchProject(START, "top", [op as unknown as PatchOp], pdk);
    assert.equal(r.ok, false, JSON.stringify(op));
    assert.match(r.errors.join(" "), why, JSON.stringify(op));
    assert.doesNotMatch(r.errors.join(" "), /Cannot read|undefined|TypeError/, JSON.stringify(op));
  }
  // A resistor asked for by value names its kind, and the package's default is sized to it.
  const byValue = patchProject(START, "top", [{ op: "add_device", name: "R1", device: "resistor", value: "2k", connections: { plus: "a", minus: "0" } } as unknown as PatchOp], pdk);
  assert.equal(byValue.ok, true, byValue.errors.join(" "));
});

test("optimize_circuit and analyze_sensitivity_and_noise refuse a knob its part has no number for", async () => {
  const { createMcpServer, handleJsonRpc } = await import("../tools/mcp-server.ts");
  const made = patchProject(START, "top", [
    { op: "add_device", name: "M1", device: "nmos", connections: { d: "a", g: "b", s: "0", b: "0" } } as PatchOp,
    { op: "add_part", kind: "res", name: "R1", props: { value: "1k" }, connections: { p: "a", n: "0" } } as PatchOp,
  ], pdk);
  assert.equal(made.ok, true, made.errors.join("; "));
  const server = await createMcpServer({ project: made.project, appLink: false, log: () => {} } as never);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } as never)) as { result: { isError?: boolean; content: { text: string }[] } };
    return { isError: r.result.isError, text: r.result.content.map((c) => c.text).join(" ") };
  };
  const spec = await call("set_specs", { cell: "top", upsert: [{ name: "va", analysis: "op", kind: "op", signal: "v(a)", max: 1 }] });
  assert.notEqual(spec.isError, true, spec.text);
  for (const params of [["R1.x"], ["M1+R1.w"], ["R1.ohms"]]) {
    const r = await call("analyze_sensitivity_and_noise", { cell: "top", sensitivity: true, params });
    assert.equal(r.isError, true, `${params}: ${r.text}`);
    assert.match(r.text, /has no "(x|w|ohms)" to tune/);
  }
  const o = await call("optimize_circuit", { cell: "top", params: [{ target: "R1.rot", min: 0, max: 1 }] });
  assert.equal(o.isError, true);
  assert.match(o.text, /R1 \(res\) has no "rot" to tune: it has value/);
});

test("a knob moves only a number the part has: tunablePartKeys", () => {
  assert.deepEqual(tunablePartKeys("res"), ["value"]);
  assert.deepEqual(tunablePartKeys("vsource"), ["dc"]);
  assert.ok(tunablePartKeys("port").includes("x0") && tunablePartKeys("port").includes("dc"));
  assert.deepEqual(tunablePartKeys("pin"), []);
});

test("every field the netlist builder and the checks read on a part can be set by a prop of its kind", () => {
  const gaps: string[] = [];
  for (const kind of kinds) {
    const reads = new Set<string>();
    const settable = new Set<string>(["offChip"]);
    const base = BASE[kind] ?? {};
    const made = add(kind, base);
    const basePart = placed(made.project);
    // The base part itself too, so a kind with no props (gnd, iprobe) is still watched.
    for (const [key, [a]] of [["", [undefined]] as [string, [unknown]], ...Object.entries(SAMPLES[kind] ?? {})]) {
      const r = key ? add(kind, { ...base, [key]: a }) : made;
      for (const f of changed(basePart, placed(r.project))) settable.add(f);
      const top = r.project.cells.find((c) => c.name === "top")!;
      const watched = { ...top, parts: top.parts.map((p) => (p.id === placed(r.project).id ? new Proxy(p, { get: (t, k) => (typeof k === "string" && reads.add(k), Reflect.get(t, k)), has: (t, k) => (typeof k === "string" && reads.add(k), Reflect.has(t, k)) }) : p)) };
      const env = { pdk, project: { ...r.project, cells: r.project.cells.map((c) => (c.id === top.id ? watched : c)) } };
      try {
        toCircuit(watched, env);
      } catch {
        // A part alone may not make a whole circuit; what it read until then still counts.
      }
      runChecks(watched, env);
    }
    assert.ok(reads.size > 0, `${kind}: the builder and the checks read nothing on it; the watch is not on the part`);
    for (const f of reads) if (!STRUCTURAL.has(f) && !settable.has(f) && f in emptyPartFields) gaps.push(`${kind}.${f}`);
  }
  assert.deepEqual(gaps, [], `fields read but never settable: ${gaps.join(", ")}`);
});

// Every optional field a Part can carry (types.ts), so a read of a method or symbol is not a gap.
const emptyPartFields: Record<string, true> = Object.fromEntries(
  ["device", "params", "paramExprs", "wave", "dcExpr", "ac", "value", "valueExpr", "gain", "gbw", "vhigh", "vlow", "behavKind", "expr", "vt", "vh", "ron", "roff", "portNum", "z0", "x0", "gamma", "powerDbm", "freq", "phase", "power2Dbm", "freq2", "touchstone", "touchstoneName", "ports", "sparamFitOrder", "enforcePassivity", "l1", "l2", "k", "td", "ratio", "verilog", "vdd", "supply", "localSupply", "dir", "cell", "blockParams", "view", "subcktId", "offChip"].map((k) => [k, true]),
);
