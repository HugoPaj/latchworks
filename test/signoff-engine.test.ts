// The PDK's own decks, run for real: on every PDK an inverter laid out from its schematic
// must be clean in each sign-off check the package declares (Magic DRC, KLayout DRC, Netgen
// LVS, KLayout LVS), a spacing error drawn by hand must be flagged by every DRC deck, and a
// schematic transistor wider than the drawn one must be flagged by every LVS deck. Every other
// device a package marks `signoff: true` (resistors, diodes) must be clean in every check
// alone (twice in parallel, m=2) and beside an inverter. A layout with placed sub-cells (two
// NAND2 blocks beside the parent's own transistors, one turned and mirrored) is given to the
// decks flattened and must be clean too. On a package with a pad library (IHP SG13G2) the
// inverter with its pad ring, bond pads and seal ring goes through every DRC and LVS deck,
// passing only with exactly the findings the package records inside the foundry's cells.
//
// Needs the decks (`npm run setup`) and the programs on PATH (or LATCHWORKS_MAGIC /
// LATCHWORKS_KLAYOUT / LATCHWORKS_NETGEN). A check whose program is not installed is
// skipped; set LATCHWORKS_SIGNOFF_REQUIRED=1 to fail instead.
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: all packages).

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { flipLayoutInstance, generateLayoutFromCell, moveLayoutInstance, rotateLayoutInstance, runDrc, runLvs } from "../core/layout.ts";
import { flipRef, rotateRef } from "../core/layout-hierarchy.ts";
import { listPdkIds, loadPdk, techDir } from "../core/pdk-node.ts";
import { runSignoffJob, toolPath } from "../core/physical-tools.ts";
import { buildSignoffJob, cellTopBox, lvsBlackBoxDecls, readSignoffRun, signoffChecks, type SignoffCheckInfo } from "../core/signoff.ts";
import { foundryCellGeometry } from "../core/gds-import.ts";
import { densityRules } from "../core/density.ts";
import { addFill } from "../core/fill.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../app/src/model/examples.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import type { Pdk } from "../core/pdk.ts";
import type { LayoutCell } from "../core/layout-types.ts";
import { generatePadRing, suggestPads } from "../core/pad-ring.ts";
import { foundryGdsBytes, missingFoundryFiles } from "../core/foundry-cells.ts";
import { refBoxOf } from "../core/layout-spatial.ts";
import { placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { deviceSignoff } from "../core/device-offer.ts";
import { circuitOf, twoTerminal } from "./layout-fixtures.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage } from "../tools/mcp-server.ts";

// The real decks run every time: a run reused from the cache would say so in its summary.
process.env.LATCHWORKS_SIGNOFF_CACHE = "0";

/**
 * Pad-ring results that are not clean for a reason outside Latchworks, by "<pdk>/<check>" (none
 * now). IHP's Magic DRC flags its own I/O cells where they abut, and its KLayout LVS compares the
 * ring cells' merged substrate-tie areas exactly with the CDL's per-cell values; the package
 * records exactly those (`layout.cells.<id>.foundryFindings`: each Magic finding by rule and box
 * in the cell, each KLayout device difference by class and values), so the chip passes with them
 * marked `foundryRecorded`, and the negative tests below hold a ring that is wrong to failing.
 */
const KNOWN_PAD_RING: Record<string, string> = {};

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

  for (const c of signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs")) {
    const absent = c.tools.filter((t) => !toolPath(t));
    test(`[${id}] ${c.title}: the generated inverter is clean${c.kind === "drc" ? ", a spacing error is caught" : ""}`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 900_000 }, () => {
      assert.deepEqual(runDrc(layout), [], "built-in DRC");
      assert.equal(runLvs(circuit, layout, { pdk }).clean, true, "built-in LVS");
      const job = buildSignoffJob(c.check, { pdk, layout, circuit });
      const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
      assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
      assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], rep.summary);
      assert.equal(rep.clean, true);
      if (c.kind === "lvs") {
        // a deliberate mismatch: the schematic's n-transistor is twice as wide as the one drawn
        const wider: Circuit = { ...circuit, instances: circuit.instances.map((i) => ("device" in i && i.device === pdk.defaultDevices.nmos ? { ...i, params: { ...i.params, w: Number(i.params?.w ?? 1) * 2 } } : i)) };
        const bad = buildSignoffJob(c.check, { pdk, layout, circuit: wider });
        const differs = readSignoffRun(bad, runSignoffJob(bad, { techDir: techDir(pdk) }));
        assert.equal(differs.status, "ran", `${differs.summary}\n${differs.log.slice(-3000)}`);
        assert.equal(differs.clean, false, "the deck sees the wider schematic transistor");
        assert.ok(differs.findings.length > 0 && differs.findings.every((f) => f.fix.length > 20), differs.summary);
        return;
      }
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

// Magic and Netgen from a tech folder whose path has a space (a Windows user named "First
// Last"): the same inverter is clean and the same errors are caught as from the usual folder.
// Magic splits its search paths at spaces; without the job's own link it loads no rules and
// reports a clean run, and the reader fails that run.
for (const id of ids) {
  const pdk = loadPdk(id);
  const checks = signoffChecks(pdk).filter((c) => c.tools.some((t) => t === "magic" || t === "netgen") && c.kind !== "density");
  if (!checks.length) continue;
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const lam = layout.lambda, y = layout.bbox.y2 + 20 * lam;
  const broken = { ...layout, shapes: [...layout.shapes, { id: "ea", layer: "MET1" as const, x1: 0, y1: y, x2: 40 * lam, y2: y + 4 * lam, net: "ea" }, { id: "eb", layer: "MET1" as const, x1: 0, y1: y + 4 * lam + 20, x2: 40 * lam, y2: y + 8 * lam + 20, net: "eb" }] };
  const wider: Circuit = { ...circuit, instances: circuit.instances.map((i) => ("device" in i && i.device === pdk.defaultDevices.nmos ? { ...i, params: { ...i.params, w: Number(i.params?.w ?? 1) * 2 } } : i)) };
  const absent = [...new Set(checks.flatMap((c) => c.tools))].filter((t) => !toolPath(t));
  test(`[${id}] Magic and Netgen from a tech folder with a space in its path`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 900_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), "latchworks space-"));
    try {
      // A copy, not a link: a rc file that finds its folder with `file normalize` would follow a
      // link back to the installed folder and miss the problem.
      const spaced = join(root, "First Last", "tech");
      mkdirSync(dirname(spaced), { recursive: true });
      cpSync(techDir(pdk), spaced, { recursive: true, dereference: true });
      for (const c of checks) {
        const read = (l: LayoutCell, circ: Circuit) => {
          const job = buildSignoffJob(c.check, { pdk, layout: l, circuit: circ });
          return readSignoffRun(job, runSignoffJob(job, { techDir: spaced }));
        };
        const rep = read(layout, circuit);
        assert.equal(rep.status, "ran", `${c.check}: ${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], `${c.check}: ${rep.summary}`);
        assert.equal(rep.clean, true, c.check);
        if (c.kind === "drc") {
          const flagged = read(broken, circuit);
          assert.equal(flagged.status, "ran", `${c.check}: ${flagged.summary}`);
          assert.ok(flagged.findings.some((f) => f.bbox && f.bbox.y1 >= y - 10 && f.bbox.y2 <= y + 8 * lam + 30), `${c.check}: the spacing error is caught (${flagged.summary})`);
        }
        if (c.kind === "lvs") {
          const differs = read(layout, wider);
          assert.equal(differs.status, "ran", `${c.check}: ${differs.summary}`);
          assert.equal(differs.clean, false, `${c.check}: the wider schematic transistor is seen`);
        }
      }
      assert.ok(existsSync(techDir(pdk)), "the tech folder is left alone");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

/**
 * Findings a deck must report for a layout: none, except, for a check the package declares
 * findings of inside a device's foundry cell (`layout.devices.<id>.foundryFindings`), exactly
 * that many for each placement of the cell. Returns that number (0: the run must be clean).
 */
function foundryFindingsExpected(pdk: Pdk, layout: LayoutCell, check: string): number {
  let n = 0;
  for (const r of layout.refs ?? []) {
    const dev = layout.library?.[r.cell]?.foundry?.device;
    n += (dev && pdk.layout?.devices?.[dev]?.foundryFindings?.[check]?.count) || 0;
  }
  return n;
}

/** The run is clean, or has exactly the findings the package declares inside its foundry cells (labelled as the foundry's, none in our own layout), which passes. */
function assertSignedOff(pdk: Pdk, layout: LayoutCell, check: string, rep: ReturnType<typeof readSignoffRun>, what: string) {
  const expected = foundryFindingsExpected(pdk, layout, check);
  if (!expected) {
    assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], `${what}: ${rep.summary}`);
    assert.equal(rep.clean, true, what);
    return;
  }
  assert.deepEqual(rep.findings.filter((f) => !f.foundryCell).map((f) => `${f.rule}: ${f.message} ${JSON.stringify(f.bbox)}`), [], `${what}: nothing of ours flagged; ${rep.summary}`);
  assert.equal(rep.findings.length, expected, `${what}: the ${expected} findings the package declares inside the foundry's cells; ${rep.summary}\n${rep.note}`);
  assert.equal(rep.summary, `${rep.title}: clean; ${expected} finding${expected === 1 ? "" : "s"} inside the foundry's cells, as the package records.`, `${what}: ${rep.note}`);
  assert.equal(rep.clean, true, `${what}: exactly what the package records passes`);
  assert.ok(rep.findings.every((f) => f.foundryRecorded), what);
}

/** The non-transistor devices a package marks sign-off clean. */
function signoffPassives(pdk: Pdk) {
  return pdk.devices.filter((d) => d.kind !== "nmos" && d.kind !== "pmos" && pdk.layout?.devices?.[d.id]?.signoff);
}

/**
 * A circuit of the given devices in a chain from `from` to `to`; a substrate pin (and a foundry
 * cell's pin that is the substrate, like a vertical PNP's collector) goes to ground.
 */
function chain(pdk: Pdk, devices: Pdk["devices"], from: string, to: string, params: Record<string, number> = {}): Circuit["instances"] {
  return devices.map((d, i) => {
    const junction = pdk.layout?.devices?.[d.id]?.junction;
    const cellId = pdk.layout?.devices?.[d.id]?.cell;
    const substrate = new Set((cellId ? pdk.layout?.cells?.[cellId]?.pins ?? [] : []).filter((p) => p.substrate).map((p) => p.name));
    const ends = [i === 0 ? from : `n${i}`, i === devices.length - 1 ? to : `n${i + 1}`];
    const conn: Record<string, string> = {};
    for (const p of d.pins) {
      if (p.role === "substrate" || p.role === "bulk" || substrate.has(p.name)) conn[p.name] = "0";
      else if (junction?.other === "substrate" && p.role !== junction.terminal) conn[p.name] = "0";
      else if (junction?.other === "wellBeside" && p.role === "anode") conn[p.name] = "0"; // the anode is the substrate
      else conn[p.name] = ends.shift() ?? "0";
    }
    return { id: `X${i + 1}`, device: d.id, conn, params: { ...provenParams(pdk, d), ...params } };
  });
}

/** For a device signed off except at some values (`signoffExcept`), the first offered value of each such parameter that is proven. */
function provenParams(pdk: Pdk, d: Pdk["devices"][number]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, e] of Object.entries(pdk.layout?.devices?.[d.id]?.signoffExcept ?? {})) {
    const v = (d.params[k]?.choices ?? []).find((c) => !e.values.includes(c));
    if (v !== undefined) out[k] = v;
  }
  return out;
}

