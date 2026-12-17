// `pdk import` (core/pdk-import*.ts, CLI): IHP SG13G2's own KLayout, xschem and ngspice files
// (test/fixtures/pdk-import/ihp-sg13g2, pinned by SHA-256 at an upstream commit) give the layers,
// devices, corners and model sets of pdks/ihp-sg13g2, every difference listed with why; each
// parser against a table of hostile inputs; the CLI's exit codes and report.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importPdk, type PdkImportInput } from "../core/pdk-import.ts";
import { compiledModelTypes, cornerLibraries, importDevices, parseSpiceLibrary, readXschemDeviceSymbol, sectionCorner, xschemAttrs } from "../core/pdk-import-devices.ts";
import { mapLayers, parseLayerMap, parseLyp, parseLyt } from "../core/pdk-import-layers.ts";
import { checkPdkPackage } from "../core/pdk-check-node.ts";
import { runCli } from "../tools/cli.ts";

const FIX = join(import.meta.dirname, "fixtures", "pdk-import", "ihp-sg13g2");
const TECH = join(FIX, "klayout", "tech");
const SYMS = join(FIX, "xschem", "sg13g2_pr");
const MODELS = join(FIX, "ngspice", "models");
const ours = JSON.parse(readFileSync(join(import.meta.dirname, "..", "pdks", "ihp-sg13g2", "pdk.json"), "utf8"));
const read = (p: string) => readFileSync(p, "utf8");
const dirFiles = (d: string, ext: string) => Object.fromEntries(readdirSync(d).filter((f) => f.endsWith(ext)).sort().map((f) => [f, read(join(d, f))]));

function ihpInput(): PdkImportInput {
  return {
    id: "ihp-import",
    supply: 1.2,
    lyp: { file: "sg13g2.lyp", text: read(join(TECH, "sg13g2.lyp")) },
    lyt: { file: "sg13g2.lyt", text: read(join(TECH, "sg13g2.lyt")) },
    map: { file: "sg13g2.map", text: read(join(TECH, "sg13g2.map")) },
    symbols: Object.fromEntries(Object.entries(dirFiles(SYMS, ".sym")).map(([f, t]) => [f.slice(0, -4), t])),
    symbolLibrary: "sg13g2_pr",
    models: dirFiles(MODELS, ".lib"),
  };
}
const ihp = importPdk(ihpInput());
const got = ihp.pdk as any;

test("the fixtures are IHP's files at the pinned commit", () => {
  const src = JSON.parse(read(join(FIX, "sources.json")));
  assert.equal(src.commit, "266cbed6138836b16a0e19f3728d1f515007870a");
  assert.match(read(join(FIX, "LICENSE")), /Apache License\s+Version 2\.0/);
  const listed = Object.keys(src.files).sort();
  const onDisk: string[] = [];
  const walk = (d: string, rel = "") => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(d, e.name), r);
      else if (r !== "sources.json") onDisk.push(r);
    }
  };
  walk(FIX);
  assert.deepEqual(onDisk.sort(), listed, "every fixture file is listed in sources.json, and only those");
  for (const [rel, f] of Object.entries<{ sha256: string }>(src.files)) assert.equal(createHash("sha256").update(readFileSync(join(FIX, rel))).digest("hex"), f.sha256, `${rel} is unchanged`);
});

// ---------- layers ----------

/**
 * Where the import differs from pdks/ihp-sg13g2's layers, and why. The test fails on any
 * difference not listed here and on any listed one that no longer occurs.
 */
const KNOWN_LAYER_DIFFERENCES: Record<string, string> = {
  "POLY.label":
    "IHP's .lyp has no GatPoly.text and its .map no GatPoly NAME line; the import takes GatPoly.label (5/1), the package writes 5/25 like every IHP text purpose",
  "IND.pin": "Only routing layers (poly and the metals) get a pin from the import; the package gives the inductor marker IHP's LA/LB port purposes (27/2)",
  "IND.label": "As IND.pin: the package writes the inductor's port texts on 27/25",
  NIMP: "IHP's N+ implant nSD (7/0) is in the .lyp, so the import maps it; the package leaves NIMP out because IHP's N+ diffusion needs no drawn implant",
};

