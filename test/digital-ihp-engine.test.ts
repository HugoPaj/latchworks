// IHP SG13G2's real standard cells (sg13g2_stdcell, from the package's pinned IHP-Open-PDK commit)
// through the foundry digital flow and every foundry deck the package declares:
// - the package's `layout.stdCells` against the installed LEF, Liberty and CDL: every qualified cell
//   has a legal pin access (none dropped), the table's hash is the package's `pinAccessTableHash`, the
//   qualified cells are exactly the GDS subset setup installs, and a cell of the LEF whose pin no
//   Via1 reaches (nand4_1's A: no cut with its Metal1 end-cap enclosure fits) is dropped with why;
// - Phase 0: `buildRowQualificationLayout` (every qualified cell in every orientation between
//   neighbours, self-tapped rows, the power straps over fillers) clean under Magic DRC, KLayout DRC,
//   Magic + Netgen LVS and KLayout LVS (hierarchical, against the library's own CDL); a broken copy
//   fails both DRCs and a miswired schematic fails both LVS decks;
// - a sequential block (a 4-bit counter with an asynchronous reset, a shift register, a parity and a
//   mux output, constant outputs) hardened by `hardenDigitalBlock` on the three real Liberty corners
//   (slow 1.08 V 125 °C, typical 1.2 V 25 °C, fast 1.32 V -40 °C): clean SS/TT/FF STA (setup, hold,
//   recovery, removal), then clean on the four decks.
//
// The package declares no isolated ground: with the macro over nBuLay, KLayout DRC and both LVS decks
// pass, but Magic's IHP tech flags N-well against diffusion in the isolated P-well (nmosi.c) inside the
// foundry's own flops, so `isolation` stays out of the package.
//
// Skipped when the stdcell assets (`npm run setup ihp-sg13g2`) or Magic, KLayout and Netgen are missing,
// unless LATCHWORKS_SIGNOFF_REQUIRED=1.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeMacroDir } from "../core/digital-macro-node.ts";
import { signoffMacro } from "../tools/macro-signoff.ts";
import { placeMacroInParent } from "./macro-parent-fixture.ts";
import { loadPdk, readTechFile, techDir } from "../core/pdk-node.ts";
import { loadStdCellAssets, type StdCellAssets } from "../core/digital-harden-node.ts";
import { hardenDigitalBlock } from "../core/digital-harden.ts";
import { buildRowQualificationLayout, buildStdCellLibrary, generatePinAccessTable } from "../core/digital-stdcell.ts";
import { layoutStdCellCdl, type YosysJson } from "../core/digital-pnr.ts";
import { runDrc, type LayoutCell } from "../core/layout.ts";
import { runSignoffJob, toolPath } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks, type SignoffCheck } from "../core/signoff.ts";

const required = !!process.env.LATCHWORKS_SIGNOFF_REQUIRED;
const pdk = loadPdk("ihp-sg13g2");
const cfg = pdk.layout?.stdCells;
const installed = !!cfg && !!readTechFile(pdk, cfg.lef.cells) && !!readTechFile(pdk, cfg.gds);
const absentTools = ["magic", "klayout", "netgen"].filter((t) => !toolPath(t as "magic"));
const assetSkip = installed ? false : required ? false : "sg13g2_stdcell is not installed (npm run setup ihp-sg13g2)";
const deckSkip = assetSkip || (absentTools.length && !required ? `${absentTools.join(", ")} not installed` : false);
const DECKS: SignoffCheck[] = ["drc-magic", "drc-klayout", "lvs-netgen", "lvs-klayout"];

const text = (file: string) => new TextDecoder().decode(readTechFile(pdk, file)!);
let assetsMemo: StdCellAssets | null = null;
const assets = () => (assetsMemo ??= loadStdCellAssets(pdk));

/** Runs one deck; LVS compares against the library's CDL followed by `top`. */
function deck(check: SignoffCheck, layout: LayoutCell, top?: string) {
  const schematicNetlist = check.startsWith("lvs") ? `${text(cfg!.cdl)}\n${top}` : undefined;
  const job = buildSignoffJob(check, { pdk, layout, ...(schematicNetlist ? { schematicNetlist } : {}) });
  const run = runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 1_800_000 });
  return readSignoffRun(job, run);
}
const rules = (r: ReturnType<typeof deck>) => [...new Set(r.findings.map((f) => f.rule))].sort();
const detail = (r: ReturnType<typeof deck>) => `${r.summary}\n${r.findings.slice(0, 5).map((f) => `${f.rule} ${f.message}`).join("\n")}`;

if (required && !installed) test("sg13g2_stdcell is installed (LATCHWORKS_SIGNOFF_REQUIRED=1)", () => assert.fail("Run `npm run setup ihp-sg13g2` to install the standard cells."));

test("IHP stdCells: the package declares a deck for every check run here", () => {
  const offered = new Set(signoffChecks(pdk).map((c) => c.check));
  for (const d of DECKS) assert.ok(offered.has(d), d);
});