for (const id of ids) {
  const pdk = loadPdk(id);
  const passives = signoffPassives(pdk);
  if (!passives.length) continue;
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  const inv = toCircuit(cell, { pdk, project }).circuit;
  const out = inv.instances.find((x) => x.device === pdk.defaultDevices.nmos)!;
  const drain = pdk.devices.find((d) => d.id === out.device)!.pins.find((p) => p.role === "drain")!.name;
  // Options of one process step (GF180's poly_res, mim_cap) are compared one per LVS run, so
  // each group of passives whose options agree goes beside its own inverter.
  const groups: Pdk["devices"][] = [];
  for (const d of passives) {
    const vars = Object.entries(pdk.layout?.devices?.[d.id]?.lvsVariables ?? {});
    const fits = (g: Pdk["devices"]) => vars.every(([k, v]) => g.every((x) => ((pdk.layout?.devices?.[x.id]?.lvsVariables ?? {})[k] ?? v) === v));
    const g = groups.find(fits);
    if (g) g.push(d);
    else groups.push([d]);
  }
  const besides = groups.map((g, i): [string, Circuit] => [`beside an inverter${groups.length > 1 ? ` (${g.map((d) => d.id).join(", ")})` : ""}`, { ...inv, name: `beside${i || ""}`, instances: [...inv.instances, ...chain(pdk, g, out.conn[drain], "tail")] }]);
  for (const c of signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs")) {
    const absent = c.tools.filter((t) => !toolPath(t));
    test(`[${id}] ${c.title}: ${passives.map((d) => d.id).join(", ")} are clean alone and beside an inverter`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 1_800_000 }, () => {
      const cases: [string, Circuit][] = [
        ...passives.map((d): [string, Circuit] => [`${d.id} alone, m=2`, { format: "latchworks.circuit/0", name: "alone", ground: "0", instances: chain(pdk, [d], "a", "b", { m: 2 }), analyses: [] } as Circuit]),
        ...besides,
      ];
      for (const [what, circuit] of cases) {
        const layout = generateLayoutFromCell(circuit, { pdk });
        assert.deepEqual(runDrc(layout), [], `${what}: built-in DRC`);
        assert.equal(runLvs(circuit, layout, { pdk }).clean, true, `${what}: built-in LVS`);
        const job = buildSignoffJob(c.check, { pdk, layout, circuit });
        const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
        assert.equal(rep.status, "ran", `${what}: ${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assertSignedOff(pdk, layout, c.check, rep, what);
        // A foundry cell the package boxes for Netgen is compared as a closed box, and the report says so.
        if (c.check === "lvs-netgen" && job.blackBoxDevices?.length) assert.match(rep.summary, /\(foundry device cells compared as closed boxes\)/, what);
        // A device the check cannot compare (`uncompared`) is left out of its schematic, and the report says so.
        if (job.uncompared?.length) assert.match(rep.summary, /not compared by this check\)\.$/, what);
      }
    });
  }
}

// A binary-weighted MIM DAC drawn as one 2D common-centroid array (layout-cap-array.ts): its
// plates stand closer to each other than in a row of separate devices, so the foundries' MIM
// rules (bottom-plate spacing, MIM to unrelated metal) must hold on every DRC deck.
for (const id of ids) {
  const pdk = loadPdk(id);
  const cap = pdk.devices.find((d) => d.kind === "capacitor" && pdk.layout?.devices?.[d.id]?.mim && deviceSignoff(pdk, d.id).ready);
  if (!cap) continue;
  const ms = [16, 8, 4, 2, 1, 1];
  const ids6 = ms.map((_, i) => `C${i}`);
  const circuit = circuitOf(pdk, "cdac", ms.map((m, i) => twoTerminal(cap, ids6[i], "top", `b${i}`, "0", 5, 5, m)), ["top", ...ms.map((_, i) => `b${i}`)]);
  for (const c of signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs")) {
    const absent = c.tools.filter((t) => !toolPath(t));
    test(`[${id}] ${c.title}: a 2D common-centroid MIM DAC array is clean`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 1_800_000 }, () => {
      const layout = generateLayoutFromCell(circuit, { pdk }, { layoutConstraints: [{ id: "MG1", kind: "matched-group", devices: ids6, pattern: "common-centroid-2d" }] });
      assert.ok((layout.notes ?? []).some((n) => /common-centroid array of 32 units/.test(n)), "drawn as a 2D array");
      assert.deepEqual(runDrc(layout), [], "built-in DRC");
      const job = buildSignoffJob(c.check, { pdk, layout, circuit });
      const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
      assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
      assertSignedOff(pdk, layout, c.check, rep, "2D MIM array");
    });
  }
}

// The varactors and the Schottky diode drawn from the packages' rules: a schematic that differs
// from the drawing must be flagged by every LVS deck that compares the device (and by the
// built-in LVS). GF180MCU's KLayout deck compares a diode's terminals but not its area, so the
// Schottky diode's control swaps its anode and cathode.
const wrongDevice: Record<string, { device: string; drawn: Record<string, number>; wrong: Record<string, number>; swap?: boolean; what: string }[]> = {
  sky130: [
    { device: "cap_var_lvt", drawn: {}, wrong: { w: 2 }, what: "a schematic varactor narrower than drawn" },
    { device: "cap_var_hvt", drawn: {}, wrong: { l: 1 }, what: "a schematic varactor longer than drawn" },
  ],
  "ihp-sg13g2": [
    { device: "sg13_hv_svaricap", drawn: { nx: 2 }, wrong: { nx: 2, w: 5 }, what: "a schematic varactor wider than drawn" },
    { device: "sg13_hv_svaricap", drawn: { nx: 2 }, wrong: { nx: 3 }, what: "a schematic varactor with another finger count" },
  ],
  gf180mcu: [{ device: "sc_diode", drawn: {}, wrong: {}, swap: true, what: "a schematic Schottky diode turned round" }],
};
for (const id of ids) {
  const pdk = loadPdk(id);
  const controls = (wrongDevice[id] ?? []).filter((k) => pdk.layout?.devices?.[k.device]?.signoff);
  if (!controls.length) continue;
  const checks = signoffChecks(pdk).filter((c) => c.kind === "lvs");
  const absent = [...new Set(checks.flatMap((c) => c.tools))].filter((t) => !toolPath(t));
  test(`[${id}] LVS decks flag ${controls.map((k) => k.what).join("; ")}`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 1_800_000 }, () => {
    for (const k of controls) {
      const d = pdk.devices.find((x) => x.id === k.device)!;
      const circuit = (params: Record<string, number>, swap = false): Circuit => {
        const ends = swap ? ["b", "a"] : ["a", "b"];
        const conn: Record<string, string> = {};
        for (const p of d.pins) conn[p.name] = p.role === "substrate" || p.role === "bulk" ? "0" : ends.shift() ?? "0";
        return { format: "latchworks.circuit/0", name: "alone", ground: "0", instances: [{ id: "X1", device: d.id, conn, params: { m: 2, ...params } }], analyses: [] } as Circuit;
      };
      const right = circuit(k.drawn), wrong = circuit(k.wrong, k.swap);
      const layout = generateLayoutFromCell(right, { pdk });
      if (!k.swap) assert.equal(runLvs(wrong, layout, { pdk }).clean, false, `${k.what}: built-in LVS`);
      for (const c of checks) {
        if (pdk.layout?.devices?.[d.id]?.uncompared?.[c.check]) continue;
        const read = (circ: Circuit) => {
          const job = buildSignoffJob(c.check, { pdk, layout, circuit: circ });
          return readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
        };
        assertSignedOff(pdk, layout, c.check, read(right), `${k.device} as drawn: ${c.check}`);
        const rep = read(wrong);
        assert.equal(rep.status, "ran", `${k.what}: ${c.check}: ${rep.summary}`);
        assert.equal(rep.clean, false, `${k.what}: ${c.check} must flag it (${rep.summary})`);
      }
    }
  });
}

// Every signed-off transistor other than the package's default pair (threshold, voltage and
// native flavours): alone at m=2, and all of them beside an inverter driven by its output.
for (const id of ids) {
  const pdk = loadPdk(id);
  const mos = pdk.devices.filter((d) => (d.kind === "nmos" || d.kind === "pmos") && d.id !== pdk.defaultDevices.nmos && d.id !== pdk.defaultDevices.pmos && pdk.layout?.devices?.[d.id]?.signoff);
  if (!mos.length) continue;
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  const inv = toCircuit(cell, { pdk, project }).circuit;
  const nOut = inv.instances.find((x) => x.device === pdk.defaultDevices.nmos)!;
  const pUp = inv.instances.find((x) => x.device === pdk.defaultDevices.pmos)!;
  const pin = (devId: string, role: string) => pdk.devices.find((d) => d.id === devId)!.pins.find((p) => p.role === role)!.name;
  const out = nOut.conn[pin(nOut.device, "drain")], vdd = pUp.conn[pin(pUp.device, "source")];
  /** One transistor: drain on `drain`, gate on `gate`, source and body on ground (nmos) or the supply (pmos). */
  const fet = (d: Pdk["devices"][number], i: number, drain: string, gate: string, rail: string, m: number): Circuit["instances"][number] => {
    const conn: Record<string, string> = {};
    for (const p of d.pins) conn[p.name] = p.role === "drain" ? drain : p.role === "gate" ? gate : rail;
    return { id: `XM${i + 1}`, device: d.id, conn, params: { m } };
  };
  const besideMos: Circuit = { ...inv, name: "beside", instances: [...inv.instances, ...mos.map((d, i) => fet(d, i, `t${i + 1}`, out, d.kind === "nmos" ? "0" : vdd, 1))] };
  for (const c of signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs")) {
    const absent = c.tools.filter((t) => !toolPath(t));
    test(`[${id}] ${c.title}: transistors ${mos.map((d) => d.id).join(", ")} are clean alone and beside an inverter`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 1_800_000 }, () => {
      const cases: [string, Circuit][] = [
        ...mos.map((d): [string, Circuit] => [`${d.id} alone, m=2`, { format: "latchworks.circuit/0", name: "alone", ground: "0", instances: [fet(d, 0, "a", "g", d.kind === "nmos" ? "0" : "b", 2)], analyses: [] } as Circuit]),
        ["beside an inverter", besideMos],
      ];
      for (const [what, circuit] of cases) {
        const layout = generateLayoutFromCell(circuit, { pdk });
        assert.deepEqual(runDrc(layout), [], `${what}: built-in DRC`);
        assert.equal(runLvs(circuit, layout, { pdk }).clean, true, `${what}: built-in LVS`);
        const job = buildSignoffJob(c.check, { pdk, layout, circuit });
        const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
        assert.equal(rep.status, "ran", `${what}: ${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], `${what}: ${rep.summary}`);
        assert.equal(rep.clean, true, what);
      }
    });
  }
}

