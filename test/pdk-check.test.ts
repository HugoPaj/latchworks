// `pdk check` (core/pdk-check.ts, core/pdk-check-node.ts, CLI): the three shipped packages have
// no errors; broken copies are flagged at the right JSON path, each finding with what to do; data
// that is not installed is a warning; the CLI's exit codes.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPdk, pdkFileReferences, type PdkFinding } from "../core/pdk-check.ts";
import { checkPdkPackage, pdkJsonOf } from "../core/pdk-check-node.ts";
import { runCli } from "../tools/cli.ts";

const SHIPPED = ["sky130", "gf180mcu", "ihp-sg13g2"];
const text = (id: string) => readFileSync(join(import.meta.dirname, "..", "pdks", id, "pdk.json"), "utf8");
const copy = (id: string) => JSON.parse(text(id));
const devIndex = (p: any, id: string) => p.devices.findIndex((d: { id: string }) => d.id === id);

/** The findings at `path` (of the severity, if given). */
const at = (findings: PdkFinding[], path: string, severity?: "error" | "warning") => findings.filter((f) => f.path === path && (!severity || f.severity === severity));

function flagged(p: unknown, path: string, severity: "error" | "warning", re?: RegExp) {
  const r = checkPdk(p);
  const hits = at(r.findings, path, severity);
  assert.ok(hits.length, `expected a ${severity} at ${path}; got:\n${r.findings.map((f) => `${f.severity} ${f.path}: ${f.message}`).join("\n")}`);
  if (re) assert.ok(hits.some((h) => re.test(h.message)), `${path}: ${hits.map((h) => h.message).join(" / ")} does not match ${re}`);
  for (const h of hits) assert.ok(h.fix.length > 3, `${path} has a fix`);
  if (severity === "error") assert.equal(r.ok, false);
  return r;
}

for (const id of SHIPPED) {
  test(`[${id}] the shipped package has no errors`, () => {
    const r = checkPdk(text(id));
    assert.equal(r.id, id);
    assert.deepEqual(r.findings.filter((f) => f.severity === "error"), []);
    // With the files it names, when installed (a warning otherwise).
    const node = checkPdkPackage(pdkJsonOf(id)!);
    assert.deepEqual(node.findings.filter((f) => f.severity === "error"), [], node.findings.map((f) => `${f.path}: ${f.message}`).join("\n"));
    assert.ok(pdkFileReferences(copy(id)).some((f) => f.base === "models"), "the model files are listed");
  });
}

test("the loader's validation is reported at its path, with a fix", () => {
  const p = copy("sky130");
  const i = devIndex(p, "nfet_01v8");
  p.devices[i].spice = p.devices[i].spice.replace("{name}", "XM");
  const r = flagged(p, `devices[${i}].spice`, "error", /^nfet_01v8: must contain \{name\}/);
  assert.match(at(r.findings, `devices[${i}].spice`)[0].fix, /docs\/pdk-package-format\.md/);
  delete p.defaultSupply;
  flagged(p, "defaultSupply", "error");
  const bad = checkPdk("{ not json");
  assert.equal(bad.ok, false);
  assert.equal(bad.findings[0].path, "");
  assert.match(bad.findings[0].message, /not valid JSON/);
});

test("device templates name only the device's pins and parameters", () => {
  const p = copy("sky130");
  const i = devIndex(p, "res_high_po");
  p.devices[i].spice += " foo={w*bogus}";
  flagged(p, `devices[${i}].spice`, "error", /Unknown name "bogus"/);
  const q = copy("ihp-sg13g2");
  const j = devIndex(q, "inductor3");
  q.devices[j].lvs = q.devices[j].lvs.replace("{pin.lc}", "{pin.zz}");
  flagged(q, `devices[${j}].lvs`, "error", /\{pin\.zz\} is not one of the pins/);
  const k = devIndex(q, "rsil");
  q.devices[k].spice = q.devices[k].spice.replace("{name}", "{name} {spiral}");
  flagged(q, `devices[${k}].spice`, "error", /\{spiral\} is only for an inductor/);
  const d = copy("gf180mcu");
  const n = devIndex(d, "nfet_03v3");
  d.devices[n].display = "{w}/{len}";
  flagged(d, `devices[${n}].display`, "warning", /\{len\}/);
});

