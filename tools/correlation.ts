// Correlation proof: the built-in DRC, LVS and PEX against Magic, KLayout and Netgen running
// each PDK's own decks, on every starter circuit, on deliberately broken layouts, and on the
// compositions the starters do not reach: two placed blocks (hierarchy), an OTA on the symmetric
// floorplan, a MIM capacitor on a wide net, and the OTA in each wrapper its package offers (pad
// ring, shuttle harness). Writes
// docs/correlation.md and exits non-zero when a verdict differs or a capacitance ratio leaves
// the tolerance on a foundry-proven layout (unless the difference is listed below with why).
//
//   node tools/correlation.ts [--out docs/correlation.md] [--pdks sky130,ihp-sg13g2] [--circuits a,b] [--no-write]
//
// --circuits keeps only the named circuits (with --no-write, to check a few quickly).
//
// Needs the decks (`npm run setup`) and magic, klayout and netgen on PATH (or
// LATCHWORKS_MAGIC / LATCHWORKS_KLAYOUT / LATCHWORKS_NETGEN). A tool that is not installed
// fails the run (exit 2) unless --allow-missing is given; its columns then say "not installed".

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exportGds, generateLayoutFromCell, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import type { LayoutConstraint } from "../core/layout-constraints.ts";
import { generatePadRing, suggestPads } from "../core/pad-ring.ts";
import { placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { supplyNets } from "../core/layout-supply-pins.ts";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { deviceSignoff } from "../core/device-offer.ts";
import type { Circuit } from "../core/netlist.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { listPdkIds, loadPdk, techDir, type LoadedPdk } from "../core/pdk-node.ts";
import { detectTool, runSignoffJob } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, signoffCellName, signoffChecks, unprovenDevices, type SignoffCheck, type SignoffJob } from "../core/signoff.ts";
import {
  builtinCoupling,
  builtinNetCaps,
  compareCaps,
  compareCoupling,
  correlationFailures,
  injectDrcFault,
  judgeRow,
  laidOutCircuit,
  locatesFault,
  MAGIC_PEX_OUT,
  magicPexScript,
  parseMagicCaps,
  parseMagicCoupling,
  removeDevice,
  renderCorrelationMarkdown,
  resizeSchematicDevice,
  shortNets,
  type CorrelationRow,
  type DeckOutcome,
  type DrcFault,
  type KnownDifference,
} from "../core/correlation.ts";
import { inverterCell, nand2Cell } from "../app/src/model/examples.ts";
import { createTemplateCell, STARTER_TEMPLATES } from "../core/model/templates.ts";
import { layoutCircuit, toCircuit } from "../core/model/circuit.ts";
import type { Cell, Project } from "../core/model/types.ts";
import type { PdkDevice } from "../core/pdk.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const out = resolve(opt("--out") ?? join(root, "docs", "correlation.md"));
const pdkIds = opt("--pdks")?.split(",") ?? listPdkIds();
const write = !args.includes("--no-write");
const allowMissing = args.includes("--allow-missing");
const onlyCircuits = opt("--circuits")?.split(",");

/** Built-in total capacitance per net / Magic's, per net. */
const TOLERANCE = { lo: 0.5, hi: 2.0 };
/** Coupling between two nets: compared where Magic gives at least 0.5 fF, within the same band. */
const COUPLING = { lo: 0.5, hi: 2.0, minF: 0.5e-15 };

/**
 * Disagreements that are understood, each with the reason. A listed difference that goes
 * away fails the run too, so this list stays true.
 */