test("[ihp-sg13g2] layers: every GDS number and name as the package's, the differences listed", () => {
  const want = ours.layout.layers as Record<string, { name: string; gds: number[]; pin?: number[]; label?: number[] }>;
  const have = got.layout.layers as typeof want;
  const diffs: string[] = [];
  for (const layer of new Set([...Object.keys(want), ...Object.keys(have)])) {
    const w = want[layer];
    const h = have[layer];
    if (!w || !h) {
      diffs.push(layer);
      continue;
    }
    assert.equal(h.name, w.name, `${layer}'s foundry name`);
    assert.deepEqual(h.gds, w.gds, `${layer}'s GDS layer and datatype`);
    for (const k of ["pin", "label"] as const) if (JSON.stringify(h[k]) !== JSON.stringify(w[k])) diffs.push(`${layer}.${k}`);
  }
  assert.deepEqual(diffs.sort(), Object.keys(KNOWN_LAYER_DIFFERENCES).sort(), `differences: ${diffs.join(", ")}`);
  assert.equal(got.layout.grid, ours.layout.grid, "the grid from the .lyt's default grid");
  assert.equal(got.layout.tap, undefined, "IHP draws ties on Activ, as the package does");
  assert.equal(got.layout.layers.NIMP.gds.join("/"), "7/0");
  // The stack came from the technology's connectivity, not the names.
  for (const l of ["DIFF", "POLY", "CONT", "MET1", "VIA1", "TOPVIA2", "TOPMETAL2"]) assert.equal(ihp.report.layers.find((x) => x.layer === l)?.how, "connectivity", l);
  assert.ok(ihp.report.unmapped.length > 50, "the markers the package does not map are listed");
});

// ---------- devices ----------

/** Where the import's devices differ from the package's, and why. Keys: `missing:`, `extra:`, `kind:`, `pins:`, `models:` and the id. */
const KNOWN_DEVICE_DIFFERENCES: Record<string, string> = {
  "pins:rsil": "IHP's subcircuit's ports are 1, 2 and bn, so the first two keep the symbol's p and m; the package names them p, n and b",
  "pins:rppd": "As rsil",
  "pins:rhigh": "As rsil",
  "pins:cap_cmim": "IHP's subcircuit names its ports PLUS and MINUS; the package names them p and n",
  "pins:dantenna": "IHP's subcircuit's ports are 1 and 2, so the pins keep the symbol's names; the package names them a and k",
  "pins:dpantenna": "As dantenna",
  "pins:inductor3": "IHP's symbol draws the substrate pin as b; the package names it sub",
  "pins:npn13G2": "IHP's subcircuit names the substrate port bn; the package names it s",
  "pins:npn13G2l": "As npn13G2",
  "pins:npn13G2v": "As npn13G2",
  "models:diodevdd_2kv": "IHP's cornerDIO.lib reads the ESD models with the diodes; the package keeps them in a set of their own (esd, which requires dio)",
  "models:diodevdd_4kv": "As diodevdd_2kv",
  "models:diodevss_2kv": "As diodevdd_2kv",
  "models:diodevss_4kv": "As diodevdd_2kv",
  "missing:inductor2": "IHP's two-terminal coil symbol is inductor.sym, whose model is inductor (its LVS name); the package calls the device inductor2 after the PCell",
  "extra:inductor": "inductor.sym, the package's inductor2 (see missing:inductor2)",
  "extra:sg13_lv_rf_nmos": "IHP's RF transistor symbols are the same models with rfmode=1; the package does not offer them yet",
  "extra:sg13_lv_rf_pmos": "As sg13_lv_rf_nmos",
  "extra:sg13_hv_rf_nmos": "As sg13_lv_rf_nmos",
  "extra:sg13_hv_rf_pmos": "As sg13_lv_rf_nmos",
  "extra:cap_cmomf": "MOM capacitors need the compiled cap_cmomf model; the package does not offer them yet",
  "extra:cap_cmomi": "As cap_cmomf",
  "extra:cap_rfcmim": "The RF MIM capacitor (with its substrate pin) is not in the package yet",
  "extra:cparasitic": "cap_cpara.sym is a parasitic capacitance for annotation, not a device to lay out",
  "extra:sg13_moscap_n": "MOS capacitors are not in the package yet",
  "extra:sg13_moscap_p": "As sg13_moscap_n",
  "extra:isolbox": "The isolation box is a well construct the package draws inside other devices, not a device",
  "extra:ntap1": "Tap resistors model a well tie's resistance; the package draws ties itself",
  "extra:ptap1": "As ntap1",
  "extra:ntap1_ring": "As ntap1",
  "extra:ptap1_ring": "As ntap1",
  "extra:schottky_nbl1": "The Schottky diode is not in the package yet",
};

const pinsOf = (d: { pins: { name: string; role: string }[] }) => d.pins.map((p) => `${p.name}:${p.role}`).sort().join(" ");

