// What the Chip finishing dialog shows (src/ui/pad-ring-view.ts): the form it opens on, the pad
// plan's problems before Generate (held to what the generator itself refuses), the ring preview's
// geometry (held to the generated chip), and a harness's pin list.
// Run with `node --test test/pad-ring-view.test.ts` in app/.

import assert from "node:assert/strict";
import { test } from "node:test";
import { inverterCell } from "../src/model/examples.ts";
import { harnessesOf } from "../../core/harness.ts";
import { generateLayoutFromCell, type LayoutCell } from "../../core/layout.ts";
import { refBoxOf } from "../../core/layout-spatial.ts";
import { toCircuit } from "../../core/model/circuit.ts";
import type { Project } from "../../core/model/types.ts";
import { PAD_SIDES, chipFinishing, coreSupplies, generatePadRing, padRingSizing, pinApproaches, suggestPads, type PadRequest, type PadSide } from "../../core/pad-ring.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import type { Pdk } from "../../core/pdk.ts";
import { defaultChipMode, defaultHarnessPinView, dieText, harnessPinList, issueCounts, movePadOnSide, padLevels, padPlan, parseDie, roleLegend, shownChipMode, sideNeighbour } from "../src/ui/pad-ring-view.ts";

const pdks = ["sky130", "gf180mcu", "ihp-sg13g2"].map((id) => loadPdk(id));
const withRing = pdks.filter((p) => chipFinishing(p).padRing);
const withHarness = pdks.filter((p) => harnessesOf(p).length > 0);
const harnessOnly = withHarness.filter((p) => !chipFinishing(p).padRing);

const cores = new Map<string, LayoutCell>();
function coreOf(pdk: Pdk): LayoutCell {
  if (!cores.has(pdk.id)) {
    const cell = inverterCell(pdk);
    const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
    cores.set(pdk.id, generateLayoutFromCell(toCircuit(cell, { pdk, project }).circuit, { pdk }, { name: cell.name }));
  }
  return cores.get(pdk.id)!;
}
function setup(pdk: Pdk) {
  const core = coreOf(pdk);
  const { supply, ground } = coreSupplies(core);
  const pads = suggestPads(core, pdk, { supply, ground });
  const approaches = pinApproaches(core, padRingSizing(core, pdk, []).trackW);
  return { core, pdk, pads, supply, ground, approaches };
}
const refuses = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};

test("the dialog opens on the form the layout already is, else on what the package offers", () => {
  assert.ok(withRing.length >= 2 && harnessOnly.length >= 1, "packages with a pad library, and one with harnesses alone");
  for (const pdk of withRing) {
    assert.equal(defaultChipMode(coreOf(pdk), pdk), "io", `${pdk.id}: a pad library opens the pad ring`);
    assert.equal(defaultChipMode({ chip: {} as never }, pdk), "io");
    assert.equal(defaultChipMode({ rfProbe: {} as never }, pdk), "rf");
  }
  for (const pdk of harnessOnly) {
    assert.equal(defaultChipMode({}, pdk), "harness", `${pdk.id}: no pad library but a harness: straight to the harness, not the refusal`);
    assert.equal(defaultChipMode({ rfProbe: {} as never }, pdk), "rf", "a probe frame still opens its own form");
    assert.equal(shownChipMode("harness", pdk), "harness");
  }
  for (const pdk of withHarness) assert.equal(defaultChipMode({ harness: {} as never, rfProbe: undefined }, pdk), "harness");
  for (const pdk of pdks.filter((p) => !harnessesOf(p).length)) {
    assert.equal(defaultChipMode({ harness: {} as never }, pdk), "io", "no harness form without a declared harness");
    assert.equal(shownChipMode("harness", pdk), "io");
    assert.equal(shownChipMode("rf", pdk), "rf");
  }
  assert.equal(defaultChipMode(null, null), "io");
});

test("the die typed in µm: a width alone is a square, nothing is the smallest", () => {
  assert.equal(parseDie("", ""), undefined);
  assert.equal(parseDie("0", "900"), undefined);
  assert.equal(parseDie(" ", "900"), undefined);
  assert.deepEqual(parseDie("1000", "900"), { width: 1_000_000, height: 900_000 });
  assert.deepEqual(parseDie("1000", ""), { width: 1_000_000, height: 1_000_000 });
  assert.deepEqual(parseDie("650.5", "-3"), { width: 650_500, height: 650_500 });
  assert.equal(dieText({ width: 1_000_000, height: 900_500 }), "1000 × 900.5 µm");
});

