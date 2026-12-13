// GF180MCU's real standard cells (gf180mcu_fd_sc_mcu7t5v0, 5 V cells run at the package's 3.3 V core
// supply, from the pinned ciel release of open_pdks' gf180mcuD) through the foundry digital flow and
// the package's KLayout decks (the only ones it declares: KLayout DRC and KLayout LVS):
// - the package's `layout.stdCells` against the installed LEF, Liberty and CDL: every qualified cell
//   has a legal pin access (none dropped, in the whole LEF either), the table's hash is the package's
//   `pinAccessTableHash`, the qualified cells are exactly the GDS subset setup installs, and every
//   cell is timed on the three 3.3 V Liberty corners;
// - Phase 0: `buildRowQualificationLayout` with the `endcap_and_filltie` policy (an end cap at both
//   ends of every row, a tie filler at most `tapPitchNm` from the last tie: the cells carry no taps,
//   and DF.13_MV keeps 5 V P-diffusion within 15 µm of an N-well tap) clean under KLayout DRC and
//   KLayout LVS (against the library's CDL); a broken copy fails DRC and a miswired schematic LVS;
// - a sequential block (a 4-bit counter with an asynchronous reset, a 4-bit shift register on plain
//   flops, a parity and a mux output, constant outputs) hardened by `hardenDigitalBlock` on the three
//   real Liberty corners (ss 125 °C 3.0 V, tt 25 °C 3.3 V, ff -40 °C 3.6 V): clean SS/TT/FF STA
//   (setup, hold, recovery, removal), then clean on both decks.
//
// The antenna diode cell is compared flat (`flatLvsCells`): its two well diodes are the P-well and
// the N-well against its pin, which KLayout's hierarchical extraction puts where the wells' nets are
// formed, in the parent. The package declares no isolated ground: GF180MCU's deck wants every N-well
// inside a deep N-well enclosed by 0.5 µm (NW.5, where the flow's ring straddles the deep N-well's
// edge) and the cells' 5 V devices inside it extract as other device classes, so `isolation` stays out.
//
// Skipped when the stdcell assets (`npm run setup gf180mcu`) or KLayout are missing, unless
// LATCHWORKS_SIGNOFF_REQUIRED=1.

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
const pdk = loadPdk("gf180mcu");
const cfg = pdk.layout?.stdCells;
const installed = !!cfg && !!readTechFile(pdk, cfg.lef.cells) && !!readTechFile(pdk, cfg.gds);
const assetSkip = installed ? false : required ? false : "gf180mcu_fd_sc_mcu7t5v0 is not installed (npm run setup gf180mcu)";
const deckSkip = assetSkip || (!toolPath("klayout") && !required ? "klayout not installed" : false);
const DECKS: SignoffCheck[] = ["drc-klayout", "lvs-klayout"];
const P = "gf180mcu_fd_sc_mcu7t5v0__";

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

if (required && !installed) test("gf180mcu_fd_sc_mcu7t5v0 is installed (LATCHWORKS_SIGNOFF_REQUIRED=1)", () => assert.fail("Run `npm run setup gf180mcu` to install the standard cells."));

test("GF180 stdCells: the package declares a deck for every check run here, and no isolated ground", () => {
  const offered = new Set(signoffChecks(pdk).map((c) => c.check));
  for (const d of DECKS) assert.ok(offered.has(d), d);
  assert.equal(cfg?.isolation, undefined);
  assert.equal(cfg?.tapPolicy, "endcap_and_filltie");
});

test("GF180 stdCells: every qualified cell has pin access and is timed on the 3.3 V corners; the hash and the GDS subset match the package", { skip: assetSkip }, () => {
  const a = assets();
  const subset = new Set(pdk.sources.flatMap((s) => s.subset ?? []).filter((s) => s.to === cfg!.gds.split("/").pop()).flatMap((s) => s.structures ?? []));
  assert.deepEqual([...cfg!.qualifiedCells].sort(), [...subset].sort(), "qualifiedCells is the GDS subset");
  assert.equal(a.lib.cells.length, subset.size);
  assert.equal(a.lib.cells.length, 61);
  assert.deepEqual(a.lib.skipped, []);
  assert.deepEqual(a.context.pinAccess!.droppedCells, []);
  assert.equal(a.context.pinAccess!.hash, cfg!.pinAccessTableHash);
  assert.deepEqual({ w: a.lib.site.width, h: a.lib.site.height }, { w: 560, h: 3920 });
  const role = (n: string) => a.lib.cells.find((c) => c.name === n)?.role;
  assert.equal(role(cfg!.endcapLeft!), "endcap");
  assert.equal(role(cfg!.tapCell!), "tap");
  assert.equal(role(cfg!.antennaDiodeCell!), "antenna");
  // The Liberty of each corner is cut to the qualified cells, at the core supply, and times every one.
  const names = new Set(a.lib.cells.map((c) => c.name));
  for (const [c, volts] of [["ss", 3], ["tt", 3.3], ["ff", 3.6]] as const) {
    const lib = a.corners.find((k) => k.name === c)!.libraries[0];
    assert.equal(lib.nomVoltage, volts, `${c} is the ${volts} V corner`);
    const timed = new Set(lib.cells.map((x) => x.name));
    for (const n of timed) assert.ok(names.has(n), `${c} Liberty has only qualified cells (${n})`);
    for (const m of a.lib.cells) if (m.role !== "fill") assert.ok(timed.has(m.name), `${c} Liberty times ${m.name}`);
  }
  // The whole LEF: a cell outside the qualified list is out of the flow, and every one has its pins reached.
  const full = buildStdCellLibrary(a.cellLef, cfg!, pdk);
  assert.equal(full.cells.length, 229);
  assert.deepEqual(generatePinAccessTable(full, pdk).droppedCells, []);
});