const KNOWN_DIFFERENCES: KnownDifference[] = [
  {
    pdk: "sky130",
    circuit: "mim_wide",
    check: "PEX",
    variant: "as generated",
    reference: "Magic PEX",
    why: "Magic's SKY130 extraction orders the MIM plane after the metals and counts the top plate's strap over the bottom plate again as coupling, which the capacitor's own model already holds (about 0.1 fF per µm² of plate); the built-in PEX leaves the plates to the model. The difference is that coupling between the plates' nets a and b, and so their totals.",
  },
  {
    pdk: "ihp-sg13g2",
    circuit: "rf_lc_vco",
    check: "PEX",
    variant: "as generated",
    reference: "Magic PEX",
    why: "Magic's IHP extraction counts the varactor's gate area and edges as poly-to-N-well coupling (its allpoly includes the varactor types), which the varactor's own model already holds; the built-in PEX leaves the gate to the model. Only the varactor's bulk net vtune differs (outn and outp agree).",
  },
  {
    pdk: "ihp-sg13g2",
    circuit: "ldo",
    check: "PEX",
    variant: "as generated",
    reference: "Magic PEX",
    why: "Magic's IHP extraction counts each transistor's gate against its own source and drain (its allpoly includes the FET types, so the gate's edges over the active area and the well become coupling), which the transistor model's overlap capacitance already holds; the built-in PEX leaves them to the model. The pairs out of tolerance are the pass PMOS's gate n1 against its source vdd and its drain vout, and so n1's total is low by the same amount; vdd / vout and every net's capacitance to ground agree.",
  },
];

// ---------- tools ----------

const tools = (["magic", "klayout", "netgen"] as const).map((t) => detectTool(t));
const missing = tools.filter((t) => !t.available).map((t) => t.name);
if (missing.length && !allowMissing) {
  console.error(`Not installed: ${missing.join(", ")}. Install Magic, KLayout and Netgen (or put them on PATH / set LATCHWORKS_MAGIC, LATCHWORKS_KLAYOUT, LATCHWORKS_NETGEN), run \`npm run setup\` for the decks, then run this again. Pass --allow-missing to write the table anyway.`);
  process.exit(2);
}

// ---------- circuits ----------

function starterCells(pdk: LoadedPdk): Cell[] {
  return [inverterCell(pdk), nand2Cell(pdk), ...STARTER_TEMPLATES.map((t) => createTemplateCell(t.id, pdk))];
}