/** Two NAND2 blocks in a chain driving an inverter of the parent's own transistors. */
function blocks(pdk: Pdk): Circuit {
  const nand = nand2Cell(pdk);
  const bench = nand2BenchCell(nand);
  const inv = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [nand, bench, inv] };
  const b = toCircuit(bench, { pdk, project }).circuit;
  const own = toCircuit(inv, { pdk, project }).circuit.instances.filter((i) => "device" in i).map((i) => ({ ...i, conn: Object.fromEntries(Object.entries((i as { conn: Record<string, string> }).conn).map(([k, v]) => [k, v === "in" ? "y2" : v === "out" ? "z" : v])) }));
  const sub = b.subcircuits![0].name;
  return { ...b, name: "blocks", ports: ["a", "b", "c", "z"], instances: [{ id: "X1", block: sub, nets: ["a", "b", "y1"] }, { id: "X2", block: sub, nets: ["y1", "c", "y2"] }, ...own] as Circuit["instances"] };
}

for (const id of ids) {
  const pdk = loadPdk(id);
  const circuit = blocks(pdk);
  const layout = generateLayoutFromCell(circuit, { pdk }, { ports: circuit.ports, name: "blocks" });
  // X2 turned a quarter and mirrored: unwired (and without the parent's pins, which stay where X2 was), so for DRC only.
  // Turned in place, it needs room beside it: in the schematic's order nothing of the parent's is that close.
  const spaced = generateLayoutFromCell(circuit, { pdk }, { ports: circuit.ports, name: "blocks", placement: "schematic" });
  const turned = flipRef(rotateRef({ ...spaced, pins: [], ports: [] }, "X2"), "X2", "y");
  for (const c of signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs")) {
    const absent = c.tools.filter((t) => !toolPath(t));
    test(`[${id}] ${c.title}: a layout with placed sub-cells is clean${c.kind === "drc" ? ", also with one turned and mirrored" : ""}`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 900_000 }, () => {
      assert.equal(layout.refs?.length, 2);
      assert.deepEqual(runDrc(layout), [], "built-in DRC");
      assert.equal(runLvs(circuit, layout, { pdk }).clean, true, "built-in LVS");
      const cases: [string, typeof layout][] = [["as generated", layout], ...(c.kind === "drc" ? [["X2 turned and mirrored", turned] as [string, typeof layout]] : [])];
      for (const [what, l] of cases) {
        assert.deepEqual(runDrc(l), [], `${what}: built-in DRC`);
        const job = buildSignoffJob(c.check, { pdk, layout: l, circuit });
        const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
        assert.equal(rep.status, "ran", `${what}: ${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], `${what}: ${rep.summary}`);
        assert.equal(rep.clean, true, what);
      }
    });
  }
}

// Fixed foundry cells (the bipolars): written as the foundry's own GDS structures, moved, turned
// and mirrored with their routing, next to a transistor; every deck must still pass.
for (const id of ids) {
  const pdk = loadPdk(id);
  const bjts = pdk.devices.filter((d) => (d.kind === "npn" || d.kind === "pnp") && pdk.layout?.devices?.[d.id]?.cell && pdk.layout.devices[d.id].signoff);
  if (!bjts.length) continue;
  const pick = [bjts.find((d) => d.kind === "npn"), bjts.find((d) => d.kind === "pnp")].filter((d): d is Pdk["devices"][number] => !!d);
  const nmos = pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!;
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "bjts",
    ground: "0",
    instances: [...chain(pdk, pick, "a", "b"), ...chain(pdk, [nmos], "b", "0").map((i) => ({ ...i, id: "M1" }))],
    analyses: [],
  } as Circuit;
  // Turning or mirroring one instance in place can crowd its neighbours, so those cases place one bipolar alone.
  // Each terminal on a net of its own (the substrate on ground): the whole unit turns with its wiring.
  const alone = (d: Pdk["devices"][number]): Circuit => {
    const [x] = chain(pdk, [d], "a", "b");
    const conn = Object.fromEntries(Object.entries(x.conn).map(([pin, net]) => [pin, net === "0" && !d.pins.some((p) => p.name === pin && (p.role === "substrate" || p.role === "bulk")) && !(pdk.layout?.cells?.[pdk.layout.devices![d.id].cell!]?.pins.find((p) => p.name === pin)?.substrate) ? `${pin}n` : net]));
    return { format: "latchworks.circuit/0", name: "bjt", ground: "0", instances: [{ ...x, conn }], analyses: [] } as Circuit;
  };
  const lay = (c: Circuit) => generateLayoutFromCell(c, { pdk });
  const cases: [string, Circuit, ReturnType<typeof lay>][] = [
    ["beside a transistor, as generated", circuit, lay(circuit)],
    ...pick.flatMap((d): [string, Circuit, ReturnType<typeof lay>][] => {
      // A cell the package keeps upright (a deck reads it by orientation) is turned a half; a quarter turn is refused.
      const upright = !!pdk.layout?.cells?.[pdk.layout.devices![d.id].cell!]?.upright;
      if (upright) assert.throws(() => rotateLayoutInstance(lay(alone(d)), "X1", { turns: 1 }), /cannot be turned a quarter/);
      return [
      [`${d.id} turned ${upright ? "a half (it may not be turned a quarter)" : "a quarter"}`, alone(d), rotateLayoutInstance(lay(alone(d)), "X1", { turns: upright ? 2 : 1 })],
      [`${d.id} mirrored left-right and moved`, alone(d), moveLayoutInstance(flipLayoutInstance(lay(alone(d)), "X1", "x"), "X1", 2000, 1000)],
      ];
    }),
  ];
  for (const c of signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs")) {
    const absent = c.tools.filter((t) => !toolPath(t));
    test(`[${id}] ${c.title}: ${pick.map((d) => d.id).join(", ")} stay clean turned, mirrored and moved`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 900_000 }, () => {
      for (const [what, circuit, l] of cases) {
        assert.ok(l.refs?.some((r) => l.library?.[r.cell]?.foundry), `${what}: places the foundry cells`);
        assert.deepEqual(runDrc(l), [], `${what}: built-in DRC`);
        assert.equal(runLvs(circuit, l, { pdk }).clean, true, `${what}: built-in LVS`);
        const job = buildSignoffJob(c.check, { pdk, layout: l, circuit });
        const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
        assert.equal(rep.status, "ran", `${what}: ${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assertSignedOff(pdk, l, c.check, rep, what);
      }
    });
  }
}

// Foundry device cells compared as closed boxes (`layout.lvsBlackBox.fromPins`): Netgen must
// still catch a terminal on the wrong net and a device of the wrong kind, for that reason.
for (const id of ids) {
  const pdk = loadPdk(id);
  const decls = lvsBlackBoxDecls(pdk);
  const boxedDevices = pdk.devices.filter((d) => {
    const cellId = pdk.layout?.devices?.[d.id]?.cell;
    return cellId && pdk.layout?.devices?.[d.id]?.signoff && decls.get(pdk.layout!.cells![cellId].structure)?.fromPins;
  });
  const check = signoffChecks(pdk).find((c) => c.check === "lvs-netgen");
  if (!boxedDevices.length || !check) continue;
  const absent = check.tools.filter((t) => !toolPath(t));
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  const inv = toCircuit(cell, { pdk, project }).circuit;
  const nOut = inv.instances.find((x) => x.device === pdk.defaultDevices.nmos)!;
  const pinOf = (role: string) => pdk.devices.find((d) => d.id === nOut.device)!.pins.find((p) => p.role === role)!.name;
  const out = nOut.conn[pinOf("drain")], input = nOut.conn[pinOf("gate")];
  const structureOf = (d: Pdk["devices"][number]) => pdk.layout!.cells![pdk.layout!.devices![d.id].cell!].structure;
  for (const d of boxedDevices) {
    // The device beside an inverter, its first terminal on the inverter's output.
    const circuit: Circuit = { ...inv, name: "beside", instances: [...inv.instances, ...chain(pdk, [d], out, "tail")] };
    const layout = generateLayoutFromCell(circuit, { pdk });
    const other = boxedDevices.find((x) => x.kind === d.kind && structureOf(x) !== structureOf(d)) ?? boxedDevices.find((x) => structureOf(x) !== structureOf(d));
    const cases: { what: string; schematic: Circuit; expect: RegExp[] }[] = [
      {
        // The schematic puts that terminal on the inverter's input: as if the layout wired it to the wrong net.
        what: `${d.id} with a terminal on the wrong net`,
        schematic: { ...circuit, instances: circuit.instances.map((i) => (i.id === "X1" && "conn" in i ? { ...i, conn: Object.fromEntries(Object.entries(i.conn).map(([k, v]) => [k, v === out ? input : v])) } : i)) as Circuit["instances"] },
        expect: [new RegExp(`These nets connect differently in the layout and the schematic: .*\\b${input}\\b`)],
      },
      ...(other
        ? [{
            what: `${other.id} in the schematic where the layout has ${d.id}`,
            schematic: { ...circuit, instances: circuit.instances.map((i) => (i.id === "X1" && "device" in i ? { ...i, device: other.id, params: {} } : i)) as Circuit["instances"] },
            expect: [new RegExp(`^${structureOf(d)}: 1 in the layout, none in the schematic\\.$`), new RegExp(`^${structureOf(other)}: none in the layout, 1 in the schematic\\.$`)],
          }]
        : []),
    ];
    for (const k of cases) {
      test(`[${id}] ${check.title}, device cells as closed boxes: ${k.what} fails`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 600_000 }, () => {
        const job = buildSignoffJob("lvs-netgen", { pdk, layout, circuit: k.schematic });
        assert.deepEqual(job.blackBoxDevices, [structureOf(d)], "the device's cell is a closed box");
        const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
        assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assert.equal(rep.clean, false, `${k.what} must fail`);
        const messages = rep.findings.map((f) => f.message);
        for (const e of k.expect) assert.ok(messages.some((m) => e.test(m)), `${e} in ${JSON.stringify(messages)}\n${rep.log.slice(-2000)}`);
        assert.ok(!messages.some((m) => /: [wl] is /.test(m)), `no size difference: ${JSON.stringify(messages)}`);
        assert.match(rep.summary, /\(foundry device cells compared as closed boxes\)/);
      });
    }
  }
}

