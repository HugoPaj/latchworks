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