function circuitOf(pdk: LoadedPdk, cell: Cell): Circuit {
  const project: Project = { format: "latchworks.project/0", name: cell.name, pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  return toCircuit(cell, { pdk, project }).circuit;
}

const DECK_NAME: Record<SignoffCheck, string> = { "drc-magic": "Magic DRC", "drc-klayout": "KLayout DRC", "lvs-netgen": "Netgen LVS", "lvs-klayout": "KLayout LVS", "antenna-magic": "Magic antenna", "antenna-klayout": "KLayout antenna", "density-klayout": "KLayout density", "pex-magic": "Magic PEX" };
const AS_DRAWN: Record<string, string> = { "lvs-netgen": "Netgen, schematic as drawn", "lvs-klayout": "KLayout LVS, schematic as drawn" };
const LVS_CHECKS: SignoffCheck[] = ["lvs-netgen", "lvs-klayout"];

function runDeck(pdk: LoadedPdk, check: SignoffCheck, layout: LayoutCell, circuit: Circuit) {
  const job = buildSignoffJob(check, { pdk, layout, circuit });
  return readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
}

function deckOutcome(pdk: LoadedPdk, check: SignoffCheck, layout: LayoutCell, circuit: Circuit, name = DECK_NAME[check]): DeckOutcome & { findings: { bbox?: { x1: number; y1: number; x2: number; y2: number } }[] } {
  if (!signoffChecks(pdk).some((c) => c.check === check)) return { name, status: "none", detail: "the PDK ships no deck for it", findings: [] };
  const rep = runDeck(pdk, check, layout, circuit);
  return { name, status: rep.status, clean: rep.clean, count: rep.findings.length, detail: rep.status === "ran" ? undefined : rep.summary, findings: rep.findings };
}

/** Magic's extraction of every capacitance, read back as totals per net. */
function magicPex(pdk: LoadedPdk, layout: LayoutCell): { outcome: DeckOutcome; caps?: Map<string, number>; coupling?: Map<string, number> } {
  const magic = pdk.layout?.signoff?.magic;
  if (!magic) return { outcome: { name: "Magic PEX", status: "none", detail: "the PDK ships no Magic tech file" } };
  const cell = signoffCellName(layout);
  // A sign-off job in all but name: the same runner fills in the tech folder and starts Magic.
  const job: SignoffJob = {
    check: "drc-magic",
    pdkId: pdk.id,
    title: "PEX with Magic",
    files: [{ name: `${cell}.gds`, base64: Buffer.from(exportGds(layout, { pdk })).toString("base64") }, { name: "pex.tcl", text: magicPexScript(cell) }],
    steps: [{ tool: "magic", args: ["-dnull", "-noconsole", "-rcfile", `{tech}/${magic.file}`, "pex.tcl"], env: { ...(magic.env ?? {}) } }],
    outputs: [MAGIC_PEX_OUT],
  };
  const run = runSignoffJob(job, { techDir: techDir(pdk) });
  if (run.techMissing) return { outcome: { name: "Magic PEX", status: "missing", detail: "tech files not installed" } };
  if (run.steps.some((s) => s.missing)) return { outcome: { name: "Magic PEX", status: "missing", detail: "magic not installed" } };
  const spice = run.outputs[MAGIC_PEX_OUT];
  if (!spice || run.steps.some((s) => s.code !== 0)) return { outcome: { name: "Magic PEX", status: "failed", detail: (run.steps[0]?.stderr ?? "").slice(-300) } };
  return { outcome: { name: "Magic PEX", status: "ran" }, caps: parseMagicCaps(spice), coupling: parseMagicCoupling(spice) };
}

// ---------- rows ----------

const rows: CorrelationRow[] = [];
const push = (row: Omit<CorrelationRow, "outcome" | "note">) => {
  const judged = judgeRow(row, KNOWN_DIFFERENCES);
  rows.push(judged);
  const refs = judged.references.map((r) => `${r.name}=${r.status === "ran" ? (r.clean ? "clean" : `${r.count}`) : r.status}`).join(" ");
  console.log(`${judged.pdk.padEnd(11)} ${judged.circuit.padEnd(15)} ${judged.check} ${judged.variant.padEnd(15)} built-in=${judged.builtin.clean === undefined ? judged.builtin.detail : judged.builtin.clean ? "clean" : judged.builtin.count} ${refs} -> ${judged.outcome}`);
};

/** The built-in LVS: its match on the laid-out devices (the row's verdict), and its whole verdict, which also counts chip parts with no layout. */
function lvsBuiltin(pdk: LoadedPdk, circuit: Circuit, layout: LayoutCell) {
  const r = runLvs(circuit, layout, { pdk });
  const count = r.missingInLayout.length + r.extraInLayout.length + r.paramMismatches.length + r.netMismatches.length;
  return { row: { clean: r.devicesMatch, count, detail: r.summary, unlaid: r.unlaid.chip.length }, whole: { clean: r.clean, count: count + r.unlaid.chip.length } };
}

const DRC_FAULTS: DrcFault[] = ["spacing", "width", "enclosure"];
const FAULT_CIRCUITS = new Set(["inverter", "nand2"]);

const drcChecks: SignoffCheck[] = ["drc-magic", "drc-klayout"];

/**
 * Every row of one design: DRC, LVS and (unless `pex: false`) PEX as generated, and with `faults`
 * the injected DRC and LVS faults. A wrapped layout (a pad ring or harness) has no PEX row: its
 * core is what the extraction takes, and the core alone has its own rows.
 */
function correlate(pdk: LoadedPdk, name: string, circuit: Circuit, layout: LayoutCell, opts: { faults?: boolean; pex?: boolean } = {}) {
    const id = pdk.id;
    const placeholders = unprovenDevices(pdk, layout);
    const base = { pdk: id, circuit: name, placeholders };

    // DRC as generated
    const drc = runDrc(layout);
    push({ ...base, check: "DRC", variant: "as generated", builtin: { clean: drc.length === 0, count: drc.length }, references: drcChecks.map((c) => deckOutcome(pdk, c, layout, circuit)) });

    // LVS as generated: each LVS deck on the laid-out devices, and on the whole chip schematic against the built-in whole verdict
    const laid = laidOutCircuit(circuit, layout);
    const lvs = lvsBuiltin(pdk, circuit, layout);
    push({
      ...base,
      check: "LVS",
      variant: "as generated",
      builtin: lvs.row,
      references: LVS_CHECKS.flatMap((c) => [deckOutcome(pdk, c, layout, laid), { ...deckOutcome(pdk, c, layout, circuit, AS_DRAWN[c]), against: lvs.whole }]),
    });

    // PEX
    if (opts.pex !== false) {
      const pex = extractParasiticSubckt(circuit, layout, { pdk });
      const ours = builtinNetCaps(pex, circuit.ground);
      const ref = magicPex(pdk, layout);
      const caps = ref.caps ? compareCaps(ours, ref.caps, TOLERANCE) : undefined;
      const coupling = ref.coupling ? compareCoupling(builtinCoupling(pex, circuit.ground), ref.coupling, COUPLING, COUPLING.minF) : undefined;
      const total = [...ours.values()].reduce((a, b) => a + b, 0);
      push({ ...base, check: "PEX", variant: "as generated", builtin: { detail: `${(total * 1e15).toFixed(1)} fF on ${ours.size} nets` }, references: [ref.outcome], caps, coupling });
    }

    if (!opts.faults) return;

    // Injected DRC faults: both sides must flag them, at the place they were drawn.
    for (const fault of DRC_FAULTS) {
      const inj = injectDrcFault(layout, fault);
      const v = runDrc(inj.layout);
      const ours = v.filter((x) => x.rule === inj.rule);
      push({
        ...base,
        check: "DRC",
        variant: fault,
        builtin: { clean: v.length === 0, count: v.length, located: locatesFault(ours, inj.where) },
        references: drcChecks.map((c) => {
          const o = deckOutcome(pdk, c, inj.layout, circuit);
          return { ...o, located: locatesFault(o.findings, inj.where) };
        }),
      });
    }

    // Injected LVS faults: both sides must report a mismatch.
    const mos = layout.devices.find((d) => d.kind === "nmos" || d.kind === "pmos");
    const lvsCases: [string, LayoutCell, Circuit][] = [];
    if (mos) lvsCases.push(["missing device", removeDevice(layout, mos.id), laid]);
    // A layout of placed blocks only (no device of its own): one block left out.
    const block = !mos ? layout.refs?.[0] : undefined;
    if (block) lvsCases.push(["missing block", { ...layout, refs: layout.refs!.filter((r) => r !== block) }, laid]);
    const shorted = shortNets(layout);
    if (shorted) lvsCases.push(["shorted net", shorted.layout, laid]);
    if (mos) lvsCases.push(["resized device", layout, resizeSchematicDevice(laid, mos.id)]);
    for (const [variant, l, c] of lvsCases) {
      push({ ...base, check: "LVS", variant, builtin: lvsBuiltin(pdk, c, l).row, references: LVS_CHECKS.map((check) => deckOutcome(pdk, check, l, c)) });
    }
}

// ---------- compositions ----------

const emptyProject = (pdk: LoadedPdk, name: string): Project => ({ format: "latchworks.project/0", name, pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] });