// Chip finishing: the inverter in a 120 µm die, filled to the package's density limits, must be
// clean in the density deck and stay clean in every DRC and LVS deck (fill changes no net); a
// gate on a long metal-1 wire must be flagged by every antenna deck, the generated inverter not.
for (const id of ids) {
  const pdk = loadPdk(id);
  const cell = inverterCell(pdk);
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const checks = signoffChecks(pdk);
  const run = (check: SignoffCheckInfo, l: typeof layout) => {
    const job = buildSignoffJob(check.check, { pdk, layout: l, circuit });
    return readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
  };
  const skip = (cs: SignoffCheckInfo[]) => {
    const absent = [...new Set(cs.flatMap((c) => c.tools))].filter((t) => !toolPath(t));
    return absent.length && !required ? `${absent.join(", ")} not installed` : false;
  };
  if (densityRules(pdk).some(([, r]) => r.fill)) {
    const deck = checks.filter((c) => c.kind !== "antenna");
    test(`[${id}] fill brings a 120 µm die into the density limits; ${deck.map((c) => c.title).join(", ")} clean`, { skip: skip(deck), timeout: 1_800_000 }, () => {
      const b = layout.bbox, cx = Math.round((b.x1 + b.x2) / 2000) * 1000, cy = Math.round((b.y1 + b.y2) / 2000) * 1000;
      const r = addFill(layout, pdk, { area: { x1: cx - 60_000, y1: cy - 60_000, x2: cx + 60_000, y2: cy + 60_000 } });
      assert.ok(r.before.findings.length > 0, "the bare die is too sparse");
      assert.deepEqual(r.after.findings.map((f) => f.message), [], "built-in density");
      assert.deepEqual(runDrc(r.layout), [], "built-in DRC");
      assert.equal(runLvs(circuit, r.layout, { pdk }).clean, true, "built-in LVS");
      for (const c of deck) {
        const rep = run(c, r.layout);
        assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], rep.summary);
      }
    });
  }
  // Every signed-off resistor beside the inverter, filled: the fill keeps clear of the masks the
  // package writes round them (IHP's SalBlock and pSD, GFil.d; GF180MCU's RES_MK, DPF.8), which no
  // drawn layer shows. The die steps across one fill pitch, so the fill grid meets the masks at every
  // phase (on IHP only some phases bring a square within GFil.d's 1.1 µm).
  const resistors = pdk.devices.filter((d) => d.kind === "resistor" && pdk.layout?.devices?.[d.id]?.signoff);
  const drcDecks = checks.filter((c) => c.kind === "drc");
  if (densityRules(pdk).some(([, r]) => r.fill) && resistors.length && drcDecks.length) {
    test(`[${id}] fill beside every resistor (${resistors.map((d) => d.id).join(", ")}); ${drcDecks.map((c) => c.title).join(", ")} clean`, { skip: skip(drcDecks), timeout: 1_800_000 }, () => {
      const withResistors = { ...circuit, instances: [...circuit.instances, ...resistors.map((d, i) => ({ id: `R${i}`, device: d.id, conn: { p: `r${i}a`, n: `r${i}b`, b: "0" } }))] } as typeof circuit;
      const l = generateLayoutFromCell(withResistors, { pdk });
      assert.deepEqual(runDrc(l), [], "built-in DRC before fill");
      const b = l.bbox, cx = Math.round((b.x1 + b.x2) / 2000) * 1000, cy = Math.round((b.y1 + b.y2) / 2000) * 1000;
      const pitch = Math.max(...densityRules(pdk).map(([, r]) => (r.fill ? r.fill.size + r.fill.spacing : 0)));
      for (let d = 0; d < pitch; d += 500) {
        const r = addFill(l, pdk, { area: { x1: cx - 80_000 + d, y1: cy - 80_000 + d, x2: cx + 80_000 + d, y2: cy + 80_000 + d } });
        assert.deepEqual(runDrc(r.layout), [], `built-in DRC after fill (shift ${d} nm)`);
        for (const c of drcDecks) {
          const job = buildSignoffJob(c.check, { pdk, layout: r.layout, circuit: withResistors });
          const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
          assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
          assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message} at ${JSON.stringify(f.bbox)}`), [], `${c.title}, shift ${d} nm: ${rep.summary}`);
        }
      }
    });
  }
  const antenna = checks.filter((c) => c.kind === "antenna");
  if (antenna.length) {
    test(`[${id}] ${antenna.map((c) => c.title).join(", ")}: the inverter is clean, a gate on a long metal-1 wire is flagged`, { skip: skip(antenna), timeout: 900_000 }, () => {
      // The input's gate contact pad, and a 2 µm × 400 µm metal-1 wire from it with no diffusion on its net.
      const gateCut = layout.shapes.find((s) => s.layer === "CONT" && layout.shapes.some((p) => p.layer === "POLY" && p.x1 <= s.x1 && p.x2 >= s.x2 && p.y1 <= s.y1 && p.y2 >= s.y2))!;
      const pad = layout.shapes.find((s) => s.layer === "MET1" && s.x1 <= gateCut.x1 && s.x2 >= gateCut.x2 && s.y1 <= gateCut.y1 && s.y2 >= gateCut.y2)!;
      const wire = { id: "antenna-wire", layer: "MET1" as const, x1: pad.x1, y1: pad.y1, x2: pad.x1 + 400_000, y2: pad.y1 + Math.max(2000, pad.y2 - pad.y1), net: pad.net };
      const long = { ...layout, shapes: [...layout.shapes, wire], bbox: { ...layout.bbox, x2: Math.max(layout.bbox.x2, wire.x2) } };
      // Dummy fingers (gate, source and drain on one net) are no antenna: Magic's extraction
      // warns that such a device misses a terminal, which is not the antenna check's to report.
      const dummies = generateLayoutFromCell(circuit, { pdk }, { addDummies: true });
      assert.ok(dummies.shapes.some((s) => s.role === "dummy" && s.layer === "POLY"), "the layout has dummy gates");
      for (const c of antenna) {
        const ok = run(c, layout);
        assert.equal(ok.status, "ran", `${ok.summary}\n${ok.log.slice(-3000)}`);
        assert.deepEqual(ok.findings.map((f) => `${f.rule}: ${f.message}`), [], ok.summary);
        const withDummies = run(c, dummies);
        assert.deepEqual(withDummies.findings.map((f) => `${f.rule}: ${f.message} at ${JSON.stringify(f.bbox)}`), [], `${c.title} with dummy fingers: ${withDummies.summary}`);
        const bad = run(c, long);
        assert.equal(bad.status, "ran", bad.summary);
        assert.equal(bad.clean, false, `${c.title} sees the antenna`);
        assert.ok(bad.findings.every((f) => f.fix.length > 20));
      }
    });
  }
}

/**
 * Pad ring and seal ring (packages with `layout.padRing`): the inverter with the suggested pads,
 * the seal ring and the bond pads, given to each deck flattened with the foundry's I/O cells.
 * Needs the I/O cells installed (`npm run setup <pdk>`).
 */
for (const id of ids) {
  const pdk = loadPdk(id);
  if (!pdk.layout?.padRing) continue;
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const core = generateLayoutFromCell(circuit, { pdk });
  const chip = generatePadRing(core, pdk, { pads: suggestPads(core, pdk) }).layout;
  const notInstalled = missingFoundryFiles(pdk.id, chip, [pdk.layout.padRing.netlist ?? "", ...(pdk.layout.padRing.netlists ?? []), pdk.layout.lvsBlackBox?.lef ?? ""].filter(Boolean));
  // Where the ring cells (pads, corners, fillers, links) sit: the foundry's own geometry.
  const ringCells = (chip.refs ?? []).filter((r) => /^(PAD|CORNER|FILL|LINK)_/.test(r.id)).map((r) => refBoxOf(r, chip.library![r.cell].bbox));
  const inside = (b: { x1: number; y1: number; x2: number; y2: number }) => ringCells.some((c) => b.x1 >= c.x1 && b.x2 <= c.x2 && b.y1 >= c.y1 && b.y2 <= c.y2);
  for (const c of signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs")) {
    const absent = c.tools.filter((t) => !toolPath(t));
    const skip = notInstalled.length ? (required ? false : `${notInstalled.join(", ")} not installed (npm run setup ${id})`) : absent.length && !required ? `${absent.join(", ")} not installed` : false;
    const known = KNOWN_PAD_RING[`${id}/${c.check}`];
    test(`[${id}] ${c.title}: the inverter with its pad ring${chip.chip!.sealRing ? " and seal ring" : ""}${known ? ` (known: ${known})` : " is clean"}`, { skip, timeout: 3_600_000 }, () => {
      assert.deepEqual(runDrc(chip), [], "built-in DRC");
      assert.equal(runLvs(circuit, chip, { pdk }).clean, true, "built-in LVS");
      const job = buildSignoffJob(c.check, { pdk, layout: chip, circuit });
      const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 3_600_000 }));
      assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
      // Magic DRC of a library whose hierarchy Magic misreads: the ring cells read flat, and said.
      if (c.check === "drc-magic" && pdk.layout!.lvsBlackBox?.magicFlatten) {
        assert.ok(job.flattenedCells?.structures.length, "the ring cells read flat");
        assert.match(rep.summary, /\(foundry ring cells read flat\)\.$/);
      } else assert.equal(job.flattenedCells, undefined);
      // Findings the package records inside the foundry's cells pass only as recorded, and only there.
      const recorded = rep.findings.filter((f) => f.foundryRecorded);
      if (recorded.length) {
        assert.equal(rep.clean, true, `${rep.summary}\n${rep.note}`);
        assert.match(rep.note ?? "", /exactly (what|the device differences) the package records/, rep.note);
        if (c.kind === "drc") assert.ok(recorded.every((f) => f.foundryCell && f.bbox && inside(f.bbox)), JSON.stringify(recorded.slice(0, 3)));
        assert.equal(recorded.length, rep.findings.length, "every finding is a recorded one");
        return;
      }
      if (job.blackBoxes) {
        assert.match(rep.summary, /the core and the ring's wiring match the schematic \(pad cells compared as closed boxes\)/, rep.summary);
        assert.match(rep.note ?? "", /compared as closed boxes: each must be present, of the right kind and wired to the right nets/);
      }
      // Magic DRC of a library Magic's rules do not describe from the inside: the ring cells as abstract views, and said.
      if (c.check === "drc-magic" && pdk.layout!.lvsBlackBox?.magicOpaque) {
        assert.ok(job.abstractCells?.structures.length, "the ring cells as abstract views");
        assert.match(rep.summary, /\(foundry ring cells as abstract views[;)]/);
        assert.match(rep.note ?? "", /read as abstract views, their pins only/);
      } else assert.equal(job.abstractCells, undefined);
      assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], rep.summary);
      assert.equal(rep.clean, true);
    });
  }

  // A library Magic reads as abstract views (`lvsBlackBox.magicOpaque`): Magic DRC must still see
  // the user's own wiring, and Magic's antenna check, which reads the pads in full for their
  // diodes, passes with what it reports inside them left out and said.
  if (pdk.layout.lvsBlackBox?.magicOpaque) {
    const pr = pdk.layout.padRing;
    const skipMagic = notInstalled.length ? (required ? false : `${notInstalled.join(", ")} not installed (npm run setup ${id})`) : !toolPath("magic") && !required ? "magic not installed" : false;
    test(`[${id}] DRC with Magic, ring cells as abstract views: a wire of ours that is too narrow still fails`, { skip: skipMagic, timeout: 900_000 }, () => {
      // A sliver on the ring's routing metal in the empty corner between the ring and the core.
      const d = chip.chip!.die, at = d.x1 + pr.edge + pr.depth + 3000;
      // Half the layer's least width (0.4 µm is wide enough on some packages' ring metal).
      const layer = pr.route.vertical as LayoutCell["shapes"][number]["layer"];
      const narrow = Math.max(10, Math.floor((chip.rules.minWidth[layer] ?? 800) / 2 / 10) * 10);
      const sliver = { id: "narrow", layer, x1: at, y1: at, x2: at + narrow, y2: at + 6000, role: "route" as const };
      const bad: LayoutCell = { ...chip, shapes: [...chip.shapes, sliver] };
      assert.ok(runDrc(bad).length > 0, "the built-in DRC flags it too");
      const job = buildSignoffJob("drc-magic", { pdk, layout: bad, circuit });
      const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 600_000 }));
      assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
      assert.equal(rep.clean, false, rep.summary);
      assert.ok(rep.findings.some((f) => !f.foundryCell && f.bbox && f.bbox.x1 < sliver.x2 + 1000 && f.bbox.x2 > sliver.x1 - 1000 && f.bbox.y1 < sliver.y2 + 1000 && f.bbox.y2 > sliver.y1 - 1000), JSON.stringify(rep.findings.slice(0, 4)));
    });
    const antenna = signoffChecks(pdk).find((c) => c.check === "antenna-magic");
    if (antenna) {
      test(`[${id}] ${antenna.title}: the inverter with its pad ring passes, what Magic reports inside the ring cells left out`, { skip: skipMagic, timeout: 3_600_000 }, () => {
        const job = buildSignoffJob("antenna-magic", { pdk, layout: chip, circuit });
        assert.ok(job.opaqueCells?.structures.length);
        const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 3_600_000 }));
        assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], rep.summary);
        assert.equal(rep.clean, true);
        assert.match(rep.note ?? "", /left out: this run checked your own wiring, with the pads' own diodes counted/);
      });
    }
  }

  // A library whose hierarchy Magic misreads (`lvsBlackBox.magicFlatten`): Magic DRC reads the ring
  // cells flat and checks their real geometry. With the digital pads too (their guard ring is split
  // across the pads and the cells inside them), the chip passes; a shape of ours wholly inside a
  // pad fails, as the user's.
  if (pdk.layout.lvsBlackBox?.magicFlatten) {
    const pr = pdk.layout.padRing;
    const skipMagic = notInstalled.length ? (required ? false : `${notInstalled.join(", ")} not installed (npm run setup ${id})`) : !toolPath("magic") && !required ? "magic not installed" : false;
    const kindLike = (re: RegExp) => Object.entries(pr.kinds).find(([, k]) => k.role === "signal" && re.test(k.label))?.[0];
    const input = kindLike(/input/i), output = kindLike(/output/i);
    const digital = generatePadRing(core, pdk, { pads: suggestPads(core, pdk).map((p) => (p.net === "in" && input ? { ...p, kind: input } : p.net === "out" && output ? { ...p, kind: output } : p)) }).layout;
    const runMagic = (layout: LayoutCell) => {
      const job = buildSignoffJob("drc-magic", { pdk, layout, circuit });
      return { job, rep: readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 3_600_000 })) };
    };
    test(`[${id}] DRC with Magic, ring cells read flat: the inverter with digital pads in its pad ring is clean; a shape of ours inside a pad fails`, { skip: skipMagic, timeout: 3_600_000 }, () => {
      assert.ok(input && output && digital.chip!.pads.some((p) => p.kind === input) && digital.chip!.pads.some((p) => p.kind === output), "digital input and output pads");
      const { job, rep } = runMagic(digital);
      console.log(`# ${id} Magic DRC, digital pads: ${rep.summary}`);
      assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
      assert.ok(job.flattenedCells!.structures.includes(pdk.layout!.cells![pr.kinds[input!].cell].structure));
      assert.equal(rep.clean, true, `${rep.summary}\n${rep.note}\n${rep.findings.slice(0, 5).map((f) => `${f.rule}: ${f.message}`).join("\n")}`);
      assert.match(rep.summary, /\(foundry ring cells read flat\)\.$/);
      assert.ok(rep.findings.every((f) => f.foundryRecorded), JSON.stringify(rep.findings.slice(0, 3)));
      // A Metal2 sliver of ours, half the least width, where the input pad has no Metal2 within 2 µm.
      const padCell = job.foundryCells!.find((c) => c.structure === pdk.layout!.cells![pr.kinds[input!].cell].structure)!;
      const geo = foundryCellGeometry(pdk, { file: pdk.layout!.cells![pr.kinds[input!].cell].file, structure: padCell.structure })!;
      const m2 = geo.shapes.filter((s) => s.layer === "MET2");
      const w = Math.max(10, Math.floor((digital.rules.minWidth.MET2 ?? 200) / 2 / 10) * 10);
      let spot: { x1: number; y1: number; x2: number; y2: number } | undefined;
      for (let y = 20000; !spot && y < 170000; y += 1000)
        for (let x = 5000; !spot && x < 75000; x += 1000) {
          const b = { x1: x, y1: y, x2: x + w, y2: y + 3000 };
          if (!m2.some((s) => s.x1 < b.x2 + 2000 && b.x1 - 2000 < s.x2 && s.y1 < b.y2 + 2000 && b.y1 - 2000 < s.y2)) spot = b;
        }
      assert.ok(spot, "a spot in the pad clear of its Metal2");
      const at = cellTopBox(padCell.place!, spot!);
      const sliver = { id: "in-pad", layer: "MET2" as const, ...at, role: "route" as const };
      const bad = runMagic({ ...digital, shapes: [...digital.shapes, sliver] }).rep;
      console.log(`# ${id} Magic DRC, a sliver of ours inside ${padCell.id}: ${bad.summary}`);
      assert.equal(bad.status, "ran", `${bad.summary} ${bad.fix ?? ""}\n${bad.log.slice(-3000)}`);
      assert.equal(bad.clean, false, bad.summary);
      const near = (f: (typeof bad.findings)[number]) => !!f.bbox && f.bbox.x1 < at.x2 + 1000 && f.bbox.x2 > at.x1 - 1000 && f.bbox.y1 < at.y2 + 1000 && f.bbox.y2 > at.y1 - 1000;
      assert.ok(bad.findings.some((f) => near(f) && !f.foundryCell), JSON.stringify(bad.findings.filter(near).slice(0, 4)));
      assert.match(bad.summary, /^DRC with Magic: 1 violation \(foundry ring cells read flat\)\.$/);
    });
  }

  // A library that wants filler beside every pad (`padGap`): without it the pads' own geometry
  // overlaps, which the deck that reads the cells in full must flag, inside the foundry's cells.
  if (pdk.layout.padRing.padGap) {
    const full = signoffChecks(pdk).find((c) => c.check === "drc-klayout");
    const skipFull = !full || (notInstalled.length ? (required ? false : `${notInstalled.join(", ")} not installed (npm run setup ${id})`) : !toolPath("klayout") && !required ? "klayout not installed" : false);
    test(`[${id}] DRC with KLayout: pads abutting without the filler the library wants beside them fail, inside the foundry's cells`, { skip: skipFull, timeout: 1_800_000 }, () => {
      const tight = { ...pdk, layout: { ...pdk.layout!, padRing: { ...pdk.layout!.padRing!, padGap: 0 } } };
      // On the smallest die the pads of the fullest side abut.
      const abutting = generatePadRing(core, tight, { pads: suggestPads(core, tight) }).layout;
      const boxes = abutting.chip!.pads.map((p) => refBoxOf(abutting.refs!.find((r) => r.id === p.id)!, abutting.library![abutting.refs!.find((r) => r.id === p.id)!.cell].bbox));
      assert.ok(boxes.some((a, i) => boxes.some((b, j) => i !== j && a.y1 === b.y1 && a.y2 === b.y2 && a.x2 === b.x1)), "two pads abut");
      // The built-in DRC says so too: a pad's keep-out covers what it draws past its outline, and its neighbour's pin lies in it.
      const own = runDrc(abutting);
      assert.ok(own.length > 0 && own.every((v) => v.rule === "keepout"), JSON.stringify(own.map((v) => v.message)));
      const job = buildSignoffJob("drc-klayout", { pdk: tight, layout: abutting, circuit });
      const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 1_800_000 }));
      assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
      assert.equal(rep.clean, false, rep.summary);
      assert.ok(rep.findings.some((f) => f.foundryCell), "findings inside the foundry's cells");
    });
  }

  // Black-box LVS reads the ring cells without their obstructions (OBS), so it cannot see a wire of
  // ours inside them; the built-in DRC's keep-out must cover every obstruction the foundry's LEF declares.
  const lefFile = pdk.layout.lvsBlackBox?.lef;
  if (lefFile) {
    test(`[${id}] the keep-out of every black-boxed ring cell covers the obstructions in the foundry's LEF`, { skip: notInstalled.length && !required ? `${notInstalled.join(", ")} not installed (npm run setup ${id})` : false }, () => {
      const lef = new TextDecoder().decode(foundryGdsBytes(pdk.id, lefFile)!);
      const layerOf = new Map(Object.entries(pdk.layout!.layers).map(([k, v]) => [v.name, k]));
      let rects = 0;
      for (const cid of pdk.layout!.lvsBlackBox!.cells) {
        const c = pdk.layout!.cells![cid];
        const macro = new RegExp(`^MACRO ${c.structure}\\b[\\s\\S]*?^END ${c.structure}\\b`, "m").exec(lef);
        assert.ok(macro, `${c.structure} in ${lefFile}`);
        let layer = "";
        for (const line of (/^\s*OBS\b([\s\S]*?)^\s*END\s*$/m.exec(macro[0])?.[1] ?? "").split("\n")) {
          const l = /LAYER (\S+)/.exec(line);
          if (l) layer = l[1];
          const r = /RECT ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)/.exec(line);
          if (!r) continue;
          rects++;
          const [x1, y1, x2, y2] = r.slice(1).map((v) => Math.round(Number(v) * 1000));
          const ours = layerOf.get(layer);
          // A layer the layout model does not draw (a pad's own well) cannot hold a wire of ours; a metal or cut must be known.
          if (!ours && !/^(met|li|via|mcon|top|cap|rdl)/i.test(layer)) continue;
          assert.ok(ours, `${c.structure}: the LEF's ${layer} is a mask layer of the package`);
          const k = c.keepout[ours];
          assert.ok(k !== undefined, `${c.structure}: ${ours} has a keep-out`);
          const kb = typeof k === "number" ? [c.bbox[0] - k, c.bbox[1] - k, c.bbox[2] + k, c.bbox[3] + k] : k.box;
          assert.ok(x1 >= kb[0] && y1 >= kb[1] && x2 <= kb[2] && y2 <= kb[3], `${c.structure} ${layer} obstruction [${x1}, ${y1}, ${x2}, ${y2}] outside the keep-out ${JSON.stringify(kb)}`);
        }
      }
      assert.ok(rects > 0, "the LEF declares obstructions");
    });
  }

  // Black-box LVS must still catch a ring that is wrong: a pad on the wrong net, a pad missing,
  // a pad of the wrong kind. Each must fail, for that reason and not another.
  const boxCheck = pdk.layout.lvsBlackBox && signoffChecks(pdk).find((c) => c.check === "lvs-netgen");
  if (boxCheck) {
    const absent = boxCheck.tools.filter((t) => !toolPath(t));
    const skip = notInstalled.length ? (required ? false : `${notInstalled.join(", ")} not installed (npm run setup ${id})`) : absent.length && !required ? `${absent.join(", ")} not installed` : false;
    const structureOf = (refId: string) => chip.library![chip.refs!.find((r) => r.id === refId)!.cell].foundry!.structure;
    const kindOf = (p: { kind: string }) => pdk.layout!.padRing!.kinds[p.kind];
    const inPad = chip.chip!.pads.find((p) => kindOf(p).role === "signal" && p.nets[kindOf(p).core?.[0] ?? ""] === "in")!;
    const vdd = chip.chip!.pads.find((p) => kindOf(p).role === "core-supply")!, vss = chip.chip!.pads.find((p) => kindOf(p).role === "core-ground")!;
    const missing = chip.chip!.pads.find((p) => kindOf(p).role === "io-ground") ?? vss;
    // Never the reason: a device of another size (the core is untouched), or, where the ring's nets stay whole, a net in pieces or the pins.
    const sizes = /: [wl] is /, split = /_uq\d|pins do not match|has pins the/;
    const cases: { what: string; layout: LayoutCell; expect: RegExp[]; forbid: RegExp[] }[] = [
      {
        // The schematic puts the input's pad on the output net: as if the layout wired that pad to the wrong net.
        what: `the ${inPad.id} pad on the wrong net`,
        layout: { ...chip, chip: { ...chip.chip!, pads: chip.chip!.pads.map((p) => (p.id === inPad.id ? { ...p, nets: Object.fromEntries(Object.entries(p.nets).map(([k, v]) => [k, v === "in" ? "out" : v])) } : p)) } },
        expect: [/These nets connect differently in the layout and the schematic: .*\bin\b/],
        forbid: [sizes, split],
      },
      {
        what: `the ${missing.id} pad missing from the layout`,
        layout: { ...chip, refs: chip.refs!.filter((r) => r.id !== missing.id) },
        expect: [new RegExp(`^${structureOf(missing.id)}: none in the layout, 1 in the schematic\\.$`)],
        forbid: [sizes, split],
      },
      {
        what: `a ${vdd.kind} pad where the ${vss.id} ${vss.kind} pad belongs`,
        layout: { ...chip, refs: chip.refs!.map((r) => (r.id === vss.id ? { ...r, cell: chip.refs!.find((q) => q.id === vdd.id)!.cell } : r)) },
        expect: [new RegExp(`^${structureOf(vss.id)}: none in the layout, 1 in the schematic\\.$`), new RegExp(`^${structureOf(vdd.id)}: 2 in the layout, 1 in the schematic\\.$`)],
        // The supply pad's pin does not meet the ground rail, so the ground is left in pieces (0_uq0) and the pins differ: a consequence, allowed.
        forbid: [sizes],
      },
    ];
    for (const k of cases) {
      test(`[${id}] ${boxCheck.title}, pad cells as closed boxes: ${k.what} fails`, { skip, timeout: 900_000 }, () => {
        const job = buildSignoffJob("lvs-netgen", { pdk, layout: k.layout, circuit });
        assert.ok(job.blackBoxes?.length, "the black-box flow");
        const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 600_000 }));
        assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assert.equal(rep.clean, false, `${k.what} must fail`);
        const messages = rep.findings.map((f) => f.message);
        for (const e of k.expect) assert.ok(messages.some((m) => e.test(m)), `${e} in ${JSON.stringify(messages)}\n${rep.log.slice(-2000)}`);
        for (const f of k.forbid) assert.ok(!messages.some((m) => f.test(m)), `${f} in ${JSON.stringify(messages)}`);
        assert.match(rep.summary, /\(pad cells compared as closed boxes\)/);
      });
    }
    // KLayout LVS of the chip passes on the package's recorded device differences only: the same
    // wrong rings must still fail there, with the record's expected against found.
    const kl = signoffChecks(pdk).find((c) => c.check === "lvs-klayout");
    if (kl) {
      const klAbsent = kl.tools.filter((t) => !toolPath(t));
      const klSkip = notInstalled.length ? (required ? false : `${notInstalled.join(", ")} not installed (npm run setup ${id})`) : klAbsent.length && !required ? `${klAbsent.join(", ")} not installed` : false;
      for (const k of cases) {
        test(`[${id}] ${kl.title} of the chip with recorded pad-cell differences: ${k.what} fails`, { skip: klSkip, timeout: 900_000 }, () => {
          const job = buildSignoffJob("lvs-klayout", { pdk, layout: k.layout, circuit });
          const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 600_000 }));
          assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
          assert.equal(rep.clean, false, `${k.what} must fail: ${rep.summary}`);
          assert.match(rep.note ?? "", /The device differences are not what the package records for the foundry's cells \(/, rep.note);
          assert.ok(!rep.findings.some((f) => f.foundryRecorded), "nothing is marked recorded on a failing run");
        });
      }
      test(`[${id}] ${kl.title} of the chip with recorded pad-cell differences: an open pad-to-core wire fails`, { skip: klSkip, timeout: 900_000 }, () => {
        const openChip: LayoutCell = { ...chip, shapes: chip.shapes.filter((s) => !(s.net === inPad.bond && s.role === "route")) };
        const job = buildSignoffJob("lvs-klayout", { pdk, layout: openChip, circuit });
        const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 600_000 }));
        assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
        assert.equal(rep.clean, false, `open pad-to-core wire must fail: ${rep.summary}`);
        assert.ok(!rep.findings.some((f) => f.foundryRecorded), "nothing is marked recorded on a failing run");
      });
    }
  }
}

