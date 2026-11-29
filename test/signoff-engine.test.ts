// The PDK's own decks, run for real: on every PDK an inverter laid out from its schematic
// must be clean in each sign-off check the package declares (Magic DRC, KLayout DRC, Netgen
// LVS), and a spacing error drawn by hand must be flagged by every DRC deck.
//
// Needs the decks (`npm run setup`) and the programs on PATH (or LATCHWORKS_MAGIC /
// LATCHWORKS_KLAYOUT / LATCHWORKS_NETGEN). A check whose program is not installed is
// skipped; set LATCHWORKS_SIGNOFF_REQUIRED=1 to fail instead.
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: all packages).

import assert from "node:assert/strict";
import { test } from "node:test";
import { generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { listPdkIds, loadPdk, techDir } from "../core/pdk-node.ts";
import { runSignoffJob, toolPath } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks } from "../core/signoff.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { toCircuit } from "../app/src/model/circuit.ts";
import type { Project } from "../app/src/model/types.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const required = !!process.env.LATCHWORKS_SIGNOFF_REQUIRED;

for (const id of ids) {
  const pdk = loadPdk(id);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const lam = layout.lambda, y = layout.bbox.y2 + 20 * lam;
  // two metal-1 wires of different nets, 20 nm apart
  const broken = {
    ...layout,
    shapes: [
      ...layout.shapes,
      { id: "ea", layer: "MET1" as const, x1: 0, y1: y, x2: 40 * lam, y2: y + 4 * lam, net: "ea" },
      { id: "eb", layer: "MET1" as const, x1: 0, y1: y + 4 * lam + 20, x2: 40 * lam, y2: y + 8 * lam + 20, net: "eb" },
    ],
  };

  for (const c of signoffChecks(pdk)) {
    const absent = c.tools.filter((t) => !toolPath(t));
    test(`[${id}] ${c.title}: the generated inverter is clean${c.kind === "drc" ? ", a spacing error is caught" : ""}`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 900_000 }, () => {
      assert.deepEqual(runDrc(layout), [], "built-in DRC");
      assert.equal(runLvs(circuit, layout, { pdk }).clean, true, "built-in LVS");
      const job = buildSignoffJob(c.check, { pdk, layout, circuit });
      const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
      assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
      assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], rep.summary);
      assert.equal(rep.clean, true);
      if (c.kind !== "drc") return;
      assert.ok(runDrc(broken).some((v) => v.rule === "spacing" && v.layer === "MET1"), "the built-in check sees the error");
      const bad = buildSignoffJob(c.check, { pdk, layout: broken, circuit });
      const flagged = readSignoffRun(bad, runSignoffJob(bad, { techDir: techDir(pdk) }));
      assert.equal(flagged.status, "ran", flagged.summary);
      assert.equal(flagged.clean, false, "the deck sees the error");
      const hit = flagged.findings.find((f) => f.bbox && f.bbox.y1 >= y - 10 && f.bbox.y2 <= y + 8 * lam + 30);
      assert.ok(hit, `a finding at the error: ${flagged.findings.map((f) => f.rule).join(", ")}`);
      assert.ok(hit!.fix.length > 20 && hit!.rule.length > 0);
    });
  }
}
