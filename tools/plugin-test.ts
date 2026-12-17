// `cli plugin test <dir>`: a plug-in tried as Latchworks would use it. First `plugin check`; then
// each PDK package it provides is read as an installed plug-in's would be (`loadPdkFile`) and
// every device with a layout goes through the device matrix (tools/device-matrix.ts, shared with
// test/composition-matrix-engine.test.ts): its circuit is built, its layout generated, the
// built-in DRC and LVS must be clean, and, when ngspice and the package's models are here, the
// schematic and the layout (lumped extraction) simulate with the device's operating point kept.
// What needs a missing program or missing data is skipped, and the report says so.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { layoutCircuit } from "../core/model/circuit.ts";
import { findNgspice } from "../core/ngspice.ts";
import { loadPdkFile, type LoadedPdk } from "../core/pdk-node.ts";
import { checkPlugin, type PluginCheckReport } from "../core/plugin-check-node.ts";
import { insidePlugin } from "../core/plugins-installed.ts";
import { PLUGIN_MANIFEST, type PluginManifest } from "../core/plugins.ts";
import { deviceMatrixCell, near, simulate, type MatrixRunners } from "./device-matrix.ts";

export interface PluginDeviceResult {
  id: string;
  kind: string;
  /** "pass", "fail", or "skipped" (with why). */
  layout: "pass" | "fail" | "skipped";
  simulation: "pass" | "fail" | "skipped";
  problems: string[];
  skipped?: string;
}

export interface PluginTestReport {
  ok: boolean;
  check: Pick<PluginCheckReport, "id" | "version" | "ok" | "errors" | "warnings" | "sha256" | "findings">;
  pdks: { id: string; devices: PluginDeviceResult[]; skipped: string[] }[];
  /** What was not tried, and why (a missing program or missing data). */
  skipped: string[];
  summary: string;
}

const first = (e: unknown) => ((e as Error).message ?? String(e)).split("\n")[0];

/** One device: its matrix circuit laid out, the built-in DRC and LVS, and (when it can) the runs before and after layout. */
async function testDevice(runners: MatrixRunners | null, pdk: LoadedPdk, dev: LoadedPdk["devices"][number], canSimulate: string | null): Promise<PluginDeviceResult> {
  const out: PluginDeviceResult = { id: dev.id, kind: dev.kind, layout: "skipped", simulation: "skipped", problems: [] };
  const c = deviceMatrixCell(dev, pdk);
  if (typeof c === "string") {
    out.skipped = `The device matrix has ${c}.`;
    return out;
  }
  try {
    const circuit = layoutCircuit(c.cell, { pdk, project: c.project }).circuit;
    const layout = generateLayoutFromCell(circuit, { pdk }, { name: "top" });
    const drc = runDrc(layout);
    const lvs = runLvs(circuit, layout, { pdk });
    for (const v of drc.slice(0, 5)) out.problems.push(`built-in DRC: ${v.rule} on ${v.layer}: ${v.message}`);
    if (drc.length > 5) out.problems.push(`built-in DRC: ${drc.length - 5} more findings`);
    if (!lvs.clean) out.problems.push(`built-in LVS: ${lvs.summary}`);
    out.layout = drc.length || !lvs.clean ? "fail" : "pass";
  } catch (e) {
    out.layout = "fail";
    out.problems.push(`layout: ${first(e)}`);
  }
  if (canSimulate) {
    out.skipped = canSimulate;
    return out;
  }
  try {
    const pre = await simulate(runners!, c.cell, c.project, pdk, c.out, c.fHigh);
    const bad = Object.entries(pre).filter(([, v]) => !Number.isFinite(v)).map(([k]) => k);
    if (bad.length) out.problems.push(`schematic: ${bad.join(", ")} did not read`);
    if (out.layout === "pass") {
      const post = await simulate(runners!, c.cell, c.project, pdk, c.out, c.fHigh, "lumped");
      if (!near(pre.op, post.op, 0.05, 0.02)) out.problems.push(`after layout the operating point moved: ${pre.op.toPrecision(4)} → ${post.op.toPrecision(4)} V`);
    }
    out.simulation = out.problems.some((p) => /^schematic|^after layout/.test(p)) ? "fail" : "pass";
  } catch (e) {
    out.simulation = "fail";
    out.problems.push(`simulation: ${first(e)}`);
  }
  return out;
}