// Shuttle harness (core/harness.ts): on a package that declares a shuttle's user area, the
// inverter placed in it with two pins wired goes through every DRC and LVS deck clean, and a
// record that names the pins the other way round (the schematic the decks get swaps them) must
// fail every LVS deck.
for (const id of ids) {
  const pdk = loadPdk(id);
  const harnessId = Object.keys(pdk.layout?.harnesses ?? {})[0];
  if (!harnessId) continue;
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const core = generateLayoutFromCell(circuit, { pdk });
  const s = suggestHarnessConnections(core, pdk, harnessId);
  const placed = placeInHarness(core, pdk, { harness: harnessId, ...s }).layout;
  const [p0, p1] = Object.keys(s.connections);
  const swapped: LayoutCell = { ...placed, harness: { ...placed.harness!, connections: { [p0]: s.connections[p1], [p1]: s.connections[p0] } } };
  for (const c of signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs" || c.kind === "antenna")) {
    const absent = c.tools.filter((t) => !toolPath(t));
    test(`[${id}] ${c.title}: the inverter in the ${harnessId} harness is clean${c.kind === "lvs" ? ", pins named the other way round fail" : ""}`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 1_800_000 }, () => {
      assert.deepEqual(runDrc(placed), [], "built-in DRC");
      assert.equal(runLvs(circuit, placed, { pdk }).clean, true, "built-in LVS");
      const job = buildSignoffJob(c.check, { pdk, layout: placed, circuit });
      const rep = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 1_800_000 }));
      assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
      assert.deepEqual(rep.findings.map((f) => `${f.rule}: ${f.message}`), [], rep.summary);
      assert.equal(rep.clean, true);
      if (c.kind !== "lvs") return;
      const bad = buildSignoffJob(c.check, { pdk, layout: swapped, circuit });
      const differs = readSignoffRun(bad, runSignoffJob(bad, { techDir: techDir(pdk), timeoutMs: 1_800_000 }));
      assert.equal(differs.status, "ran", differs.summary);
      assert.equal(differs.clean, false, "the deck sees the pins named the other way round");
    });
  }
}