/** The project after `steps` (cell name, ops) in order, refusing loudly: a composition that does not build is a bug here. */
function build(pdk: LoadedPdk, steps: [string, PatchOp[]][]): Project {
  let project = emptyProject(pdk, steps[0][0]);
  for (const [cell, ops] of steps) {
    const r = patchProject(project, cell, ops, pdk);
    if (!r.ok) throw new Error(`building ${cell} on ${pdk.id}: ${r.errors.join("; ")}`);
    project = r.project;
  }
  return project;
}

const cellCircuit = (pdk: LoadedPdk, project: Project, name: string) => layoutCircuit(project.cells.find((c) => c.name === name)!, { pdk, project }).circuit;
const mosOf = (pdk: LoadedPdk, kind: "nmos" | "pmos") => pdk.devices.find((d) => d.id === pdk.defaultDevices[kind]) ?? pdk.devices.find((d) => d.kind === kind)!;
const sized = (d: PdkDevice, w: number) => ({ w: Math.max(w, d.params.w?.min ?? w), l: Math.max(0.5, d.params.l?.min ?? 0.5) });

function otaOps(pdk: LoadedPdk): PatchOp[] {
  const nm = mosOf(pdk, "nmos"), pm = mosOf(pdk, "pmos");
  return [
    ...["inp", "inn", "vb"].map((n): PatchOp => ({ op: "add_part", kind: "pin", name: n, props: { dir: "in" }, connections: { p: n } })),
    { op: "add_part", kind: "pin", name: "out", props: { dir: "out" }, connections: { p: "out" } },
    { op: "add_device", name: "M1", device: nm.id, params: sized(nm, 2), connections: { d: "x", g: "inp", s: "tail", b: "0" } },
    { op: "add_device", name: "M2", device: nm.id, params: sized(nm, 2), connections: { d: "out", g: "inn", s: "tail", b: "0" } },
    { op: "add_device", name: "M3", device: pm.id, params: sized(pm, 4), connections: { d: "x", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M4", device: pm.id, params: sized(pm, 4), connections: { d: "out", g: "x", s: "vdd", b: "vdd" } },
    { op: "add_device", name: "M5", device: nm.id, params: sized(nm, 4), connections: { d: "tail", g: "vb", s: "0", b: "0" } },
  ];
}

function inverterOps(pdk: LoadedPdk): PatchOp[] {
  const nm = mosOf(pdk, "nmos"), pm = mosOf(pdk, "pmos");
  return [
    { op: "add_part", kind: "pin", name: "a", props: { dir: "in" }, connections: { p: "a" } },
    { op: "add_part", kind: "pin", name: "y", props: { dir: "out" }, connections: { p: "y" } },
    { op: "add_device", name: "MN", device: nm.id, params: sized(nm, 1), connections: { d: "y", g: "a", s: "0", b: "0" } },
    { op: "add_device", name: "MP", device: pm.id, params: sized(pm, 2), connections: { d: "y", g: "a", s: "vdd", b: "vdd" } },
  ];
}

/** A signed-off device of a kind, with its package layout drawn as `shape` (a MIM capacitor's `mim`), if the package has one. */
function signedOff(pdk: LoadedPdk, kind: string, shape?: string): PdkDevice | undefined {
  return pdk.devices.find((d) => d.kind === kind && deviceSignoff(pdk, d.id).ready && (!shape || (pdk.layout?.devices?.[d.id] as Record<string, unknown> | undefined)?.[shape]));
}

const SYMMETRY: LayoutConstraint = { id: "S1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"]], selfSymmetric: ["M5"] };