/** Tests the plug-in in `dir`. `devices` narrows the devices tried; `simulate: false` leaves out the runs. */
export async function pluginTest(dir: string, opts: { devices?: string[]; simulate?: boolean; app?: string; runners?: MatrixRunners } = {}): Promise<PluginTestReport> {
  const check = checkPlugin(dir, opts.app ? { app: opts.app } : {});
  const report: PluginTestReport = { ok: false, check: { id: check.id, version: check.version, ok: check.ok, errors: check.errors, warnings: check.warnings, sha256: check.sha256, findings: check.findings }, pdks: [], skipped: [], summary: "" };
  if (!check.ok) {
    report.summary = `${check.id ?? dir}: plugin check found ${check.errors} error${check.errors === 1 ? "" : "s"}; nothing was tried.`;
    return report;
  }
  const manifest = JSON.parse(readFileSync(join(dir, PLUGIN_MANIFEST), "utf8")) as PluginManifest;
  let ngspice: string | null = null;
  if (opts.simulate !== false && opts.runners) {
    try {
      findNgspice();
    } catch (e) {
      ngspice = `ngspice is not installed here (${first(e)}), so nothing was simulated.`;
    }
  } else ngspice = opts.runners ? "Simulation was left out (--no-sim)." : "Simulation was left out.";
  if (ngspice) report.skipped.push(ngspice);
  for (const rel of manifest.provides.pdks ?? []) {
    const file = insidePlugin(dir, rel)!;
    let pdk: LoadedPdk;
    try {
      pdk = loadPdkFile(file);
    } catch (e) {
      report.pdks.push({ id: rel, devices: [{ id: "(package)", kind: "", layout: "fail", simulation: "skipped", problems: [first(e)] }], skipped: [] });
      continue;
    }
    const skipped: string[] = [];
    const models = existsSync(join(pdk.dataDir, "models"));
    const canSim = ngspice ?? (models ? null : `${pdk.id}'s models are not installed (${join(pdk.dataDir, "models")}), so it was not simulated. Ship them in the plug-in's data/ folder, or install them.`);
    if (canSim && !ngspice) skipped.push(canSim);
    const unknown = (opts.devices ?? []).filter((d) => !pdk.devices.some((x) => x.id === d));
    if (unknown.length) skipped.push(`${pdk.id} has no device ${unknown.join(", ")}.`);
    const devices = pdk.devices.filter((d) => !opts.devices?.length || opts.devices.includes(d.id));
    const results: PluginDeviceResult[] = [];
    for (const dev of devices) {
      if (!pdk.layout?.devices?.[dev.id]) {
        results.push({ id: dev.id, kind: dev.kind, layout: "skipped", simulation: "skipped", problems: [], skipped: "It has no layout in the package (layout.devices)." });
        continue;
      }
      results.push(await testDevice(opts.runners ?? null, pdk, dev, canSim));
    }
    report.pdks.push({ id: pdk.id, devices: results, skipped });
  }
  const devices = report.pdks.flatMap((p) => p.devices);
  const failed = devices.filter((d) => d.layout === "fail" || d.simulation === "fail");
  const laid = devices.filter((d) => d.layout === "pass").length;
  const simulated = devices.filter((d) => d.simulation === "pass").length;
  report.ok = failed.length === 0;
  const what = report.pdks.length ? `${devices.length} device${devices.length === 1 ? "" : "s"}: ${laid} laid out clean, ${simulated} simulated, ${failed.length} failed` : `no PDK to test (${Object.keys(manifest.provides).join(", ")} checked)`;
  report.summary = `${check.id} ${check.version}: ${what}.`;
  return report;
}