test("layout references: devices, cells, layers, checks", () => {
  const p = copy("sky130");
  p.layout.devices.nope = { signoffNote: "x" };
  p.layout.devices.npn_05v5_W1p00L1p00.cell = "no_such_cell";
  p.layout.devices.cap_mim_m3_1.mim.bottom = "TOPMETAL2";
  p.layout.devices.res_high_po.contactSlot.layer = "VIA9";
  p.layout.cells.pnp_05v5_W0p68L0p68.pins[0].layer = "MET9";
  p.layout.cells.pnp_05v5_W0p68L0p68.device = "pnp_nope";
  const r = flagged(p, "layout.devices.nope", "error", /not a device of the package/);
  assert.ok(at(r.findings, "layout.devices.npn_05v5_W1p00L1p00.cell", "error").length);
  assert.match(at(r.findings, "layout.devices.cap_mim_m3_1.mim.bottom", "error")[0].message, /TOPMETAL2 is not one of the package's layout layers/);
  assert.ok(at(r.findings, "layout.devices.res_high_po.contactSlot.layer", "error").length);
  assert.ok(at(r.findings, "layout.cells.pnp_05v5_W0p68L0p68.pins[0].layer", "error").length);
  assert.ok(at(r.findings, "layout.cells.pnp_05v5_W0p68L0p68.device", "error").length);

  const q = copy("ihp-sg13g2");
  q.layout.devices.inductor2.uncompared["lvs-foo"] = "why";
  q.layout.devices.cap_cmim.markerExempt["antenna-magic"] = { rules: ["x"], why: "y" };
  q.layout.devices.rsil.signoffExcept = { zz: { values: [1], note: "n" } };
  const s = flagged(q, "layout.devices.inductor2.uncompared.lvs-foo", "error", /not a sign-off check/);
  assert.ok(at(s.findings, "layout.devices.cap_cmim.markerExempt.antenna-magic", "warning").length, "a check the package has no deck for");
  assert.ok(at(s.findings, "layout.devices.rsil.signoffExcept.zz", "error").length);
});

test("rules exist for every drawn layer, and rule tables name layout layers", () => {
  const p = copy("gf180mcu");
  delete p.layout.rules.width.MET2;
  delete p.layout.rules.spacing.VIA1;
  p.layout.rules.width.FOO = 100;
  p.layout.rules.enclosure[0].inner = "BAR";
  const r = flagged(p, "layout.rules.width", "error", /MET2 is drawn but has no width rule/);
  assert.ok(at(r.findings, "layout.rules.spacing", "error").some((f) => /VIA1/.test(f.message)));
  assert.ok(at(r.findings, "layout.rules.width.FOO", "error").length);
  assert.ok(at(r.findings, "layout.rules.enclosure[0].inner", "error").length);
});

test("a fill's keepoutMasks names a mask the package writes", () => {
  const p = copy("gf180mcu");
  p.layout.density.POLY.fill.keepoutMasks = { RES_MK: 19700, RESMK: 100 };
  const r = flagged(p, "layout.density.POLY.fill.keepoutMasks.RESMK", "error", /keeps clear of the mask RESMK, which no device's "layers" nor "derived" writes/);
  assert.deepEqual(at(r.findings, "layout.density.POLY.fill.keepoutMasks.RES_MK"), []);
});

test("every device is signed off or says why not", () => {
  const p = copy("gf180mcu");
  delete p.layout.devices.nfet_03v3.signoff;
  delete p.layout.devices.nfet_03v3.signoffNote;
  const r = flagged(p, "layout.devices.nfet_03v3", "warning", /neither "signoff": true nor has a signoffNote/);
  assert.equal(r.ok, true, "a warning only");
  delete p.layout.devices.pfet_03v3;
  flagged(p, `devices[${devIndex(p, "pfet_03v3")}]`, "warning", /no layout\.devices entry/);
});

test("decks, closed boxes, pad ring, harnesses and standard cells name what exists", () => {
  const p = copy("sky130");
  delete p.layout.signoff.netgen.file;
  p.layout.lvsBlackBox.cells[0] = "io_nope";
  p.layout.padRing.kinds.analog.cell = "io_nope";
  p.layout.padRing.kinds.vccd.core = ["NOPE"];
  p.layout.padRing.required.push("nokind");
  p.layout.padRing.route.horizontal = "TOPMETAL2";
  p.layout.harnesses["tt-analog-1x2"].pins[0].layer = "MET9";
  p.layout.harnesses["tt-analog-1x2"].shuttles = ["nowhere"];
  p.layout.stdCells.pinAccessLayer = "TOPMETAL2";
  p.layout.stdCells.tapPolicy = "sometimes";
  const r = flagged(p, "layout.signoff.netgen.file", "error");
  for (const path of ["layout.lvsBlackBox.cells[0]", "layout.padRing.kinds.analog.cell", "layout.padRing.kinds.vccd.core[0]", `layout.padRing.required[${p.layout.padRing.required.length - 1}]`, "layout.padRing.route.horizontal", "layout.harnesses.tt-analog-1x2.pins[0].layer", "layout.harnesses.tt-analog-1x2.shuttles[0]", "layout.stdCells.pinAccessLayer", "layout.stdCells.tapPolicy"]) {
    assert.ok(at(r.findings, path, "error").length, path);
  }
  const q = copy("ihp-sg13g2");
  q.layout.lvsBlackBox.magicOpaque = "both";
  flagged(q, "layout.lvsBlackBox", "error", /cannot both be set/);
});

test("a harness's empty layout and submission name the frame's own pins, layers and buses", () => {
  const p = copy("sky130");
  const h = p.layout.harnesses["caravel-analog"];
  assert.deepEqual(checkPdk(p).findings.filter((f) => f.path.startsWith("layout.harnesses")), []);
  h.emptyLayout.reach = -4000;
  h.emptyLayout.pins[0].layer = "MET9";
  h.emptyLayout.pins[1].box = [10, 0, 5, 10];
  h.submission.ports[3] = "vssx";
  h.submission.wirable.push("ua[");
  h.submission.wirable.push(7);
  h.submission.gpio.pads["7"][0] = "gpio_analog[99]";
  delete h.submission.gpio.unwired;
  delete h.emptyLayout.pins[2].name;
  h.submission.text["verilog/rtl/user_defines.v"].push("`define USER_CONFIG_GPIO_40_INIT {gpio:40}");
  const r = flagged(p, "layout.harnesses.caravel-analog.emptyLayout.reach", "error", /reach/);
  for (const [path, re] of [
    ["layout.harnesses.caravel-analog.emptyLayout.pins[0].layer", /MET9/],
    ["layout.harnesses.caravel-analog.emptyLayout.pins[1].box", /io_analog\[4\]'s box/],
    ["layout.harnesses.caravel-analog.submission.ports[3]", /vssx/],
    [`layout.harnesses.caravel-analog.submission.wirable[${h.submission.wirable.length - 2}]`, /starts with "ua\["/],
    [`layout.harnesses.caravel-analog.submission.wirable[${h.submission.wirable.length - 1}]`, /starts with 7/],
    ["layout.harnesses.caravel-analog.submission.gpio.pads.7[0]", /gpio_analog\[99\]/],
    ["layout.harnesses.caravel-analog.submission.gpio.unwired", /unwired/],
    ["layout.harnesses.caravel-analog.emptyLayout.pins[2].name", /has no name/],
  ] as const) assert.ok(at(r.findings, path, "error").some((x) => re.test(x.message)), `${path}: ${at(r.findings, path).map((x) => x.message).join(" / ") || "nothing"}`);
  // A netlist written in the frame's own order is allowed, with a warning.
  const q = copy("sky130");
  delete q.layout.harnesses["caravel-analog"].submission.ports;
  flagged(q, "layout.harnesses.caravel-analog.submission.ports", "warning", /frame's own port order/);
  assert.ok(at(r.findings, "layout.harnesses.caravel-analog.submission.text[\"verilog/rtl/user_defines.v\"]", "warning").some((x) => /\{gpio:40\}.*always written unwired/.test(x.message)), "a pad no pins reach");
  const g = copy("sky130");
  delete g.layout.harnesses["caravel-analog"].submission.gpio;
  flagged(g, "layout.harnesses.caravel-analog.submission.text[\"verilog/rtl/user_defines.v\"]", "error", /declares no gpio pad modes/);
});

test("foundry PCells: a library and each device's pcell name what exists", () => {
  const fresh = () => copy("ihp-sg13g2");
  // The shipped package's libraries are listed as files to install.
  assert.ok(pdkFileReferences(fresh()).some((r) => r.path === "layout.pcellLibraries.SG13_dev.paths[0]" && r.base === "tech"));
  let p = fresh();
  p.layout.pcellLibraries.SG13_dev.engine = "skill";
  flagged(p, "layout.pcellLibraries.SG13_dev.engine", "error", /not a PCell engine/);
  for (const bad of ["/abs/python", "../escape", "a/../../b", "C:\\lib", 7]) {
    p = fresh();
    p.layout.pcellLibraries.SG13_dev.paths = [bad];
    flagged(p, "layout.pcellLibraries.SG13_dev.paths[0]", "error", /below the tech folder/);
  }
  p = fresh();
  p.layout.pcellLibraries.SG13_dev.paths = [];
  flagged(p, "layout.pcellLibraries.SG13_dev.paths", "error");
  for (const bad of ["os; import x", "", "1lib", null]) {
    p = fresh();
    p.layout.pcellLibraries.SG13_dev.import = bad;
    flagged(p, "layout.pcellLibraries.SG13_dev.import", "error");
  }
  p = fresh();
  delete p.layout.pcellLibraries.SG13_dev.version;
  flagged(p, "layout.pcellLibraries.SG13_dev.version", "error");
  p = fresh();
  p.layout.devices.rsil.pcell.library = "Nope";
  flagged(p, "layout.devices.rsil.pcell.library", "error", /not a PCell library/);
  p = fresh();
  p.layout.devices.rsil.pcell.params.w = "{width}u";
  flagged(p, "layout.devices.rsil.pcell.params.w", "error", /not a parameter of rsil/);
  p = fresh();
  p.layout.devices.rsil.pcell.params.w = { v: 1 };
  flagged(p, "layout.devices.rsil.pcell.params.w", "error");
  p = fresh();
  delete p.layout.devices.rsil.pcell.pins.n;
  flagged(p, "layout.devices.rsil.pcell.pins", "error", /pin n has no PCell terminal/);
  p = fresh();
  p.layout.devices.rsil.pcell.pins.q = "X";
  flagged(p, "layout.devices.rsil.pcell.pins.q", "error", /not a pin of rsil/);
  // A substrate pin may be left out, but one that is given names a terminal.
  p = fresh();
  p.layout.devices.rsil.pcell.pins.b = "";
  flagged(p, "layout.devices.rsil.pcell.pins.b", "error", /names no PCell terminal/);
  p = fresh();
  p.layout.devices.rsil.pcell.pins.b = 3;
  flagged(p, "layout.devices.rsil.pcell.pins.b", "error", /names no PCell terminal/);
  // upright is the reason, as for a fixed cell (layout.cells.<id>.upright), not a switch.
  p = fresh();
  p.layout.devices.rsil.pcell.upright = "its decks measure it along its own axes";
  assert.deepEqual(at(checkPdk(p).findings, "layout.devices.rsil.pcell.upright"), []);
  p = fresh();
  p.layout.devices.rsil.pcell.upright = true;
  flagged(p, "layout.devices.rsil.pcell.upright", "error", /why the cell may not be turned/);
  p = fresh();
  p.layout.devices.rsil.pcell.keepout = { MET9: 100, MET1: -1 };
  flagged(p, "layout.devices.rsil.pcell.keepout.MET9", "error");
  flagged(p, "layout.devices.rsil.pcell.keepout.MET1", "error", /0 or more/);
  p = fresh();
  p.layout.devices.rsil.cell = Object.keys(p.layout.cells)[0];
  flagged(p, "layout.devices.rsil.pcell", "error", /both a fixed foundry cell and a PCell/);
  p = fresh();
  p.layout.devices.rsil.pcell = "rsil";
  flagged(p, "layout.devices.rsil.pcell", "error");
});

test("files: not installed is a warning; a missing file is a warning that says to run setup", () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-pdk-check-"));
  const cache = process.env.LATCHWORKS_CACHE;
  try {
    process.env.LATCHWORKS_CACHE = join(dir, "cache");
    const pkg = join(dir, "lab-pdk");
    mkdirSync(pkg);
    const p = copy("gf180mcu");
    p.id = "lab-pdk";
    writeFileSync(join(pkg, "pdk.json"), JSON.stringify(p));
    const none = checkPdkPackage(pdkJsonOf(pkg)!);
    assert.equal(none.installed, false);
    assert.equal(none.ok, true);
    assert.match(none.findings[0].message, /not installed/);
    assert.equal(none.findings[0].fix, "Run npm run setup.");
    // Installed, but without the deck files.
    mkdirSync(join(dir, "cache", "pdks", "lab-pdk", p.version, "models"), { recursive: true });
    for (const f of pdkFileReferences(p).filter((x) => x.base === "models")) {
      mkdirSync(join(dir, "cache", "pdks", "lab-pdk", p.version, "models", f.file, ".."), { recursive: true });
      writeFileSync(join(dir, "cache", "pdks", "lab-pdk", p.version, "models", f.file), "* model\n");
    }
    const some = checkPdkPackage(join(pkg, "pdk.json"));
    assert.equal(some.installed, true);
    assert.equal(some.ok, true);
    const deck = at(some.findings, "layout.signoff.klayout.file", "warning");
    assert.equal(deck.length, 1);
    assert.match(deck[0].message, /tech\/klayout\/drc\/gf180mcu\.drc is not installed/);
    assert.match(deck[0].fix, /npm run setup/);
    assert.ok(!some.findings.some((f) => f.path.startsWith("simulator.")), "the model files are there");
  } finally {
    if (cache === undefined) delete process.env.LATCHWORKS_CACHE;
    else process.env.LATCHWORKS_CACHE = cache;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI pdk check: exit 0 clean, 1 on an error, 2 on bad usage", async () => {
  const ok = await runCli(["pdk", "check", "sky130"]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /sky130: 0 errors/);
  const dir = mkdtempSync(join(tmpdir(), "latchworks-pdk-cli-"));
  try {
    const p = copy("ihp-sg13g2");
    p.layout.devices.rsil.cell = "nope";
    writeFileSync(join(dir, "pdk.json"), JSON.stringify(p));
    const bad = await runCli(["pdk", "check", dir]);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /error +layout\.devices\.rsil\.cell: "nope" is not a foundry cell/);
    const json = JSON.parse((await runCli(["pdk", "check", join(dir, "pdk.json"), "--json"])).stdout);
    assert.equal(json.ok, false);
    assert.ok(json.findings.some((f: PdkFinding) => f.path === "layout.devices.rsil.cell" && f.severity === "error" && f.fix));
    writeFileSync(join(dir, "pdk.json"), "{");
    assert.equal((await runCli(["pdk", "check", dir])).code, 1, "a file that does not parse is an error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal((await runCli(["pdk", "check"])).code, 2);
  assert.equal((await runCli(["pdk", "check", "no-such-pdk"])).code, 2);
  assert.equal((await runCli(["pdk", "lint", "sky130"])).code, 2);
});
