// Random sequences of MCP tool calls across tools (patch_schematic, set_analyses, set_specs), each
// checked against a plain model of what the steps asked for, on the project as read back from its
// folder after every call:
// - every part the steps added is there with the value or width asked, each pin on the net asked;
//   no two nets the model keeps apart are one;
// - the cell's variables, the analyses' settings, the initial conditions and the specs are what
//   the last call that set them asked, carried along by every rename since (a spec's signal reads the
//   renamed net, `v(d[0])` as well as `out`), and untouched by every other step;
// - a refused call (a bad op among good ones, a net that is not there, a spec that is not there)
//   changes nothing in the folder;
// - the server is now and then started again on the folder, and the next steps go on from what it
//   reads there.
// The model is written apart from the code (its own renaming of the few signal forms it writes), so
// it does not agree with the code by construction. LATCHWORKS_FUZZ_SEEDS sets the number of runs per
// package (default 6), LATCHWORKS_FUZZ_STEPS the steps per run (default 24); a failure names the
// seed and the calls.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { connectivity } from "../core/model/connectivity.ts";
import type { Project } from "../core/model/types.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { readProjectDir, writeProjectDir } from "../tools/cli.ts";

const SEEDS = Number(process.env.LATCHWORKS_FUZZ_SEEDS ?? 6);
const STEPS = Number(process.env.LATCHWORKS_FUZZ_STEPS ?? 24);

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

const NETS = ["a", "b", "out", "mid", "d[0]", "d[1]", "0"];

/** A spec's signal as the model writes it: a net, `v(net)`, or the difference of two nets. */
type Sig = { form: "net" | "v" | "diff"; nets: string[] };
const render = (s: Sig) => (s.form === "net" ? s.nets[0] : s.form === "v" ? `v(${s.nets[0]})` : `=v(${s.nets[0]})-v(${s.nets[1]})`);

interface SpecM {
  name: string;
  kind: string;
  signal: Sig;
  min?: number;
  max?: number;
}

interface Model {
  parts: Map<string, { device: boolean; pins: Map<string, string>; ohms?: number; w?: number }>;
  vars: Map<string, string>;
  tran?: { on: boolean; stop?: number; step?: number };
  op?: boolean;
  ac?: { on: boolean; start?: number; stop?: number; points?: number };
  temp?: number;
  ic?: { net: string; value: number }[];
  specs: Map<string, SpecM>;
}

const clone = (m: Model): Model => structuredClone(m);

