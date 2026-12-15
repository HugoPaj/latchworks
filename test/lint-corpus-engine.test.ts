// A corpus of circuit idioms run through the checks, the analog lint and the motif detector on every
// PDK: each good circuit (every starter template, a five-transistor OTA in unity gain, an inverter
// driven by a clock) must come back with no check error or warning (an ideal part inside the cell
// aside), no lint warning or error and the motifs it is built of; and each one-fault variant of
// them must be flagged by exactly the rule the fault breaks. False positives on good designs are as
// much a failure here as a fault missed. Needs ngspice and the PDKs' models (npm run setup).

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { describeCircuit } from "../core/agent-motifs.ts";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { runChecks } from "../core/model/checks.ts";
import { STARTER_TEMPLATES, templateProject } from "../core/model/templates.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { findNgspice } from "../core/ngspice.ts";
import type { PdkDevice } from "../core/pdk.ts";
import { listPdkIds, loadPdk, modelsDir, type LoadedPdk } from "../core/pdk-node.ts";
import { createMcpServer, handleJsonRpc } from "../tools/mcp-server.ts";

let ngspice = false;
try {
  findNgspice();
  ngspice = true;
} catch {
  ngspice = false;
}
const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const installed = (pdk: LoadedPdk) => existsSync(modelsDir(pdk)) || existsSync(join(pdk.dataDir, "models"));

interface Finding {
  severity: string;
  rule: string;
  device?: string;
  message: string;
}

async function lint(project: Project, cell: string): Promise<Finding[]> {
  const server = await createMcpServer({ project, appLink: false, log: () => {} } as Parameters<typeof createMcpServer>[0]);
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_analog_lint", arguments: { cell, layout: false } } })) as { result: { isError?: boolean; structuredContent?: { findings: Finding[] }; content: { text?: string }[] } };
  assert.ok(!r.result.isError, r.result.content.map((c) => c.text).join(" "));
  return r.result.structuredContent!.findings;
}

const serious = (f: { severity: string }) => f.severity === "warning" || f.severity === "error";
const show = (fs: Finding[]) => fs.map((f) => `${f.severity} ${f.rule}${f.device ? `@${f.device}` : ""}: ${f.message}`).join("\n");

/** What each starter template is built of, by motif type and devices (the order is the detector's). */
const TEMPLATE_MOTIFS: Record<string, string[]> = {
  miller_opamp: ["current_mirror:M5,M6,M8", "current_mirror:M3,M4", "diff_pair:M1,M2,M6", "feedback:M1,M4,M7", "feedback:CC,RZ"],
  folded_cascode: ["current_mirror:MB1,MB2,MB4,M0", "current_mirror:MB3,MB6,M3,M4", "diff_pair:M1,M2,M0", "cascode:M3,M5", "cascode:M4,M6", "cascode:M9,M7", "cascode:M10,M8"],
  ring_vco: ["cmos_inverter:MN1,MP1", "cmos_inverter:MN5,MP5", "feedback:MN1,MN2,MN3,MN4,MN5"],
  strongarm: ["diff_pair:M1,M2,M0", "cmos_inverter:M3,M5", "cmos_inverter:M4,M6", "cross_coupled:M5,M6", "cross_coupled:M3,M4"],
  ldo: ["feedback:R1"],
  rf_lna: ["cascode:M1,M2"],
  rf_lc_vco: ["cmos_inverter:M1,M3", "cmos_inverter:M2,M4", "cross_coupled:M3,M4", "cross_coupled:M1,M2"],
  rf_mixer: ["diff_pair:M2,M3,M1"],
  rf_pa: ["cascode:M1,M2"],
};
/** Motifs a template must not show (a latch's NMOS with the opposite PMOS, a tank called feedback). */
const NOT_MOTIFS: Record<string, string[]> = {
  strongarm: ["cross_coupled:M5,M4", "cross_coupled:M6,M3", "cross_coupled:M4,M5", "cross_coupled:M3,M6"],
  rf_lc_vco: ["cross_coupled:M3,M2", "cross_coupled:M4,M1", "cross_coupled:M2,M3", "cross_coupled:M1,M4", "feedback:CT", "feedback:CV1"],
};

const motifKeys = (project: Project, cell: Cell, pdk: LoadedPdk) => describeCircuit(project, cell, { pdk, project }).motifs.map((m) => `${m.type}:${m.devices.join(",")}`);

