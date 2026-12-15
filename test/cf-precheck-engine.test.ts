// ChipFoundry's own precheck (mpw_precheck at the commit tools/cf-precheck.ts pins) on the Caravel
// analog project Latchworks writes for a core placed in SKY130's caravel-analog harness
// (`buildTapeoutBundle`: the GDS, user_defines.v, the LVS netlist and lvs_config.json): the
// harnessed inverter passes every check, LVS against its own schematic included, and projects that
// are wrong in ways the precheck must catch fail it: the frame without the shuttle's empty layout's
// pin metal (the XOR), the netlist with the inverter's input and output swapped (LVS), and a wired
// pad left in the invalid mode (GPIO defines).
// Skipped unless the precheck is installed (node tools/cf-precheck.ts setup; LATCHWORKS_CF_PRECHECK
// moves its folder) with magic, klayout, netgen and cvc_rv on PATH, unless LATCHWORKS_CF_PRECHECK_REQUIRED=1.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { generateLayoutFromCell } from "../core/layout.ts";
import { placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { buildTapeoutBundle } from "../core/tapeout.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { cfPrecheckMissing, runCfPrecheck, type CfPrecheckResult } from "../tools/cf-precheck.ts";

const required = process.env.LATCHWORKS_CF_PRECHECK_REQUIRED === "1";
const missing = cfPrecheckMissing("sky130");
if (missing.length && required) throw new Error(`LATCHWORKS_CF_PRECHECK_REQUIRED=1 but ChipFoundry's precheck is not ready: ${missing.join("; ")}. Run node tools/cf-precheck.ts setup and put magic, klayout, netgen and cvc_rv on PATH.`);
const skip = missing.length ? `ChipFoundry's precheck is not installed (${missing.join("; ")})` : false;
const HARNESS = "caravel-analog";

/** The inverter's Caravel analog project, written into a folder that `edit` may change, then prechecked. */
function precheck(pdk: Pdk, edit?: (dir: string) => void): CfPrecheckResult {
  const p: Project = { format: "latchworks.project/0", name: "inv", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [inverterCell(pdk)] };
  const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
  const core = generateLayoutFromCell(circuit, { pdk });
  const layout = placeInHarness(core, pdk, { harness: HARNESS, ...suggestHarnessConnections(core, pdk, HARNESS) }).layout;
  const bundle = buildTapeoutBundle({ layout, pdk, shuttle: "caravel", circuit, project: "Inverter" });
  const dir = mkdtempSync(join(tmpdir(), "latchworks-cfpre-sub-"));
  try {
    for (const [f, c] of Object.entries(bundle.files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), c);
    }
    edit?.(dir);
    return runCfPrecheck(dir, "sky130", { timeoutMs: 1_200_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${dir}-precheck`, { recursive: true, force: true });
  }
}

const failed = (r: CfPrecheckResult) => r.items.filter((i) => i.status === "fail").map((i) => i.id);
const show = (r: CfPrecheckResult) => r.items.map((i) => `${i.status} ${i.id}${i.message ? `: ${i.message}` : ""}`).join("\n") + (r.note ? `\n${r.note}` : "");
const rewrite = (file: string, change: (s: string) => string) => {
  const before = readFileSync(file, "utf8");
  const after = change(before);
  assert.notEqual(after, before, `${file} changed`);
  writeFileSync(file, after);
};

test("sky130: the inverter in Caravel's analog area passes ChipFoundry's precheck, and wrong projects fail it", { skip, timeout: 3_600_000 }, () => {
  const pdk = loadPdk("sky130");
  const ok = precheck(pdk);
  assert.equal(ok.status, "ran");
  assert.ok(ok.pass, show(ok));
  for (const id of ["topcell_check", "gpio_defines", "xor", "klayout_feol", "klayout_beol", "lvs", "oeb"]) assert.equal(ok.items.find((i) => i.id === id)?.status, "pass", `${id}\n${show(ok)}`);

  // The frame as the template DEF draws it, without the empty layout's pin metal: the XOR finds the difference.
  const bare = structuredClone(pdk);
  delete bare.layout!.harnesses![HARNESS].emptyLayout;
  const noReach = precheck(bare);
  assert.deepEqual(failed(noReach), ["xor"], show(noReach));

  // The schematic with the inverter's input and output swapped: LVS fails.
  const swapped = precheck(pdk, (dir) =>
    rewrite(join(dir, "xschem", "user_analog_project_wrapper.spice"), (s) => s.replace(/^(X\S+) gpio_analog\[1\] gpio_analog\[0\]/gm, "$1 gpio_analog[0] gpio_analog[1]")),
  );
  assert.ok(failed(swapped).includes("lvs"), show(swapped));

  // A wired pad left in the invalid mode: the GPIO defines check refuses it (and the OEB check, which reads the modes too).
  const invalid = precheck(pdk, (dir) => rewrite(join(dir, "verilog", "rtl", "user_defines.v"), (s) => s.replace(/(USER_CONFIG_GPIO_7_INIT\s+)`GPIO_MODE_MGMT_STD_ANALOG/, "$1`GPIO_MODE_INVALID")));
  assert.ok(failed(invalid).includes("gpio_defines") && !failed(invalid).includes("lvs"), show(invalid));
  // A failed run names its logs where they were kept, not in the folder the run worked in.
  for (const i of invalid.items) assert.doesNotMatch(i.message, /lw-cfpre-/, i.message);
  assert.ok(invalid.reports?.endsWith("-precheck"), invalid.reports);
});