for (const pdkId of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
  test(`${pdkId}: random sequences of patch_schematic, set_analyses and set_specs keep what each step asked, through restarts`, { timeout: 600_000 }, async () => {
    const pdk = loadPdk(pdkId);
    const root = mkdtempSync(join(tmpdir(), "lw-stateful-"));
    let refused = 0;
    let restarts = 0;
    let calls = 0;
    try {
      for (let seed = 1; seed <= SEEDS; seed++) {
        const r = rng(seed * 104729 + pdkId.length);
        const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
        const dir = join(root, `run${seed}`);
        mkdirSync(dir);
        writeProjectDir(dir, { format: "latchworks.project/0", name: "fuzz", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] } as Project);
        let server: McpServer = await createMcpServer({ projectDir: dir, log: () => {} });
        let model: Model = { parts: new Map(), vars: new Map(), specs: new Map() };
        let n = 0;
        let id = 1;
        const log: string[] = [];
        const call = async (name: string, args: Record<string, unknown>) => {
          calls++;
          log.push(`${name} ${JSON.stringify(args)}`);
          const reply = (await handleJsonRpc(server, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text?: string }[] } };
          const text = reply.result.content.map((c) => c.text ?? "").join("\n");
          // patch_schematic reports a refused patch in its reply (`ok: false`, with the errors), the others as an error.
          const ok = !reply.result.isError && (reply.result as { structuredContent?: { ok?: boolean } }).structuredContent?.ok !== false;
          if (!ok) log.push(`  refused: ${text.slice(0, 200)}`);
          return { ok, text };
        };
        const usedNets = (m: Model) => [...new Set([...m.parts.values()].flatMap((p) => [...p.pins.values()]))].filter((x) => x !== "0");
        try {
          for (let step = 0; step < STEPS; step++) {
            const where = () => `${pdkId} seed ${seed} step ${step}:\n${log.slice(-12).join("\n")}`;
            const next = clone(model);
            const bad = step > 0 && r() < 0.12;
            let tool: string;
            let args: Record<string, unknown>;
            const roll = step === 0 ? 0 : r();
            if (roll < 0.5) {
              tool = "patch_schematic";
              const ops: Record<string, unknown>[] = [];
              for (let i = 0, count = 1 + Math.floor(r() * 3); i < count; i++) {
                const parts = [...next.parts.keys()];
                const kind = parts.length < 2 ? "add" : pick(["add", "add", "connect", "rename", "remove", "set", "vars"] as const);
                if (kind === "add") {
                  n++;
                  if (r() < 0.5) {
                    const name = `R${n}`, k = 1 + Math.floor(r() * 9);
                    const conn = { p: pick(NETS), n: pick(NETS) };
                    ops.push({ op: "add_part", kind: "res", name, props: { value: `${k}k` }, connections: conn });
                    next.parts.set(name, { device: false, pins: new Map(Object.entries(conn)), ohms: k * 1000 });
                  } else {
                    const name = `M${n}`, w = 1 + Math.floor(r() * 4);
                    const conn = { d: pick(NETS), g: pick(NETS.filter((x) => x !== "0")), s: "0", b: "0" };
                    ops.push({ op: "add_device", device: "nmos", name, params: { w }, connections: conn });
                    next.parts.set(name, { device: true, pins: new Map(Object.entries(conn)), w });
                  }
                } else if (kind === "connect") {
                  const part = pick(parts);
                  const pin = pick([...next.parts.get(part)!.pins.keys()].filter((p) => !next.parts.get(part)!.device || p === "d" || p === "g"));
                  const net = pin === "g" ? pick(NETS.filter((x) => x !== "0")) : pick(NETS);
                  ops.push({ op: "connect", net, pins: [`${part}.${pin}`] });
                  next.parts.get(part)!.pins.set(pin, net);
                } else if (kind === "rename") {
                  const used = usedNets(next);
                  if (!used.length) continue;
                  const from = pick(used);
                  const others = used.filter((x) => x !== from);
                  const to = others.length && r() < 0.3 ? pick(others) : pick([`r${n}`, `q[${n}]`]);
                  n++;
                  ops.push({ op: "rename_net", from, to });
                  for (const p of next.parts.values()) for (const [k, v] of p.pins) if (v === from) p.pins.set(k, to);
                  for (const x of next.ic ?? []) if (x.net === from) x.net = to;
                  for (const s of next.specs.values()) s.signal.nets = s.signal.nets.map((x) => (x === from ? to : x));
                } else if (kind === "remove") {
                  const part = pick(parts);
                  ops.push({ op: "remove_part", name: part });
                  next.parts.delete(part);
                } else if (kind === "set") {
                  const part = pick(parts);
                  const p = next.parts.get(part)!;
                  if (p.device) {
                    p.w = 1 + Math.floor(r() * 4);
                    ops.push({ op: "set_params", name: part, params: { w: p.w } });
                  } else {
                    const k = 1 + Math.floor(r() * 9);
                    p.ohms = k * 1000;
                    ops.push({ op: "set_params", name: part, params: { value: `${k}k` } });
                  }
                } else {
                  const key = pick(["gain", "wn", "ibias"]);
                  const value = r() < 0.2 && next.vars.has(key) ? "" : `${1 + Math.floor(r() * 9)}`;
                  ops.push({ op: "set_vars", vars: { [key]: value } });
                  if (value === "") next.vars.delete(key);
                  else next.vars.set(key, value);
                }
              }
              if (!ops.length) continue;
              if (bad) ops.splice(Math.floor(r() * (ops.length + 1)), 0, pick([{ op: "connect", net: "a", pins: ["NOPE9.p"] }, { op: "set_params", name: [...next.parts.keys()][0] ?? "R1", params: { zzbogus: 1 } }]));
              args = { cell: "top", allowErrors: true, ops };
            } else if (roll < 0.75) {
              tool = "set_analyses";
              args = { cell: "top" };
              if (r() < 0.5) {
                if (r() < 0.2) {
                  args.tran = false;
                  next.tran = { ...(next.tran ?? {}), on: false };
                } else {
                  const stop = pick([1e-6, 2e-6, 5e-7]), step = pick([1e-9, 2e-9, 5e-10]);
                  args.tran = { stop, step };
                  next.tran = { on: true, stop, step };
                }
              }
              if (r() < 0.3) next.op = (args.op = r() < 0.5) as boolean;
              if (r() < 0.4) {
                if (r() < 0.2) {
                  args.ac = { on: false };
                  next.ac = { ...(next.ac ?? {}), on: false };
                } else {
                  const ac = { start: pick([1, 10, 100]), stop: pick([1e6, 1e9]), points: pick([5, 10, 20]) };
                  args.ac = ac;
                  next.ac = { on: true, ...ac };
                }
              }
              if (r() < 0.3) next.temp = (args.temp = pick([-40, 27, 85])) as number;
              const used = usedNets(next);
              if (r() < 0.4 && used.length) {
                const ic = r() < 0.15 ? [] : [...new Set([pick(used), pick(used)])].map((net) => ({ net, value: pick([0, 0.3, 1.2]) }));
                args.ic = ic;
                next.ic = ic.length ? ic : undefined;
              }
              if (bad) args.ic = [...((args.ic as unknown[]) ?? []), { net: "nope_net", value: 1 }];
            } else {
              tool = "set_specs";
              args = { cell: "top" };
              const used = usedNets(next);
              const names = [...next.specs.keys()];
              if (names.length && r() < 0.25) {
                const name = pick(names);
                args.remove = [r() < 0.5 ? name.toUpperCase() : name];
                next.specs.delete(name);
              } else if (used.length) {
                const existing = names.length && r() < 0.4 ? next.specs.get(pick(names))! : undefined;
                const name = existing ? (r() < 0.5 ? existing.name.toUpperCase() : existing.name) : `s${n++}`;
                const form = pick(["net", "v", "diff"] as const);
                const signal: Sig = { form, nets: form === "diff" ? [pick(used), pick(used)] : [pick(used)] };
                const u: Record<string, unknown> = { name, signal: render(signal) };
                if (!existing || r() < 0.5) Object.assign(u, { analysis: "tran", kind: pick(["max", "min", "mean", "pkpk"]) });
                const spec: SpecM = existing ? { ...existing, name, signal } : { name, kind: u.kind as string, signal };
                if (u.kind) spec.kind = u.kind as string;
                if (r() < 0.5) spec.max = (u.max = pick([1, 1.8, 3.3])) as number;
                if (existing?.min !== undefined && r() < 0.3) {
                  u.min = null;
                  delete spec.min;
                } else if (r() < 0.3) spec.min = (u.min = pick([0, 0.1])) as number;
                args.upsert = [u];
                next.specs.set(name.toLowerCase(), spec);
              } else continue;
              if (bad) {
                if (r() < 0.5) args.remove = [...((args.remove as string[]) ?? []), "no_such_spec"];
                else args.upsert = [...((args.upsert as unknown[]) ?? []), { name: `new${n++}`, signal: "a" }];
              }
            }
            const before = readProjectDir(dir);
            const res = await call(tool, args);
            if (bad) assert.equal(res.ok, false, `${where()}\na call with a bad part was taken`);
            if (!res.ok) {
              assert.ok(bad, `${where()}\na good call was refused: ${res.text.slice(0, 400)}`);
              assert.ok(isDeepStrictEqual(readProjectDir(dir), before), `${where()}\nrefused, but the folder changed`);
              refused++;
            } else model = next;
            if (r() < 0.08) {
              await server.close?.();
              server = await createMcpServer({ projectDir: dir, log: () => {} });
              log.push("(restart)");
              restarts++;
            }
            check(readProjectDir(dir), model, where);
          }
        } finally {
          await server.close?.();
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    if (process.env.LATCHWORKS_FUZZ_VERBOSE) console.log(`${pdkId}: ${calls} calls, ${refused} refused, ${restarts} restarts`);
    assert.ok(refused >= SEEDS, `only ${refused} calls were refused: the bad calls are not reaching the tools`);
    assert.ok(restarts > 0, "the server was never started again");

    function check(project: Project, m: Model, where: () => string) {
      const cell = project.cells.find((c) => c.name === "top");
      assert.ok(cell, `${where()}\nno cell top in the folder`);
      // Parts, their values and their nets.
      const electrical = cell!.parts.filter((p) => p.kind === "res" || p.kind === "device");
      assert.deepEqual(electrical.map((p) => p.name).sort(), [...m.parts.keys()].sort(), `${where()}\nthe parts`);
      const conn = connectivity(cell!, { pdk, project });
      for (const [name, want] of m.parts) {
        const part = electrical.find((p) => p.name === name)!;
        if (want.ohms !== undefined) assert.equal(Number((part as { value?: unknown }).value), want.ohms, `${where()}\n${name}'s value`);
        if (want.w !== undefined) assert.equal(Number((part as { params?: Record<string, unknown> }).params?.w), want.w, `${where()}\n${name}'s w`);
        for (const [pin, net] of want.pins) {
          const got = conn.byPin.get(`${part.id}.${pin}`);
          assert.ok(got, `${where()}\n${name}.${pin} is on no net (want ${net})`);
          assert.equal(got!.isGround ? "0" : got!.name.toLowerCase(), net, `${where()}\n${name}.${pin}`);
        }
      }
      for (const net of conn.nets) {
        const want = new Set(net.pins.filter((p) => m.parts.has(p.part.name)).map((p) => m.parts.get(p.part.name)!.pins.get(p.pin)).filter((x): x is string => !!x));
        assert.ok(want.size <= 1, `${where()}\nnet ${net.name} joins ${[...want].join(", ")}`);
      }
      // Variables.
      assert.deepEqual({ ...(cell!.params ?? {}) }, Object.fromEntries(m.vars), `${where()}\nthe cell's variables`);
      // Analyses: each field as the last call that set it asked.
      const sim = cell!.sim as unknown as Record<string, unknown> & { ac?: Record<string, unknown>; ic?: unknown[] };
      if (m.tran) {
        assert.equal(sim.tran, m.tran.on, `${where()}\ntran on`);
        if (m.tran.stop !== undefined) assert.deepEqual([sim.stop, sim.step], [m.tran.stop, m.tran.step], `${where()}\ntran stop and step`);
      }
      if (m.op !== undefined) assert.equal(sim.op, m.op, `${where()}\nop`);
      if (m.ac) {
        assert.equal(!!sim.ac?.on, m.ac.on, `${where()}\nac on`);
        if (m.ac.start !== undefined) assert.deepEqual([sim.ac?.start, sim.ac?.stop, sim.ac?.points], [m.ac.start, m.ac.stop, m.ac.points], `${where()}\nac sweep`);
      }
      if (m.temp !== undefined) assert.equal(sim.temperature, m.temp, `${where()}\ntemperature`);
      assert.deepEqual(sim.ic ?? [], m.ic ?? [], `${where()}\ninitial conditions`);
      // Specs: by name, every field asked.
      const specs = cell!.specs?.measurements ?? [];
      assert.deepEqual(specs.map((s) => s.name.toLowerCase()).sort(), [...m.specs.keys()].sort(), `${where()}\nthe specs`);
      for (const [key, want] of m.specs) {
        const got = specs.find((s) => s.name.toLowerCase() === key)!;
        assert.deepEqual(
          { name: got.name, analysis: got.analysis, kind: got.kind, signal: got.signal, min: got.min, max: got.max },
          { name: want.name, analysis: "tran", kind: want.kind, signal: render(want.signal), min: want.min, max: want.max },
          `${where()}\nspec ${want.name}`,
        );
      }
    }
  });
}