test("IHP stdCells: every qualified cell has pin access, the hash and the GDS subset match the package", { skip: assetSkip }, () => {
  const a = assets();
  const subset = new Set(pdk.sources.flatMap((s) => s.subset ?? []).filter((s) => s.to === cfg!.gds.split("/").pop()).flatMap((s) => s.structures ?? []));
  assert.deepEqual([...cfg!.qualifiedCells].sort(), [...subset].sort(), "qualifiedCells is the GDS subset");
  assert.equal(a.lib.cells.length, subset.size);
  assert.equal(a.lib.cells.length, 53);
  assert.deepEqual(a.lib.skipped, []);
  assert.deepEqual(a.context.pinAccess!.droppedCells, []);
  assert.equal(a.context.pinAccess!.hash, cfg!.pinAccessTableHash);
  assert.equal(cfg!.tapPolicy, "self_tapped");
  // The Liberty of each corner is cut to the qualified cells and times every one but the fillers.
  const names = new Set(a.lib.cells.map((c) => c.name));
  for (const c of ["ss", "tt", "ff"] as const) {
    const timed = new Set(a.corners.find((k) => k.name === c)!.libraries[0].cells.map((x) => x.name));
    for (const n of timed) assert.ok(names.has(n), `${c} Liberty has only qualified cells (${n})`);
    for (const m of a.lib.cells) if (m.role !== "fill") assert.ok(timed.has(m.name), `${c} Liberty times ${m.name}`);
  }
  // The whole LEF: a cell outside the qualified list is out of the flow, and nand4_1 has no access to pin A.
  const full = buildStdCellLibrary(a.cellLef, cfg!, pdk);
  assert.ok(full.cells.length > subset.size);
  const drop = generatePinAccessTable(full, pdk).droppedCells.filter((d) => d.cell === "sg13g2_nand4_1");
  assert.ok(drop.length > 0 && drop.every((d) => d.pin === "A" && /Via1 cut with its Metal1 enclosure/.test(d.reason)), JSON.stringify(drop));
});

test("IHP Phase 0: the row qualification layout is clean under Magic DRC, KLayout DRC, Netgen LVS and KLayout LVS; breaks are caught", { skip: deckSkip, timeout: 3_600_000 }, () => {
  const a = assets();
  const table = generatePinAccessTable(a.lib, pdk);
  const q = buildRowQualificationLayout(a.lib, pdk, { table });
  assert.equal(q.conflicts.length, 0, q.notes.join("\n"));
  const tested = new Set(q.placements.filter((p) => p.dut).map((p) => p.cell));
  assert.deepEqual(a.lib.cells.map((c) => c.name).filter((n) => !tested.has(n)), [], "every qualified cell is a cell under test (self-tapped: no tap cell)");
  assert.deepEqual(runDrc(q.layout), []);
  const cdl = layoutStdCellCdl(q.layout, text(cfg!.cdl));
  for (const check of DECKS) {
    const r = deck(check, q.layout, cdl);
    console.log(`# Phase 0 ${check}: ${r.summary} (${q.placements.length} placements, ${q.rows} rows)`);
    assert.equal(r.clean, true, `${check}: ${detail(r)}`);
  }
  // Metal2 0.1 µm from Metal2 of another net above the top rail, and Metal1 across a cell's internals.
  const top = q.layout.bbox.y2;
  const broken: LayoutCell = {
    ...q.layout,
    shapes: [
      ...q.layout.shapes,
      { id: "bad1", layer: "MET2", x1: 1000, y1: top + 1000, x2: 5000, y2: top + 1200, net: "bad1" },
      { id: "bad2", layer: "MET2", x1: 1000, y1: top + 1300, x2: 5000, y2: top + 1500, net: "bad2" },
      { id: "bad3", layer: "MET1", x1: 600, y1: 1300, x2: 3000, y2: 1460, net: "bad3" },
    ],
  };
  for (const check of ["drc-magic", "drc-klayout"] as const) {
    const r = deck(check, broken);
    assert.equal(r.clean, false, `${check} catches the break`);
    console.log(`# Phase 0 ${check}, broken: ${rules(r).join(", ")}`);
  }
  // One inverter under test with its input on its output's net in the schematic.
  const inv = q.placements.find((p) => p.dut && p.cell === "sg13g2_inv_1")!;
  const pins = /^\.SUBCKT\s+sg13g2_inv_1\s+(.*)$/im.exec(text(cfg!.cdl))![1].trim().split(/\s+/);
  const shorted = cdl
    .split("\n")
    .map((l) => {
      if (!l.startsWith(`X${inv.instName} `)) return l;
      const w = l.split(/\s+/);
      w[1 + pins.indexOf("A")] = w[1 + pins.indexOf("Y")];
      return w.join(" ");
    })
    .join("\n");
  assert.notEqual(shorted, cdl);
  for (const check of ["lvs-netgen", "lvs-klayout"] as const) {
    const r = deck(check, q.layout, shorted);
    assert.equal(r.clean, false, `${check} catches the miswired schematic`);
    console.log(`# Phase 0 ${check}, miswired schematic: ${r.summary}`);
  }
});