for (const pdk of withRing) {
  test(`[${pdk.id}] the suggested plan has nothing to fix, and its preview is the chip the generator draws`, () => {
    const s = setup(pdk);
    const plan = padPlan(s);
    assert.deepEqual(plan.issues, [], "no problems on the suggested plan");
    const pv = plan.preview!;
    const chip = generatePadRing(s.core, pdk, { pads: s.pads, supply: s.supply, ground: s.ground, sealRing: false });
    assert.deepEqual(pv.die, { width: chip.die.x2 - chip.die.x1, height: chip.die.y2 - chip.die.y1 }, "the smallest die, as generated");
    assert.ok(pv.smallest);
    assert.deepEqual(pv.minDie, pv.die);
    const own = pv.pads.filter((p) => p.index >= 0);
    assert.equal(own.length, s.pads.length, "every pad drawn");
    assert.deepEqual(own.map((p) => p.index).sort((a, b) => a - b), s.pads.map((_, i) => i));
    for (const p of own) {
      assert.equal(p.side, s.pads[p.index].side);
      assert.equal(p.role, pdk.layout!.padRing!.kinds[s.pads[p.index].kind].role);
      assert.match(p.title, new RegExp(`^Pad ${p.index + 1} · `));
    }
    // Each pad where the generator places it: the chip's pads are named PAD_<side><n> in order along the side.
    for (const side of PAD_SIDES) {
      const mine = own.filter((p) => p.side === side);
      assert.equal(pv.sides[side].count, mine.length);
      assert.ok(!pv.sides[side].over && pv.sides[side].need <= pv.sides[side].room);
      mine.forEach((p, j) => {
        const ref = chip.layout.refs.find((r) => r.id === `PAD_${side}${j + 1}`)!;
        assert.deepEqual(p.box, refBoxOf(ref, chip.layout.library![ref.cell].bbox), `PAD_${side}${j + 1} at the generated place`);
      });
    }
    // The core in the middle, the corners in the die's corners, a way from each signal pad to its core pin.
    const coreRef = chip.layout.refs.find((r) => r.id === "CORE")!;
    const coreBox = refBoxOf(coreRef, s.core.bbox);
    for (const k of ["x1", "y1", "x2", "y2"] as const) assert.ok(Math.abs(pv.core[k] - coreBox[k]) <= (pdk.layout!.grid ?? 5), `core ${k}`);
    assert.equal(pv.corners.length, 4);
    for (const side of PAD_SIDES) {
      const corner = chip.layout.refs.find((r) => r.id === `CORNER_${side}`)!;
      const box = refBoxOf(corner, chip.layout.library![corner.cell].bbox);
      assert.ok(pv.corners.some((c) => c.x1 === box.x1 && c.y1 === box.y1 && c.x2 === box.x2 && c.y2 === box.y2), `corner at the start of ${side}`);
    }
    for (const p of own.filter((x) => x.role === "signal")) {
      assert.ok(p.net && p.wire, "a signal pad shows its net and its way to the core pin");
      assert.ok(p.wire!.x2 >= pv.core.x1 && p.wire!.x2 <= pv.core.x2 && p.wire!.y2 >= pv.core.y1 && p.wire!.y2 <= pv.core.y2, "ending on the core");
    }
    const links = pv.pads.filter((p) => p.index < 0);
    assert.equal(links.length, pdk.layout!.padRing!.links?.length ?? 0, "the ring's own link cells are drawn too");
    const legend = roleLegend(pv.pads);
    assert.equal(legend.reduce((a, r) => a + r.count, 0), s.pads.length);
    assert.ok(legend.some((r) => r.role === "signal") && legend.some((r) => r.role === "core-supply"));
  });

  test(`[${pdk.id}] the preview follows the plan: a pad moved to another side, reordered, added, removed`, () => {
    const s = setup(pdk);
    const signal = s.pads.findIndex((p) => pdk.layout!.padRing!.kinds[p.kind].role === "signal");
    const to: PadSide = s.pads[signal].side === "N" ? "E" : "N";
    const moved = s.pads.map((p, i) => (i === signal ? { ...p, side: to } : p));
    const pv = padPlan({ ...s, pads: moved, approaches: undefined }).preview!;
    const pad = pv.pads.find((p) => p.index === signal)!;
    assert.equal(pad.side, to);
    if (to === "N") assert.ok(pad.box.y2 > pv.die.height / 2 && pad.box.y1 > pv.core.y2, "on the top edge");
    else assert.ok(pad.box.x1 > pv.core.x2, "on the right edge");
    // Two pads on one side swap places along it.
    const two: PadRequest[] = [...s.pads, { ...s.pads[signal], side: s.pads[signal].side }];
    const last = two.length - 1;
    const before = padPlan({ ...s, pads: two }).preview!;
    const along = (pv2: typeof before, i: number) => { const b = pv2.pads.find((p) => p.index === i)!.box; return two[i].side === "S" || two[i].side === "N" ? b.x1 : b.y1; };
    const prev = sideNeighbour(two, last, -1);
    assert.ok(prev >= 0 && along(before, prev) < along(before, last), "plan order is the order along the side");
    const swapped = movePadOnSide(two, last, -1);
    const after = padPlan({ ...s, pads: swapped }).preview!;
    assert.equal(after.pads.filter((p) => p.index >= 0).length, two.length);
    assert.deepEqual(swapped[prev], two[last]);
    assert.equal(padPlan({ ...s, pads: s.pads.slice(1) }).preview!.pads.filter((p) => p.index >= 0).length, s.pads.length - 1);
  });

  test(`[${pdk.id}] what the generator would refuse is listed before Generate, with what to do`, () => {
    const s = setup(pdk);
    const info = chipFinishing(pdk);
    const kinds = pdk.layout!.padRing!.kinds;
    const gen = (pads: PadRequest[], extra: Record<string, unknown> = {}) => refuses(() => generatePadRing(s.core, pdk, { pads, supply: s.supply, ground: s.ground, sealRing: false, ...extra }));

    // A required pad kind taken out: named, with the kind to add.
    const req = info.required[0];
    const without = s.pads.filter((p) => p.kind !== req);
    const missing = padPlan({ ...s, pads: without }).issues.find((i) => i.id === `required:${req}`)!;
    assert.equal(missing.level, "error");
    assert.equal(missing.addKind, req);
    assert.equal(missing.text, `The ring needs at least one ${kinds[req].label} pad. Add one on any side.`);
    assert.match(gen(without)!, /needs at least one/);

    // A signal pad with no net, and one on a net the core has not.
    const signal = s.pads.findIndex((p) => kinds[p.kind].role === "signal");
    const noNet = s.pads.map((p, i) => (i === signal ? { kind: p.kind, side: p.side } : p));
    const a = padPlan({ ...s, pads: noNet });
    const net = a.issues.find((i) => i.pad === signal)!;
    assert.equal(net.level, "error");
    assert.match(net.text, new RegExp(`^Pad ${signal + 1} .*carries no core net\\. Pick its net`));
    assert.equal(padLevels(a.issues).get(signal)!.level, "error");
    assert.equal(a.preview!.pads.find((p) => p.index === signal)!.level, "error", "the pad is marked in the preview");
    assert.match(gen(noNet)!, /needs a core net/);
    const ghost = s.pads.map((p, i) => (i === signal ? { ...p, net: "nope" } : p));
    assert.match(padPlan({ ...s, pads: ghost }).issues.find((i) => i.pad === signal)!.text, /the core has no port nope\. Pick one of its ports/);
    assert.match(gen(ghost)!, /no port "nope"/);

    // No core supply or ground chosen while pads tie them.
    const none = padPlan({ ...s, supply: "", ground: "" }).issues.find((i) => i.id === "no-supply")!;
    assert.equal(none.level, "error");
    assert.match(none.text, /No core supply or ground is chosen\. Pick it under Core supply and Core ground/);
    assert.match(padPlan({ ...s, ground: "" }).issues.find((i) => i.id === "no-supply")!.text, /No core ground is chosen\. Pick it under Core ground/);

    // No pads at all.
    const empty = padPlan({ ...s, pads: [] });
    assert.ok(empty.issues.some((i) => i.id === "empty") && empty.preview, "an empty plan still shows the die and the core");
    assert.equal(empty.preview!.pads.filter((p) => p.index >= 0).length, 0);

    // A pad whose core pin cannot be reached from its side.
    const sigNet = s.pads[signal].net!;
    const opposite: Record<PadSide, PadSide> = { S: "N", N: "S", E: "W", W: "E" };
    const far = new Map(s.approaches).set(sigNet, [opposite[s.pads[signal].side]]);
    const reach = padPlan({ ...s, approaches: far }).issues.find((i) => i.id.startsWith("reach:"))!;
    assert.equal(reach.pad, signal);
    assert.match(reach.text, new RegExp(`the core's ${sigNet} pin can only be reached from the .* side\\. Put the pad on the`));
    assert.match(padPlan({ ...s, approaches: new Map(s.approaches).set(sigNet, []) }).issues.find((i) => i.pad === signal)!.text, /cannot be reached from outside the core\. Move the pin/);
    assert.deepEqual(padPlan({ ...s, approaches: undefined }).issues, [], "without the approaches the check is left to the generator");

    // A die too small, off the site grid, and a side too short for its pads.
    const min = padPlan(s).sizing!.minDie;
    const site = pdk.layout!.padRing!.site;
    const small = { width: min.width - site, height: min.height };
    const smallIssue = padPlan({ ...s, die: small }).issues;
    assert.ok(smallIssue.length === 1 || smallIssue.every((i) => i.id.startsWith("side:")), JSON.stringify(smallIssue));
    assert.match(smallIssue[0].text, /too small|has .* for pads/);
    assert.match(gen(s.pads, { die: small })!, /too small|side is/);
    const off = { width: min.width + site + 5, height: min.height };
    assert.match(padPlan({ ...s, die: off }).issues.find((i) => i.id === "die")!.text, /is built of .* sites: make the die width and height/);
    assert.match(gen(s.pads, { die: off })!, /is built of/);
    assert.deepEqual(padPlan({ ...s, die: { width: min.width + site, height: min.height + 2 * site } }).issues, [], "a larger die on the grid is fine");
    // A die past any reticle (a typed 1e300) is one issue, and the preview is drawn at the smallest die, never at that size.
    for (const huge of [{ width: 1e306, height: min.height }, { width: Number.POSITIVE_INFINITY, height: min.height }]) {
      const p = padPlan({ ...s, die: huge });
      assert.match(p.issues.find((i) => i.id === "die")!.text, /at most 30000 µm/, String(huge.width));
      assert.ok(Number.isFinite(p.preview!.die.width) && p.preview!.die.width < 1e8, "previewed at a die it can draw");
    }
    // Every pad on the south side of a die wide enough for the core but not for them.
    const crowd: PadRequest[] = Array.from({ length: 12 }, () => s.pads[signal]).concat(s.pads.filter((_, i) => i !== signal)).map((p) => ({ ...p, side: "S" as PadSide }));
    const tight = { width: min.width, height: min.height + 40 * site };
    const crowded = padPlan({ ...s, pads: crowd, die: tight });
    const side = crowded.issues.find((i) => i.id === "side:S")!;
    assert.equal(side.side, "S");
    assert.match(side.text, /^The south \(bottom\) side of a .* die has .* for pads, and its \d+ pads need .*\. Move pads to another side, or make the die width at least /);
    assert.ok(!crowded.issues.some((i) => i.id === "die"), "the side says it; no second message for the die");
    assert.ok(crowded.preview!.sides.S.over, "the side is marked in the preview");
    assert.equal(crowded.preview!.pads.filter((p) => p.side === "S" && p.index >= 0).length, crowd.length, "and its pads are still drawn");
    assert.match(gen(crowd, { die: tight })!, /too small|side is/);

    const c = issueCounts([...missing ? [missing] : [], { id: "w", level: "warn", text: "x" }]);
    assert.deepEqual(c, { errors: 1, warnings: 1 });
  });
}

