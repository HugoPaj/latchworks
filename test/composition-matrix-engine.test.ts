// The composition matrix (in npm run test:engine): every device of every package that has a
// layout, in a small circuit built for its pins' roles, through the generator, the built-in lumped
// and distributed extractions and ngspice's op, AC, noise and transient, before and after layout.
// After layout each figure stays near the schematic's (the wiring adds a little R and C, never a
// factor or a sign), every run succeeds, and nothing reads NaN. Dogfood rounds kept finding the
// cells of this grid one at a time (a varactor's plates, a spiral's model, noise on an extraction);
// here every cell is run.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { analysisDefaults } from "../core/model/analyses.ts";
import { connectivity } from "../core/model/connectivity.ts";
import type { Cell, Project } from "../core/model/types.ts";
import type { PdkDevice } from "../core/pdk.ts";
import { passiveValue } from "../core/passive-size.ts";
import { inductorOffer } from "../core/layout-inductor.ts";
import { listPdkIds, loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import { planRuns } from "../app/src/model/run.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { postLayout, runPlannedHeadless } from "../tools/cli.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const only = process.env.LATCHWORKS_DEVICES ? new Set(process.env.LATCHWORKS_DEVICES.split(",")) : null;

type Role = string;

/**
 * How far a passive's high-frequency figure may move after layout: its bench is sized to it, so the
 * wiring's few fF and ohms move it by per cents, and a coil shorted or a capacitor missing by more.
 */
const PASSIVE_BAND = 1.3;

/**
 * A circuit around one device, by its pins' roles: the device is the only part laid out (the
 * sources, loads and bias are off-chip), `out` is the net whose figures are compared, `in` the
 * source the AC stimulus is on, `fHigh` where the high-frequency figure is read. A passive's bench
 * is sized to its own value, so its figures move with it: a resistor against a load of its own
 * resistance, a capacitor and an inductor read where their impedance sets the divider (a missing
 * capacitor, a shorted coil or a resistor ten times off would otherwise read the same).
 */
function circuitFor(dev: PdkDevice, pdk: LoadedPdk): { ops: PatchOp[]; out: string; fHigh?: number; highBand?: number } | null {
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const off = { offChip: true };
  const pins = (map: Record<Role, string>) => {
    const conn: Record<string, string> = {};
    for (const p of dev.pins) {
      const role = (p as { role?: string }).role ?? "";
      conn[p.name] = map[role] ?? "0";
    }
    return conn;
  };
  const supply: PatchOp = { op: "add_part", kind: "vsource", name: "VS", props: { dc: vdd }, connections: { p: "vdd", n: "0" } };
  switch (dev.kind) {
    case "nmos":
    case "pmos": {
      // Diode-connected on a current: in saturation whatever its size (a fixed gate bias leaves a
      // wide ESD device deep in triode, where its gain is only R_on against the load and any series
      // resistance swings it). `out` is its V_GS, the AC figure its 1/gm.
      const n = dev.kind === "nmos";
      return {
        out: "out",
        ops: [
          supply,
          { op: "add_part", kind: "isource", name: "IB", props: { sine: { offset: "20u", amplitude: "1u", freq: "1M" }, ac: 1e-6 }, connections: n ? { p: "vdd", n: "out" } : { p: "out", n: "0" } },
          { op: "add_part", kind: "cap", name: "CL", props: { value: "50f", ...off }, connections: { p: "out", n: "0" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: pins({ drain: "out", gate: "out", source: n ? "0" : "vdd", bulk: n ? "0" : "vdd" }) },
        ],
      };
    }
    case "resistor": {
      // A load equal to the resistor: out is half of in, and a resistor off by 2× moves it by a third.
      // The 200 fF load's pole (with both resistors) is where the high figure is read.
      const r = passiveValue(pdk, dev.id, {}) ?? 100e3;
      return {
        out: "out",
        fHigh: 1 / (2 * Math.PI * (r / 2) * 200e-15),
        highBand: PASSIVE_BAND,
        ops: [
          { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.5, ac: 1 }, connections: { p: "in", n: "0" } },
          { op: "add_part", kind: "res", name: "RL", props: { value: r, ...off }, connections: { p: "out", n: "0" } },
          { op: "add_part", kind: "cap", name: "CL", props: { value: "200f", ...off }, connections: { p: "out", n: "0" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: pins({ plus: "in", minus: "out", substrate: "0" }) },
        ],
      };
    }
    case "capacitor": {
      // The RC pole a decade below 100 MHz: out reads about a tenth there, in proportion to 1/C.
      const c = passiveValue(pdk, dev.id, {});
      const rs = c ? 10 / (2 * Math.PI * 1e8 * c) : 10e3;
      return {
        out: "out",
        fHigh: 1e8,
        highBand: PASSIVE_BAND,
        ops: [
          { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.6, ac: 1 }, connections: { p: "in", n: "0" } },
          { op: "add_part", kind: "res", name: "RS", props: { value: rs, ...off }, connections: { p: "in", n: "out" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: pins({ plus: "out", minus: "0", bulk: "0", substrate: "0" }) },
        ],
      };
    }
    case "inductor": {
      // 10 Ω either side of the coil, read well below its self-resonance where ωL is several times
      // that: out is about RL/ωL there, against RL/(RS + RL + R_dc) with the coil shorted (about
      // 1.5× on IHP's coils, past the passive band).
      // Not less: the leads' via stacks down to metal 2 add about 0.8 Ω each after layout (IHP),
      // which the DC figure must hold within its 12 %.
      const e = inductorOffer(pdk, dev.id);
      const fHigh = e ? Math.min(5e9, (e.srfGhz * 1e9) / 4) : 1e8;
      return {
        out: "out",
        fHigh,
        highBand: PASSIVE_BAND,
        ops: [
          { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0, ac: 1 }, connections: { p: "in", n: "0" } },
          { op: "add_part", kind: "res", name: "RS", props: { value: 10, ...off }, connections: { p: "in", n: "la" } },
          { op: "add_part", kind: "res", name: "RL", props: { value: 10, ...off }, connections: { p: "out", n: "0" } },
          { op: "add_part", kind: "res", name: "RT", props: { value: "1Meg", ...off }, connections: { p: "ct", n: "0" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: pins({ plus: "la", minus: "out", centretap: "ct", substrate: "0" }) },
        ],
      };
    }
    case "diode": {
      // Forward biased by a current: the anode is `out`; the cathode (and a supply-side substrate) at a rail.
      const conn = pins({ anode: "out", cathode: "0", substrate: "0" });
      // An ESD diode to the supply rail has its substrate on the supply.
      for (const p of dev.pins) if ((p as { role?: string }).role === "substrate" && /vdd/i.test(p.name)) conn[p.name] = "vdd";
      return {
        out: "out",
        ops: [
          supply,
          { op: "add_part", kind: "isource", name: "IB", props: { dc: "10u", ac: 1e-6 }, connections: { p: "0", n: "out" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: conn },
        ],
      };
    }
    case "npn":
    case "pnp": {
      const n = dev.kind === "npn";
      return {
        out: "out",
        ops: [
          supply,
          { op: "add_part", kind: "isource", name: "IB", props: { dc: "10u", ac: 1e-6 }, connections: n ? { p: "vdd", n: "out" } : { p: "out", n: "0" } },
          { op: "add_device", name: "D1", device: dev.id, params: {}, connections: n ? pins({ collector: "out", base: "out", emitter: "0", substrate: "0" }) : pins({ emitter: "vdd", base: "out", collector: "out", substrate: "0" }) },
        ],
      };
    }
    default:
      return null;
  }
}

interface Figures {
  op: number;
  acLow: number;
  acHigh: number;
  noise: number;
  tranMean: number;
}

const varIndex = (p: PlotData, name: string) => p.vars.findIndex((v) => v.name.toLowerCase() === name.toLowerCase());
function figures(plots: PlotData[], out: string, fHigh = 1e8): Figures {
  const node = `v(${out})`;
  const op = plots.find((p) => p.points === 1 && varIndex(p, node) >= 0);
  const ac = plots.find((p) => p.imag && p.vars[0]?.type === "frequency" && varIndex(p, node) >= 0);
  const noise = plots.find((p) => varIndex(p, "onoise_spectrum") >= 0);
  const tran = plots.find((p) => p.vars[0]?.type === "time" && varIndex(p, node) >= 0);
  const magAt = (f: number) => {
    if (!ac) return NaN;
    const k = varIndex(ac, node);
    const fr = ac.data[0];
    let best = 0;
    for (let i = 0; i < fr.length; i++) if (Math.abs(Math.log(fr[i] / f)) < Math.abs(Math.log(fr[best] / f))) best = i;
    return Math.hypot(ac.data[k][best], ac.imag![k][best]);
  };
  const tranMean = (() => {
    if (!tran) return NaN;
    const col = tran.data[varIndex(tran, node)];
    let s = 0;
    for (const v of col) s += v;
    return s / col.length;
  })();
  const noiseAt = (() => {
    if (!noise) return NaN;
    const col = noise.data[varIndex(noise, "onoise_spectrum")];
    return col[Math.floor(col.length / 2)];
  })();
  return { op: op ? op.data[varIndex(op, node)][0] : NaN, acLow: magAt(1e3), acHigh: magAt(fHigh), noise: noiseAt, tranMean };
}

async function simulate(cell: Cell, project: Project, pdk: LoadedPdk, out: string, fHigh: number | undefined, pex?: "lumped" | "distributed") {
  const env = { pdk, project };
  const post = pex ? postLayout(cell, env, { pex }) : undefined;
  const plan = planRuns(cell, env, { corner: project.corner, engine: "ngspice", ...(post ? { transform: post.transform } : {}) });
  const plots: PlotData[] = [];
  for (const run of plan.runs) plots.push(...(await runPlannedHeadless(run, pdk, "ngspice")).plots);
  return figures(plots, out, fHigh);
}

/** Within a tolerance for what wiring adds: a few per cent and a floor, never a factor. */
function near(pre: number, post: number, rel: number, abs: number) {
  return Number.isFinite(pre) && Number.isFinite(post) && Math.abs(post - pre) <= rel * Math.abs(pre) + abs;
}

for (const id of ids) {
  const pdk = loadPdk(id) as LoadedPdk;
  const devices = pdk.devices.filter((d) => pdk.layout?.devices?.[d.id] && (!only || only.has(d.id)));
  test(`[${id}] every laid-out device keeps its op, AC, noise and transient figures through lumped and distributed extraction`, { timeout: 1_800_000 }, async () => {
    const problems: string[] = [];
    let ran = 0;
    for (const dev of devices) {
      const c = circuitFor(dev, pdk);
      if (!c) {
        problems.push(`${dev.id}: no matrix circuit for a ${dev.kind}`);
        continue;
      }
      const empty: Project = { format: "latchworks.project/0", name: "matrix", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
      const made = patchProject(empty, "top", c.ops, pdk, { allowErrors: true });
      if (!made.ok) {
        problems.push(`${dev.id}: the circuit was refused: ${made.errors.join("; ")}`);
        continue;
      }
      let project = made.project;
      let cell = project.cells[0];
      const nets = connectivity(cell, { pdk, project }).nets.filter((n) => !n.isGround).map((n) => n.name);
      const defs = analysisDefaults(cell, pdk, nets);
      const input = cell.parts.find((p) => p.name === "VIN" || p.name === "IB")!.name;
      cell = { ...cell, sim: { ...cell.sim, op: true, tran: true, stop: 2e-6, step: 2e-9, ac: { ...defs.ac(), input, points: 20 }, noise: { ...defs.noise(), output: c.out, input, points: 5 } } };
      project = { ...project, cells: [cell] };
      let pre: Figures;
      try {
        pre = await simulate(cell, project, pdk, c.out, c.fHigh);
      } catch (e) {
        problems.push(`${dev.id}: the schematic run failed: ${(e as Error).message.split("\n")[0]}`);
        continue;
      }
      for (const [k, v] of Object.entries(pre)) if (!Number.isFinite(v)) problems.push(`${dev.id}: schematic ${k} is ${v}`);
      if (process.env.LATCHWORKS_MATRIX_VERBOSE) console.log(dev.id, JSON.stringify(pre));
      for (const pex of ["lumped", "distributed"] as const) {
        let post: Figures;
        try {
          post = await simulate(cell, project, pdk, c.out, c.fHigh, pex);
        } catch (e) {
          problems.push(`${dev.id} ${pex}: the post-layout run failed: ${(e as Error).message.split("\n")[0]}`);
          continue;
        }
        const say = (k: keyof Figures) => `${dev.id} ${pex}: ${k} ${pre[k].toPrecision(4)} → ${post[k].toPrecision(4)}`;
        // A transistor's drawn SA/SB (LOD stress, which the schematic leaves out) and its contacts'
        // resistance move V_GS by millivolts: within the same few per cent as any other device.
        if (!near(pre.op, post.op, 0.05, 0.02)) problems.push(say("op"));
        if (!near(pre.tranMean, post.tranMean, 0.05, 0.02)) problems.push(say("tranMean"));
        if (!near(pre.acLow, post.acLow, 0.12, 1e-6)) problems.push(say("acLow"));
        // At fHigh the wiring's C may move an active device's pole: a factor of two either way at most.
        const band = c.highBand ?? 2;
        if (!(post.acHigh <= pre.acHigh * band + 1e-6 && post.acHigh >= pre.acHigh / band - 1e-6)) problems.push(say("acHigh"));
        if (!(post.noise <= pre.noise * 2 + 1e-12 && post.noise >= pre.noise / 2 - 1e-12)) problems.push(say("noise"));
      }
      ran++;
    }
    assert.ok(ran > 0, "no device ran");
    assert.deepEqual(problems, [], `\n${problems.join("\n")}`);
  });
}

// The wrapper slice: a five-transistor OTA with a symmetry constraint, generated on each floorplan,
// put in each wrapper its package offers (a pad ring, a shuttle harness), then regenerated on another
// floorplan (the new core goes back in the same ring or harness: rewrapCore), its digest read, and
// the built-in DRC and LVS clean at every step. With signoff tools on PATH (or bundled), the foundry
// decks run once per wrapper; without them that part is skipped unless LATCHWORKS_SIGNOFF_REQUIRED=1.

const FLOORPLANS = ["row", "2d-rows", "symmetric"] as const;

function otaOps(pdk: LoadedPdk): PatchOp[] {
  const nm = pdk.devices.find((d) => d.kind === "nmos")!;
  const pm = pdk.devices.find((d) => d.kind === "pmos")!;
  const l = (d: PdkDevice) => Math.max(0.5, d.params.l?.min ?? 0.5);
  const sz = (d: PdkDevice, w: number) => ({ w: Math.max(w, d.params.w?.min ?? w), l: l(d) });
  const vddNet = "vdd";
  return [
    { op: "add_part", kind: "pin", name: "inp", props: { dir: "in" }, connections: { p: "inp" } },
    { op: "add_part", kind: "pin", name: "inn", props: { dir: "in" }, connections: { p: "inn" } },
    { op: "add_part", kind: "pin", name: "vb", props: { dir: "in" }, connections: { p: "vb" } },
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" }, connections: { p: "out" } },
    { op: "add_device", name: "M1", device: nm.id, params: sz(nm, 2), connections: { d: "x", g: "inp", s: "tail", b: "0" } },
    { op: "add_device", name: "M2", device: nm.id, params: sz(nm, 2), connections: { d: "out", g: "inn", s: "tail", b: "0" } },
    { op: "add_device", name: "M3", device: pm.id, params: sz(pm, 4), connections: { d: "x", g: "x", s: vddNet, b: vddNet } },
    { op: "add_device", name: "M4", device: pm.id, params: sz(pm, 4), connections: { d: "out", g: "x", s: vddNet, b: vddNet } },
    { op: "add_device", name: "M5", device: nm.id, params: sz(nm, 4), connections: { d: "tail", g: "vb", s: "0", b: "0" } },
  ] as PatchOp[];
}

async function toolCall(server: unknown, name: string, args: Record<string, unknown>) {
  const { handleJsonRpc } = await import("../tools/mcp-server.ts");
  const r = (await handleJsonRpc(server as never, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } as never)) as { result: { isError?: boolean; structuredContent?: any; content: { text?: string }[] } };
  return { isError: !!r.result.isError, json: r.result.structuredContent, text: r.result.content.map((c) => c.text ?? "").join(" ") };
}

for (const id of ids) {
  const pdk = loadPdk(id) as LoadedPdk;
  const wrappers = [
    ...(pdk.layout?.padRing ? ["pad_ring"] : []),
    ...(Object.keys(pdk.layout?.harnesses ?? {}).length ? ["harness"] : []),
  ];
  test(`[${id}] an OTA on every floorplan, in every wrapper (${wrappers.join(", ") || "none"}), regenerated in place, stays clean`, { timeout: 3_600_000 }, async () => {
    const { createMcpServer } = await import("../tools/mcp-server.ts");
    const empty: Project = { format: "latchworks.project/0", name: "wrap", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
    const made = patchProject(empty, "ota", otaOps(pdk), pdk, { allowErrors: true });
    assert.equal(made.ok, true, made.errors.join("; "));
    const problems: string[] = [];
    const clean = (where: string, r: { isError: boolean; json: any; text: string }) => {
      if (r.isError) return void problems.push(`${where}: ${r.text.slice(0, 300)}`);
      if (r.json.drc && r.json.drc.violations) problems.push(`${where}: built-in DRC ${r.json.drc.violations}: ${(r.json.drc.first ?? []).join("; ")}`);
      if (r.json.lvs && !r.json.lvs.clean) problems.push(`${where}: built-in LVS ${r.json.lvs.summary}`);
    };
    for (const fp of FLOORPLANS) {
      for (const wrap of ["none", ...wrappers]) {
        const server = await createMcpServer({ project: made.project, appLink: false, log: () => {} } as never);
        const at = `${fp} ${wrap}`;
        const cons = await toolCall(server, "set_layout_constraints", { cell: "ota", action: "replace", constraints: [{ kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"]], selfSymmetric: ["M5"] }] });
        if (cons.isError) problems.push(`${at} constraints: ${cons.text}`);
        const gen = await toolCall(server, "generate_and_verify_layout", { cell: "ota", floorplan: fp, pex: false, save: true });
        clean(`${at} generate`, gen);
        if (fp === "symmetric" && !gen.isError && !(gen.json?.constraints?.total > 0 && gen.json.constraints.passing === gen.json.constraints.total))
          problems.push(`${at}: symmetric floorplan breaks its constraint: ${JSON.stringify(gen.json.constraints.findings)}`);
        if (wrap !== "none") {
          const placed = await toolCall(server, wrap, { cell: "ota", op: wrap === "pad_ring" ? "generate" : "place", save: true });
          clean(`${at} ${wrap}`, placed);
        }
        // Regenerated on the next floorplan: the core goes back in its ring or harness.
        const next = FLOORPLANS[(FLOORPLANS.indexOf(fp) + 1) % FLOORPLANS.length];
        const again = await toolCall(server, "generate_and_verify_layout", { cell: "ota", floorplan: next, pex: false, save: true });
        clean(`${at} regenerate as ${next}`, again);
        // Back in its ring or harness, the core still keeps the symmetry it was drawn for.
        if (next === "symmetric" && !again.isError && !(again.json?.constraints?.total > 0 && again.json.constraints.passing === again.json.constraints.total))
          problems.push(`${at} regenerate as ${next}: the rewrapped core breaks its constraint: ${JSON.stringify(again.json.constraints.findings)}`);
        if (wrap !== "none" && !again.json?.layout?.placedIn) problems.push(`${at}: regenerated core left its ${wrap}: ${again.json?.layout?.notPlacedIn ?? "no note"}`);
        const saved = (server as { store: { read(): Project } }).store.read().cells.find((c) => c.name === "ota")!.layout;
        if (wrap === "pad_ring" && !saved?.chip) problems.push(`${at}: the saved layout lost its pad ring`);
        if (wrap === "harness" && !saved?.harness) problems.push(`${at}: the saved layout lost its harness`);
        if (process.env.LATCHWORKS_MATRIX_VERBOSE) console.log(at, "→", next, JSON.stringify({ gen: gen.json?.layout && { w: gen.json.layout.widthUm, h: gen.json.layout.heightUm, drc: gen.json.drc?.violations, lvs: gen.json.lvs?.clean }, again: again.json?.layout?.placedIn, drc: again.json?.drc?.violations, lvs: again.json?.lvs?.clean, chip: !!saved?.chip, harness: !!saved?.harness }));
        const digest = await toolCall(server, "inspect_layout_digest", { cell: "ota" });
        if (digest.isError) problems.push(`${at} digest: ${digest.text.slice(0, 300)}`);
        // The foundry decks once per wrapper, on the regenerated layout (the core of the last
        // floorplan): every check clean, or missing tools said so (a failure when they are required).
        if (fp === "2d-rows" && !process.env.LATCHWORKS_SKIP_SIGNOFF) {
          const so = await toolCall(server, "generate_and_verify_layout", { cell: "ota", floorplan: next, pex: false, signoff: true });
          if (so.isError) problems.push(`${at} signoff: ${so.text.slice(0, 300)}`);
          else if (!((so.json?.signoff ?? []) as unknown[]).length) problems.push(`${at} signoff: no deck ran or was reported missing`);
          for (const r of (so.json?.signoff ?? []) as { check: string; status: string; clean: boolean; summary: string; findings: { rule: string; message: string }[] }[]) {
            if (r.status === "missing") {
              if (process.env.LATCHWORKS_SIGNOFF_REQUIRED === "1") problems.push(`${at} ${r.check}: ${r.summary}`);
              continue;
            }
            if (!r.clean) problems.push(`${at} ${r.check}: ${r.summary} ${r.findings.slice(0, 4).map((f) => `${f.rule}: ${f.message}`).join("; ")}`);
          }
        }
      }
    }
    assert.deepEqual(problems, [], `\n${problems.join("\n")}`);
  });
}
