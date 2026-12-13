// SKY130's real standard cells (sky130_fd_sc_hd, from the package's pinned ciel release) through the
// foundry digital flow and the foundry decks:
// - the package's `layout.stdCells` against the installed LEF, Liberty and CDL: every qualified cell has
//   a legal pin access (none dropped), the table's hash is the package's `pinAccessTableHash`, and the
//   qualified cells are exactly the GDS subset setup installs;
// - Phase 0: `buildRowQualificationLayout` (every qualified cell in every orientation between
//   neighbours, with the tap policy and the power straps) clean under Magic DRC, KLayout DRC and
//   Magic + Netgen hierarchical LVS against the library's own SPICE; a broken copy fails both DRCs
//   and a miswired schematic fails LVS;
// - a sequential block (a 4-bit counter with an asynchronous reset, a shift register, a parity and a
//   mux output, constant outputs) hardened by `hardenDigitalBlock` on the three real Liberty corners:
//   clean SS/TT/FF STA (setup, hold, recovery, removal), then clean on the three decks, also with its
//   ground isolated in the deep N-well.
//
// Skipped when the hd assets (`npm run setup sky130`) or Magic, KLayout and Netgen are missing, unless
// LATCHWORKS_SIGNOFF_REQUIRED=1.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMacroSignoff, writeMacroDir } from "../core/digital-macro-node.ts";
import { placeMacroInParent } from "./macro-parent-fixture.ts";
import { signoffMacro } from "../tools/macro-signoff.ts";
import { loadPdk, readTechFile, techDir } from "../core/pdk-node.ts";
import { loadStdCellAssets, type StdCellAssets } from "../core/digital-harden-node.ts";
import { hardenDigitalBlock } from "../core/digital-harden.ts";
import { buildRowQualificationLayout, buildStdCellLibrary, generatePinAccessTable } from "../core/digital-stdcell.ts";
import { layoutStdCellCdl, type YosysJson } from "../core/digital-pnr.ts";
import { runDrc, type LayoutCell } from "../core/layout.ts";
import { runSignoffJob, toolPath } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, type SignoffCheck } from "../core/signoff.ts";

const required = !!process.env.LATCHWORKS_SIGNOFF_REQUIRED;
const pdk = loadPdk("sky130");
const cfg = pdk.layout?.stdCells;
const installed = !!cfg && !!readTechFile(pdk, cfg.lef.cells) && !!readTechFile(pdk, cfg.gds);
const absentTools = ["magic", "klayout", "netgen"].filter((t) => !toolPath(t as "magic"));
const assetSkip = installed ? false : required ? false : "sky130_fd_sc_hd is not installed (npm run setup sky130)";
const deckSkip = assetSkip || (absentTools.length && !required ? `${absentTools.join(", ")} not installed` : false);
const DECKS: SignoffCheck[] = ["drc-magic", "drc-klayout", "lvs-netgen"];

const text = (file: string) => new TextDecoder().decode(readTechFile(pdk, file)!);
let assetsMemo: StdCellAssets | null = null;
const assets = () => (assetsMemo ??= loadStdCellAssets(pdk));

/** Runs one deck; LVS compares against the library's SPICE followed by `top`. */
function deck(check: SignoffCheck, layout: LayoutCell, top?: string) {
  const schematicNetlist = check.startsWith("lvs") ? `${text(cfg!.cdl)}\n${top}` : undefined;
  const job = buildSignoffJob(check, { pdk, layout, ...(schematicNetlist ? { schematicNetlist } : {}) });
  const run = runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 1_800_000 });
  return readSignoffRun(job, run);
}
const rules = (r: ReturnType<typeof deck>) => [...new Set(r.findings.map((f) => f.rule))].sort();

if (required && !installed) test("sky130_fd_sc_hd is installed (LATCHWORKS_SIGNOFF_REQUIRED=1)", () => assert.fail("Run `npm run setup sky130` to install the standard cells."));

test("SKY130 stdCells: every qualified cell has pin access, the hash and the GDS subset match the package", { skip: assetSkip }, () => {
  const a = assets();
  const subset = new Set(pdk.sources.flatMap((s) => s.subset ?? []).filter((s) => s.to === cfg!.gds.split("/").pop()).flatMap((s) => s.structures ?? []));
  assert.deepEqual([...cfg!.qualifiedCells!].sort(), [...subset].sort(), "qualifiedCells is the GDS subset");
  assert.equal(a.lib.cells.length, subset.size);
  assert.deepEqual(a.context.pinAccess!.droppedCells, []);
  assert.equal(a.context.pinAccess!.hash, cfg!.pinAccessTableHash);
  // the Liberty is cut to the qualified cells; only the fillers and the tap have no timing view
  const timed = a.lib.cells.filter((c) => c.role !== "fill" && c.role !== "tap").map((c) => c.name).sort();
  for (const c of ["ss", "tt", "ff"] as const) assert.deepEqual(a.corners.find((k) => k.name === c)!.libraries[0].cells.map((x) => x.name).sort(), timed, `${c} Liberty cut to the qualified cells`);
  // a cell that exists in the LEF but is not qualified stays out of the flow
  assert.ok(buildStdCellLibrary(a.cellLef, cfg!, pdk).cells.length > subset.size);
});

