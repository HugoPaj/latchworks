// Layout that a foundry can read: each PDK package's layer map, rules and parasitics, and
// the sign-off jobs that run the PDK's own decks in Magic, KLayout and Netgen. No tool is
// needed here: the parsers are checked against outputs captured from the real programs
// (test/fixtures/signoff), and a missing program must be reported with what to install.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readGds } from "../core/gds.ts";
import { deriveRules, exportGds, generateLayoutFromCell, layerTitle, LAYERS, maskLayer, runDrc, runLvs, type LayoutCell } from "../core/layout.ts";
import type { Circuit } from "../core/netlist.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { runSignoffJob } from "../core/physical-tools.ts";
import { buildSignoffJob, buildSignoffJobs, signoffGdsShare, flatLvsStructures, inlineSubcktInstances, klayoutLvsSchematicNetlist, parseKlayoutLvsReport, parseKlayoutReport, parseNetgenReport, readSignoffRun, signoffChecks, signoffCoverageNote, signoffFindingLine, unprovenDevices, type SignoffJob, type SignoffRun } from "../core/signoff.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";

const PDKS = listPdkIds().map((id) => loadPdk(id));
const fixture = (name: string) => readFileSync(new URL(`./fixtures/signoff/${name}`, import.meta.url), "utf8");

function inverter(pdk: Pdk): { circuit: Circuit; layout: LayoutCell } {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { circuit, layout: generateLayoutFromCell(circuit, { pdk }) };
}

const ok = (job: SignoffJob, outputs: Record<string, string>): SignoffRun => ({ steps: job.steps.map((s) => ({ tool: s.tool, code: 0, stdout: "", stderr: "" })), outputs });

// ---------- the package's layout section ----------