test("[ihp-sg13g2] devices: every id, kind and pin as the package's, the differences listed", () => {
  const have = new Map<string, any>(got.devices.map((d: any) => [d.id, d]));
  const diffs: string[] = [];
  for (const w of ours.devices) {
    const h = have.get(w.id);
    if (!h) {
      diffs.push(`missing:${w.id}`);
      continue;
    }
    if (h.kind !== w.kind) diffs.push(`kind:${w.id}`);
    if (pinsOf(h) !== pinsOf(w)) diffs.push(`pins:${w.id}`);
    if ((h.models ?? []).join() !== (w.models ?? []).join()) diffs.push(`models:${w.id}`);
  }
  for (const id of have.keys()) if (!ours.devices.some((w: any) => w.id === id)) diffs.push(`extra:${id}`);
  assert.deepEqual(diffs.sort(), Object.keys(KNOWN_DEVICE_DIFFERENCES).sort(), `differences: ${diffs.join(", ")}`);
  // Where only the names differ, the roles agree.
  for (const k of Object.keys(KNOWN_DEVICE_DIFFERENCES).filter((k) => k.startsWith("pins:"))) {
    const id = k.slice(5);
    const roles = (d: any) => d.pins.map((p: any) => p.role).sort().join();
    assert.equal(roles(have.get(id)), roles(ours.devices.find((w: any) => w.id === id)), `${id}'s roles`);
  }
  assert.deepEqual(got.defaultDevices, { nmos: "sg13_lv_nmos", pmos: "sg13_lv_pmos" });
});

test("[ihp-sg13g2] SPICE lines, parameters, symbols and the xschem export", () => {
  const dev = (id: string) => got.devices.find((d: any) => d.id === id);
  const want = (id: string) => ours.devices.find((d: any) => d.id === id);
  // The transistors write what the package writes, with IHP's mm_ok flag.
  for (const id of ["sg13_lv_nmos", "sg13_lv_pmos", "sg13_hv_nmos", "sg13_hv_pmos"]) {
    assert.equal(dev(id).spice.replace(" mm_ok=1", ""), want(id).spice, id);
    for (const p of ["w", "l", "ng", "m"]) assert.ok(dev(id).params[p], `${id}.${p}`);
    assert.equal(dev(id).params.w.unit, "um");
    assert.equal(dev(id).params.ng.integer, true);
    assert.deepEqual(dev(id).ratings, { vgsMax: 1.32, vdsMax: 1.32 });
  }
  assert.equal(dev("sg13_lv_nmos").params.l.default, 0.13);
  assert.equal(dev("rsil").spice, "X{name} {pin.p} {pin.m} {pin.bn} rsil w={w}u l={l}u m={m} mm_ok=1", "the body net attribute is the third terminal");
  assert.equal(dev("sg13_hv_svaricap").spice, "X{name} {pin.g1} {pin.w} {pin.g2} {pin.bn} sg13_hv_svaricap w={w}u l={l}u Nx={nx} mm_ok=1");
  assert.match(dev("pnpMPA").spice, /^X\{name\} \{pin\.c\} \{pin\.b\} \{pin\.e\} pnpMPA /, "a Tcl format falls back to pins, model and parameters");
  assert.ok(ihp.report.devices.find((d) => d.id === "pnpMPA")!.notes.some((n) => /by hand/.test(n)));
  // Symbols: copied with their pins named after the device's; none for a device with a net-attribute terminal.
  assert.equal(dev("sg13_lv_nmos").symbol, "sg13_lv_nmos");
  assert.ok(ihp.symbols.sg13_lv_nmos.includes("{name=D dir=inout}"), "a pin that is the device's (case aside) keeps IHP's name");
  assert.ok(ihp.symbols.cap_cmim.includes("{name=plus dir=inout}") && ihp.symbols.cap_cmim.includes("{name=minus dir=inout}"), "c0 and c1 take the device's pin names");
  assert.equal(dev("rsil").symbol, undefined);
  // The xschem export: IHP's own symbol and attributes, the body on its pin's net.
  assert.deepEqual(got.xschem.devices.sg13_lv_nmos, ours.xschem.devices.sg13_lv_nmos);
  assert.equal(got.xschem.devices.rsil.symbol, ours.xschem.devices.rsil.symbol);
  assert.match(got.xschem.devices.rsil.attrs, /body=\{net\.bn\}/);
  assert.equal(got.xschem.cornerCode, ours.xschem.cornerCode);
  // Skipped symbols say why.
  const skipped = Object.fromEntries(ihp.report.skipped.map((s) => [s.file, s.why]));
  assert.match(skipped.bondpad, /"pad"/);
  assert.match(skipped.npn13G2_5t, /pin t fits no role/);
  assert.match(skipped.nmoscl_2, /"esd"/);
});