test("a package without a pad library gives the reason and no preview", () => {
  for (const pdk of harnessOnly) {
    const plan = padPlan({ core: coreOf(pdk), pdk, pads: [] });
    assert.equal(plan.preview, null);
    assert.match(plan.issues[0].text, /declares no pad library/);
  }
});

test("moving a pad along its side swaps it with its neighbour on that side only", () => {
  const pads: PadRequest[] = [{ kind: "a", side: "S", net: "1" }, { kind: "a", side: "N", net: "2" }, { kind: "a", side: "S", net: "3" }, { kind: "a", side: "N", net: "4" }];
  assert.equal(sideNeighbour(pads, 0, -1), -1);
  assert.equal(sideNeighbour(pads, 0, 1), 2);
  assert.equal(sideNeighbour(pads, 3, -1), 1);
  assert.equal(sideNeighbour(pads, 3, 1), -1);
  assert.deepEqual(movePadOnSide(pads, 2, -1).map((p) => p.net), ["3", "2", "1", "4"]);
  assert.deepEqual(movePadOnSide(pads, 1, 1).map((p) => p.net), ["1", "4", "3", "2"]);
  assert.equal(movePadOnSide(pads, 0, -1), pads, "nothing to change at the side's end");
  assert.equal(movePadOnSide(pads, 9, 1), pads);
});