/** Each composition the starters do not reach, with the rows to run on it. */
function compositions(pdk: LoadedPdk): { name: string; run: () => void }[] {
  const out: { name: string; run: () => void }[] = [];
  // Hierarchy: two placed inverter blocks in a chain, each a sub-cell of the parent's layout.
  out.push({
    name: "two_blocks",
    run: () => {
      const project = build(pdk, [
        ["inv", inverterOps(pdk)],
        ["chain", [
          { op: "add_part", kind: "pin", name: "a", props: { dir: "in" }, connections: { p: "a" } },
          { op: "add_part", kind: "pin", name: "y", props: { dir: "out" }, connections: { p: "y" } },
          { op: "add_part", kind: "block", name: "X1", props: { cell: "inv" }, connections: { a: "a", y: "mid" } },
          { op: "add_part", kind: "block", name: "X2", props: { cell: "inv" }, connections: { a: "mid", y: "y" } },
        ]],
      ]);
      const circuit = cellCircuit(pdk, project, "chain");
      correlate(pdk, "two_blocks", circuit, generateLayoutFromCell(circuit, { pdk }), { faults: true });
    },
  });
  // The OTA on the symmetric floorplan: mirrored pairs, a mirrored channel, crossovers.
  out.push({
    name: "ota_symmetric",
    run: () => {
      const circuit = cellCircuit(pdk, build(pdk, [["ota", otaOps(pdk)]]), "ota");
      correlate(pdk, "ota_symmetric", circuit, generateLayoutFromCell(circuit, { pdk }, { floorplan: "symmetric", layoutConstraints: [SYMMETRY] }));
    },
  });
  // A MIM capacitor and a resistor, the capacitor's top plate on a net drawn wide (a net width rule).
  const mim = signedOff(pdk, "capacitor", "mim");
  const res = signedOff(pdk, "resistor");
  if (mim && res) {
    out.push({
      name: "mim_wide",
      run: () => {
        const ops: PatchOp[] = [
          { op: "add_part", kind: "pin", name: "a", props: { dir: "in" }, connections: { p: "a" } },
          { op: "add_part", kind: "pin", name: "b", props: { dir: "out" }, connections: { p: "b" } },
          { op: "add_device", name: "C1", device: mim.id, params: {}, connections: Object.fromEntries(mim.pins.map((p, i) => [p.name, ["a", "b", "0"][Math.min(i, 2)]])) },
          { op: "add_device", name: "R1", device: res.id, params: {}, connections: Object.fromEntries(res.pins.map((p, i) => [p.name, ["b", "0", "0"][Math.min(i, 2)]])) },
        ];
        const circuit = cellCircuit(pdk, build(pdk, [["mimw", ops]]), "mimw");
        const wide: LayoutConstraint = { id: "W1", kind: "net", net: "a", minWidthNm: 2000 };
        correlate(pdk, "mim_wide", circuit, generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: [wide] }));
      },
    });
  }
  // The OTA in each wrapper its package offers: the decks compare the whole chip or harness.
  if (pdk.layout?.padRing) {
    out.push({
      name: "ota_pad_ring",
      run: () => {
        const circuit = cellCircuit(pdk, build(pdk, [["ota", otaOps(pdk)]]), "ota");
        const core = generateLayoutFromCell(circuit, { pdk }, { floorplan: "2d-rows" });
        correlate(pdk, "ota_pad_ring", circuit, generatePadRing(core, pdk, { pads: suggestPads(core, pdk) }).layout, { pex: false });
      },
    });
  }
  const harness = Object.keys(pdk.layout?.harnesses ?? {})[0];
  if (harness) {
    out.push({
      name: "ota_harness",
      run: () => {
        const circuit = cellCircuit(pdk, build(pdk, [["ota", otaOps(pdk)]]), "ota");
        const core = generateLayoutFromCell(circuit, { pdk }, { floorplan: "2d-rows" });
        const s = suggestHarnessConnections(core, pdk, harness, supplyNets(circuit));
        correlate(pdk, "ota_harness", circuit, placeInHarness(core, pdk, { harness, connections: s.connections, power: s.power }).layout, { pex: false });
      },
    });
  }
  return out;
}