test("GF180 Phase 0: the row qualification layout (end caps and tie fillers) is clean under KLayout DRC and KLayout LVS; breaks are caught", { skip: deckSkip, timeout: 3_600_000 }, () => {
  const a = assets();
  const table = generatePinAccessTable(a.lib, pdk);
  const q = buildRowQualificationLayout(a.lib, pdk, { table });
  assert.equal(q.conflicts.length, 0, q.notes.join("\n"));
  const tested = new Set(q.placements.filter((p) => p.dut).map((p) => p.cell));
  const physical = new Set([cfg!.endcapLeft, cfg!.endcapRight, cfg!.tapCell]);
  assert.deepEqual(a.lib.cells.map((c) => c.name).filter((n) => !tested.has(n) && !physical.has(n)), [], "every qualified cell but the end cap and the tie filler is a cell under test");
  // The tap policy: an end cap at both ends of every row, no two ties (an end cap counts) further apart than the pitch.
  const width = (n: string) => a.lib.cells.find((c) => c.name === n)!.width;
  for (let r = 0; r < q.rows; r++) {
    const row = q.placements.filter((p) => p.row === r).sort((x, y) => x.x - y.x);
    assert.equal(row[0].cell, cfg!.endcapLeft);
    assert.equal(row[row.length - 1].cell, cfg!.endcapRight);
    const ties = row.filter((p) => p.role === "tap" || p.role === "endcap");
    assert.ok(ties.length > 2, `row ${r} has tie fillers`);
    for (let k = 1; k < ties.length; k++) assert.ok(ties[k].x - (ties[k - 1].x + width(ties[k - 1].cell)) <= cfg!.tapPitchNm!, `row ${r}: ties within ${cfg!.tapPitchNm} nm`);
  }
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
      { id: "bad1", layer: "MET2", x1: 1000, y1: top + 1000, x2: 5000, y2: top + 1300, net: "bad1" },
      { id: "bad2", layer: "MET2", x1: 1000, y1: top + 1400, x2: 5000, y2: top + 1700, net: "bad2" },
      { id: "bad3", layer: "MET1", x1: 1200, y1: 1500, x2: 4000, y2: 1730, net: "bad3" },
    ],
  };
  const d = deck("drc-klayout", broken);
  assert.equal(d.clean, false, "drc-klayout catches the break");
  console.log(`# Phase 0 drc-klayout, broken: ${rules(d).join(", ")}`);
  // One inverter under test with its input on its output's net in the schematic.
  const inv = q.placements.find((p) => p.dut && p.cell === `${P}inv_1`)!;
  const pins = new RegExp(`^\\.SUBCKT\\s+${P}inv_1\\s+(.*)$`, "im").exec(text(cfg!.cdl))![1].trim().split(/\s+/);
  const shorted = cdl
    .split("\n")
    .map((l) => {
      if (!l.startsWith(`X${inv.instName} `)) return l;
      const w = l.split(/\s+/);
      w[1 + pins.indexOf("I")] = w[1 + pins.indexOf("ZN")];
      return w.join(" ");
    })
    .join("\n");
  assert.notEqual(shorted, cdl);
  const l = deck("lvs-klayout", q.layout, shorted);
  assert.equal(l.clean, false, "lvs-klayout catches the miswired schematic");
  console.log(`# Phase 0 lvs-klayout, miswired schematic: ${l.summary}`);
});

const SDC = `create_clock -name clk -period 20 [get_ports clk]
set_input_delay 1 -clock clk [all_inputs -no_clocks]
set_output_delay 1 -clock clk [all_outputs]
set_false_path -from [get_ports rst_n]
`;

