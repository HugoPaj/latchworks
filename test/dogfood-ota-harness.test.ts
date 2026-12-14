// Fixes from taking a GF180MCU five-transistor OTA (matched pairs, a vertical symmetry, a diff-pair
// net rule) through MCP, the PVT matrix, layout, Tiny Tapeout's analog tile, the KLayout decks, the
// tapeout bundle with Tiny Tapeout's own precheck, and a post-layout run:
// - its pins in the symmetric floorplan are reached from the core's north side only, and every
//   analog pin of the tile is on the south edge: the core is placed flipped top to bottom;
// - a source given a DC level beside a pulse kept the pulse and dropped the level silently;
// - `{"add": ...}` for `{"action": "add"}` was an unknown key with no hint of the right form;
// - `cli sim --pex magic` on a package without Magic named the app's buttons as the fix.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { checkHarnessWiring } from "../core/chip-ring.ts";
import { harnessesOf, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import type { LayoutConstraint } from "../core/layout-constraints.ts";
import type { Project } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import { pinApproaches } from "../core/pad-ring-route.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { magicPexUnavailableReason } from "../core/signoff.ts";
import { TOOL_SCHEMAS, unknownArgKeys } from "../tools/mcp-schemas.ts";

const gf = loadPdk("gf180mcu");

const ota: Circuit = {
  format: "latchworks.circuit/0",
  name: "ota",
  ground: "0",
  globals: ["vdd"],
  ports: ["inp", "inn", "ibias", "out"],
  instances: [
    { id: "M1", device: "nfet_03v3", conn: { d: "x", g: "inp", s: "tail", b: "0" }, params: { w: 10, l: 1, nf: 1, m: 1 } },
    { id: "M2", device: "nfet_03v3", conn: { d: "out", g: "inn", s: "tail", b: "0" }, params: { w: 10, l: 1, nf: 1, m: 1 } },
    { id: "M3", device: "pfet_03v3", conn: { d: "x", g: "x", s: "vdd", b: "vdd" }, params: { w: 10, l: 1, nf: 1, m: 1 } },
    { id: "M4", device: "pfet_03v3", conn: { d: "out", g: "x", s: "vdd", b: "vdd" }, params: { w: 10, l: 1, nf: 1, m: 1 } },
    { id: "M5", device: "nfet_03v3", conn: { d: "tail", g: "ibias", s: "0", b: "0" }, params: { w: 10, l: 2, nf: 1, m: 1 } },
    { id: "M6", device: "nfet_03v3", conn: { d: "ibias", g: "ibias", s: "0", b: "0" }, params: { w: 5, l: 2, nf: 1, m: 1 } },
  ],
  analyses: [],
};
const constraints: LayoutConstraint[] = [
  { id: "MG1", kind: "matched-group", devices: ["M1", "M2"], pattern: "common-centroid-1d", dummies: true },
  { id: "MG2", kind: "matched-group", devices: ["M3", "M4"], pattern: "interdigitated", dummies: true },
  { id: "SYM1", kind: "symmetry", axis: "vertical", pairs: [["M1", "M2"], ["M3", "M4"]], selfSymmetric: ["M5"] },
];

test("gf180mcu: a core whose output is reached from its north side only is placed flipped to reach the tile's south pins, clean", () => {
  const core = generateLayoutFromCell(ota, { pdk: gf }, { ports: ota.ports, layoutConstraints: constraints, floorplan: "symmetric", pinEdges: { inp: "W", inn: "E" } });
  assert.deepEqual(pinApproaches(core, 500).get("out"), ["N"], "the case this covers: out leaves the core northward only");
  const [info] = harnessesOf(gf);
  const s = suggestHarnessConnections(core, gf, info.id);
  assert.equal(s.connections["ua[3]"], "out");
  const placed = placeInHarness(core, gf, { harness: info.id, ...s });
  const L = placed.layout;
  const ref = L.refs!.find((r) => r.id === L.harness!.core)!;
  assert.equal(ref.mirror, true, "the core is flipped top to bottom");
  assert.equal(ref.rot, 0);
  assert.ok(placed.notes.some((n) => n.includes("flipped top to bottom")), placed.notes.join("\n"));
  // Flipped, the core still sits inside the area's routing margin.
  const ys = [ref.y - core.bbox.y2, ref.y - core.bbox.y1];
  assert.ok(ys[0] > info.die.y1 && ys[1] < info.die.y2, JSON.stringify(ys));
  assert.deepEqual(runDrc(L).map((v) => `${v.rule}: ${v.message}`), []);
  const lvs = runLvs(ota, L, { pdk: gf });
  assert.ok(lvs.clean, lvs.summary);
  assert.deepEqual(checkHarnessWiring(L), []);
  // Flipped placement with a given corner: the core's lower left corner lands there all the same.
  const at = placeInHarness(core, gf, { harness: info.id, ...s, at: { x: 100_000, y: 60_000 } }).layout;
  const r2 = at.refs![0];
  assert.deepEqual([r2.mirror, r2.x + core.bbox.x1, r2.y - core.bbox.y2], [true, 100_000, 60_000]);
  // When flipping fixes some pins but not all, the core stays as drawn and the refusal names its own sides.
  const both = generateLayoutFromCell(ota, { pdk: gf }, { ports: ota.ports, layoutConstraints: constraints, floorplan: "symmetric" });
  const sides = pinApproaches(both, 500);
  assert.deepEqual([sides.get("inp"), sides.get("inn")], [["N"], ["S"]], "the case this covers: one input leaves north only, the other south only");
  assert.throws(
    () => placeInHarness(both, gf, { harness: info.id, ...suggestHarnessConnections(both, gf, info.id) }),
    /core's inp pin can only be reached from the north \(top\) side/,
  );
  // A core every wired pin reaches as drawn is not flipped.
  const plain = generateLayoutFromCell(ota, { pdk: gf }, { ports: ota.ports });
  const unflipped = placeInHarness(plain, gf, { harness: info.id, ...suggestHarnessConnections(plain, gf, info.id) }).layout;
  assert.equal(unflipped.refs![0].mirror, undefined);
});

test("a source given a DC level beside a pulse, sine or PWL is refused with where the level goes", () => {
  const empty: Project = { format: "latchworks.project/0", name: "s", pdk: { id: gf.id, version: gf.version }, corner: gf.simulator.ngspice.defaultCorner, cells: [] };
  const base = patchProject(empty, "top", [{ op: "add_part", kind: "vsource", name: "VIN", props: { dc: 1.65 } }], gf, { allowErrors: true }).project;
  const pulse = { v1: 1.6, v2: 1.7, delay: 1e-8, rise: 1e-10, fall: 1e-10, width: 5e-8, period: 1e-7 };
  const both = patchProject(base, "top", [{ op: "set_params", name: "VIN", params: { dc: 1.65, pulse } }], gf);
  assert.equal(both.ok, false);
  assert.match(both.errors.join("\n"), /one waveform, and this gives dc and pulse\..*a pulse at its v1.*leave out dc/);
  // Either alone is taken.
  const p = patchProject(base, "top", [{ op: "set_params", name: "VIN", params: { pulse } }], gf, { allowErrors: true });
  assert.equal(p.cell.parts.find((x) => x.name === "VIN")?.wave?.type, "pulse");
  const d = patchProject(p.project, "top", [{ op: "set_params", name: "VIN", params: { dc: 1.2 } }], gf, { allowErrors: true });
  assert.deepEqual(d.cell.parts.find((x) => x.name === "VIN")?.wave, { type: "dc", v: 1.2 });
});

test("an argument named as one of a key's values says which key takes it", () => {
  const schema = TOOL_SCHEMAS.set_layout_constraints.inputSchema;
  const [msg] = unknownArgKeys(schema, { cell: "ota", add: [{ kind: "symmetry" }] });
  assert.match(msg, /^add \(a value of action: give action: "add"; known: action, /);
  // A key with a near match keeps its spelling hint.
  assert.ok(unknownArgKeys(schema, { cel: "ota", action: "add" }).some((m) => m.includes("cell")));
  // The value as the schema spells it, not as the caller did.
  assert.match(unknownArgKeys(schema, { cell: "ota", ADD: [] })[0], /give action: "add"/);
  // Not when the key it is a value of is given too.
  assert.doesNotMatch(unknownArgKeys(schema, { cell: "ota", action: "remove", add: [] }).join("\n"), /a value of/);
  // x and y beside a move are dx and dy, not the values of an axis.
  const edit = TOOL_SCHEMAS.edit_layout.inputSchema;
  const move = unknownArgKeys(edit, { cell: "ota", op: "move", device: "M1", x: 5, y: 10 }).join("\n");
  assert.doesNotMatch(move, /a value of/, move);
  assert.match(move, /dx/, move);
});

test("cli: --pex magic on a package without Magic says to leave the flag out; the app keeps its commands", () => {
  assert.match(magicPexUnavailableReason(gf)!, /Import PEX SPICE/);
  const cli = magicPexUnavailableReason(gf, "Leave out --pex magic to simulate the built-in distributed extraction.")!;
  assert.match(cli, /no Magic start-up file.*Leave out --pex magic/);
  assert.doesNotMatch(cli, /Import PEX/);
});