test("SKY130 Phase 0: the row qualification layout is clean under Magic DRC, KLayout DRC and Netgen LVS; breaks are caught", { skip: deckSkip, timeout: 3_600_000 }, () => {
  const a = assets();
  const table = generatePinAccessTable(a.lib, pdk);
  const q = buildRowQualificationLayout(a.lib, pdk, { table });
  assert.equal(q.conflicts.length, 0);
  const tested = new Set(q.placements.filter((p) => p.dut).map((p) => p.cell));
  assert.deepEqual(a.lib.cells.map((c) => c.name).filter((n) => !tested.has(n)), [cfg!.tapCell], "every qualified cell but the tap is a cell under test (the tap is in every row)");
  assert.deepEqual(runDrc(q.layout), []);
  const cdl = layoutStdCellCdl(q.layout, text(cfg!.cdl));
  for (const check of DECKS) {
    const r = deck(check, q.layout, cdl);
    console.log(`# Phase 0 ${check}: ${r.summary} (${q.placements.length} placements, ${q.rows} rows)`);
    assert.equal(r.clean, true, `${check}: ${r.summary}\n${r.findings.slice(0, 5).map((f) => f.rule + " " + f.message).join("\n")}`);
  }
  // met1 70 nm above the top rail on another net, and li1 across a cell's internals
  const top = q.layout.bbox.y2;
  const broken: LayoutCell = {
    ...q.layout,
    shapes: [
      ...q.layout.shapes,
      { id: "bad1", layer: "MET2", x1: 1000, y1: top + 310, x2: 5000, y2: top + 450, net: "bad1" },
      { id: "bad2", layer: "MET1", x1: 600, y1: 900, x2: 3000, y2: 1080, net: "bad2" },
    ],
  };
  for (const check of ["drc-magic", "drc-klayout"] as const) {
    const r = deck(check, broken);
    assert.equal(r.clean, false, `${check} catches the break`);
    console.log(`# Phase 0 ${check}, broken: ${rules(r).join(", ")}`);
  }
  // one inverter under test with its output on its input's net in the schematic (each signal pin is on a
  // net of its own, so swapping two would be the same graph)
  const inv = q.placements.find((p) => p.dut && /__inv_1$/.test(p.cell))!;
  const shorted = cdl.split("\n").map((l) => {
    if (!l.startsWith(`X${inv.instName} `)) return l;
    const w = l.split(/\s+/);
    w[w.length - 2] = w[1];
    return w.join(" ");
  }).join("\n");
  assert.notEqual(shorted, cdl);
  const lvs = deck("lvs-netgen", q.layout, shorted);
  assert.equal(lvs.clean, false, "Netgen catches the miswired schematic");
});

const SDC = `create_clock -name clk -period 10 [get_ports clk]
set_input_delay 0.5 -clock clk [all_inputs -no_clocks]
set_output_delay 0.5 -clock clk [all_outputs]
set_false_path -from [get_ports rst_n]
`;