const harden = (sdc: string) => {
  const a = assets();
  return hardenDigitalBlock({ netlist: counterJson(), context: a.context, timing: { corners: a.corners, sdc }, name: "ctr", floorplan: { utilization: 0.4 }, cdl: a.cdl, cellLef: a.cellLef });
};

test("GF180 hardened counter: end caps and tie fillers, clean SS/TT/FF STA, KLayout DRC and KLayout LVS", { skip: deckSkip, timeout: 1_800_000 }, async () => {
  const h = harden(SDC);
  assert.ok(h.ok && h.macro, JSON.stringify(h.error));
  assert.deepEqual(h.sta.corners.map((c) => c.corner).sort(), ["ff", "ss", "tt"]);
  for (const c of h.sta.corners) {
    for (const k of ["setup", "hold", "recovery", "removal"] as const) assert.equal(c.checks[k].violations, 0, `${c.corner} ${k}`);
    assert.ok(c.checks.setup.wns! > 0 && c.checks.hold.wns! > 0, `${c.corner} setup ${c.checks.setup.wns} hold ${c.checks.hold.wns}`);
    console.log(`# ${c.corner}: setup WNS ${c.checks.setup.wns!.toFixed(3)} ns, hold WNS ${c.checks.hold.wns!.toFixed(3)} ns`);
  }
  const layout = h.macro.layout;
  // Each row: an end cap at both ends and tie fillers between them.
  const refs = layout.refs ?? [];
  const count = (cell: string) => refs.filter((r) => r.cell === cell).length;
  const rows = count(cfg!.endcapLeft!) / 2;
  assert.ok(rows >= 2 && Number.isInteger(rows), `${count(cfg!.endcapLeft!)} end caps`);
  assert.ok(count(cfg!.tapCell!) >= rows, `${count(cfg!.tapCell!)} tie fillers in ${rows} rows`);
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
    placeMacroInParent(pdk, proj, layout.name, DECKS);
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test("GF180 hardening times the reset's recovery and removal: met with its input delay, refused when it comes with the clock edge", { skip: assetSkip, timeout: 600_000 }, () => {
  // The 5 V flops' removal time at 3 V and 125 °C needs the reset released 2 ns after the edge.
  const timed = harden(SDC.replace(/set_false_path.*\n/, "set_input_delay 3 -clock clk [get_ports rst_n]\n"));
  assert.ok(timed.ok, JSON.stringify(timed.error));
  for (const c of timed.sta.corners) {
    for (const k of ["recovery", "removal"] as const) assert.ok(c.checks[k].violations === 0 && c.checks[k].wns! > 0, `${c.corner} ${k} ${c.checks[k].wns}`);
    console.log(`# ${c.corner}: recovery WNS ${c.checks.recovery.wns!.toFixed(3)} ns, removal WNS ${c.checks.removal.wns!.toFixed(3)} ns`);
  }
  const h = harden(SDC.replace(/set_false_path.*\n/, "set_input_delay 0 -clock clk [get_ports rst_n]\n"));
  assert.equal(h.ok, false);
  assert.match(String(h.error?.reason), /removal cnt_reg\[\d\]\/RN/);
  assert.match(String(h.error?.fix), /set_false_path/);
});

/** A 4-bit counter (asynchronous reset, enable), a 4-bit shift register, parity and mux outputs and two constants, mapped by hand. */
function counterJson(): YosysJson {
  let bit = 2;
  const nb = () => bit++;
  const cells: Record<string, unknown> = {};
  const clk = nb(), rst_n = nb(), en = nb(), din = nb();
  const q = [nb(), nb(), nb(), nb()], s = [nb(), nb(), nb(), nb()];
  let carry = en;
  for (let i = 0; i < 4; i++) {
    const d = nb();
    cells[`$abc$x${i}`] = { type: P + "xor2_1", hide_name: 1, connections: { A1: [q[i]], A2: [carry], Z: [d] } };
    if (i < 3) {
      const c = nb();
      cells[`$abc$a${i}`] = { type: P + "and2_1", hide_name: 1, connections: { A1: [q[i]], A2: [carry], Z: [c] } };
      carry = c;
    }
    cells[`\\cnt_reg[${i}]`] = { type: P + "dffrnq_1", connections: { CLK: [clk], D: [d], RN: [rst_n], Q: [q[i]] } };
    // The shift register on flops without a reset.
    cells[`\\sr_reg[${i}]`] = { type: P + "dffq_1", connections: { CLK: [clk], D: [i ? s[i - 1] : din], Q: [s[i]] } };
  }
  const par = nb(), m = nb();
  cells["$abc$par"] = { type: P + "xnor2_1", hide_name: 1, connections: { A1: [q[0]], A2: [s[3]], ZN: [par] } };
  cells["$abc$mux"] = { type: P + "mux2_1", hide_name: 1, connections: { I0: [q[3]], I1: [s[0]], S: [en], Z: [m] } };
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
