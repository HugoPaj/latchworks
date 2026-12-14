// Proves the bundled KLayout (strmrun, with klayout_batch_prelude.rb standing in for
// RBA::Application) gives the same results as a full KLayout run as `klayout -b`: every PDK's
// KLayout decks (DRC, LVS, antenna, density) run twice on the same layouts, and the two
// reports must agree on status, clean, the number of findings per rule and the findings
// themselves. The layouts include ones with findings (a spacing error, an LVS mismatch, an
// antenna, a sparse die), so a difference would show. Exits 1 naming the PDK, deck, case and rule
// of every difference.
//
//   node tools/compare-klayout.ts --reference /usr/bin/klayout [pdk-id ...] [--json out.json]
//
// The bundled copy is the one core/signoff-tools.ts finds (LATCHWORKS_SIGNOFF_TOOLS, the app's
// resources, or the setup cache); the reference is the given program, run with KLayout's own
// batch arguments.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { generateLayoutFromCell } from "../core/layout.ts";
import { addFill } from "../core/fill.ts";
import { densityRules } from "../core/density.ts";
import { listPdkIds, loadPdk, techDir } from "../core/pdk-node.ts";
import { runSignoffJob, toolLaunch } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks } from "../core/signoff.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import type { LayoutCell } from "../core/layout-types.ts";
import type { Pdk } from "../core/pdk.ts";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const reference = opt("--reference");
const jsonOut = opt("--json");
if (!reference) {
  console.error("Give the full KLayout to compare with: --reference /usr/bin/klayout");
  process.exit(2);
}
const ids = args.length ? args : listPdkIds();

/** The result of one run, as compared: everything a user sees of it except the wording. */
interface Outcome {
  status: string;
  clean: boolean;
  perRule: Record<string, number>;
  findings: string[];
  summary: string;
}

function outcome(rep: ReturnType<typeof readSignoffRun>): Outcome {
  const perRule: Record<string, number> = {};
  for (const f of rep.findings) perRule[f.rule] = (perRule[f.rule] ?? 0) + 1;
  return { status: rep.status, clean: rep.clean, perRule, findings: rep.findings.map((f) => `${f.rule}: ${f.message}`).sort(), summary: rep.summary };
}

function runWith(kind: "bundled" | "reference", pdk: Pdk, check: string, layout: LayoutCell, circuit: Circuit) {
  if (kind === "reference") process.env.LATCHWORKS_KLAYOUT = reference!;
  else delete process.env.LATCHWORKS_KLAYOUT;
  const launch = toolLaunch("klayout");
  const want = kind === "reference" ? "env" : "bundled";
  if (launch?.source !== want) throw new Error(`The ${kind} KLayout was not found (got ${launch?.source ?? "none"}: ${launch?.program ?? ""}). Install the packs with npm run setup, or check --reference.`);
  const job = buildSignoffJob(check as never, { pdk, layout, circuit });
  // Both copies of KLayout run every time: this compares the programs, so no earlier result stands in.
  const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), cache: false }));
  return { rep, out: outcome(rep) };
}

const refVersion = execFileSync(reference, ["-v"], { encoding: "utf8" }).trim();
const bundled = (delete process.env.LATCHWORKS_KLAYOUT, toolLaunch("klayout"));
console.log(`reference: ${reference} (${refVersion})`);
console.log(`bundled:   ${bundled?.program} (KLayout ${bundled?.version}, ${bundled?.source})`);
if (!refVersion.includes(bundled?.version ?? "?")) {
  console.error(`The reference is ${refVersion}, the bundled copy KLayout ${bundled?.version}: compare the same version.`);
  process.exit(2);
}