const wanted = (name: string) => !onlyCircuits || onlyCircuits.includes(name);

for (const id of pdkIds) {
  const pdk = loadPdk(id);
  for (const cell of starterCells(pdk)) {
    if (!wanted(cell.name)) continue;
    const circuit = circuitOf(pdk, cell);
    correlate(pdk, cell.name, circuit, generateLayoutFromCell(circuit, { pdk }), { faults: FAULT_CIRCUITS.has(cell.name) });
  }
  for (const c of compositions(pdk)) if (wanted(c.name)) c.run();
}

// ---------- report ----------

const failures = correlationFailures(rows, KNOWN_DIFFERENCES);
const md = renderCorrelationMarkdown({
  date: new Date().toISOString().slice(0, 10),
  tools: tools.map((t) => ({ name: { magic: "Magic", klayout: "KLayout", netgen: "Netgen" }[t.name as "magic" | "klayout" | "netgen"], version: t.version })),
  pdks: pdkIds.map((id) => ({ id, version: loadPdk(id).version })),
  tolerance: TOLERANCE,
  coupling: COUPLING,
  rows,
  missing,
});
if (write) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, md);
  console.log(`\nWrote ${out}`);
}
if (missing.length) console.log(`Not installed: ${missing.join(", ")}; their columns say so.`);
if (failures.length) {
  console.error(`\n${failures.length} disagreement${failures.length > 1 ? "s" : ""}:\n${failures.map((f) => `- ${f}`).join("\n")}`);
  process.exit(1);
}
console.log(`\nAll ${rows.length} comparisons agree, or differ for a listed reason.`);
