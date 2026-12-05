// cli sim --post-layout through ngspice on every PDK: the Miller op-amp's loop-gain analysis runs
// on its laid-out circuit (the extraction keeps the schematic's loop probe as the break), a saved
// layout is the one simulated, and on a package with a Magic deck --pex magic simulates Magic's
// extraction (skipped without Magic unless LATCHWORKS_SIGNOFF_REQUIRED=1).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateLayoutFromCell } from "../core/layout.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { detectTool } from "../core/physical-tools.ts";
import { magicPexAvailable } from "../core/signoff.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { templateProject } from "../core/model/templates.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();

type Sim = { ok: boolean; message?: string; postLayout?: { layout: string; extraction: string; loopBreaks: string[]; text: string }; measurements?: Record<string, { value: number | null }> };
async function sim(dir: string, extra: string[] = []): Promise<Sim> {
  const r = await runCli(["sim", dir, "--json", ...extra]);
  const cell = JSON.parse(r.stdout).cells[0] as Sim;
  assert.equal(r.code, 0, cell.message ?? r.stderr);
  return cell;
}

for (const id of ids) {
  test(`[${id}] the Miller op-amp's loop gain, unity-gain frequency and phase margin after layout, broken at the schematic's probe`, { timeout: 600_000 }, async () => {
    const pdk = loadPdk(id);
    const project = templateProject("miller_opamp", pdk);
    const dir = mkdtempSync(join(tmpdir(), "lw-postloop-"));
    try {
      writeProjectDir(dir, project);
      const pre = await sim(dir);
      const post = await sim(dir, ["--post-layout"]);
      assert.equal(post.postLayout?.layout, "generated");
      assert.deepEqual(post.postLayout?.loopBreaks, ["IP1"]);
      const v = (s: Sim, k: string) => s.measurements?.[k]?.value ?? NaN;
      // m1 loop gain (dB), m2 unity-gain frequency, m3 phase margin.
      assert.ok(Math.abs(v(post, "m1") - v(pre, "m1")) < 3, `loop gain ${v(pre, "m1")} → ${v(post, "m1")} dB`);
      assert.ok(v(post, "m2") < v(pre, "m2") * 1.02 && v(post, "m2") > v(pre, "m2") * 0.6, `UGF ${v(pre, "m2")} → ${v(post, "m2")} Hz: the wiring slows it a little`);
      assert.ok(v(post, "m3") > 30 && v(post, "m3") < v(pre, "m3") + 1, `phase margin ${v(pre, "m3")} → ${v(post, "m3")}°`);

      // A saved layout is the one simulated.
      const cell = project.cells[0];
      const layout = generateLayoutFromCell(toCircuit(cell, { pdk, project }).circuit, { pdk });
      writeProjectDir(dir, { ...project, cells: [{ ...cell, layout }] });
      const saved = await sim(dir, ["--post-layout"]);
      assert.equal(saved.postLayout?.layout, "saved");
      assert.ok(Math.abs(v(saved, "m2") - v(post, "m2")) < 1e-3 * v(post, "m2"), "the same layout gives the same result");

      if (!magicPexAvailable(pdk)) return;
      if (!detectTool("magic").available && process.env.LATCHWORKS_SIGNOFF_REQUIRED !== "1") return;
      const magic = await sim(dir, ["--post-layout", "--pex", "magic"]);
      assert.equal(magic.postLayout?.extraction, "magic");
      assert.match(magic.postLayout!.text, /Magic's extraction of the saved layout .*loop-gain analysis is left out/);
      assert.ok(Math.abs(v(magic, "m4") - v(pre, "m4")) < 0.2 * v(pre, "m4"), `supply current ${v(pre, "m4")} → ${v(magic, "m4")} A`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("--pex needs --post-layout and names an extraction the command knows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lw-postloop-"));
  try {
    writeProjectDir(dir, templateProject("miller_opamp", loadPdk(ids[0])));
    const a = await runCli(["sim", dir, "--pex", "magic"]);
    assert.equal(a.code, 2);
    assert.match(a.stderr + a.stdout, /add --post-layout/);
    const b = await runCli(["sim", dir, "--post-layout", "--pex", "calibre"]);
    assert.equal(b.code, 2);
    assert.match(b.stderr + b.stdout, /Choose builtin or magic/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