const rows: { pdk: string; deck: string; case: string; bundled: Outcome; reference: Outcome; same: boolean; differences: string[] }[] = [];
for (const id of ids) {
  const pdk = loadPdk(id);
  const checks = signoffChecks(pdk).filter((c) => c.tools.length && c.tools.every((t) => t === "klayout"));
  if (!checks.length) continue;
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const lam = layout.lambda, y = layout.bbox.y2 + 20 * lam;
  // The cases of test/signoff-engine.test.ts: two metal-1 wires of different nets 20 nm apart,
  // a schematic n-transistor twice as wide as the one drawn, a gate on a 400 µm metal-1 wire,
  // and the bare inverter in a 120 µm die before and after fill.
  const spacing: LayoutCell = { ...layout, shapes: [...layout.shapes, { id: "ea", layer: "MET1", x1: 0, y1: y, x2: 40 * lam, y2: y + 4 * lam, net: "ea" }, { id: "eb", layer: "MET1", x1: 0, y1: y + 4 * lam + 20, x2: 40 * lam, y2: y + 8 * lam + 20, net: "eb" }] };
  const wider: Circuit = { ...circuit, instances: circuit.instances.map((i) => ("device" in i && i.device === pdk.defaultDevices.nmos ? { ...i, params: { ...i.params, w: Number(i.params?.w ?? 1) * 2 } } : i)) };
  const gateCut = layout.shapes.find((s) => s.layer === "CONT" && layout.shapes.some((p) => p.layer === "POLY" && p.x1 <= s.x1 && p.x2 >= s.x2 && p.y1 <= s.y1 && p.y2 >= s.y2))!;
  const pad = layout.shapes.find((s) => s.layer === "MET1" && s.x1 <= gateCut.x1 && s.x2 >= gateCut.x2 && s.y1 <= gateCut.y1 && s.y2 >= gateCut.y2)!;
  const wire = { id: "antenna-wire", layer: "MET1" as const, x1: pad.x1, y1: pad.y1, x2: pad.x1 + 400_000, y2: pad.y1 + Math.max(2000, pad.y2 - pad.y1), net: pad.net };
  const antenna: LayoutCell = { ...layout, shapes: [...layout.shapes, wire], bbox: { ...layout.bbox, x2: Math.max(layout.bbox.x2, wire.x2) } };
  const b = layout.bbox, cx = Math.round((b.x1 + b.x2) / 2000) * 1000, cy = Math.round((b.y1 + b.y2) / 2000) * 1000;
  const filled = densityRules(pdk).some(([, r]) => r.fill) ? addFill(layout, pdk, { area: { x1: cx - 60_000, y1: cy - 60_000, x2: cx + 60_000, y2: cy + 60_000 } }).layout : null;

  for (const c of checks) {
    const cases: [string, LayoutCell, Circuit][] = [["inverter", layout, circuit]];
    if (c.kind === "drc") cases.push(["spacing error", spacing, circuit]);
    if (c.kind === "lvs") cases.push(["wider schematic transistor", layout, wider]);
    if (c.kind === "antenna") cases.push(["gate on a long wire", antenna, circuit]);
    if (c.kind === "density" && filled) cases.push(["filled 120 µm die", filled, circuit]);
    for (const [what, l, circ] of cases) {
      const r = runWith("reference", pdk, c.check, l, circ);
      const s = runWith("bundled", pdk, c.check, l, circ);
      const differences: string[] = [];
      if (s.out.status !== r.out.status) differences.push(`status: bundled ${s.out.status}, klayout -b ${r.out.status}`);
      if (s.out.clean !== r.out.clean) differences.push(`clean: bundled ${s.out.clean}, klayout -b ${r.out.clean}`);
      for (const rule of new Set([...Object.keys(s.out.perRule), ...Object.keys(r.out.perRule)])) {
        if ((s.out.perRule[rule] ?? 0) !== (r.out.perRule[rule] ?? 0)) differences.push(`rule ${rule}: bundled ${s.out.perRule[rule] ?? 0}, klayout -b ${r.out.perRule[rule] ?? 0} findings`);
      }
      if (JSON.stringify(s.out.findings) !== JSON.stringify(r.out.findings) && !differences.some((d) => d.startsWith("rule"))) differences.push("the findings' messages differ");
      if (s.out.status !== "ran") differences.push(`bundled did not run: ${s.out.summary}\n${s.rep.log.slice(-2000)}`);
      if (r.out.status !== "ran") differences.push(`klayout -b did not run: ${r.out.summary}\n${r.rep.log.slice(-2000)}`);
      if (/get_config|not available in Latchworks' batch KLayout/.test(s.rep.log)) differences.push(`the deck asked the RBA::Application stand-in for more than it has:\n${s.rep.log.split("\n").filter((x) => /get_config|batch KLayout/.test(x)).join("\n")}`);
      const same = differences.length === 0;
      rows.push({ pdk: id, deck: c.title, case: what, bundled: s.out, reference: r.out, same, differences });
      const rules = Object.entries(s.out.perRule).map(([k, v]) => `${k}×${v}`).join(", ") || "no findings";
      console.log(`${same ? "same" : "DIFFERENT"}  [${id}] ${c.title}, ${what}: ${s.out.status}, ${s.out.clean ? "clean" : "not clean"}, ${rules}`);
      for (const d of differences) console.log(`    ${d}`);
    }
  }
}

if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ reference: refVersion, bundled: bundled?.program, rows }, null, 2) + "\n");
const differ = rows.filter((r) => !r.same);
// Cases built to have findings must have them, or the comparison would prove nothing.
const empty = rows.filter((r) => r.case !== "inverter" && r.case !== "filled 120 µm die" && r.reference.clean);
for (const r of empty) console.log(`NO FINDINGS  [${r.pdk}] ${r.deck}, ${r.case}: klayout -b found nothing, so this case does not test the comparison`);
console.log(`${rows.length} runs compared: ${rows.length - differ.length} the same, ${differ.length} different.`);
if (differ.length || empty.length || !rows.length) process.exit(1);