const SDC = `create_clock -name clk -period 10 [get_ports clk]
set_input_delay 0.5 -clock clk [all_inputs -no_clocks]
set_output_delay 0.5 -clock clk [all_outputs]
set_false_path -from [get_ports rst_n]
`;

test("IHP hardened counter: clean SS/TT/FF STA, Magic DRC, KLayout DRC, Netgen LVS and KLayout LVS", { skip: deckSkip, timeout: 1_800_000 }, async () => {
  const a = assets();
  const h = hardenDigitalBlock({ netlist: counterJson(), context: a.context, timing: { corners: a.corners, sdc: SDC }, name: "ctr", floorplan: { utilization: 0.4 }, cdl: a.cdl, cellLef: a.cellLef });
  assert.ok(h.ok && h.macro, JSON.stringify(h.error));
  assert.deepEqual(h.sta.corners.map((c) => c.corner).sort(), ["ff", "ss", "tt"]);
  for (const c of h.sta.corners) {
    for (const k of ["setup", "hold", "recovery", "removal"] as const) assert.equal(c.checks[k].violations, 0, `${c.corner} ${k}`);
    assert.ok(c.checks.setup.wns! > 0 && c.checks.hold.wns! > 0, `${c.corner} setup ${c.checks.setup.wns} hold ${c.checks.hold.wns}`);
    console.log(`# ${c.corner}: setup WNS ${c.checks.setup.wns!.toFixed(3)} ns, hold WNS ${c.checks.hold.wns!.toFixed(3)} ns`);
  }
  const layout = h.macro.layout;
  assert.deepEqual(runDrc(layout), []);
  for (const check of DECKS) {
    const r = deck(check, layout, h.macro.files.cdl);
    console.log(`# ${layout.name} ${check}: ${r.summary}`);
    assert.equal(r.clean, true, `${check}: ${detail(r)}`);
  }
  // Saved, it signs off from its folder alone: its GDS as saved (cli signoff --macro, MCP signoff_macro).
  const proj = mkdtempSync(join(tmpdir(), "lw-macro-signoff-"));
  try {
    writeMacroDir(proj, h.macro.manifest, h.macro.files);
    const saved = await signoffMacro(proj, layout.name, pdk, { checks: DECKS });
    assert.deepEqual(saved.reports.map((r) => [r.check, r.clean]), DECKS.map((d) => [d, true]), saved.reports.map((r) => `${r.summary} ${r.findings.slice(0, 3).map((f) => f.message).join("; ")}`).join("\n"));
    assert.ok(saved.recorded);
    placeMacroInParent(pdk, proj, layout.name, DECKS, undefined, { padRingDecks: ["lvs-klayout", "lvs-netgen", "drc-magic"] });
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test("IHP hardening times the reset's recovery and removal: met with its input delay, refused when it comes before the clock edge", { skip: assetSkip, timeout: 600_000 }, () => {
  const a = assets();
  const harden = (sdc: string) => hardenDigitalBlock({ netlist: counterJson(), context: a.context, timing: { corners: a.corners, sdc }, name: "ctr", floorplan: { utilization: 0.4 }, cdl: a.cdl, cellLef: a.cellLef });
  // IHP's flops have short removal times: 0.5 ns after the edge meets them on every corner.
  const timed = harden(SDC.replace(/set_false_path.*\n/, ""));
  assert.ok(timed.ok, JSON.stringify(timed.error));
  for (const c of timed.sta.corners) {
    for (const k of ["recovery", "removal"] as const) assert.ok(c.checks[k].violations === 0 && c.checks[k].wns! > 0, `${c.corner} ${k} ${c.checks[k].wns}`);
    console.log(`# ${c.corner}: recovery WNS ${c.checks.recovery.wns!.toFixed(3)} ns, removal WNS ${c.checks.removal.wns!.toFixed(3)} ns`);
  }
  // Released before the edge, the reset breaks removal on every flop. (At 0 the slack is within a few
  // picoseconds of zero either way, set by how the reset is routed against the clock tree.)
  const h = harden(SDC.replace(/set_false_path.*\n/, "set_input_delay -0.1 -clock clk [get_ports rst_n]\n"));
  assert.equal(h.ok, false);
  assert.match(String(h.error?.reason), /removal (cnt|sr)_reg\[\d\]\/RESET_B/);
  assert.match(String(h.error?.fix), /set_false_path/);
});

/** A 4-bit counter (asynchronous reset, enable), a 4-bit shift register, parity and mux outputs and two constants, mapped by hand. */
function counterJson(): YosysJson {
  const P = "sg13g2_";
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
    // The library has no flop without a reset: the shift register shares the counter's.
    cells[`\\cnt_reg[${i}]`] = { type: P + "dfrbpq_1", connections: { CLK: [clk], D: [d], RESET_B: [rst_n], Q: [q[i]] } };
    cells[`\\sr_reg[${i}]`] = { type: P + "dfrbpq_1", connections: { CLK: [clk], D: [i ? s[i - 1] : din], RESET_B: [rst_n], Q: [s[i]] } };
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
