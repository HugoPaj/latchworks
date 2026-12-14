// cli sim --post-layout through ngspice on every PDK: the Miller op-amp's loop-gain analysis runs
// on its laid-out circuit (the extraction keeps the schematic's loop probe as the break), with
// --pex lumped and distributed (the default), the LDO's many-fingered pass device in both modes, a
// saved layout is the one simulated (--pex builtin is lumped's older name), and on a package with
// a Magic deck --pex magic simulates Magic's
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
      const post = await sim(dir, ["--post-layout", "--pex", "lumped"]);
      assert.equal(post.postLayout?.layout, "generated");
      assert.equal(post.postLayout?.extraction, "lumped");
      assert.deepEqual(post.postLayout?.loopBreaks, ["IP1"]);
      const v = (s: Sim, k: string) => s.measurements?.[k]?.value ?? NaN;
      // m1 loop gain (dB), m2 unity-gain frequency, m3 phase margin.
      assert.ok(Math.abs(v(post, "m1") - v(pre, "m1")) < 3, `loop gain ${v(pre, "m1")} → ${v(post, "m1")} dB`);
      assert.ok(v(post, "m2") < v(pre, "m2") * 1.02 && v(post, "m2") > v(pre, "m2") * 0.6, `UGF ${v(pre, "m2")} → ${v(post, "m2")} Hz: the wiring slows it a little`);
      assert.ok(v(post, "m3") > 30 && v(post, "m3") < v(pre, "m3") + 1, `phase margin ${v(pre, "m3")} → ${v(post, "m3")}°`);

      // Each net as an RC network, by default: the same probe kept as the break, the same figures
      // within the wiring's spread, and the supply current through every finger of the mirrors.
      const dist = await sim(dir, ["--post-layout"]);
      assert.equal(dist.postLayout?.extraction, "distributed");
      assert.deepEqual(dist.postLayout?.loopBreaks, ["IP1"]);
      assert.match(dist.postLayout!.text, /^the built-in distributed extraction of a generated layout/);
      assert.ok(Math.abs(v(dist, "m1") - v(pre, "m1")) < 3, `loop gain ${v(pre, "m1")} → ${v(dist, "m1")} dB`);
      assert.ok(v(dist, "m2") < v(pre, "m2") * 1.02 && v(dist, "m2") > v(pre, "m2") * 0.6, `UGF ${v(pre, "m2")} → ${v(dist, "m2")} Hz`);
      assert.ok(v(dist, "m3") > v(pre, "m3") - 8 && v(dist, "m3") < v(pre, "m3") + 1, `phase margin ${v(pre, "m3")} → ${v(dist, "m3")}°`);
      assert.ok(Math.abs(v(dist, "m4") - v(pre, "m4")) < 0.12 * v(pre, "m4"), `supply current ${v(pre, "m4")} → ${v(dist, "m4")} A`);
      // The mirrors' sources are strapped on metal 2 at every finger, so their far fingers sit as
      // close to the supply as the near ones: the network draws what the lumped nets do.
      assert.ok(Math.abs(v(dist, "m4") - v(post, "m4")) < 0.03 * v(post, "m4"), `supply current ${v(post, "m4")} A lumped, ${v(dist, "m4")} A distributed`);

      // A saved layout is the one simulated.
      const cell = project.cells[0];
      const layout = generateLayoutFromCell(toCircuit(cell, { pdk, project }).circuit, { pdk });
      writeProjectDir(dir, { ...project, cells: [{ ...cell, layout }] });
      const saved = await sim(dir, ["--post-layout", "--pex", "builtin"]);
      assert.equal(saved.postLayout?.layout, "saved");
      assert.equal(saved.postLayout?.extraction, "lumped");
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

for (const id of ids) {
  test(`[${id}] the LDO's output after layout, its many-fingered pass device in parallel in the distributed extraction`, { timeout: 600_000 }, async () => {
    const pdk = loadPdk(id);
    const dir = mkdtempSync(join(tmpdir(), "lw-postldo-"));
    try {
      writeProjectDir(dir, templateProject("ldo", pdk));
      const v = (s: Sim) => s.measurements?.m1?.value ?? NaN;
      const pre = await sim(dir);
      const lumped = await sim(dir, ["--post-layout", "--pex", "lumped"]);
      const dist = await sim(dir, ["--post-layout", "--pex", "distributed"]);
      assert.equal(dist.postLayout?.extraction, "distributed");
      // The pass device carries the load: through one finger's contacts it would drop 0.17 V.
      assert.ok(Math.abs(v(lumped) - v(pre)) < 0.01, `output ${v(pre)} → ${v(lumped)} V (lumped)`);
      assert.ok(Math.abs(v(dist) - v(pre)) < 0.01, `output ${v(pre)} → ${v(dist)} V (distributed)`);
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
    assert.match(b.stderr + b.stdout, /Choose distributed, lumped or magic/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