const mosOf = (pdk: LoadedPdk, kind: "nmos" | "pmos") => pdk.devices.find((d) => d.id === pdk.defaultDevices[kind]) ?? pdk.devices.find((d) => d.kind === kind)!;
const sized = (d: PdkDevice, w: number, l = 0.5) => ({ w: Math.max(w, d.params.w?.min ?? w), l: Math.max(l, d.params.l?.min ?? l) });
const vddOf = (pdk: LoadedPdk) => pdk.supplies[pdk.defaultSupply].nominal;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** A five-transistor OTA in unity gain (the output on the inverting input, M2's gate), biased by a diode from a reference current. */
function otaOps(pdk: LoadedPdk): PatchOp[] {
  const nm = mosOf(pdk, "nmos"), pm = mosOf(pdk, "pmos");
  const vdd = vddOf(pdk);
  return [
    { op: "add_device", name: "M1", device: nm.id, params: sized(nm, 4), connections: { d: "x", g: "inp", s: "tail", b: "0" } },
    { op: "add_device", name: "M2", device: nm.id, params: sized(nm, 4), connections: { d: "out", g: "out", s: "tail", b: "0" } },
    { op: "add_device", name: "M3", device: pm.id, params: sized(pm, 8), connections: { d: "x", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M4", device: pm.id, params: sized(pm, 8), connections: { d: "out", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M5", device: nm.id, params: sized(nm, 4, 1), connections: { d: "tail", g: "nb", s: "0", b: "0" } },
    { op: "add_device", name: "M6", device: nm.id, params: sized(nm, 2, 1), connections: { d: "nb", g: "nb", s: "0", b: "0" } },
    { op: "add_part", kind: "isource", name: "IB", props: { dc: 10e-6 }, connections: { p: "vdd", n: "nb" } },
    { op: "add_part", kind: "vsource", name: "VP", props: { dc: r3(0.6 * vdd) }, connections: { p: "inp", n: "0" } },
    { op: "add_part", kind: "cap", name: "CL", props: { value: 1e-12, offChip: true }, connections: { p: "out", n: "0" } },
  ];
}

/** An inverter driven by a clock, loaded by a capacitor. */
function inverterOps(pdk: LoadedPdk): PatchOp[] {
  const nm = mosOf(pdk, "nmos"), pm = mosOf(pdk, "pmos");
  const vdd = vddOf(pdk);
  return [
    { op: "add_device", name: "MN", device: nm.id, params: sized(nm, 1, 0), connections: { d: "y", g: "a", s: "0", b: "0" } },
    { op: "add_device", name: "MP", device: pm.id, params: sized(pm, 2, 0), connections: { d: "y", g: "a", s: "vdd", b: "vdd" } },
    { op: "add_part", kind: "vsource", name: "VA", props: { pulse: { v1: 0, v2: vdd, delay: 1e-9, rise: 100e-12, fall: 100e-12, width: 5e-9, period: 10e-9 } }, connections: { p: "a", n: "0" } },
    { op: "add_part", kind: "cap", name: "CY", props: { value: 20e-15, offChip: true }, connections: { p: "y", n: "0" } },
  ];
}

function build(pdk: LoadedPdk, name: string, ops: PatchOp[], tran = false, allowErrors = false): Project {
  const empty: Project = { format: "latchworks.project/0", name, pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const r = patchProject(empty, name, ops, pdk, { createIfMissing: true, allowErrors });
  assert.equal(r.ok, true, `${name}: ${r.errors.join("; ")}`);
  const cell = r.project.cells[0];
  cell.sim = { ...cell.sim, op: true, ...(tran ? { tran: true, stop: 30e-9, step: 10e-12 } : {}) };
  return r.project;
}

/** Ops with one changed by `edit` (by name). */
const withOp = (ops: PatchOp[], name: string, edit: (op: PatchOp & { name: string }) => PatchOp): PatchOp[] => ops.map((o) => ("name" in o && o.name === name ? edit(o as PatchOp & { name: string }) : o));

for (const id of ids) {
  const pdk = loadPdk(id);
  const skip = !ngspice ? "ngspice is not installed" : !installed(pdk) ? `${id}'s models are not installed (npm run setup)` : false;

  test(`[${id}] every starter template: no check or lint warning, and the motifs it is built of`, { skip }, async () => {
    for (const t of STARTER_TEMPLATES) {
      const project = templateProject(t.id, pdk);
      const cell = project.cells[0];
      const checks = runChecks(cell, { pdk, project }).filter((i) => (i.severity === "error" || i.severity === "warning") && i.id !== "no-layout");
      assert.deepEqual(checks.map((i) => `${i.id}: ${i.title}`), [], `${t.id}: checks`);
      const findings = (await lint(project, cell.name)).filter(serious);
      assert.equal(findings.length, 0, `${t.id}: lint\n${show(findings)}`);
      const motifs = motifKeys(project, cell, pdk);
      for (const want of TEMPLATE_MOTIFS[t.id] ?? []) assert.ok(motifs.includes(want), `${t.id}: ${want} among ${motifs.join(" ")}`);
      for (const not of NOT_MOTIFS[t.id] ?? []) assert.ok(!motifs.includes(not), `${t.id}: not ${not} (${motifs.join(" ")})`);
    }
  });

  test(`[${id}] a five-transistor OTA and a clocked inverter: clean, with their motifs`, { skip }, async () => {
    const ota = build(pdk, "ota", otaOps(pdk));
    assert.deepEqual((await lint(ota, "ota")).filter(serious).map((f) => `${f.rule}@${f.device}: ${f.message}`), [], "OTA lint");
    const om = motifKeys(ota, ota.cells[0], pdk);
    for (const want of ["current_mirror:M3,M4", "current_mirror:M6,M5", "diff_pair:M1,M2,M5"]) assert.ok(om.includes(want), `${want} among ${om.join(" ")}`);
    assert.ok(!om.some((m) => m.startsWith("cascode")), `the tail under the pair is not a cascode: ${om.join(" ")}`);
    const inv = build(pdk, "inv", inverterOps(pdk), true);
    assert.deepEqual((await lint(inv, "inv")).filter(serious).map((f) => `${f.rule}@${f.device}: ${f.message}`), [], "inverter lint");
    assert.deepEqual(motifKeys(inv, inv.cells[0], pdk), ["cmos_inverter:MN,MP"]);
  });

  test(`[${id}] one fault each: the lint names the rule it breaks`, { skip }, async () => {
    const nm = mosOf(pdk, "nmos");
    const vdd = vddOf(pdk);
    const max = pdk.supplies[pdk.defaultSupply].max ?? vdd * 1.1;
    const base = otaOps(pdk);
    const faults: { name: string; ops: PatchOp[]; rule: string | RegExp; device?: string }[] = [
      { name: "a mismatched input pair", ops: withOp(base, "M2", (o) => ({ ...o, params: sized(nm, 8) }) as PatchOp), rule: "diffpair-size" },
      { name: "a mirror of two lengths", ops: withOp(base, "M5", (o) => ({ ...o, params: sized(nm, 4, 2) }) as PatchOp), rule: "mirror-l" },
      { name: "an NMOS bulk on its tail", ops: withOp(base, "M1", (o) => ({ ...o, connections: { d: "x", g: "inp", s: "tail", b: "tail" } }) as PatchOp), rule: "bulk-nmos", device: "M1" },
      { name: "an NMOS bulk on the supply", ops: withOp(base, "M1", (o) => ({ ...o, connections: { d: "x", g: "inp", s: "tail", b: "vdd" } }) as PatchOp), rule: "soa-dc-bulk-fwd", device: "M1" },
      // The input too low for the pair to leave its tail source any headroom.
      { name: "an input under the pair's reach", ops: withOp(base, "VP", (o) => ({ ...o, props: { dc: r3(0.25 * vdd) } }) as PatchOp), rule: /^(saturation|starved)$/, device: "M5" },
      { name: "a tail gate on nothing", ops: withOp(base, "M5", (o) => ({ ...o, connections: { d: "tail", g: "nf", s: "0", b: "0" } }) as PatchOp), rule: "floating-gate", device: "M5" },
      // An input driven below ground: the gate oxide stands it with no channel to screen the bulk.
      // (One driven as far above the rating is no fault: M1 then follows as a source follower, its
      // channel and tail a threshold under the gate, and no junction or oxide sees more than the supply.)
      { name: "an input far below ground", ops: withOp(base, "VP", (o) => ({ ...o, props: { dc: -r3(1.3 * max) } }) as PatchOp), rule: /^soa-dc-vg[sb]$/, device: "M1" },
    ];
    for (const f of faults) {
      const project = build(pdk, "ota", f.ops, false, true);
      const found = await lint(project, "ota");
      const hit = found.find((x) => serious(x) && (typeof f.rule === "string" ? x.rule === f.rule : f.rule.test(x.rule)) && (!f.device || x.device === f.device));
      assert.ok(hit, `${f.name}: ${f.rule}${f.device ? ` on ${f.device}` : ""} among\n${show(found)}`);
    }
    // The inverter driven past its rating in a transient: a supply-level pulse twice too high.
    const hot = build(pdk, "inv", withOp(inverterOps(pdk), "VA", (o) => ({ ...o, props: { pulse: { v1: 0, v2: r3(1.5 * max), delay: 1e-9, rise: 100e-12, fall: 100e-12, width: 5e-9, period: 10e-9 } } }) as PatchOp), true, true);
    const tran = await lint(hot, "inv");
    assert.ok(tran.some((x) => serious(x) && /^soa-tran-vg/.test(x.rule)), `an overdriven gate:\n${show(tran)}`);
  });
}
