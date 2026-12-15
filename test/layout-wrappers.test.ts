// A layout that wraps a core (a pad ring, a shuttle's harness, an RF probe frame) is the same kind of
// thing to every consumer: what is checked, simulated after layout, placed as a block or wrapped
// again is its core. `coreForWrapper` holds the one rule for wrapping again (core/layout-core.ts),
// and the CLI, the MCP tools and the app's chip actions all go through it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateLayoutFromCell, type LayoutCell } from "../core/layout.ts";
import { coreForWrapper, layoutCore, wrapperName, wrapsCore } from "../core/layout-core.ts";
import { generatePadRing, generateRfProbeFrame } from "../core/pad-ring.ts";
import { harnessesOf, placeInHarness } from "../core/harness.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { postLayout, readProjectDir, runCli, writeProjectDir } from "../tools/cli.ts";

const pdk = loadPdk("sky130");
function inverterProject(): Project {
  const p: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [inverterCell(pdk)] };
  const circuit = toCircuit(p.cells[0], { pdk, project: p }).circuit;
  p.cells[0].layout = generateLayoutFromCell(circuit, { pdk }, { name: "inv", route: true, portsOnTop: true });
  return p;
}
/** `core` placed in a wrapper of `kind`, as the generators leave it: the core a placement of the top cell. */
function wrapped(core: LayoutCell, kind: "chip" | "harness" | "rfProbe"): LayoutCell {
  return { ...core, name: "top", shapes: [], devices: [], pins: [], refs: [{ id: "CORE", cell: core.name, x: 0, y: 0, rot: 0 } as never], library: { [core.name]: core }, [kind]: { core: "CORE" } as never };
}

test("each wrapper gives its core, and wrapping again keeps to one rule", () => {
  const core = inverterProject().cells[0].layout!;
  assert.equal(wrapsCore(core), false);
  assert.equal(wrapperName(core), "");
  assert.equal(layoutCore(core), core);
  const names = { chip: "pad ring", harness: "harness", rfProbe: "RF probe frame" } as const;
  for (const kind of ["chip", "harness", "rfProbe"] as const) {
    const w = wrapped(core, kind);
    assert.equal(wrapsCore(w), true, kind);
    assert.equal(wrapperName(w), names[kind]);
    assert.equal(layoutCore(w), core, `${kind}: its core`);
    assert.throws(() => layoutCore({ ...w, refs: [] }), /lost its core placement.*Generate/, `${kind}: a lost core says what to do`);
  }
  // Wrapping again: a plain layout is the core; the same wrapper is made again around its core; an RF
  // probe frame (a test frame) is replaced by anything; a pad ring and a harness exclude each other,
  // and neither is put in a probe frame (the ring or the frame has to come off first).
  const expect: Record<string, Record<string, boolean>> = {
    chip: { "pad ring": true, harness: false, "RF probe frame": false },
    harness: { "pad ring": false, harness: true, "RF probe frame": false },
    rfProbe: { "pad ring": true, harness: true, "RF probe frame": true },
  };
  for (const next of ["pad ring", "harness", "RF probe frame"] as const) {
    assert.equal(coreForWrapper(core, next), core, `plain into ${next}`);
    for (const kind of ["chip", "harness", "rfProbe"] as const) {
      const got = coreForWrapper(wrapped(core, kind), next);
      assert.equal(got === core, expect[kind][next], `${names[kind]} into ${next}`);
      if (!expect[kind][next]) assert.equal(got, null, `${names[kind]} into ${next}: refused`);
    }
  }
});

test("each generator refuses a layout already in another wrapper, saying what to remove", () => {
  const core = inverterProject().cells[0].layout!;
  const harness = harnessesOf(pdk)[0].id;
  assert.throws(() => generatePadRing(wrapped(core, "rfProbe"), pdk, { pads: [] }), /RF probe frame\. Remove it first/);
  assert.throws(() => placeInHarness(wrapped(core, "rfProbe"), pdk, { harness, connections: {} }), /RF probe frame\. Remove it first/);
  assert.throws(() => generateRfProbeFrame(wrapped(core, "chip"), pdk), /I\/O pad ring\. Remove it first/);
  assert.throws(() => generateRfProbeFrame({ ...wrapped(core, "harness"), harness: { core: "CORE", label: "tile" } as never }, pdk), /placed in the tile\. Take the core out first/);
});

test("cli: a probe-framed layout is harnessed by its core; a harnessed one refuses a pad ring, a probe frame and routing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lw-wrappers-"));
  try {
    const p = inverterProject();
    writeProjectDir(dir, p);
    const run = async (args: string[]) => { const r = await runCli(args); return { code: r.code, text: r.stdout + r.stderr }; };

    // Exit 1: a signal pad on the inverter's gate-only input is a real process antenna (rf-phase3.test.ts).
    const framed = await run(["rf", dir, "--probe-frame", "--save"]);
    assert.ok(framed.code < 2 && /saved as the cell's layout/.test(framed.text), framed.text);
    const withFrame = readProjectDir(dir).cells[0].layout!;
    assert.ok(withFrame.rfProbe, "saved in its probe frame");
    // Again: the frame is made again around the core, not around the old frame.
    const again = await run(["rf", dir, "--probe-frame", "--save"]);
    assert.ok(again.code < 2, again.text);
    const twice = readProjectDir(dir).cells[0].layout!;
    assert.ok(!layoutCore(twice).rfProbe, "one frame, not a frame in a frame");

    // After layout, the core is simulated, not the probe pads.
    const env = { pdk, project: readProjectDir(dir) };
    const post = postLayout(env.project.cells[0], env);
    assert.equal(post.summary.layout, "probe frame core");
    assert.match(post.summary.text, /inside its RF probe frame/);
    assert.deepEqual(post.layout, layoutCore(twice));

    // A harness replaces the probe frame: the core goes into the tile alone.
    const tile = await run(["harness", dir, "--save"]);
    assert.equal(tile.code, 0, tile.text);
    const inTile = readProjectDir(dir).cells[0].layout!;
    assert.ok(inTile.harness && !inTile.rfProbe, "in the harness, out of the frame");
    assert.ok(!layoutCore(inTile).rfProbe && !layoutCore(inTile).refs?.length, "the core inside is the inverter, with no probe frame inside");

    for (const [args, why] of [
      [["padring", dir], /placed in a harness.*harness --remove/],
      [["rf", dir, "--probe-frame"], /placed in a harness.*harness --remove/],
      [["route", dir], /placed in a harness; route its core/],
    ] as const) {
      const r = await run([...args]);
      assert.equal(r.code, 2, `${args[0]}: ${r.text}`);
      assert.match(r.text, why, args[0]);
    }
    assert.ok(readProjectDir(dir).cells[0].layout!.harness, "nothing refused changed the saved layout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