for (const pdk of PDKS) {
  test(`[${pdk.id}] the package's layout section is complete and consistent`, () => {
    const L = pdk.layout!;
    assert.ok(L, "every bundled PDK has a layout section");
    // every device is either proven on the foundry's decks or says why not
    for (const d of pdk.devices) {
      const dl = L.devices?.[d.id];
      if (dl?.signoff) assert.equal(dl.signoffNote, undefined, `${d.id} is signed off and still carries a note`);
      else assert.ok((dl?.signoffNote ?? "").length > 40, `${d.id} is not signed off: give it a signoffNote that says which deck fails and why`);
    }
    for (const id of Object.keys(L.devices ?? {})) assert.ok(pdk.devices.some((d) => d.id === id), `layout.devices.${id} names a device of the package`);
    const names = new Set(LAYERS.map((l) => l.name as string));
    for (const k of Object.keys(L.layers)) assert.ok(names.has(k), `layer ${k}`);
    // the layers every transistor needs are mapped to a real mask layer, and no two share one
    for (const k of ["NWELL", "DIFF", "POLY", "PIMP", "CONT", "MET1", "VIA1", "MET2", "VIA2", "MET3"]) assert.ok(L.layers[k], `${k} is mapped`);
    const seen = new Map<string, string>();
    for (const [k, m] of Object.entries(L.layers)) {
      const key = m.gds.join("/");
      assert.ok(!seen.has(key), `${k} and ${seen.get(key)} share GDS ${key}`);
      seen.set(key, k);
      assert.ok(m.name.length > 0 && m.gds.every((n) => Number.isInteger(n) && n >= 0 && n < 65536));
    }
    // rules: on the manufacturing grid, and every rule names known layers
    for (const group of [L.rules.width, L.rules.spacing, L.rules.cut ?? {}]) {
      for (const [k, v] of Object.entries(group)) {
        assert.ok(names.has(k), `rule layer ${k}`);
        assert.equal(v % L.grid, 0, `${k} = ${v} nm is on the ${L.grid} nm grid`);
      }
    }
    for (const e of L.rules.enclosure) {
      assert.ok(names.has(e.inner) && e.outer.every((o) => names.has(o)), `enclosure ${e.inner}`);
      assert.ok(e.note.length > 3, "an enclosure rule says what it is, for the violation message");
    }
    assert.equal(L.unit % L.grid, 0);
    for (const id of Object.keys(L.devices ?? {})) assert.ok(pdk.devices.some((d) => d.id === id), `device ${id} exists`);
    // parasitics for every wiring layer, with their source
    assert.ok(L.parasitics?.source, "says where the parasitics come from");
    for (const k of ["POLY", "MET1", "MET2", "MET3"]) {
      const p = L.parasitics!.layers[k];
      assert.ok(p && p.sheetRes! > 0 && p.areaCap! > 0 && p.fringeCap! > 0 && p.couplingCap! > 0, `${k} parasitics`);
    }
    for (const k of ["CONT", "VIA1", "VIA2"]) assert.ok(L.parasitics!.layers[k]?.cutRes! > 0, `${k} resistance`);
    assert.ok(L.parasitics!.junctionCap! > 100);
    // the default transistors are proven against the foundry decks
    for (const id of [pdk.defaultDevices.nmos, pdk.defaultDevices.pmos]) assert.equal(L.devices?.[id]?.signoff, true, `${id} is sign-off proven`);
    // the decks are installed by setup: a source writes into tech/
    assert.ok(signoffChecks(pdk).length >= 1);
    assert.ok(pdk.sources.some((s) => s.dest === "tech" || s.dest.startsWith("tech/")), "the decks are a setup source");
  });

  test(`[${pdk.id}] GDS is written on the PDK's mask layers and reads back`, () => {
    const { layout } = inverter(pdk);
    const L = pdk.layout!;
    assert.equal(layout.rules.source, "pdk");
    assert.deepEqual(runDrc(layout), []);
    const lib = readGds(exportGds(layout, { pdk }));
    const boxes = lib.cells[0].boxes!;
    const on = (g: [number, number]) => boxes.filter((b) => b.layer === g[0] && b.datatype === g[1]).length;
    for (const k of ["DIFF", "POLY", "CONT", "MET1", "NWELL"]) {
      const drawn = layout.shapes.filter((s) => s.layer === k && maskLayer(pdk, s.layer, s.role) === L.layers[k]).length;
      assert.equal(on(L.layers[k].gds), drawn, `${k} on ${L.layers[k].name}`);
    }
    // nothing is written on a layer the package does not declare
    const declared = new Set<string>();
    for (const m of [...Object.values(L.layers), ...(L.tap ? [L.tap] : [])]) for (const g of [m.gds, m.pin, m.label]) if (g) declared.add(g.join("/"));
    for (const d of L.derived ?? []) declared.add(d.gds.join("/"));
    for (const dev of Object.values(L.devices ?? {})) for (const x of dev.layers ?? []) declared.add(x.gds.join("/"));
    for (const b of boxes) assert.ok(declared.has(`${b.layer}/${b.datatype}`), `GDS ${b.layer}/${b.datatype} is a declared mask layer`);
    for (const t of lib.cells[0].texts ?? []) assert.ok(declared.has(`${t.layer}/${t.texttype}`), `label on ${t.layer}/${t.texttype}`);
    // every cut has the exact size the foundry asks for
    const cut = deriveRules(pdk).cutSize!;
    for (const s of layout.shapes) if (s.layer === "CONT" || s.layer === "VIA1" || s.layer === "VIA2") assert.deepEqual([s.x2 - s.x1, s.y2 - s.y1], [cut[s.layer], cut[s.layer]], `${s.layer} size`);
    assert.match(layerTitle(pdk, "MET1"), new RegExp(L.layers.MET1.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  test(`[${pdk.id}] sign-off jobs point at the package's decks`, () => {
    const { circuit, layout } = inverter(pdk);
    for (const c of signoffChecks(pdk)) {
      const job = buildSignoffJob(c.check, { pdk, layout, circuit });
      assert.equal(job.pdkId, pdk.id);
      assert.deepEqual(job.steps.map((s) => s.tool), c.tools);
      assert.ok(job.steps.every((s) => [...s.args, ...Object.values(s.env ?? {})].some((a) => a.includes("{tech}"))), "each step uses the installed tech folder");
      assert.ok(job.files.some((f) => f.name.endsWith(".gds") && f.base64 && f.base64.length > 100), "the GDS goes with the job");
      assert.ok(job.files.every((f) => /^[A-Za-z0-9_.$-]+$/.test(f.name)) && job.outputs.every((f) => /^[A-Za-z0-9_.$-]+$/.test(f)), "plain file names only");
      if (c.kind === "lvs") {
        const sch = job.files.find((f) => f.name.endsWith(".spice"))!.text!;
        assert.match(sch, /\.subckt /i);
        assert.ok(!/^V\d/im.test(sch), "ideal sources are not part of the LVS netlist");
      }
    }
    assert.equal(unprovenDevices(pdk, layout).length, 0);
    assert.equal(signoffCoverageNote(pdk, layout), null);
  });

  test(`[${pdk.id}] the decks of one run share one GDS export per set of export options`, () => {
    const { circuit, layout } = inverter(pdk);
    const checks = signoffChecks(pdk).map((c) => c.check);
    const share = signoffGdsShare();
    const jobs = buildSignoffJobs(checks, { pdk, layout, circuit, share });
    const gdsOf = (j: SignoffJob) => j.files.find((f) => f.name.endsWith(".gds"))!.base64!;
    // each job's GDS is exactly what it gets alone
    for (const [i, c] of checks.entries()) assert.equal(gdsOf(jobs[i]), gdsOf(buildSignoffJob(c, { pdk, layout, circuit })), `${c}: shared GDS differs from its own`);
    assert.ok(share.gds.size >= 1 && share.gds.size < checks.length, `${share.gds.size} exports for ${checks.length} decks`);
    assert.throws(() => buildSignoffJob(checks[0], { pdk, layout: { ...layout }, circuit, share }), /one layout/);
  });
}

test("devices without foundry-proven geometry are named, with what to do", () => {
  const pdk = PDKS[0];
  const { layout } = inverter(pdk);
  // Every device of the shipped packages is signed off: mark one unready in a copy.
  const other = pdk.devices.find((d) => d.kind === "resistor")!;
  const unready: Pdk = { ...pdk, layout: { ...pdk.layout!, devices: { ...pdk.layout!.devices, [other.id]: { signoff: false, signoffNote: "A stand-in reason for this test." } } } };
  const mixed = { ...layout, devices: [...layout.devices, { ...layout.devices[0], id: "X9", device: other.id }] };
  assert.deepEqual(unprovenDevices(unready, mixed), [other.label]);
  assert.match(signoffCoverageNote(unready, mixed)!, /placeholder.*foundry's own cell before tapeout/);
  assert.match(signoffCoverageNote({ ...pdk, layout: undefined }, layout)!, /no layout section.*pdk\.json/);
  assert.throws(() => buildSignoffJob("drc-magic", { pdk: { ...pdk, layout: undefined }, layout }), /no deck for this check/);
});

// ---------- reading the tools' outputs ----------

test("Magic DRC output: violations with their place, rule name and a fix", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  const job = buildSignoffJob("drc-magic", { pdk, layout });
  const out = job.outputs[0];
  const clean = readSignoffRun(job, ok(job, { [out]: fixture("magic-clean.txt") }));
  assert.deepEqual([clean.status, clean.clean, clean.findings.length], ["ran", true, 0]);
  assert.match(clean.summary, /DRC with Magic: clean/);
  const bad = readSignoffRun(job, ok(job, { [out]: fixture("magic-spacing.txt") }));
  assert.deepEqual([bad.status, bad.clean, bad.findings.length], ["ran", false, 2]);
  assert.equal(bad.findings[0].rule, "li.3");
  assert.deepEqual(bad.findings[0].bbox, { x1: 0, y1: 4170, x2: 3600, y2: 4320 });
  assert.match(bad.findings[0].message, /spacing < 0\.17um/);
  assert.match(bad.findings[0].fix, /Move the two shapes apart.*run the check again/);
  assert.match(bad.summary, /2 violations/);
});

test("a Magic DRC run that loaded no rules and read no layout fails instead of passing", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  const job = buildSignoffJob("drc-magic", { pdk, layout });
  // Captured from Magic 8.3.709 with the tech folder on a path with a space: it exits 0,
  // reports no errors and writes an output, having checked nothing.
  const broken = JSON.parse(fixture("magic-no-rules.json")) as { code: number; stdout: string; stderr: string; output: string };
  const run: SignoffRun = { steps: [{ tool: "magic", code: broken.code, stdout: broken.stdout, stderr: broken.stderr }], outputs: { [job.outputs[0]]: broken.output } };
  const r = readSignoffRun(job, run);
  assert.deepEqual([r.status, r.clean], ["failed", false]);
  assert.match(r.summary, /Magic checked nothing: it found no sky130A-cifout, sky130A-cifin, sky130A-drc, sky130A-extract next to the PDK's tech file/);
  assert.match(r.summary, /could not read the layout/);
  assert.match(r.summary, /DRC style "drc\(full\)"/);
  assert.match(r.fix!, /npm run setup sky130.*run the check again/);
  // The same output with a clean log, but another style than the job asked for, fails too.
  const style = readSignoffRun(job, ok(job, { [job.outputs[0]]: "style\tdefault\ndone\n" }));
  assert.deepEqual([style.status, style.clean], ["failed", false]);
  assert.match(style.summary, /checked with the DRC style "default" instead of "drc\(full\)"/);
  // A good run's log and output pass as before.
  assert.equal(readSignoffRun(job, { ...ok(job, { [job.outputs[0]]: fixture("magic-clean.txt") }), steps: [{ tool: "magic", code: 0, stdout: "Loading \"drc.tcl\" from command line.\nWarning: Calma reading is not undoable!  I hope that's OK.\n", stderr: "" }] }).status, "ran");
});

test("KLayout report database: one finding per item, described by its rule", () => {
  assert.deepEqual(parseKlayoutReport(fixture("klayout-clean.lyrdb")), []);
  const f = parseKlayoutReport(fixture("klayout-spacing.lyrdb"));
  assert.equal(f.length, 1);
  assert.equal(f[0].rule, "li.3");
  assert.equal(f[0].tool, "klayout");
  assert.deepEqual(f[0].bbox, { x1: 0, y1: 4320, x2: 3600, y2: 4340 });
  assert.match(f[0].message, /min\. li spacing.*0\.17um \(li\.3\)/);
  assert.match(f[0].fix, /Move the two shapes apart/);
  // escaped text and polygons
  const xml = `<report-database><categories><category><name>M1.a</name><description>M1.a : width &lt; 0.16 &amp; more</description></category></categories><items><item><category>M1.a</category><values><value>polygon: (1.5,2;1.5,3;-0.25,3)</value></values></item></items></report-database>`;
  const p = parseKlayoutReport(xml)[0];
  assert.equal(p.message, "width < 0.16 & more (M1.a)");
  assert.deepEqual(p.bbox, { x1: -250, y1: 2000, x2: 1500, y2: 3000 });
});

test("Netgen report: a match, and a size difference named in plain words", () => {
  const good = parseNetgenReport(fixture("netgen-match.txt"));
  assert.deepEqual([good.done, good.clean, good.findings.length], [true, true, 0]);
  const bad = parseNetgenReport(fixture("netgen-width.txt"));
  assert.equal(bad.done, true);
  assert.equal(bad.clean, false, "property errors are not a match");
  assert.equal(bad.findings.length, 1);
  assert.match(bad.findings[0].message, /\bw\b/i);
  assert.match(bad.findings[0].message, /1\b.*\b2\b/);
  assert.ok(bad.findings[0].fix.length > 20);
  assert.deepEqual(parseNetgenReport("Netgen 1.5\nReading netlist").done, false, "a report that stops early is not a result");
});

test("Netgen report (captured): decaps as many on each side but merged into other groups say their nets differ, and the split supply is named", () => {
  // A SKY130 macro whose power straps ran along the rows: VPWR in three islands, so its decaps merge into
  // three parallel groups in the layout against one in the schematic ("(6->3)" | "(6->1)").
  const r = parseNetgenReport(fixture("netgen-split-supply.txt"));
  assert.deepEqual([r.done, r.clean], [true, false]);
  const messages = r.findings.map((f) => f.message);
  assert.ok(messages.includes("sky130_fd_sc_hd__decap_8: 6 on each side, but merged into 3 parallel groups in the layout and 1 in the schematic: the copies are wired to other nets."), JSON.stringify(messages));
  assert.ok(!messages.some((m) => /: (\d+) in the layout, \1 in the schematic\./.test(m)), "equal counts are never a count finding");
  assert.match(r.findings.find((f) => f.message.startsWith("sky130_fd_sc_hd__decap_4"))!.fix, /supply or bulk net in pieces/);
  assert.ok(messages.some((m) => /^These nets connect differently .*\bVPWR\b/.test(m)), JSON.stringify(messages));
});

test("KLayout LVS database: a match, and a resized device named in plain words", () => {
  const good = parseKlayoutLvsReport(fixture("klayout-lvs-match.lvsdb"));
  assert.deepEqual([good.done, good.clean, good.findings.length], [true, true, 0]);
  const bad = parseKlayoutLvsReport(fixture("klayout-lvs-width.lvsdb"));
  assert.deepEqual([bad.done, bad.clean], [true, false]);
  assert.equal(bad.findings.length, 1);
  assert.match(bad.findings[0].message, /1 device is connected as in the schematic but of another size/);
  assert.match(bad.findings[0].fix, /run LVS again/);
  // a net error, unpaired devices, and a database without a comparison
  const nets = `#%lvsdb-klayout\nZ(\n X(top TOP X\n  L(\n   M(E B('Net out is not matching any net from reference netlist'))\n  )\n  Z(\n   N(() 4 0)\n   D(() 2 0)\n   D(1 () 0)\n  )\n )\n)\n`;
  const n = parseKlayoutLvsReport(nets);
  assert.equal(n.clean, false);
  assert.ok(n.findings.some((f) => /Net out of the layout matches no net/.test(f.message)));
  assert.ok(n.findings.some((f) => /1 layout device and 1 schematic device have no partner/.test(f.message)));
  assert.deepEqual(parseKlayoutLvsReport("#%lvsdb-klayout\nJ(\n)\n").done, false, "a database without a comparison is not a result");
  // Two layout nets of one name (a net in pieces): two differences, told apart, the fix naming the open.
  const twice = parseKlayoutLvsReport(nets.replace("   M(E B('Net out", "   M(E B('Net in,pin2 is not matching any net from reference netlist'))\n   M(E B('Net in,pin2 is not matching any net from reference netlist'))\n   M(E B('Net out"));
  const pieces = twice.findings.filter((f) => /^Net in,pin2/.test(f.message));
  assert.deepEqual(pieces.map((f) => f.message), ["Net in,pin2 of the layout (1 of 2 layout nets of that name) matches no net of the schematic.", "Net in,pin2 of the layout (2 of 2 layout nets of that name) matches no net of the schematic."]);
  assert.match(pieces[0].fix, /2 separate nets of the layout carry the name in,pin2: it is most likely in pieces \(an open\)/);
  assert.ok(twice.findings.some((f) => f.message === "Net out of the layout matches no net of the schematic."), "a name alone as before");
});

test("KLayout LVS database in deep mode (captured from IHP's deck on a hardened block): placed-cell pairs are not circuit results; a miswired cell is named", () => {
  const good = parseKlayoutLvsReport(fixture("klayout-lvs-deep-match.lvsdb"));
  assert.deepEqual([good.done, good.clean, good.findings.length], [true, true, 0]);
  const bad = parseKlayoutLvsReport(fixture("klayout-lvs-deep-miswired.lvsdb"));
  assert.deepEqual([bad.done, bad.clean], [true, false]);
  assert.ok(bad.findings.some((f) => /^1 placed cell is wired differently from the schematic's\.$/.test(f.message)), bad.findings.map((f) => f.message).join(" | "));
});

test("KLayout LVS: transistors are written as the elements the deck reads, everything else is unchanged", () => {
  const pdk = loadPdk("gf180mcu");
  const { circuit, layout } = inverter(pdk);
  const net = klayoutLvsSchematicNetlist(circuit, pdk, "inverter", layout.ports);
  assert.match(net, /^MM\d+ \S+ \S+ \S+ \S+ pfet_03v3 /m);
  assert.match(net, /^MM\d+ \S+ \S+ \S+ \S+ nfet_03v3 /m);
  assert.ok(!/^X/m.test(net), "no subcircuit calls left for the transistors");
  const job = buildSignoffJob("lvs-klayout", { pdk, layout, circuit });
  assert.deepEqual(job.steps.map((s) => s.tool), ["klayout"]);
  assert.ok(job.steps[0].args.includes("schematic=schematic.spice") && job.steps[0].args.includes("report=lvs.lvsdb"));
  const run = (lvsdb: string): SignoffRun => ({ steps: [{ tool: "klayout", code: 0, stdout: "", stderr: "" }], outputs: { "lvs.lvsdb": lvsdb } });
  assert.deepEqual([readSignoffRun(job, run(fixture("klayout-lvs-match.lvsdb"))).clean, readSignoffRun(job, run(fixture("klayout-lvs-width.lvsdb"))).clean], [true, false]);
  assert.equal(readSignoffRun(job, run("")).status, "failed", "no database is not a result");
  // the PDK without a KLayout LVS deck does not offer the check
  assert.ok(!signoffChecks(loadPdk("sky130")).some((c) => c.check === "lvs-klayout"));
  assert.ok(signoffChecks(pdk).some((c) => c.check === "lvs-klayout"), "GF180MCU has sign-off LVS");
});

test("KLayout LVS on IHP SG13G2: DRC and LVS both run with KLayout alone, every laid-out device kind is written as the deck's element", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const klayoutOnly = signoffChecks(pdk).filter((c) => (c.kind === "drc" || c.kind === "lvs") && c.tools.every((t) => t === "klayout")).map((c) => c.check);
  assert.deepEqual(klayoutOnly, ["drc-klayout", "lvs-klayout"]);
  const { circuit, layout } = inverter(pdk);
  const net = klayoutLvsSchematicNetlist(circuit, pdk, "inverter", layout.ports);
  assert.match(net, /^MM\d+ \S+ \S+ \S+ \S+ sg13_lv_pmos /m);
  assert.match(net, /^MM\d+ \S+ \S+ \S+ \S+ sg13_lv_nmos /m);
  const passives: Circuit = {
    format: "latchworks.circuit/0", name: "p", ground: "0", analyses: [],
    instances: [
      { id: "R1", device: "rsil", conn: { p: "a", n: "b", b: "0" }, params: { w: 0.5, l: 5, m: 1 } },
      { id: "D1", device: "dantenna", conn: { a: "0", k: "b" }, params: { w: 0.78, l: 0.78, m: 1 } },
    ],
  } as Circuit;
  const p = klayoutLvsSchematicNetlist(passives, pdk, "p", ["a", "b", "0"]);
  assert.match(p, /^RR1 a b 0 rsil /m, "a poly resistor is an R line with its substrate pin");
  assert.match(p, /^DD1 0 b dantenna /m, "a diode is a D line");
  // A varactor netlisted as parallel copies (its model ignores m) is one element with m for the
  // deck, which reads m but does not combine parallel varactors after flattening their wrappers.
  const varactors = { ...passives, instances: [{ id: "CV1", device: "sg13_hv_svaricap", conn: { g1: "a", w: "b", g2: "0", bn: "0" }, params: { m: 3 } }] } as Circuit;
  const v = klayoutLvsSchematicNetlist(varactors, pdk, "p", ["a", "b", "0"]);
  assert.equal(v.match(/sg13_hv_svaricap w=/g)?.length, 1, v);
  assert.match(v, /^CCV1 t1 t2 t3 t4 sg13_hv_svaricap .* m=3$/m, v);
  const job = buildSignoffJob("lvs-klayout", { pdk, layout, circuit });
  const args = job.steps[0].args;
  assert.ok(args.includes("{tech}/klayout/lvs/sg13g2.lvs"));
  // taps are not schematic devices here (as for Magic and Netgen), and the deck's log stays in the run folder
  assert.ok(args.includes("disable_tap_extraction=true") && args.includes("log=lvs.log"));
});

test("a deck that did not finish is never reported as clean", () => {
  const pdk = loadPdk("sky130");
  const { circuit, layout } = inverter(pdk);
  const magic = buildSignoffJob("drc-magic", { pdk, layout });
  const klayout = buildSignoffJob("drc-klayout", { pdk, layout });
  const lvs = buildSignoffJob("lvs-netgen", { pdk, layout, circuit });

  // the program is not installed
  const missing = readSignoffRun(magic, { steps: [{ tool: "magic", code: null, stdout: "", stderr: "", missing: true }], outputs: {} });
  assert.deepEqual([missing.status, missing.clean], ["missing", false]);
  assert.match(missing.summary, /Magic was not found; this copy of Latchworks does not include it/);
  assert.match(missing.fix!, /Reinstall Latchworks.*npm run setup.*install Magic.*LATCHWORKS_MAGIC.*built-in check needs no installation/);
  // the decks are not installed
  const noTech = readSignoffRun(magic, { steps: [], outputs: {}, techMissing: true });
  assert.equal(noTech.status, "missing");
  assert.match(noTech.fix!, /npm run setup/);
  // the deck crashed but left a clean-looking report behind
  const crashed = readSignoffRun(klayout, { steps: [{ tool: "klayout", code: 1, stdout: "", stderr: "undefined method" }], outputs: { [klayout.outputs[0]]: fixture("klayout-clean.lyrdb") } });
  assert.deepEqual([crashed.status, crashed.clean], ["failed", false]);
  assert.match(crashed.fix!, /update the tool/);
  assert.match(crashed.log, /undefined method/);
  // Magic stopped before the end marker
  const cut = readSignoffRun(magic, ok(magic, { [magic.outputs[0]]: "style\tdrc(full)\n" }));
  assert.deepEqual([cut.status, cut.clean], ["failed", false]);
  // KLayout wrote nothing
  assert.equal(readSignoffRun(klayout, ok(klayout, {})).status, "failed");
  // LVS: only the first program ran, or no netlist came out
  assert.equal(readSignoffRun(lvs, { steps: [{ tool: "magic", code: 0, stdout: "", stderr: "" }], outputs: {} }).status, "failed");
  assert.equal(readSignoffRun(lvs, ok(lvs, { "lvs.txt": fixture("netgen-match.txt") })).status, "failed");
  const match = readSignoffRun(lvs, ok(lvs, Object.fromEntries(lvs.outputs.map((o) => [o, o.endsWith(".spice") ? fixture("layout.spice") : fixture("netgen-match.txt")]))));
  assert.deepEqual([match.status, match.clean], ["ran", true]);
  assert.match(match.summary, /the layout matches the schematic/);
});

test("running a job without the program or the decks says so (and never throws)", () => {
  const pdk = loadPdk("sky130");
  const { layout } = inverter(pdk);
  const job = buildSignoffJob("drc-magic", { pdk, layout });
  const noTech = runSignoffJob(job, { techDir: join(tmpdir(), "latchworks-no-such-tech") });
  assert.equal(noTech.techMissing, true);
  const saved = process.env.LATCHWORKS_MAGIC;
  const savedTools = process.env.LATCHWORKS_SIGNOFF_TOOLS;
  delete process.env.LATCHWORKS_MAGIC;
  // A build without the bundled tools.
  process.env.LATCHWORKS_SIGNOFF_TOOLS = "";
  try {
    const run = runSignoffJob(job, { techDir: tmpdir(), path: "" });
    assert.equal(run.steps[0].missing, true);
    assert.equal(readSignoffRun(job, run).status, "missing");
  } finally {
    if (saved !== undefined) process.env.LATCHWORKS_MAGIC = saved;
    if (savedTools === undefined) delete process.env.LATCHWORKS_SIGNOFF_TOOLS;
    else process.env.LATCHWORKS_SIGNOFF_TOOLS = savedTools;
  }
});

// ---------- parasitics from the package ----------

for (const pdk of PDKS) {
  test(`[${pdk.id}] extraction uses the package's parasitics`, () => {
    const { circuit, layout } = inverter(pdk);
    assert.equal(runLvs(circuit, layout, { pdk }).clean, true);
    const real = extractParasiticSubckt(circuit, layout, { pdk });
    assert.ok(real.spice.includes(`* Wire parasitics: ${pdk.layout!.parasitics!.source}`), "the netlist says where the numbers come from");
    const generic = extractParasiticSubckt(circuit, layout, { pdk: { ...pdk, layout: undefined } });
    assert.match(generic.spice, /generic estimates, because this PDK package has no layout\.parasitics/);
    assert.notEqual(real.stats.totalC, generic.stats.totalC);
    assert.notEqual(real.stats.totalR, generic.stats.totalR);
    // the capacitance of a net follows the package's numbers: doubling them doubles the wire part
    // (with the side-overlap model left out, whose falloff depends on the densities themselves)
    const { sideOverlapCap, fringeHalo, ...P } = pdk.layout!.parasitics!;
    assert.ok(sideOverlapCap && Object.keys(sideOverlapCap).length, "the package declares Magic's side overlap");
    const plain = extractParasiticSubckt(circuit, layout, { pdk }, { tech: P });
    assert.notEqual(plain.stats.totalC, real.stats.totalC, "side overlap changes the capacitance");
    const twice = { ...P, layers: Object.fromEntries(Object.entries(P.layers).map(([k, v]) => [k, { ...v, areaCap: 2 * (v.areaCap ?? 0), fringeCap: 2 * (v.fringeCap ?? 0), couplingCap: 2 * (v.couplingCap ?? 0) }])), junctionCap: 2 * (P.junctionCap ?? 0) };
    const doubled = extractParasiticSubckt(circuit, layout, { pdk }, { tech: twice });
    const cOf = (r: typeof real, net: string) => r.nets.find((n) => n.net === net)!.c;
    assert.ok(Math.abs(cOf(doubled, "out") / cOf(plain, "out") - 2) < 1e-6, "ground capacitance scales with the package's values");
    assert.match(doubled.spice, /\* Wire parasitics: /);
  });
}

// ---------- no PDK is named in the engine ----------

test("the layout engine and the sign-off core name no PDK, tool deck or layer of one", () => {
  for (const f of ["core/layout.ts", "core/layout-pcell.ts", "core/layout-mos.ts", "core/layout-passives.ts", "core/layout-foundry-place.ts", "core/layout-via-stack.ts", "core/layout-generate.ts", "core/layout-supply-pins.ts", "core/layout-instance.ts", "core/layout-route.ts", "core/signoff.ts", "core/signoff-checks.ts", "core/signoff-job.ts", "core/signoff-read.ts", "core/pex.ts", "core/physical-tools.ts", "app/src-tauri/src/signoff.rs"]) {
    const text = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.ok(!/sky130|gf180|sg13g2|ihp-|licon|mcon\b|GatPoly|nsdm|psdm/i.test(text), `${f} is PDK-agnostic`);
  }
});

test("a cell compared flat: its calls are opened up into its elements and its definition goes, so the deck flattens its layout cell too", () => {
  const text = [
    ".SUBCKT ant I VDD VNW VPW VSS",
    "* the diodes",
    "D0 VPW I np_5p0 area=1p",
    "+ pj=4u",
    "D1 I VNW pn_5p0 area=1p pj=4u",
    ".ENDS",
    ".SUBCKT inv I ZN VDD VSS",
    "X0 ZN I VSS VSS nfet_05v0 w=1u l=0.6u",
    ".ENDS",
    "XA1 a VDD VDD 0 0 ant",
    "XU1 a y VDD 0 inv",
  ].join("\n");
  const out = inlineSubcktInstances(text, ["ANT"]);
  assert.doesNotMatch(out, /\.SUBCKT ant/i, "the definition goes");
  assert.match(out, /^D0_XA1 0 a np_5p0 area=1p pj=4u$/m, "pins mapped to the call's nets; the continuation joined");
  assert.match(out, /^D1_XA1 a VDD pn_5p0 area=1p pj=4u$/m);
  assert.doesNotMatch(out, /^XA1 /m);
  // other cells and their calls are untouched; an M/X line maps only its nets, internal nets take the call's name
  assert.match(out, /^\.SUBCKT inv I ZN VDD VSS$/m);
  assert.match(out, /^XU1 a y VDD 0 inv$/m);
  const mos = inlineSubcktInstances(text, ["inv"]);
  assert.match(mos, /^X0_XU1 y a 0 0 nfet_05v0 w=1u l=0\.6u$/m);
  const internal = inlineSubcktInstances(".SUBCKT buf A Z\nX0 n A 0 0 nfet\nX1 Z n 0 0 nfet\n.ENDS\nXB in out buf", ["buf"]);
  assert.match(internal, /^X0_XB XB_n in 0 0 nfet$/m);
  assert.match(internal, /^X1_XB out XB_n 0 0 nfet$/m, "ground stays the one ground");
  assert.match(inlineSubcktInstances(".GLOBAL vdd!\n.SUBCKT t A\nR0 A vdd! 1k\n.ENDS\nXT a t", ["t"]), /^R0_XT a vdd! 1k$/m, "a .global net keeps its name");
  assert.equal(inlineSubcktInstances(text, ["missing"]), text, "nothing named: unchanged");
  // which cells a layout compares flat: foundry structures marked so, not drawn ones
  const cell = (name: string, foundry: Record<string, unknown>) => ({ name, shapes: [], foundry: { structure: name, ...foundry } });
  const layout = { name: "top", shapes: [], refs: [], library: { a: cell("ant", { hierarchicalLvs: false }), b: cell("inv", { hierarchicalLvs: true }), c: cell("seal", { hierarchicalLvs: false, drawn: true }) } } as unknown as LayoutCell;
  assert.deepEqual(flatLvsStructures(layout), ["ant"]);
});

test("a finding's line ends its message with one full stop", () => {
  assert.equal(signoffFindingLine({ rule: "lvs", message: "Net a of the layout matches no net of the schematic.", fix: "Check a." }), "lvs: Net a of the layout matches no net of the schematic. Check a.");
  assert.equal(signoffFindingLine({ rule: "M1.a", message: "Metal1 too narrow", fix: "Widen it." }), "M1.a: Metal1 too narrow. Widen it.");
});

test("a KLayout description that starts with a section number before the rule reads without either", () => {
  const xml = `<report-database><top-cell>top</top-cell><categories><category><name>AFil.g</name><description>5.6. AFil.g: Min. global Activ density [%]: 35.00.</description></category></categories><items><item><category>'AFil.g'</category><cell>top</cell><values><value>polygon: (0,0;1,0;1,1;0,1)</value></values></item></items></report-database>`;
  const [f] = parseKlayoutReport(xml, "density-klayout");
  assert.equal(f.message, "Min. global Activ density [%]: 35.00. (AFil.g)");
});