test("[ihp-sg13g2] corners and model sets as the package's", () => {
  assert.deepEqual(got.simulator.ngspice.corners, ours.simulator.ngspice.corners);
  assert.equal(got.simulator.ngspice.defaultCorner, "tt");
  for (const id of ["moshv", "res", "cap", "hbt", "dio"]) assert.deepEqual(got.simulator.ngspice.modelSets[id].corners, ours.simulator.ngspice.modelSets[id].corners, id);
  // Not in the package: the MOS capacitors' library, which no corner library reads.
  assert.deepEqual(Object.keys(got.simulator.ngspice.modelSets).sort(), ["cap", "dio", "hbt", "moshv", "res", "sg13g2_moscap_mod"]);
  assert.deepEqual(got.simulator.ngspice.modelSets.sg13g2_moscap_mod.corners.ss, ['.include "{models}/sg13g2_moscap_mod.lib"']);
  assert.deepEqual(ihp.report.compiledModels.map((c) => c.type), ["cap_cmomf", "cap_cmomi", "mosvar", "r3_cmc"], "the models ngspice needs as OSDI plug-ins");
});

test("[ihp-sg13g2] what is left fails pdk check, and nothing else does", () => {
  // As written: pdk.json with its symbols/ folder.
  const dir = mkdtempSync(join(tmpdir(), "latchworks-pdk-import-check-"));
  const written = (pdk: unknown) => {
    writeFileSync(join(dir, "pdk.json"), JSON.stringify(pdk));
    mkdirSync(join(dir, "symbols"), { recursive: true });
    for (const [name, text] of Object.entries(ihp.symbols)) writeFileSync(join(dir, "symbols", `${name}.sym`), text);
    return checkPdkPackage(join(dir, "pdk.json"));
  };
  try {
    const r = written(got);
    const errors = r.findings.filter((f) => f.severity === "error").map((f) => f.path).sort();
    assert.deepEqual(errors, ["layout.rules", "layout.unit", "manifest.foundry", "manifest.licence", "manifest.node", "manifest.summary", "manifest.upstream"]);
    for (const f of r.findings) assert.ok(f.fix.length > 3, `${f.path} has a fix`);
    const left = ihp.report.left.map((l) => l.what).join(" | ");
    for (const w of ["Design rules", "Routing unit", "How each device is drawn", "Sign-off decks", "Manifest"]) assert.ok(left.includes(w), w);
    for (const l of ihp.report.left) assert.ok(l.fix.length > 10, `${l.what} says what to do`);
    // With the rules, unit and manifest written in, the package passes.
    const filled = structuredClone(got);
    Object.assign(filled.manifest, { foundry: "IHP", node: "130 nm", licence: "Apache-2.0", upstream: "IHP-Open-PDK", summary: "Imported." });
    filled.layout.unit = 5;
    filled.layout.rules = ours.layout.rules;
    assert.deepEqual(written(filled).findings.filter((f) => f.severity === "error"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- hostile inputs ----------

test("parseLyp: hostile inputs", () => {
  const props = (inner: string) => `<?xml version="1.0"?>\r\n<layer-properties>\r\n<properties>${inner}</properties>\r\n</layer-properties>`;
  const cases: [string, string, (r: ReturnType<typeof parseLyp>) => void][] = [
    ["CRLF and a comment", props("<!-- x --><name>Metal1.drawing</name>\r\n<source>8/0@1</source>"), (r) => assert.deepEqual(r.layers.map((l) => [l.name, l.purpose, l.gds]), [["Metal1", "drawing", [8, 0]]])],
    ["SKY130 style name", props("<name>met1.drawing - 68/20</name><source>68/20@1</source>"), (r) => assert.equal(r.layers[0].name, "met1")],
    ["GF180 style, no name", props("<source>Metal1_Label 34/10@1</source>"), (r) => assert.deepEqual([r.layers[0].name, r.layers[0].purpose], ["Metal1", "label"])],
    ["odd case tags", props("<NAME>Via1.DRAWING</NAME><SOURCE>19/0</SOURCE>"), (r) => assert.ok(r.layers.length <= 1)],
    ["a duplicate GDS pair", props("<name>A.drawing</name><source>1/0</source>") + props("<name>B.drawing</name><source>1/0</source>"), (r) => {
      assert.equal(r.layers.filter((l) => l.gds[0] === 1).length, 1);
    }],
    ["no source", props("<name>Lost.drawing</name>"), (r) => assert.equal(r.layers.length, 0)],
    ["a huge layer number", props("<name>Big.drawing</name><source>99999999/0</source>"), (r) => {
      assert.equal(r.layers.length, 0);
      assert.ok(r.problems.length);
    }],
    ["empty text", "", (r) => assert.equal(r.layers.length, 0)],
    ["not XML", "garbage <<<", (r) => assert.equal(r.layers.length, 0)],
  ];
  for (const [what, text, check] of cases) {
    let r;
    assert.doesNotThrow(() => (r = parseLyp(text)), what);
    check(r!);
  }
});

test("parseLyt: hostile inputs", () => {
  const t = (body: string) => `<technology>\r\n<name>x</name>${body}</technology>`;
  assert.equal(parseLyt(t("<default-grids>0.001,0.005!,0.01</default-grids>")).gridNm, 5);
  assert.equal(parseLyt(t("<default-grids>abc!</default-grids>")).gridNm, undefined);
  assert.ok(parseLyt(t("<default-grids>abc!</default-grids>")).problems.length);
  assert.equal(parseLyt(t("<dbu>0.001</dbu><reader-options><dbu>5</dbu></reader-options>")).dbuNm, 1, "the reader options' dbu is not the technology's");
  const conn = parseLyt(t("<connectivity><connection>a,b,c</connection><connection>a,b,c,d</connection><symbols>m1='8/0-8/29'</symbols><symbols>m1='9/0'</symbols><symbols>bad</symbols></connectivity>"));
  assert.deepEqual(conn.connections, [["a", "b", "c"]]);
  assert.equal(conn.symbols.m1, "9/0", "the last definition wins, as in KLayout");
  assert.equal(conn.problems.length, 3);
  assert.ok(parseLyt("not a technology").problems.length);
  assert.doesNotThrow(() => parseLyt(""));
});

test("parseLayerMap: hostile inputs", () => {
  const r = parseLayerMap("# comment\r\nNAME Metal1/PIN 8 25\r\nMetal1 NET,SPNET 8 0\n\nNAME Metal2/PIN 99999999 0\nshort line\nname metal3/pin 30 25\n");
  assert.deepEqual(r.labels.metal1, [8, 25]);
  assert.equal(r.labels.metal2, undefined, "a number past GDS's range is refused");
  assert.ok(r.problems.length >= 2);
  assert.doesNotThrow(() => parseLayerMap(""));
});

test("mapLayers: names alone, no connectivity", () => {
  const lyp = parseLyp(["poly.drawing - 66/20", "diff.drawing - 65/20", "licon1.drawing - 66/44", "li1.drawing - 67/20", "mcon.drawing - 67/44", "met1.drawing - 68/20", "met1.pin - 68/16", "via.drawing - 68/44", "met2.drawing - 69/20"].map((n) => `<properties><name>${n}</name><source>${n.split(" - ")[1]}@1</source></properties>`).join(""));
  const m = mapLayers(lyp.layers);
  assert.deepEqual(m.layers.POLY?.gds, [66, 20]);
  assert.deepEqual(m.layers.DIFF?.gds, [65, 20]);
  assert.deepEqual(m.layers.MET1?.gds, [67, 20], "li1 is the first metal");
  assert.deepEqual(m.layers.MET2?.gds, [68, 20]);
  assert.deepEqual(m.layers.MET2?.pin, [68, 16]);
});

test("mapLayers: a tap beside the diffusion, a cycle and a side branch in the connectivity", () => {
  const props = (names: string[]) => parseLyp(names.map((n) => `<properties><name>${n}</name><source>${n.split(" - ")[1]}@1</source></properties>`).join("")).layers;
  const lyp = props(["poly.drawing - 1/0", "tap.drawing - 2/0", "diff.drawing - 3/0", "cont.drawing - 4/0", "met1.drawing - 5/0", "via1.drawing - 6/0", "met2.drawing - 7/0", "via2.drawing - 8/0", "met3.drawing - 9/0", "vmim.drawing - 10/0", "mim.drawing - 11/0", "met1.pin - 5/2", "met2.pin - 7/2"]);
  const lyt = (conns: string[]) => parseLyt(`<technology><connectivity>${conns.map((c) => `<connection>${c}</connection>`).join("")}</connectivity></technology>`);
  // A tap through the same contact, listed before the diffusion: the diffusion is still DIFF.
  const tapFirst = mapLayers(lyp, lyt(["poly,cont,met1", "tap,cont,met1", "diff,cont,met1", "met1,via1,met2", "met2,via2,met3"]));
  assert.deepEqual(tapFirst.layers.DIFF?.gds, [3, 0]);
  // A connection back down, and a branch to the MIM before the next metal: the stack goes up once, metals only.
  const loop = mapLayers(lyp, lyt(["poly,cont,met1", "diff,cont,met1", "met1,via1,met2", "met2,via1,met1", "met2,vmim,mim", "met2,via2,met3"]));
  assert.deepEqual([loop.layers.MET1?.gds, loop.layers.MET2?.gds, loop.layers.MET3?.gds], [[5, 0], [7, 0], [9, 0]]);
  assert.deepEqual(loop.layers.VIA2?.gds, [8, 0]);
  assert.equal(loop.layers.MET4, undefined, "no metal is mapped twice");
  // A .map's label layer is found whatever the case of its layer name.
  const labelled = mapLayers(lyp, undefined, parseLayerMap("NAME MET1/PIN 5 25\n"));
  assert.deepEqual(labelled.layers.MET1?.label, [5, 25]);
});

test("xschemAttrs and readXschemDeviceSymbol: hostile inputs", () => {
  assert.deepEqual(xschemAttrs('a=1 b="two words" c="say \\"hi\\"" a=3 d='), { a: "1", b: "two words", c: 'say "hi"', d: "" });
  assert.deepEqual(xschemAttrs("x=1\r\ny=2"), { x: "1", y: "2" });
  assert.deepEqual(xschemAttrs('unterminated="abc'), { unterminated: "abc" });
  const sym = (pins: string) => `v {xschem version=3.4.5}\r\nK {type=nmos\r\nformat="@spiceprefix@name @pinlist @model w=@w"\r\ntemplate="name=M1 w=1u model=n spiceprefix=X"}\r\n${pins}`;
  const r = readXschemDeviceSymbol("n", sym("B 5 0 0 1 1 {name=g sim_pinnumber=2}\r\nB 5 0 0 1 1 {name=d sim_pinnumber=1}\r\nB 5 0 0 1 1 {name=D}\r\nB 5 0 0 1 1 {dir=in}"));
  assert.deepEqual(r.pins.map((p) => p.name), ["d", "g"], "a pin drawn twice (case aside) and a pin with no name are left out; sim_pinnumber orders the rest");
  assert.equal(r.problems.length, 2);
  assert.equal(r.type, "nmos");
  assert.deepEqual(readXschemDeviceSymbol("n", sym("B 5 0 0 1 1 {name=b sim_pinnumber=2}\nB 5 0 0 1 1 {name=a sim_pinnumber=1}")).pins.map((p) => p.name), ["a", "b"], "sim_pinnumber orders the netlist");
  assert.doesNotThrow(() => readXschemDeviceSymbol("x", ""));
  assert.equal(readXschemDeviceSymbol("x", "K {").type, "");
});

test("importDevices: kinds, roles, missing fields", () => {
  const sym = (type: string, pins: string[], tpl = "name=X1 model=m1", format = "@spiceprefix@name @pinlist @model") =>
    `K {type=${type}\nformat="${format}"\ntemplate="${tpl} spiceprefix=X"}\n${pins.map((p) => `B 5 0 0 10 10 {name=${p}}`).join("\n")}`;
  const lib = parseSpiceLibrary({ "m.lib": ".subckt m1 D G S B\n.ends\n.subckt dd 1 2\nD1 2 1 dmod\n.ends\n.SUBCKT M2 a b\n.ENDS" });
  const r = importDevices(
    {
      n: sym("nmos", ["d", "g", "s", "b"]),
      wrong: sym("nmos", ["x", "y", "z", "w", "v"], "name=X1 model=m9"),
      d: sym("diode", ["p", "q"], "name=D1 model=dd"),
      none: sym("pad", ["p"]),
      notype: "K {format=x}",
      dup: sym("nmos", ["d", "g", "s", "b"]),
      big: sym("resistor", ["p", "m"], "name=R1 model=M2 w=1e300 l=2e-6", "@spiceprefix@name @pinlist @model w=@w l=@l"),
    },
    lib,
  );
  const by = Object.fromEntries(r.devices.map((d) => [d.device.id, d.device]));
  assert.deepEqual(by.m1.pins.map((p) => p.role), ["drain", "gate", "source", "bulk"]);
  assert.deepEqual(by.m1.pins.map((p) => p.name), ["d", "g", "s", "b"], "the subcircuit's ports, lower case");
  assert.ok(by.n, "a second symbol of a model takes its file's name");
  assert.deepEqual(by.dd.pins.map((p) => `${p.name}:${p.role}`), ["p:cathode", "q:anode"], "the diode element inside the subcircuit gives the anode");
  assert.equal(by.M2.params.w, undefined, "a number past 1e12 is not a parameter");
  assert.equal(by.M2.params.l.default, 2, "metres in the template are µm in the package");
  const skipped = Object.fromEntries(r.skipped.map((s) => [s.file, s.why]));
  assert.match(skipped.wrong, /fits no role/);
  assert.match(skipped.none, /"pad"/);
  assert.match(skipped.notype, /no type=/);
});

test("parseSpiceLibrary: hostile inputs", () => {
  const lib = parseSpiceLibrary({
    "c.lib": "* corner file\r\n.LIB mos_tt\r\n  .include  'models.lib'  \r\n.ENDL\r\n.lib mos_ff\n.inc \"models.lib\"\n.endl mos_ff\n.lib mos_tt_mismatch\n.include models.lib\n.endl\n.lib dangling\n",
    "models.lib": ".subckt n1 d g s b w=1u\n+ l=2u ; comment\nM1 d g s b nmod w=w l=l $ inline\n.ends\n.model nmod nmos level=54\n.model weird psp103va\n.subckt n1 a b\n.ends\n.subckt\n.model\n",
  });
  assert.deepEqual(lib.subckts.get("n1")?.ports, ["d", "g", "s", "b"]);
  assert.equal(lib.subckts.get("n1")?.params.l, "2u", "a continuation line's parameters");
  assert.ok(lib.problems.some((p) => /no \.endl/.test(p)), "a section without .endl");
  assert.ok(lib.problems.some((p) => /\.subckt has no name/.test(p)));
  assert.ok(lib.problems.some((p) => /\.model card has no name/.test(p)));
  const corners = cornerLibraries(lib);
  assert.deepEqual(corners.map((c) => c.corners), [{ tt: "mos_tt", ff: "mos_ff" }], "a mismatch section is no corner");
  assert.ok(corners[0].reads.has("models.lib"));
  assert.deepEqual(compiledModelTypes(lib).map((c) => c.type), ["psp103va"]);
  assert.equal(sectionCorner("res_bcs"), "ff");
  assert.equal(sectionCorner("hbt_WCS"), "ss");
  assert.equal(sectionCorner("mos_tt_stat"), null);
  assert.equal(sectionCorner(""), null);
  assert.doesNotThrow(() => parseSpiceLibrary({ "e.lib": "" }));
});

test("parseSpiceLibrary and importDevices: spaces round =, a corner file of .model cards, quoted pin names, corner names", () => {
  const sub = parseSpiceLibrary({ "m.lib": ".subckt mymos d g s b w = 1u l = 0.15u\n.ends\n" }).subckts.get("mymos");
  assert.deepEqual(sub?.ports, ["d", "g", "s", "b"]);
  assert.equal(sub?.params.w, "1u");
  // A corner file whose sections hold the .model cards themselves reads its own file.
  const cards = parseSpiceLibrary({ "mos.lib": ".lib tt\n.model nch nmos level=54\n.endl\n.lib ff\n.model nch nmos level=54\n.endl\n" });
  assert.ok(cornerLibraries(cards)[0]?.reads.has("mos.lib"));
  const nmos = `K {type=nmos\nformat="@name @pinlist nch w=@w"\ntemplate="name=M1 model=nch w=1u"}\nB 5 0 0 1 1 {name=d}\nB 5 0 0 1 1 {name=g}\nB 5 0 0 1 1 {name=s}\nB 5 0 0 1 1 {name=b}`;
  const r = importPdk({ id: "cards", symbols: { nch: nmos }, symbolLibrary: "lib", models: { "mos.lib": ".lib tt\n.model nch nmos level=54\n.endl\n.lib ff\n.model nch nmos level=54\n.endl\n.lib ss\n.model nch nmos level=54\n.endl\n" } });
  assert.deepEqual(Object.keys(r.pdk.simulator?.ngspice?.corners ?? {}).sort(), ["ff", "ss", "tt"], "the corners of a .model-card corner file");
  // A quoted pin name in the symbol is renamed after the subcircuit's port, its quotes kept.
  const caps = parseSpiceLibrary({ "c.lib": ".subckt cap1 PLUS MINUS\nC1 PLUS MINUS 1p\n.ends\n" });
  const cap = importDevices({ cap1: `K {type=capacitor\nformat="@spiceprefix@name @pinlist cap1"\ntemplate="name=C1 model=cap1 spiceprefix=X"}\nB 5 0 0 1 1 {name="c0" dir=inout}\nB 5 0 0 1 1 {name="c1" dir=inout}` }, caps);
  const text = cap.devices[0]?.symbolText ?? "";
  assert.match(text, /name="plus"/);
  assert.match(text, /name="minus"/);
  // The xschem corner line only when every section is named prefix + corner id.
  const corner = (secs: string[]) => importPdk({ id: "c", symbols: { nch: nmos }, symbolLibrary: "lib", models: { "mos.lib": secs.map((n) => `.lib ${n}\n.model nch nmos level=54\n.endl\n`).join("") } }).pdk.xschem?.cornerCode;
  assert.equal(corner(["mos_tt", "mos_ff", "mos_ss"]), ".lib mos.lib mos_{corner}");
  assert.equal(corner(["mos_typ", "mos_bcs", "mos_wcs"]), undefined, "sections named otherwise than their corner id");
});

// ---------- CLI ----------

test("CLI pdk import: the package written, exit 1 until what is left is written, 2 on bad usage", async () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-pdk-import-"));
  try {
    const dir = join(root, "IHP Import");
    const r = await runCli(["pdk", "import", dir, "--lyt", join(TECH, "sg13g2.lyt"), "--symbols", SYMS, "--models", MODELS, "--supply", "1.2", "--json"]);
    assert.equal(r.code, 1, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.id, "ihp-import", "the id from the folder's name");
    assert.equal(out.ok, false);
    assert.ok(out.written.includes("pdk.json") && out.written.includes("symbols/sg13_lv_nmos.sym") && out.written.includes("data/models/cornerMOSlv.lib"));
    assert.ok(existsSync(join(dir, "data", "models", "sg13g2_moslv_mod.lib")), "the model files beside the package");
    assert.deepEqual(out.check.findings.filter((f: any) => f.severity === "error").map((f: any) => f.path).sort(), ["layout.rules", "layout.unit", "manifest.foundry", "manifest.licence", "manifest.node", "manifest.summary", "manifest.upstream"]);
    // The text report, and pdk check on the folder.
    const again = await runCli(["pdk", "import", dir, "--lyt", join(TECH, "sg13g2.lyt")]);
    assert.equal(again.code, 2, "a folder with a package is refused without --force");
    const forced = await runCli(["pdk", "import", dir, "--lyt", join(TECH, "sg13g2.lyt"), "--force", "--id", "ihp-layers"]);
    assert.equal(forced.code, 1);
    assert.match(forced.stdout, /layer +MET1 +8\/0 +Metal1/);
    assert.match(forced.stdout, /left +Design rules/);
    assert.equal((await runCli(["pdk", "check", dir])).code, 1);
    // Bad usage: nothing written.
    const empty = join(root, "empty");
    for (const argv of [
      ["pdk", "import"],
      ["pdk", "import", empty],
      ["pdk", "import", empty, "--lyt", join(root, "nope.lyt")],
      ["pdk", "import", empty, "--symbols", root],
      ["pdk", "import", empty, "--lyt", join(TECH, "sg13g2.lyt"), "--supply", "lots"],
      ["pdk", "import", empty, "--lyt", join(TECH, "sg13g2.lyt"), "--id", "Bad Id"],
      ["pdk", "import", empty, "extra", "--lyt", join(TECH, "sg13g2.lyt")],
      ["pdk", "check", "ihp-sg13g2", "--lyt", join(TECH, "sg13g2.lyt")],
    ]) {
      const bad = await runCli(argv);
      assert.equal(bad.code, 2, `${argv.join(" ")}: ${bad.stdout}${bad.stderr}`);
      assert.ok(!existsSync(join(empty, "pdk.json")), argv.join(" "));
    }
    // A symbol that is a link (broken, or to a file outside the folder) is not read.
    const syms = join(root, "syms");
    mkdirSync(syms);
    writeFileSync(join(syms, "real.sym"), readFileSync(join(SYMS, "sg13_lv_nmos.sym")));
    writeFileSync(join(root, "outside.sym"), readFileSync(join(SYMS, "sg13_lv_pmos.sym")));
    if (process.platform !== "win32") {
      symlinkSync(join(syms, "nowhere.sym"), join(syms, "broken.sym"));
      symlinkSync(join(root, "outside.sym"), join(syms, "linked.sym"));
      const linked = await runCli(["pdk", "import", join(root, "linked-pkg"), "--symbols", syms, "--models", MODELS, "--json"]);
      assert.equal(linked.code, 1, linked.stderr);
      assert.deepEqual(JSON.parse(linked.stdout).written.filter((f: string) => f.startsWith("symbols/")), ["symbols/real.sym"]);
    }
    // A project folder is never written into.
    mkdirSync(join(root, "proj"));
    writeFileSync(join(root, "proj", "project.json"), "{}");
    assert.equal((await runCli(["pdk", "import", join(root, "proj"), "--lyt", join(TECH, "sg13g2.lyt")])).code, 2);
    assert.ok(!existsSync(join(root, "proj", "pdk.json")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
