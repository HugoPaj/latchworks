// Tiny Tapeout's own precheck (tt-support-tools at the commit tools/tt-precheck.ts pins) on the
// files Latchworks writes for a core placed in the analog tile (core/harness-submission.ts): the
// harnessed inverter passes every item on each package that declares the tile, and submissions
// that are wrong in ways the precheck must catch fail it: power pins without the stripes (the
// way harnessed layouts were drawn before), a top cell that is not the module info.yaml names,
// and (GF180MCU) a shape on Metal5, which the tile forbids.
// Skipped unless the precheck is installed (node tools/tt-precheck.ts setup; LATCHWORKS_TT_PRECHECK
// moves its folder) with Magic and KLayout on PATH, unless LATCHWORKS_TT_PRECHECK_REQUIRED=1.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { generateLayoutFromCell, type LayerName, type LayoutCell } from "../core/layout.ts";
import { addRectangle } from "../core/layout-edit.ts";
import { harnessesOf, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { harnessSubmission, type HarnessSubmission } from "../core/harness-submission.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk, PdkHarness } from "../core/pdk.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { precheckMissing, runTtPrecheck, type TtPrecheckResult } from "../tools/tt-precheck.ts";

const required = process.env.LATCHWORKS_TT_PRECHECK_REQUIRED === "1";
const PDKS = ["sky130", "gf180mcu"];
const missing = [...new Set(PDKS.flatMap((id) => precheckMissing(id)))];
if (missing.length && required) throw new Error(`LATCHWORKS_TT_PRECHECK_REQUIRED=1 but Tiny Tapeout's precheck is not ready: ${missing.join("; ")}. Run node tools/tt-precheck.ts setup and put magic and klayout on PATH.`);
const skip = missing.length ? `Tiny Tapeout's precheck is not installed (${missing.join("; ")})` : false;

/** The inverter placed in the package's first harness (a copy of the package may change what it declares). */
function harnessed(pdk: Pdk): LayoutCell {
  const p: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [inverterCell(pdk)] };
  const core = generateLayoutFromCell(toCircuit(p.cells[0], { pdk, project: p }).circuit, { pdk });
  const [info] = harnessesOf(pdk);
  return placeInHarness(core, pdk, { harness: info.id, ...suggestHarnessConnections(core, pdk, info.id) }).layout;
}

/** A copy of the package with its first harness changed. */
function variant(pdk: Pdk, change: (h: PdkHarness) => void): Pdk {
  const copy = structuredClone(pdk);
  change(Object.values(copy.layout!.harnesses!)[0]);
  return copy;
}

function precheck(sub: HarnessSubmission, pdkId: string, edit?: (dir: string) => void): TtPrecheckResult {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-ttpre-sub-"));
  try {
    for (const [f, c] of Object.entries(sub.files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), c);
    }
    edit?.(dir);
    return runTtPrecheck(dir, pdkId, { timeoutMs: 900_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const failed = (r: TtPrecheckResult) => r.items.filter((i) => !i.pass).map((i) => i.name);
const show = (r: TtPrecheckResult) => r.items.map((i) => `${i.pass ? "pass" : "FAIL"} ${i.name}${i.pass ? "" : `: ${i.message}`}`).join("\n") + (r.note ? `\n${r.note}` : "");

for (const id of PDKS) {
  test(`${id}: the harnessed inverter passes Tiny Tapeout's precheck, and wrong submissions fail it`, { skip, timeout: 1_800_000 }, () => {
    const pdk = loadPdk(id);
    const layout = harnessed(pdk);
    const good = harnessSubmission(layout, pdk, { top: "tt_um_latchworks_inv", title: "Inverter", description: "A CMOS inverter" });
    const ok = precheck(good, id);
    assert.equal(ok.status, "ran");
    assert.ok(ok.pass, show(ok));
    assert.equal(ok.top, "tt_um_latchworks_inv");
    assert.ok(ok.items.length >= 10, show(ok));

    // No stripes: the supplies come out as pins on the core's own rails.
    const bare = variant(pdk, (h) => { delete h.stripes; delete h.tie; });
    const noStripes = precheck(harnessSubmission(harnessed(bare), bare, { top: "tt_um_latchworks_inv" }), id);
    assert.ok(!noStripes.pass && failed(noStripes).includes("Pin check"), show(noStripes));

    // The GDS's top cell is not the module info.yaml names.
    const renamed = precheck(good, id, (dir) => {
      const info = join(dir, good.paths.info!);
      const other = "tt_um_latchworks_other";
      writeFileSync(info, String(good.files[good.paths.info!]).replace(/top_module:\s*"?tt_um_latchworks_inv"?/, `top_module: "${other}"`));
      for (const k of ["gds", "lef"] as const) writeFileSync(join(dir, good.paths[k].replace("tt_um_latchworks_inv", other)), good.files[good.paths[k]]);
    });
    assert.ok(!renamed.pass, show(renamed));
    assert.equal(renamed.top, "tt_um_latchworks_other");

    // A layer the tile forbids, where the package names one.
    const forbidden = Object.values(pdk.layout!.harnesses!)[0].forbiddenLayers ?? [];
    if (forbidden.length) {
      const allowed = variant(pdk, (h) => { delete h.forbiddenLayers; });
      const H = harnessed(allowed);
      const b = H.bbox;
      const cx = Math.round((b.x1 + b.x2) / 2 / 1000) * 1000, cy = Math.round((b.y1 + b.y2) / 2 / 1000) * 1000;
      const withShape = addRectangle(H, forbidden[0] as LayerName, { x1: cx, y1: cy, x2: cx + 5000, y2: cy + 5000 }).layout;
      const r = precheck(harnessSubmission(withShape, allowed, { top: "tt_um_latchworks_inv" }), id);
      assert.ok(!r.pass && r.items.some((i) => !i.pass && /forbidden layer/i.test(i.message)), show(r));
    }
  });
}
