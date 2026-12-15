// Random sequences of schematic edits on every PDK, checked against a plain model of what each
// pin should be wired to. Each patch either keeps exactly what it was asked (every pin on the net
// the model says, after adds, connects, renames and removals) or, refused, leaves the project as it
// was. The dogfood rounds found these one at a time (a rename that shifted automatic names, a
// connect that left a stub on the old net); this asks every combination the generator can reach.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { connectivity } from "../core/model/connectivity.ts";
import type { Project } from "../core/model/types.ts";
import { loadPdk } from "../core/pdk-node.ts";

/** mulberry32: a small seeded generator, so a failure names the seed that reproduces it. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NETS = ["a", "b", "c", "out", "mid", "0"];
const norm = (n: string) => (n === "0" ? "0" : n.toLowerCase());

for (const pdkId of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
  const pdk = loadPdk(pdkId);
  const nmos = pdk.devices.find((d) => d.kind === "nmos")!;
  const empty = (): Project => ({ format: "latchworks.project/0", name: "fuzz", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

  test(`${pdkId}: random edit sequences keep every pin on the net asked, or change nothing`, () => {
    let refused = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const r = rng(seed * 7919 + pdkId.length);
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
      let project = empty();
      // part name -> pin -> net, as the edits ask.
      const model = new Map<string, Map<string, string>>();
      let n = 0;
      const log: string[] = [];
      for (let step = 0; step < 14; step++) {
        const ops: PatchOp[] = [];
        const next = new Map([...model].map(([k, v]) => [k, new Map(v)]));
        const count = 1 + Math.floor(r() * 3);
        for (let i = 0; i < count; i++) {
          const parts = [...next.keys()];
          const kind = parts.length < 2 ? "add" : pick(["add", "add", "connect", "rename", "remove", "set"] as const);
          if (kind === "add") {
            n++;
            if (r() < 0.5) {
              const name = `R${n}`;
              const conn = { p: pick(NETS), n: pick(NETS) };
              ops.push({ op: "add_part", kind: "res", name, props: { value: "1k" }, connections: conn });
              next.set(name, new Map(Object.entries(conn)));
            } else {
              const name = `M${n}`;
              const conn = { d: pick(NETS), g: pick(NETS.filter((x) => x !== "0")), s: "0", b: "0" };
              ops.push({ op: "add_device", device: nmos.id, name, params: {}, connections: conn });
              next.set(name, new Map(Object.entries(conn)));
            }
          } else if (kind === "connect") {
            const part = pick(parts);
            const pin = pick([...next.get(part)!.keys()]);
            const net = pick(NETS);
            ops.push({ op: "connect", net, pins: [`${part}.${pin}`] });
            next.get(part)!.set(pin, net);
          } else if (kind === "rename") {
            const used = [...new Set([...next.values()].flatMap((m) => [...m.values()]))].filter((x) => x !== "0");
            if (!used.length) continue;
            const from = pick(used);
            const others = used.filter((x) => x !== from);
            const to = others.length && r() < 0.3 ? pick(others) : `r${n++}`;
            ops.push({ op: "rename_net", from, to });
            for (const m of next.values()) for (const [k, v] of m) if (v === from) m.set(k, to);
          } else if (kind === "remove") {
            const part = pick(parts);
            ops.push({ op: "remove_part", name: part });
            next.delete(part);
          } else {
            const part = pick(parts);
            ops.push(part.startsWith("R") ? { op: "set_params", name: part, params: { value: `${1 + Math.floor(r() * 9)}k` } } : { op: "set_params", name: part, params: { w: 1 + Math.floor(r() * 4) } });
          }
        }
        if (!ops.length) continue;
        // Now and then a bad op among good ones: the whole patch is refused and nothing moves.
        const bad = r() < 0.1;
        if (bad) {
          const parts = [...next.keys()];
          ops.splice(Math.floor(r() * (ops.length + 1)), 0, pick<PatchOp>([
            { op: "set_params", name: parts[0] ?? "R1", params: { zzbogus: 1 } },
            { op: "connect", net: "a", pins: ["NOPE9.p"] },
            { op: "add_part", kind: "widget", name: "W1" } as unknown as PatchOp,
            { op: "add_part", kind: "res", name: "RB", props: { value: "1k", ohms: 3 }, connections: { p: "a", n: "b" } },
          ]));
        }
        log.push(JSON.stringify(ops));
        const before = JSON.stringify(project);
        const res = patchProject(project, "top", ops, pdk, { allowErrors: true });
        const where = `seed ${seed} step ${step}:\n${log.join("\n")}`;
        if (bad) assert.equal(res.ok, false, `${where}\na patch with a bad op was taken`);
        if (!res.ok) {
          // A refused patch changes nothing: neither the project given nor the one it hands back.
          assert.equal(JSON.stringify(project), before, `${where}\nrefused but changed the project`);
          assert.equal(JSON.stringify(res.project), before, `${where}\nrefused but handed back another project`);
          refused++;
          log.push(`refused: ${res.errors.join("; ")}`);
          continue;
        }
        project = res.project;
        for (const [k, v] of next) model.set(k, v);
        for (const k of [...model.keys()]) if (!next.has(k)) model.delete(k);
        const cell = project.cells.find((c) => c.name === "top")!;
        const conn = connectivity(cell, { pdk, project });
        for (const [name, pins] of model) {
          const part = cell.parts.find((p) => p.name === name);
          assert.ok(part, `${where}\n${name} is missing`);
          for (const [pin, net] of pins) {
            const got = conn.byPin.get(`${part!.id}.${pin}`);
            assert.ok(got, `${where}\n${name}.${pin} is on no net (want ${net})`);
            const gotName = got!.isGround ? "0" : norm(got!.name);
            assert.equal(gotName, norm(net), `${where}\n${name}.${pin} is on ${got!.name}, want ${net}`);
          }
        }
        // No two model nets were shorted: each net holds only the pins the model puts there.
        for (const net of conn.nets) {
          const want = new Set(net.pins.filter((p) => model.has(p.part.name)).map((p) => model.get(p.part.name)!.get(p.pin)).filter((x): x is string => !!x).map(norm));
          assert.ok(want.size <= 1, `${where}\nnet ${net.name} joins ${[...want].join(", ")}`);
        }
      }
    }
    assert.ok(refused > 20, `only ${refused} patches were refused: the bad ops are not reaching patchProject`);
  });
}

test("rename_net renames the net in every spec form the evaluator reads, and nothing else", () => {
  const pdk = loadPdk("sky130");
  // v_out, i_v1, m1[id], nf and s_2_1 are what v(out), i(v1), @m1[id] and two curve names read as nets.
  const nets = ["d[0]", "d0", "a", "aa", "a_b", "out", "k", "b", "v_out", "i_v1", "m1[id]", "nf", "s_2_1", "x1_mid", "v1_branch", "e", "x", "loop_gain", "rf_q"];
  const ops: PatchOp[] = nets.map((n, i) => ({ op: "add_part", kind: "res", name: `R${i}`, props: { value: "1k" }, connections: { p: n, n: "0" } }));
  const start = patchProject({ format: "latchworks.project/0", name: "r", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] }, "top", ops, pdk, { allowErrors: true });
  assert.ok(start.ok, JSON.stringify(start));
  // [from, to, field, before, after]
  const table: [string, string, "signal" | "reference" | "expr", string, string, string?][] = [
    ["d[0]", "q", "signal", "d[0]", "q"],
    ["d[0]", "q", "signal", "v(d[0])", "v(q)"],
    ["d[0]", "q", "signal", "V(D[0], d0)", "V(q, d0)"],
    ["d[0]", "q", "signal", "=v(d[0])-v(d0)", "=v(q)-v(d0)"],
    ["d[0]", "q", "signal", "v(d0)", "v(d0)"],
    ["d[0]", "q", "reference", "=v(d0, d[0])", "=v(d0, q)"],
    ["a", "b2", "signal", "=a-out", "=b2-out"],
    ["a", "b2", "signal", "=abs(a)*1k+aa-a_b", "=abs(b2)*1k+aa-a_b"],
    ["a", "b2", "signal", "=i(a)+v(a)+@a[i]", "=i(a)+v(b2)+@a[i]"],
    ["a", "b2", "signal", "i(a)", "i(a)"],
    ["a", "b2", "signal", "loop_gain", "loop_gain"],
    ["a", "b2", "expr", "at(v(a), a) - a", "at(v(b2), a) - a"],
    ["k", "kk", "signal", "=v(out)*1k+k*2e3", "=v(out)*1k+kk*2e3"],
    ["out", "0", "signal", "=v(out)-v(a)", "=v(0)-v(a)"],
    // Names that fold to another net's name are not that net.
    ["v_out", "z", "signal", "v(out)", "v(out)"],
    ["i_v1", "z", "signal", "i(v1)", "i(v1)"],
    ["m1[id]", "z", "signal", "@m1[id]", "@m1[id]"],
    ["v_out", "z", "signal", "v_out", "z"],
    ["nf", "z", "signal", "=nf-a", "=nf-a"],
    ["s_2_1", "z", "signal", "s_2_1", "s_2_1"],
    ["a", "b2", "signal", "=abs((a))+(out)", "=abs((b2))+(out)"],
    // A block's inner net and a source's current are not the top-level net their names fold into.
    ["x1_mid", "z", "signal", "v(x1.mid)", "v(x1.mid)"],
    ["x1_mid", "z", "signal", "=x1.mid-x1_mid", "=x1.mid-z"],
    ["x1_mid", "z", "expr", "vmax(x1.mid) - vmax(x1_mid)", "vmax(x1.mid) - vmax(z)"],
    ["v1_branch", "z", "signal", "v1#branch", "v1#branch"],
    // Read alone, e and x are nets; in an expression they are constants. A curve is never a net.
    ["e", "em", "signal", "e", "em"],
    ["e", "em", "signal", "=e*v(e)", "=e*v(em)"],
    ["e", "em", "expr", "vmax(e) - e", "vmax(em) - e"],
    ["e", "em", "expr", "vmax(e*2) + at(e, x)", "vmax(e*2) + at(em, x)"],
    ["x", "xx", "signal", " x ", " xx "],
    ["loop_gain", "lg", "signal", "loop_gain", "loop_gain"],
    ["loop_gain", "lg", "signal", "=loop_gain*2", "=loop_gain*2"],
    ["rf_q", "z", "expr", "vmax(rf_q)", "vmax(rf_q)"],
    // In an expr a bare name is a spec, except inside a signal call's signal.
    ["a", "b2", "expr", "vmax(a) - a", "vmax(b2) - a"],
    ["a", "b2", "expr", "at(a, a)", "at(b2, a)"],
    ["a", "b2", "expr", "at(abs(a - out), t1) + rms(v(a)) / a", "at(abs(b2 - out), t1) + rms(v(b2)) / a"],
    ["a", "b2", "expr", "abs(a) + vmin(out)", "abs(a) + vmin(out)"],
    // A source's current or power names the source; a PAE's reference is its supply source.
    ["a", "b2", "signal", "a", "a", "power"],
    ["a", "b2", "signal", "a", "a", "current"],
    ["a", "b2", "signal", "a", "a", "noise_at"],
    ["a", "b2", "reference", "a", "a", "rf_pae"],
    ["a", "b2", "signal", "a", "b2", "rf_pae"],
  ];
  for (const [from, to, field, before, after, kind] of table) {
    const project = structuredClone(start.project);
    const cell = project.cells.find((c) => c.name === "top")!;
    cell.specs = { measurements: [{ id: "m1", name: "s", analysis: "tran", kind: kind ?? (field === "expr" ? "expr" : "delay"), signal: "b", [field]: before } as never], matrix: {} };
    const res = patchProject(project, "top", [{ op: "rename_net", from, to }], pdk, { allowErrors: true });
    assert.ok(res.ok, `${from} -> ${to}: ${JSON.stringify(res)}`);
    const m = res.project.cells.find((c) => c.name === "top")!.specs!.measurements[0] as unknown as Record<string, string>;
    assert.equal(m[field], after, `rename ${from} -> ${to} in ${kind ?? ""} ${field} "${before}"`);
  }
  // Every setting that names a net.
  const project = structuredClone(start.project);
  const cell = project.cells.find((c) => c.name === "top")!;
  cell.sim = {
    ...cell.sim,
    noise: { on: true, output: "a", reference: "a", input: "V1", start: 1, stop: 1e6, points: 10, scale: "dec" },
    pz: { on: true, input: "a", output: "a", inputRef: "a", outputRef: "out", transfer: "vol" },
    pnoise: { on: true, output: "a", ref: "a" },
    hb: { on: true, f1: 1e6, harmonics: 5, oscillator: true, oscNode: "a" },
    ic: [{ net: "a", value: 1 }],
    nodeset: [{ net: "a", value: 1 }],
    probeNets: ["a", "out"],
  } as never;
  // Every testbench, not only the one shown.
  cell.testbenches = [
    { name: "default", sim: structuredClone(cell.sim) },
    { name: "other", sim: { ...structuredClone(cell.sim), ic: [{ net: "a", value: 2 }] }, specs: { measurements: [{ id: "m2", name: "t", analysis: "tran", kind: "max", signal: "v(a)" }], matrix: {} } as never },
  ];
  const res = patchProject(project, "top", [{ op: "rename_net", from: "a", to: "b2" }], pdk, { allowErrors: true });
  assert.ok(res.ok, JSON.stringify(res));
  const other = res.project.cells.find((c) => c.name === "top")!.testbenches?.find((t) => t.name === "other");
  assert.deepEqual([other?.sim.ic?.[0].net, other?.sim.pz?.input, other?.specs?.measurements[0].signal], ["b2", "b2", "v(b2)"]);
  const sim = res.project.cells.find((c) => c.name === "top")!.sim;
  assert.deepEqual([sim.noise?.output, sim.noise?.reference, sim.noise?.input], ["b2", "b2", "V1"]);
  assert.deepEqual([sim.pz?.input, sim.pz?.output, sim.pz?.inputRef, sim.pz?.outputRef], ["b2", "b2", "b2", "out"]);
  assert.deepEqual([sim.pnoise?.output, sim.pnoise?.ref, sim.hb?.oscNode], ["b2", "b2", "b2"]);
  assert.deepEqual([sim.ic?.[0].net, sim.nodeset?.[0].net, sim.probeNets], ["b2", "b2", ["b2", "out"]]);
});