for (const isolate of [false, true]) {
  test(`SKY130 hardened counter${isolate ? " with its ground in the deep N-well" : ""}: clean SS/TT/FF STA, Magic DRC, KLayout DRC and Netgen LVS`, { skip: deckSkip, timeout: 1_800_000 }, async () => {
    const a = assets();
    const h = hardenDigitalBlock({ netlist: counterJson(), context: a.context, timing: { corners: a.corners, sdc: SDC }, name: isolate ? "ctr_iso" : "ctr", floorplan: { utilization: 0.4 }, cdl: a.cdl, cellLef: a.cellLef, ...(isolate ? { isolateGround: true } : {}) });
    assert.ok(h.ok && h.macro, JSON.stringify(h.error));
    for (const c of h.sta.corners) {
      for (const k of ["setup", "hold", "recovery", "removal"] as const) assert.equal(c.checks[k].violations, 0, `${c.corner} ${k}`);
      assert.ok(c.checks.setup.wns! > 0 && c.checks.hold.wns! > 0, `${c.corner} setup ${c.checks.setup.wns} hold ${c.checks.hold.wns}`);
      console.log(`# ${c.corner}: setup WNS ${c.checks.setup.wns!.toFixed(3)} ns, hold WNS ${c.checks.hold.wns!.toFixed(3)} ns`);
    }
    const layout = h.macro.layout;
    if (isolate) assert.ok(layout.extraGds?.some((b) => b.gds[0] === 64 && b.gds[1] === 18), "deep N-well drawn");
    assert.deepEqual(runDrc(layout), []);
    for (const check of DECKS) {
      const r = deck(check, layout, h.macro.files.cdl);
      console.log(`# ${layout.name} ${check}: ${r.summary}`);
      assert.equal(r.clean, true, `${check}: ${r.summary}\n${r.findings.slice(0, 5).map((f) => f.rule + " " + f.message).join("\n")}`);
    }
    // Saved, the macro signs off from its folder alone (its GDS as saved: cli signoff --macro, MCP
    // signoff_macro), and the run is recorded; a CDL edited afterwards fails LVS and is not recorded.
    const proj = mkdtempSync(join(tmpdir(), "lw-macro-signoff-"));
    try {
      writeMacroDir(proj, h.macro.manifest, h.macro.files);
      const saved = await signoffMacro(proj, layout.name, pdk);
      assert.deepEqual(saved.reports.map((r) => [r.check, r.clean]), DECKS.map((d) => [d, true]), saved.reports.map((r) => r.summary).join("\n"));
      assert.equal(saved.clean, true);
      assert.deepEqual(readMacroSignoff(proj, layout.name)?.checks.map((c) => c.clean), DECKS.map(() => true));
      if (!isolate) placeMacroInParent(pdk, proj, layout.name, DECKS);
      const cdlFile = join(proj, "macros", layout.name, `${layout.name}.cdl`);
      const cdl = readFileSync(cdlFile, "utf8");
      const lines = cdl.split("\n");
      const x = lines.findIndex((l) => /^X/i.test(l) && / q\[?0/.test(l));
      assert.ok(x >= 0, "a cell driving q[0]");
      lines[x] = lines[x].replace(/ q(\[?)0(\]?) /, " q$11$2 ");
      writeFileSync(cdlFile, lines.join("\n"));
      const broken = await signoffMacro(proj, layout.name, pdk, { checks: ["lvs-netgen"] });
      assert.deepEqual([broken.stale, broken.clean, broken.recorded], [true, false, null]);
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });
}

test("SKY130 hardening refuses a reset with unconstrained removal timing, with what to do", { skip: assetSkip, timeout: 600_000 }, () => {
  const a = assets();
  const h = hardenDigitalBlock({ netlist: counterJson(), context: a.context, timing: { corners: a.corners, sdc: SDC.replace(/set_false_path.*\n/, "") }, name: "ctr", floorplan: { utilization: 0.4 }, cdl: a.cdl, cellLef: a.cellLef });
  assert.equal(h.ok, false);
  assert.match(String(h.error?.reason), /removal cnt_reg\[0\]\/RESET_B/);
  assert.match(String(h.error?.fix), /set_false_path/);
});

/** A 4-bit counter (asynchronous reset, enable), a 4-bit shift register, parity and mux outputs and two constants, mapped by hand. */
function counterJson(): YosysJson {
  const P = "sky130_fd_sc_hd__";
  let bit = 2;
  const nb = () => bit++;
  const cells: Record<string, unknown> = {};
  const clk = nb(), rst_n = nb(), en = nb(), din = nb();
  const q = [nb(), nb(), nb(), nb()], s = [nb(), nb(), nb(), nb()];
  let carry = en;
  for (let i = 0; i < 4; i++) {
    const d = nb();
    cells[`$abc$x${i}`] = { type: P + "xor2_1", hide_name: 1, connections: { A: [q[i]], B: [carry], X: [d] } };
    if (i < 3) {
      const c = nb();
      cells[`$abc$a${i}`] = { type: P + "and2_1", hide_name: 1, connections: { A: [q[i]], B: [carry], X: [c] } };
      carry = c;
    }
    cells[`\\cnt_reg[${i}]`] = { type: P + "dfrtp_1", connections: { CLK: [clk], D: [d], RESET_B: [rst_n], Q: [q[i]] } };
    cells[`\\sr_reg[${i}]`] = { type: P + "dfxtp_1", connections: { CLK: [clk], D: [i ? s[i - 1] : din], Q: [s[i]] } };
  }
  const par = nb(), m = nb();
  cells["$abc$par"] = { type: P + "xnor2_1", hide_name: 1, connections: { A: [q[0]], B: [s[3]], Y: [par] } };
  cells["$abc$mux"] = { type: P + "mux2_1", hide_name: 1, connections: { A0: [q[3]], A1: [s[0]], S: [en], X: [m] } };
  return {
    creator: "hand-mapped test",
    modules: {
      ctr: {
        attributes: { top: "00000000000000000000000000000001" },
        ports: {
          clk: { direction: "input", bits: [clk] },
          rst_n: { direction: "input", bits: [rst_n] },
          en: { direction: "input", bits: [en] },
          din: { direction: "input", bits: [din] },
          q: { direction: "output", bits: q },
          so: { direction: "output", bits: [s[3]] },
          par: { direction: "output", bits: [par] },
          m: { direction: "output", bits: [m] },
          hi: { direction: "output", bits: ["1"] },
          lo: { direction: "output", bits: ["0"] },
        },
        cells,
        netnames: { "\\q": { bits: q }, "\\s": { bits: s } },
      },
    },
  } as unknown as YosysJson;
}
