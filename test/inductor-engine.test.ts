// IHP SG13G2's inductor2 and centre-tapped inductor3 through the foundry's own decks: the generated
// coil (one to four turns, down to IHP's 2 µm wire, and wide) and the coil beside a transistor clean
// under KLayout DRC, Magic DRC (TM2.bR inside the marker exempt, as the KLayout deck checks it
// outside IND only), KLayout LVS (the deck's own inductor extraction and parameters; inductor3's
// LA/LB on TopMetal1 and LC on TopMetal2) and Magic + Netgen LVS (the inductor not compared, its
// coil out of the GDS); a layout with other turns or another diameter than the schematic, or a
// centre tap on the wrong net, failing KLayout LVS. A check whose program is missing is skipped,
// unless LATCHWORKS_SIGNOFF_REQUIRED=1.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import { loadPdk, techDir } from "../core/pdk-node.ts";
import { generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { runSignoffJob, toolPath } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks, type SignoffCheck } from "../core/signoff.ts";

const pdk = loadPdk("ihp-sg13g2");
const required = !!process.env.LATCHWORKS_SIGNOFF_REQUIRED;
const BASE = { w: 4, s: 2.1, d: 80, nr: 2 };

function circuitOf(params: Record<string, number>, withMos = false, device = "inductor2", tapNet = "c"): Circuit {
  const empty: Project = { format: "latchworks.project/0", name: "ind", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const nmos = pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!;
  const r = patchProject(
    empty,
    "ind",
    [
      { op: "add_device", name: "L1", device, params, connections: device === "inductor3" ? { la: "a", lb: "b", lc: tapNet, sub: "0" } : { la: "a", lb: "b", sub: "0" } },
      { op: "add_part", kind: "pin", name: "a", props: { dir: "inout" } },
      { op: "add_part", kind: "pin", name: "b", props: { dir: "inout" } },
      ...(device === "inductor3" ? [{ op: "add_part", kind: "pin", name: "c", props: { dir: "inout" } }] : []),
      ...(withMos ? [{ op: "add_device", name: "M1", device: nmos.id, params: {}, connections: Object.fromEntries(nmos.pins.map((p) => [p.name, p.role === "gate" ? "a" : p.role === "drain" ? "b" : "0"])) }] : []),
    ] as Parameters<typeof patchProject>[2],
    pdk,
    { createIfMissing: true },
  );
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return toCircuit(r.project.cells[0], { pdk, project: r.project }).circuit;
}

function run(check: SignoffCheck, circuit: Circuit, layoutCircuit?: Circuit) {
  const layout = generateLayoutFromCell(layoutCircuit ?? circuit, { pdk }, { name: "ind" });
  const job = buildSignoffJob(check, { pdk, layout, circuit });
  return { layout, rep: readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 300_000 })) };
}

const checks = signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs");
const cases: [string, Record<string, number>, boolean, string][] = [
  ["2 turns", BASE, false, "inductor2"],
  ["1 turn", { ...BASE, nr: 1 }, false, "inductor2"],
  ["4 wide turns", { w: 8, s: 3, d: 150, nr: 4 }, false, "inductor2"],
  ["beside a transistor", BASE, true, "inductor2"],
  ["2 µm, 1 turn", { w: 2, s: 2.1, d: 60, nr: 1 }, false, "inductor2"],
  ["2 µm, 2 turns", { w: 2, s: 2.1, d: 60, nr: 2 }, false, "inductor2"],
  ["2 µm, 4 turns", { w: 2, s: 2.1, d: 60, nr: 4 }, false, "inductor2"],
  ["inductor3, 2 turns", BASE, false, "inductor3"],
  ["inductor3, 2 µm, 2 turns", { w: 2, s: 2.1, d: 60, nr: 2 }, false, "inductor3"],
  ["inductor3, 2 µm, 4 turns", { w: 2, s: 2.1, d: 90, nr: 4 }, false, "inductor3"],
  ["inductor3 beside a transistor", BASE, true, "inductor3"],
];

for (const c of checks) {
  const absent = c.tools.filter((t) => !toolPath(t));
  const skip = absent.length && !required ? `${absent.join(", ")} not installed` : false;
  test(`[ihp-sg13g2] ${c.title}: the generated inductors are clean (one to four turns, 2 µm wire, centre-tapped, beside a transistor)`, { skip, timeout: 1_800_000 }, () => {
    for (const [name, params, withMos, device] of cases) {
      const circuit = circuitOf(params, withMos, device);
      const { layout, rep } = run(c.check, circuit);
      assert.deepEqual(runDrc(layout), [], `${name}: built-in DRC`);
      assert.equal(runLvs(circuit, layout, { pdk }).clean, true, `${name}: built-in LVS`);
      assert.equal(rep.status, "ran", `${name}: ${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
      assert.deepEqual(rep.findings.filter((f) => !f.exempt).map((f) => `${f.rule}: ${f.message}`), [], `${name}: ${rep.summary}`);
      assert.equal(rep.clean, true, `${name}: ${rep.summary}`);
      if (c.check === "lvs-netgen") assert.match(rep.summary, /not compared by this check/);
      if (c.check === "drc-magic" && params.w > 5) assert.ok(rep.findings.some((f) => f.exempt && f.rule === "TM2.bR"), "Magic's TM2.bR on the wide turns, exempt");
    }
  });
}

const klayoutLvs = checks.find((c) => c.check === "lvs-klayout");
if (klayoutLvs) {
  const absent = klayoutLvs.tools.filter((t) => !toolPath(t));
  test("[ihp-sg13g2] LVS with KLayout: a coil with other turns or another diameter than the schematic, or a centre tap on the wrong net, fails", { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 900_000 }, () => {
    const circuit = circuitOf(BASE);
    for (const wrong of [{ ...BASE, nr: 3 }, { ...BASE, d: 60 }]) {
      const { rep } = run("lvs-klayout", circuit, circuitOf(wrong));
      assert.equal(rep.status, "ran", rep.summary);
      assert.equal(rep.clean, false, `${JSON.stringify(wrong)}: ${rep.summary}`);
    }
    const wide = { w: 4, s: 2.1, d: 120, nr: 2 };
    const tapped = circuitOf(wide, false, "inductor3");
    for (const [what, layoutCircuit] of [
      ["inductor3 with 4 turns", circuitOf({ ...wide, nr: 4 }, false, "inductor3")],
      ["inductor3 of 100 µm", circuitOf({ ...wide, d: 100 }, false, "inductor3")],
      ["inductor3 with its tap on b", circuitOf(wide, false, "inductor3", "b")],
    ] as const) {
      const { rep } = run("lvs-klayout", tapped, layoutCircuit);
      assert.equal(rep.status, "ran", `${what}: ${rep.summary}`);
      assert.equal(rep.clean, false, `${what}: ${rep.summary}`);
    }
  });
}