// The command line's tapeout export runs the package's DRC and LVS decks with --signoff and hands
// their results to the precheck, whose foundry sign-off item passes then instead of warning.
for (const id of ids) {
  const pdk = loadPdk(id);
  const absent = [...new Set(signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs").flatMap((c) => c.tools))].filter((t) => !toolPath(t));
  test(`[${id}] cli export --format tapeout --signoff: the decks' results reach the precheck`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 1_800_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "lw-tapeout-signoff-"));
    try {
      const cell = inverterCell(pdk);
      writeProjectDir(dir, { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] });
      const item = async (extra: string[]) => {
        const out = join(dir, `out${extra.length}`);
        const r = await runCli(["export", dir, "--cell", cell.name, "--format", "tapeout", "--unpack", "--out", out, "--json", ...extra]);
        assert.equal(r.code, 0, r.stderr);
        const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
        return manifest.precheck.items.find((i: { id: string }) => i.id === "signoff");
      };
      assert.equal((await item([])).status, "warn", "without --signoff only the built-in checks ran");
      const ran = await item(["--signoff"]);
      assert.equal(ran.status, "pass", ran.detail);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// MCP signoff: the decks on the cell's layout as it stands (generated, then a saved one with a
// spacing error), as cli signoff runs them.
for (const id of ids) {
  const pdk = loadPdk(id);
  const decks = signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs");
  const absent = [...new Set(decks.flatMap((c) => c.tools.filter((t) => !toolPath(t))))];
  test(`[${id}] MCP signoff: the generated inverter is clean on every DRC and LVS deck; a saved layout with a spacing error fails DRC`, { skip: absent.length && !required ? `${absent.join(", ")} not installed` : false, timeout: 1_800_000 }, async () => {
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [inverterCell(pdk)] };
    const checks = decks.map((c) => c.check).join(",");
    const call = async (p: Project) => {
      const server = await createMcpServer({ project: p, appLink: false, log: () => {} });
      const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "signoff", arguments: { cell: "inverter", checks } } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text: string }[]; structuredContent: any } };
      assert.ok(!r.result.isError, r.result.content[0].text);
      return r.result.structuredContent;
    };
    const clean = await call(project);
    assert.equal(clean.layout, "generated");
    assert.ok(clean.decks.every((d: { status: string; clean: boolean }) => d.status === "ran" && d.clean), JSON.stringify(clean.decks.map((d: { summary: string }) => d.summary)));
    assert.equal(clean.clean, true);
    const circuit = toCircuit(project.cells[0], { pdk, project }).circuit;
    const layout = generateLayoutFromCell(circuit, { pdk });
    const lam = layout.lambda, y = layout.bbox.y2 + 20 * lam;
    const broken = { ...layout, shapes: [...layout.shapes, { id: "ea", layer: "MET1" as const, x1: 0, y1: y, x2: 40 * lam, y2: y + 4 * lam, net: "ea" }, { id: "eb", layer: "MET1" as const, x1: 0, y1: y + 4 * lam + 20, x2: 40 * lam, y2: y + 8 * lam + 20, net: "eb" }] };
    const bad = await call({ ...project, cells: [{ ...project.cells[0], layout: broken }] });
    assert.equal(bad.layout, "saved");
    assert.equal(bad.clean, false);
    for (const d of bad.decks.filter((x: { check: string }) => decks.find((c) => c.check === x.check)?.kind === "drc")) {
      assert.equal(d.clean, false, d.summary);
      assert.ok(d.findings.some((f: { atUm?: number[] }) => f.atUm && f.atUm[1] >= y / 1000 - 0.01), JSON.stringify(d.findings.slice(0, 3)));
    }
  });
}