test("a harness's pin list: views with counts, and a search over pin names and wired nets", () => {
  const info = { analogPins: ["ua[0]", "ua[1]", "ua[2]"], otherPins: ["clk", "rst_n", "uo_out[0]", "uo_out[1]", "ui_in[0]"] };
  const wired = { "ua[0]": "out", "uo_out[1]": "Flag" };
  const all = harnessPinList(info, wired, "all");
  assert.deepEqual(all.counts, { analog: 3, connected: 2, all: 8 });
  assert.deepEqual(all.views, ["analog", "connected", "all"]);
  assert.deepEqual(all.rows, [...info.analogPins, ...info.otherPins], "the frame's order");
  assert.deepEqual(harnessPinList(info, wired, "analog").rows, info.analogPins);
  assert.deepEqual(harnessPinList(info, wired, "connected").rows, ["ua[0]", "uo_out[1]"]);
  assert.deepEqual(harnessPinList(info, wired, "all", "UO_").rows, ["uo_out[0]", "uo_out[1]"], "by pin name, any case");
  assert.deepEqual(harnessPinList(info, wired, "all", "flag").rows, ["uo_out[1]"], "by wired net");
  assert.deepEqual(harnessPinList(info, wired, "all", "out [1]").rows, ["uo_out[1]"], "every word");
  assert.deepEqual(harnessPinList(info, wired, "analog", "out").rows, ["ua[0]"], "inside the view");
  assert.deepEqual(harnessPinList(info, wired, "all", "zz").rows, []);
  assert.deepEqual(harnessPinList(info, wired, "all", "zz").counts, all.counts, "counts are the views', not the search's");
  assert.equal(defaultHarnessPinView(info, { "ua[0]": "out" }), "analog");
  assert.equal(defaultHarnessPinView(info, wired), "connected", "a wired digital pin is not hidden");
  // A frame with one kind of pin has no Analog view.
  const flat = { analogPins: [], otherPins: ["a", "b"] };
  assert.deepEqual(harnessPinList(flat, {}, "analog").views, ["connected", "all"]);
  assert.deepEqual(harnessPinList(flat, {}, "analog").rows, ["a", "b"]);
  assert.equal(defaultHarnessPinView(flat, {}), "all");
});

test("the largest declared harness stays navigable: hundreds of pins narrowed by view and search", () => {
  const big = withHarness.flatMap((p) => harnessesOf(p)).sort((a, b) => b.analogPins.length + b.otherPins.length - (a.analogPins.length + a.otherPins.length))[0];
  const total = big.analogPins.length + big.otherPins.length;
  assert.ok(total > 600, `${big.label} has ${total} pins`);
  const view = defaultHarnessPinView(big, {});
  const first = harnessPinList(big, {}, view);
  assert.equal(first.counts.all, total);
  if (big.analogPins.length) assert.ok(first.rows.length === big.analogPins.length && first.rows.length < total / 4, "opens on the analog pins");
  const pin = big.otherPins[Math.floor(big.otherPins.length / 2)];
  const found = harnessPinList(big, {}, "all", pin);
  assert.ok(found.rows.includes(pin) && found.rows.length < 20, `"${pin}" found among ${found.rows.length}`);
  assert.deepEqual(harnessPinList(big, { [pin]: "out" }, "connected").rows, [pin]);
  assert.deepEqual(harnessPinList(big, { [pin]: "sig_out" }, "all", "sig_").rows, [pin]);
});
