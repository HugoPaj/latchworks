// Unit tests for a pad ring whose library is drawn the other way round from IHP's: pad cells that
// carry their own bond pad (no drawn one), drawn core edge down, a corner that is not square, rails
// the pads do not all feed, a cell every ring gets one of (it joins rails inside itself), filler
// kept beside every pad, and no seal ring. The SKY130 package declares such a library; nothing in
// core names it. The foundry's GDS, netlists and LEF are replaced by stand-ins, so nothing here
// needs `npm run setup`; the real cells and decks run in test/signoff-engine.test.ts.

import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computeRatsnest, exportGds, generateLayoutFromCell, runDrc, runLvs, type Box, type LayoutCell, type LayoutRef } from "../core/layout.ts";
import { checkChipRing } from "../core/chip-ring.ts";
import { provideFoundryGds } from "../core/foundry-cells.ts";
import { gdsStructureTree, gdsSubset, readGds, writeGds, type GdsCell } from "../core/gds.ts";
import { chipCore, chipFinishing, chipPadRequests, generatePadRing, padRingCircuit, removePadRing, suggestPads, type PadRequest } from "../core/pad-ring.ts";
import { cellSize, drawnPlace } from "../core/pad-ring-package.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { buildSignoffJob, cellLocalBox, cellTopBox, lvsBlackBoxes, magicDrcAbstracts, parseKlayoutReport, readSignoffRun, signoffAbstractLef, type SignoffJob, type SignoffRun } from "../core/signoff.ts";
import { padRingChipSpice } from "../core/tapeout.ts";
import { readProjectDir, runCli, writeProjectDir } from "../tools/cli.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";

const sky = loadPdk("sky130");
const L = sky.layout!;
const pr = L.padRing!;
const structureOf = (id: string) => L.cells![id].structure;
/** The pads' netlists, in the order they are read. */
const netlistFiles = [pr.netlist!, ...(pr.netlists ?? [])];
const RAILS = "AMUXBUS_A AMUXBUS_B VSSA VDDA VSWITCH VDDIO_Q VCCHIB VDDIO VCCD VSSIO VSSD VSSIO_Q";

// Stand-ins for the foundry's files: each ring cell a box of its outline; the pads' CDL, in which
// the link cell lacks the two rails it joins to others (as the foundry's does); the analog pads in
// a second netlist; a third that defines a pad again (the first definition must win); and a LEF.
function standIns(pdk: Pdk): void {
  const ring = pdk.layout!.lvsBlackBox!.cells.map((id) => pdk.layout!.cells![id]);
  const cells: GdsCell[] = ring.map((c) => ({ name: c.structure, boxes: [{ layer: 235, datatype: 4, x1: c.bbox[0], y1: c.bbox[1], x2: c.bbox[2], y2: c.bbox[3] }] }));
  for (const file of new Set(ring.map((c) => c.file))) provideFoundryGds(pdk.id, file, writeGds({ name: "standin", userUnit: 0.001, dbUnit: 1e-9, cells }));
  const p = pdk.layout!.padRing!;
  const sub = (name: string, ports: string, body: string[] = []) => [`.SUBCKT ${name} ${ports.split(" ").slice(0, 2).join(" ")}`, `+ ${ports.split(" ").slice(2).join(" ")}`, ...body, ".ENDS"].join("\n");
  const analog = Object.values(p.kinds).filter((k) => k.role === "signal");
  const supplies = Object.values(p.kinds).filter((k) => k.role !== "signal");
  const [cdl, spice, more] = netlistFiles;
  provideFoundryGds(pdk.id, cdl, new TextEncoder().encode([
    "* stand-in",
    ...supplies.map((k) => sub(pdk.layout!.cells![k.cell].structure, k.ports.join(" "), [`XI0 ${k.bond} ${k.rail} / helper_clamp`])),
    ...[p.corner, ...p.fillers].map((id) => sub(pdk.layout!.cells![id].structure, RAILS)),
    ...(p.links ?? []).map((id) => sub(pdk.layout!.cells![id].structure, RAILS.split(" ").filter((r) => r !== "VCCHIB" && r !== "VSWITCH").join(" "))),
    ".SUBCKT helper_clamp a b\nR1 a b 1\n.ENDS",
  ].join("\n\n")));
  provideFoundryGds(pdk.id, spice, new TextEncoder().encode(analog.map((k) => sub(pdk.layout!.cells![k.cell].structure, k.ports.join(" "), ["R0 P_PAD P_CORE 1"])).join("\n\n")));
  provideFoundryGds(pdk.id, more, new TextEncoder().encode(sub(pdk.layout!.cells![supplies[0].cell].structure, "wrong ports of a later file")));
  const layerName = (id: string) => (pdk.layout!.layers as Record<string, { name?: string }>)[id]?.name ?? id;
  const lef = ring.map((c) => {
    const pins = (c.pins ?? []).map((q) => [`  PIN ${q.name}`, "    PORT", `      LAYER ${layerName(q.layer)} ;`, `        RECT ${q.box.map((v) => v / 1000).join(" ")} ;`, "    END", `  END ${q.name}`].join("\n"));
    return [`MACRO ${c.structure}`, "  CLASS PAD ;", ...pins, "  OBS", "    LAYER met5 ;", `      RECT ${c.bbox.map((v) => v / 1000).join(" ")} ;`, "  END", `END ${c.structure}`].join("\n");
  });
  provideFoundryGds(pdk.id, pdk.layout!.lvsBlackBox!.lef!, new TextEncoder().encode(["VERSION 5.7 ;", ...lef, "END LIBRARY", ""].join("\n")));
}
standIns(sky);

function inverter(pdk: Pdk) {
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const cell = inverterCell(pdk);
  project.cells.push(cell);
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  return { project, circuit, core: generateLayoutFromCell(circuit, { pdk }) };
}
const { project, circuit, core } = inverter(sky);
const strictly = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
/** A placed cell's outline in the chip. */
function placedBox(layout: LayoutCell, r: LayoutRef): Box {
  const b = layout.library![r.cell].bbox;
  const pts = [[b.x1, b.y1], [b.x2, b.y2]].map(([x, y]) => {
    const rx = r.rot === 90 ? -y : r.rot === 180 ? -x : r.rot === 270 ? y : x;
    const ry = r.rot === 90 ? x : r.rot === 180 ? -y : r.rot === 270 ? -x : y;
    return [rx + r.x, ry + r.y];
  });
  return { x1: Math.min(pts[0][0], pts[1][0]), y1: Math.min(pts[0][1], pts[1][1]), x2: Math.max(pts[0][0], pts[1][0]), y2: Math.max(pts[0][1], pts[1][1]) };
}
const ranWith = (job: SignoffJob, outputs: Record<string, string>): SignoffRun => ({ steps: job.steps.map((s) => ({ tool: s.tool, code: 0, stdout: "", stderr: "" })), outputs });
const fileOf = (job: SignoffJob, name: string) => job.files.find((f) => f.name === name)?.text ?? "";
const gdsOf = (job: SignoffJob) => readGds(Uint8Array.from(atob(job.files.find((f) => f.name.endsWith(".gds"))!.base64!), (ch) => ch.charCodeAt(0)));

test("the package declares the library as the foundry draws it: core edge down, its own bond pads, a corner that is not square, no seal ring", () => {
  const info = chipFinishing(sky);
  assert.equal(info.padRing, true);
  assert.equal(info.padRingNote, undefined);
  assert.equal(info.library, pr.library);
  assert.deepEqual(info.required, ["vccd", "vssd", "vddio", "vssio"]);
  assert.equal(info.sealRing, false);
  assert.match(info.sealRingNote!, /seal ring.*shuttle/s);
  assert.equal(pr.coreEdge, "bottom");
  assert.equal(pr.bondpad, undefined, "no bond pad to draw: each pad cell has its own");
  assert.equal(L.sealRing, undefined);
  const cells = L.cells!;
  for (const id of [pr.corner, ...pr.fillers, ...(pr.links ?? []), ...Object.values(pr.kinds).map((k) => k.cell)]) {
    assert.ok(cells[id], id);
    assert.ok(L.lvsBlackBox!.cells.includes(id), `${id} compared as a closed box`);
    assert.ok(cellSize(sky, id).h <= pr.depth, `${id} no deeper than the ring`);
    assert.deepEqual(drawnPlace(sky, pr, id), { x: cells[id].bbox[2], y: cells[id].bbox[3], rot: 180 }, `${id} turned half about its outline`);
  }
  const corner = cellSize(sky, pr.corner);
  assert.notEqual(corner.w, corner.h, "the corner is not square");
  for (const [id, k] of Object.entries(pr.kinds)) {
    const decl = cells[k.cell];
    // Drawn core edge down: the core-side pins at y = 0, the bond pin up in the cell on the top metal.
    for (const pin of [...(k.core ?? []), ...(k.tie ? [k.tie] : [])]) assert.ok(decl.pins.some((p) => p.name === pin && p.box[1] <= 0 && p.box[3] <= 5000), `${id}: pin ${pin} on the core edge`);
    const bond = decl.pins.filter((p) => p.name === k.bond);
    assert.equal(bond.length, 1, `${id}: one bond pin`);
    assert.ok(bond[0].box[1] > decl.bbox[3] / 2 - 5000, `${id}: the bond pin in the outer half`);
    assert.ok(k.ports.includes(k.bond), `${id}: the bond pin is a port`);
    // A supply pad names the rail it feeds; its bond pin is another port (joined to the rail only inside the cell).
    if (k.role !== "signal") {
      assert.ok(k.rail && pr.rails[k.rail] && k.ports.includes(k.rail) && k.rail !== k.bond, `${id}: feeds a rail of the ring`);
    }
    for (const port of k.ports) assert.ok(port === k.bond || pr.rails[port] || k.core?.includes(port), `${id}: port ${port} is the bond pin, a rail or a core pin`);
  }
  // Rails no pad kind's role feeds are buses of the ring with a net of their own.
  assert.ok(Object.values(pr.rails).some((r) => r.role === "bus"));
  // The pads reach over their outline by less than the filler kept beside them.
  assert.ok((pr.padGap ?? 0) >= 11_000 && pr.padGap! % pr.site === 0);
  // Setup cuts the declared structures (and what they place, from the other files) into the one file the cells name.
  const src = sky.sources.find((s) => s.dest === "tech/cells/sky130_fd_io")!;
  const sub = src.subset![0];
  assert.ok(sub.also!.length >= 1 && sub.sha256);
  assert.deepEqual([...sub.structures].sort(), L.lvsBlackBox!.cells.map(structureOf).sort());
  for (const id of L.lvsBlackBox!.cells) assert.equal(cells[id].file, `cells/sky130_fd_io/${sub.to}`);
  for (const f of [L.lvsBlackBox!.lef!, ...netlistFiles]) assert.ok(src.include!.some((i) => f.endsWith(i)), `${f} is installed`);
  assert.equal(netlistFiles.length, 3);
});

test("a GDS subset is cut from several files: a structure placed from another file comes along, a missing one is named", () => {
  const lib = (cells: GdsCell[]) => writeGds({ name: "l", userUnit: 0.001, dbUnit: 1e-9, cells });
  const box = { layer: 1, datatype: 0, x1: 0, y1: 0, x2: 10, y2: 10 };
  const wrap = lib([{ name: "wrapper", refs: [{ cell: "inner", x: 5, y: 5 }] }, { name: "alone", boxes: [box] }]);
  const base = lib([{ name: "inner", boxes: [box], refs: [{ cell: "leaf", x: 0, y: 0 }] }, { name: "leaf", boxes: [box] }, { name: "unused", boxes: [box] }]);
  assert.deepEqual(gdsStructureTree([wrap, base], "wrapper").cells.map((c) => c.name), ["leaf", "inner", "wrapper"], "children first");
  const cut = readGds(gdsSubset([wrap, base], ["wrapper"], "cut"));
  assert.deepEqual(cut.cells.map((c) => c.name).sort(), ["inner", "leaf", "wrapper"]);
  assert.deepEqual(readGds(gdsSubset([wrap, base], ["alone"], "cut")).cells.map((c) => c.name), ["alone"]);
  // One file as before.
  assert.deepEqual(readGds(gdsSubset(base, ["inner"], "cut")).cells.map((c) => c.name).sort(), ["inner", "leaf"]);
  assert.throws(() => gdsSubset([wrap], ["wrapper"], "cut"), /inner/);
  assert.throws(() => gdsSubset([wrap, base], ["nowhere"], "cut"), /nowhere/);
});

test("a suggested plan gives every signal port a pad and the ring every pad kind it needs", () => {
  const pads = suggestPads(core, sky);
  assert.deepEqual(pads.filter((p) => pr.kinds[p.kind].role === "signal").map((p) => p.net).sort(), ["in", "out"]);
  for (const req of pr.required!) assert.equal(pads.filter((p) => p.kind === req).length, 1, req);
  assert.equal(pads.length, 6);
});

test("the ring closes around the core: cells abut from corner to corner on every side, pads keep filler beside them, the chip's terminals are the pads' own bond pins, and the built-in checks pass", () => {
  const pads = suggestPads(core, sky);
  const { layout, die, notes } = generatePadRing(core, sky, { pads });
  const chip = layout.chip!;
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^No seal ring\. .*shuttle/);
  assert.equal(chip.sealRing, false);
  assert.equal(layout.refs!.filter((r) => /^(BOND_|SEALRING)/.test(r.id)).length, 0, "no bond pads or seal ring drawn");
  const e = pr.edge, W = die.x2, H = die.y2;
  const corner = cellSize(sky, pr.corner);
  assert.equal((W - 2 * e - corner.w - corner.h) % pr.site, 0);
  assert.equal((H - 2 * e - corner.w - corner.h) % pr.site, 0);
  const ring = layout.refs!.filter((r) => /^(CORNER|FILL|PAD|LINK)_/.test(r.id)).map((r) => ({ id: r.id, side: /^[A-Z]+_([SENW])/.exec(r.id)![1], box: placedBox(layout, r) }));
  for (let i = 0; i < ring.length; i++) for (let j = i + 1; j < ring.length; j++) assert.ok(!strictly(ring[i].box, ring[j].box), `${ring[i].id} overlaps ${ring[j].id}`);
  const cornerBox = (s: string) => ring.find((r) => r.id === `CORNER_${s}`)!.box;
  // The corners: one in each corner of the die, turned so its two bond edges face out.
  assert.deepEqual(cornerBox("S"), { x1: e, y1: e, x2: e + corner.w, y2: e + corner.h });
  assert.deepEqual(cornerBox("E"), { x1: W - e - corner.h, y1: e, x2: W - e, y2: e + corner.w });
  assert.deepEqual(cornerBox("N"), { x1: W - e - corner.w, y1: H - e - corner.h, x2: W - e, y2: H - e });
  assert.deepEqual(cornerBox("W"), { x1: e, y1: H - e - corner.w, x2: e + corner.h, y2: H - e });
  // Each side: from the corner it starts at to the next one without a gap, every cell's bond edge at the die edge.
  const sides: [string, "x" | "y", number, number, (b: Box) => boolean][] = [
    ["S", "x", cornerBox("S").x2, cornerBox("E").x1, (b) => b.y1 === e],
    ["E", "y", cornerBox("E").y2, cornerBox("N").y1, (b) => b.x2 === W - e],
    ["N", "x", cornerBox("W").x2, cornerBox("N").x1, (b) => b.y2 === H - e],
    ["W", "y", cornerBox("S").y2, cornerBox("W").y1, (b) => b.x1 === e],
  ];
  for (const [side, axis, from, to, onEdge] of sides) {
    const lo = (b: Box) => (axis === "x" ? b.x1 : b.y1), hi = (b: Box) => (axis === "x" ? b.x2 : b.y2);
    const cells = ring.filter((r) => r.side === side && !r.id.startsWith("CORNER_")).sort((a, b) => lo(a.box) - lo(b.box));
    let at = from;
    for (const c of cells) {
      assert.equal(lo(c.box), at, `${c.id} abuts the cell before it on the ${side} side`);
      assert.ok(onEdge(c.box), `${c.id}: bond edge on the die edge`);
      at = hi(c.box);
    }
    assert.equal(at, to, `the ${side} side ends at its corner`);
    // Between two pads (or a pad and a corner) only filler, at least the package's gap of it.
    const solid = cells.filter((c) => !c.id.startsWith("FILL_"));
    const stops = [from, ...solid.flatMap((c) => [lo(c.box), hi(c.box)]), to];
    for (let i = 0; i + 1 < stops.length; i += 2) assert.ok(stops[i + 1] - stops[i] >= pr.padGap!, `${side}: ${stops[i + 1] - stops[i]} nm of filler`);
  }
  assert.equal(ring.filter((r) => r.id.startsWith("LINK_")).length, pr.links!.length, "the link cell once in the ring");
  // The terminals: each pad's own bond pin on the top metal, in the half of the pad at the die edge, a net of its own.
  assert.equal(chip.pads.length, pads.length);
  assert.deepEqual(chip.pads.map((p) => p.bond).sort(), ["in_pad", "out_pad", "vccd_pad", "vddio_pad", "vssd_pad", "vssio_pad"]);
  assert.deepEqual([...layout.ports].sort(), chip.pads.map((p) => p.bond).sort());
  for (const pad of chip.pads) {
    const ref = layout.refs!.find((r) => r.id === pad.id)!;
    const box = placedBox(layout, ref);
    const pin = layout.pins.find((p) => p.net === pad.bond)!;
    const k = pr.kinds[pad.kind];
    assert.equal(pin.layer, L.cells![k.cell].pins.find((q) => q.name === k.bond)!.layer);
    assert.ok(pin.x1 >= box.x1 && pin.x2 <= box.x2 && pin.y1 >= box.y1 && pin.y2 <= box.y2, `${pad.id}: the terminal inside its pad`);
    const out = pad.side === "S" ? box.y1 : pad.side === "N" ? box.y2 : pad.side === "W" ? box.x1 : box.x2;
    const far = pad.side === "S" ? box.y2 : pad.side === "N" ? box.y1 : pad.side === "W" ? box.x2 : box.x1;
    const mid = pad.side === "S" || pad.side === "N" ? (pin.y1 + pin.y2) / 2 : (pin.x1 + pin.x2) / 2;
    assert.ok(Math.abs(mid - out) < Math.abs(mid - far), `${pad.id}: the bond pin nearer the die edge`);
    assert.ok(layout.labels.some((l) => l.text === pad.bond && l.layer === pin.layer));
    assert.equal(ref.nets![k.bond], pad.bond);
    if (k.rail) assert.equal(pad.nets[k.rail], chip.rails![k.rail], `${pad.id}: its rail on the ring's net`);
  }
  // The rails: the core's supply and ground, the I/O supplies, and the buses on nets of their own.
  assert.equal(chip.rails!.VCCD, "vdd");
  assert.equal(chip.rails!.VSSD, "0");
  assert.equal(chip.rails!.VCCHIB, "vdd");
  assert.equal(chip.rails!.VSWITCH, chip.rails!.VDDIO);
  assert.equal(new Set(Object.values(chip.rails!)).size, Object.keys(pr.rails).length - 2);
  // The core is wired to its pads on the ring's routing layers, from outside the core.
  for (const net of ["in", "out", "vdd", "0"]) assert.ok(layout.shapes.some((s) => s.role === "route" && s.net === net && (s.layer === pr.route.horizontal || s.layer === pr.route.vertical)), `${net} routed`);
  const coreRef = layout.refs!.find((r) => r.id === "CORE")!;
  const cb = { x1: core.bbox.x1 + coreRef.x, y1: core.bbox.y1 + coreRef.y, x2: core.bbox.x2 + coreRef.x, y2: core.bbox.y2 + coreRef.y };
  for (const r of ring) assert.ok(!strictly(r.box, cb), `${r.id} clear of the core`);
  assert.deepEqual(runDrc(layout).map((v) => v.message), [], "built-in DRC");
  const lvs = runLvs(circuit, layout, { pdk: sky });
  assert.equal(lvs.clean, true, lvs.summary);
  assert.deepEqual(checkChipRing(layout), []);
  assert.deepEqual(computeRatsnest(layout).map((r) => r.net), [], "ratsnest");
  // Without the filler the library wants beside its pads, two clamp pads abut and one's keep-out
  // (which covers what it draws past its outline) holds the other's pin: the built-in DRC says so.
  const tight = { ...sky, layout: { ...L, padRing: { ...pr, padGap: 0 } } } as Pdk;
  const abutting = generatePadRing(core, tight, { pads }).layout;
  assert.ok(abutting.bbox.x2 < die.x2, "a smaller die without the filler");
  const crowded = runDrc(abutting);
  assert.ok(crowded.length > 0 && crowded.every((v) => v.rule === "keepout" && /keep-out of foundry cell PAD_/.test(v.message)), JSON.stringify(crowded.map((v) => v.message)));
  // The plan reads back, and removing the ring gives the core.
  assert.deepEqual(chipPadRequests(layout, sky).map((p) => `${p.side}:${p.kind}:${p.net ?? ""}`).sort(), pads.map((p) => `${p.side}:${p.kind}:${p.net ?? ""}`).sort());
  assert.equal(removePadRing(layout).name, core.name);
  assert.equal(chipCore(layout).name, core.name);
});

test("the ring check finds a pad left unwired, a supply tie cut and two nets joined", () => {
  const { layout } = generatePadRing(core, sky, { pads: suggestPads(core, sky) });
  const coreRef = layout.refs!.find((r) => r.id === "CORE")!;
  const cut = (net: string): LayoutCell => {
    const pin = core.pins.find((p) => p.net === net)!;
    const at = { x1: pin.x1 + coreRef.x, y1: pin.y1 + coreRef.y, x2: pin.x2 + coreRef.x, y2: pin.y2 + coreRef.y };
    return { ...layout, shapes: layout.shapes.filter((s) => !(s.net === net && s.layer === pin.layer && strictly(s, at))) };
  };
  for (const net of ["in", "vdd"]) {
    const open = cut(net);
    assert.ok(checkChipRing(open).some((p) => p.kind === "open" && p.nets[0] === net), `${net}: ${JSON.stringify(checkChipRing(open))}`);
    const lvs = runLvs(circuit, open, { pdk: sky });
    assert.equal(lvs.clean, false);
    assert.match(lvs.summary, /Pad ring: 1 problem/);
  }
  const a = layout.shapes.find((s) => s.net === "in" && s.layer === pr.route.horizontal)!;
  const b = layout.shapes.find((s) => s.net === "out" && s.layer === pr.route.horizontal)!;
  const short: LayoutCell = { ...layout, shapes: [...layout.shapes, { id: "x", layer: a.layer, x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) }] };
  assert.ok(checkChipRing(short).some((p) => p.kind === "short" && p.nets.includes("in") && p.nets.includes("out")));
  // A pad taken out of the ring.
  const gone: LayoutCell = { ...layout, refs: layout.refs!.filter((r) => r.id !== layout.chip!.pads[0].id) };
  assert.ok(checkChipRing(gone).some((p) => p.kind === "missing"));
});

test("plans that cannot be built are refused with what to do; a given die and more pads are placed as asked", () => {
  const ok: PadRequest[] = suggestPads(core, sky);
  const min = generatePadRing(core, sky, { pads: ok }).die;
  const fails: [PadRequest[], object, RegExp][] = [
    [[...ok, { kind: "bogus", side: "S" }], {}, /no pad kind "bogus".*Pick one of/],
    [ok.filter((p) => p.kind !== "vssio"), {}, /needs at least one I\/O ground.*pad \(vssio\)\. Add one/],
    [ok.filter((p) => p.kind !== "vccd"), {}, /needs at least one Core supply.*Add one/],
    [[...ok, { kind: "analog", side: "S" }], {}, /needs a core net on its pin "P_CORE"/],
    [[...ok, { kind: "analog", side: "S", net: "nope" }], {}, /no port "nope".*Pick one of its ports/],
    [ok, { die: { width: min.x2 - 1000, height: min.y2 } }, /too small.*at least/],
    [ok, { die: { width: min.x2 + 500, height: min.y2 } }, /multiple of 1 µm/],
    [ok, { sealRing: true }, /seal ring/],
    // Eight pads on one side of the smallest die: with the filler beside each they do not fit.
    [[...ok.map((p) => ({ ...p, side: "N" as const })), { kind: "vdda", side: "N" }, { kind: "vssa", side: "N" }], { die: { width: min.x2, height: min.y2 } }, /too small.*it needs at least/],
  ];
  for (const [pads, opts, re] of fails) assert.throws(() => generatePadRing(core, sky, { pads, ...opts }), re);
  assert.throws(() => generatePadRing(generatePadRing(core, sky, { pads: ok }).layout, sky, { pads: ok }), /already a chip.*Remove its pad ring first/);
  // A larger die with the analog supplies and a second pad of each core supply, on every side.
  const more: PadRequest[] = [...ok, { kind: "vdda", side: "W" }, { kind: "vssa", side: "W" }, { kind: "vccd", side: "S" }, { kind: "vssd", side: "E" }, { kind: "analog_bare", side: "S", net: "out" }];
  const big = generatePadRing(core, sky, { pads: more, die: { width: 1_200_000, height: 1_000_000 } });
  assert.deepEqual(big.die, { x1: 0, y1: 0, x2: 1_200_000, y2: 1_000_000 });
  assert.deepEqual(runDrc(big.layout).map((v) => v.message), []);
  assert.deepEqual(checkChipRing(big.layout), []);
  assert.equal(runLvs(circuit, big.layout, { pdk: sky }).clean, true);
  // Each bond pin is a terminal of its own: a second pad of a supply gets a number, as a second pad of a net does.
  assert.deepEqual(big.layout.chip!.pads.map((p) => p.bond).sort(), ["in_pad", "out_pad", "out_pad2", "vccd_pad", "vccd_pad2", "vdda_pad", "vddio_pad", "vssa_pad", "vssd_pad", "vssd_pad2", "vssio_pad"]);
  assert.equal(new Set(big.layout.pins.map((p) => p.net)).size, more.length);
});

test("the chip's GDS places the foundry's cells turned as the ring needs them and carries the terminals as labels; nothing else is drawn for the ring", () => {
  const { layout } = generatePadRing(core, sky, { pads: suggestPads(core, sky) });
  for (const flatten of [false, true]) {
    const lib = readGds(exportGds(layout, { pdk: sky, flatten }));
    const names = lib.cells.map((c) => c.name);
    for (const p of layout.chip!.pads) assert.ok(names.includes(structureOf(pr.kinds[p.kind].cell)), `${p.kind} (flatten ${flatten})`);
    for (const id of [pr.corner, ...(pr.links ?? [])]) assert.ok(names.includes(structureOf(id)), id);
    assert.ok(!names.some((n) => /bondpad|sealring/i.test(n)), names.join(", "));
    const top = lib.cells.find((c) => c.name === layout.name)!;
    // The foundry draws the corner for the upper right: there it is placed as drawn, in the lower left turned half.
    const corners = top.refs!.filter((r) => r.cell === structureOf(pr.corner)).map((r) => r.angle ?? 0).sort((a, b) => a - b);
    assert.deepEqual(corners, [0, 90, 180, 270]);
    for (const p of layout.chip!.pads) assert.ok(top.texts!.some((t) => t.text === p.bond), `${p.bond} labelled`);
  }
});

test("black-box LVS of the chip: every ring cell a closed box with its abstract's pins, the supply pads' bond pins nets of their own, the pads read from the package's several netlists", () => {
  const chip = generatePadRing(core, sky, { pads: suggestPads(core, sky) }).layout;
  const boxed = lvsBlackBoxes(sky, chip);
  for (const p of chip.chip!.pads) assert.ok(boxed.includes(structureOf(pr.kinds[p.kind].cell)), p.kind);
  for (const id of [pr.corner, ...(pr.links ?? [])]) assert.ok(boxed.includes(structureOf(id)), id);
  assert.deepEqual(lvsBlackBoxes(sky, core), []);
  const job = buildSignoffJob("lvs-netgen", { pdk: sky, layout: chip, circuit });
  assert.deepEqual(job.blackBoxes, boxed);
  assert.equal(job.steps[1].args[job.steps[1].args.length - 1], "-blackbox");
  assert.match(fileOf(job, "abstracts.lef"), /PIN VCCD_PAD/);
  assert.doesNotMatch(fileOf(job, "abstracts.lef"), /\bOBS\b/);
  const sch = fileOf(job, "schematic.spice");
  const vccd = pr.kinds.vccd, analog = pr.kinds.analog;
  // Boxes: the pads' ports as the foundry's netlists give them, nothing inside.
  assert.match(sch, new RegExp(`^\\.subckt ${structureOf(vccd.cell)} ${vccd.ports.join(" ")}\\n\\.ends`, "m"), "the first file's definition, not the later one");
  assert.match(sch, new RegExp(`^\\.subckt ${structureOf(analog.cell)} ${analog.ports.join(" ")}\\n\\.ends`, "m"), "an analog pad from the second netlist");
  assert.doesNotMatch(sch, /helper_clamp|^R0 /m);
  // The link cell's netlist leaves out the rails it joins to others; its box has them, as its abstract does.
  const link = structureOf(pr.links![0]);
  assert.match(sch, new RegExp(`^\\.subckt ${link} (\\S+ )*VCCHIB VSWITCH\\n\\.ends`, "m"));
  const linkCall = new RegExp(`^XLINK_\\w+ (.*) ${link}$`, "m").exec(sch)![1].split(" ");
  assert.deepEqual(linkCall.slice(-2), [chip.chip!.rails!.VCCHIB, chip.chip!.rails!.VSWITCH]);
  // The calls: a supply pad's bond pin is the chip's terminal, its rail the core's net.
  const call = (id: string, structure: string) => new RegExp(`^X${id} (.*) ${structure}$`, "m").exec(sch)![1].split(" ");
  const vccdPad = chip.chip!.pads.find((p) => p.kind === "vccd")!;
  const nets = call(vccdPad.id, structureOf(vccd.cell));
  assert.equal(nets[vccd.ports.indexOf("VCCD_PAD")], "vccd_pad");
  assert.equal(nets[vccd.ports.indexOf("VCCD")], "vdd");
  assert.equal(nets[vccd.ports.indexOf("VSSD")], "0");
  const inPad = chip.chip!.pads.find((p) => p.nets.P_CORE === "in")!;
  const an = call(inPad.id, structureOf(analog.cell));
  assert.equal(an[analog.ports.indexOf("P_CORE")], "in");
  assert.equal(an[analog.ports.indexOf("P_PAD")], "in_pad");
  assert.match(sch, new RegExp(`^\\.subckt ${chip.name} ${chip.ports.join(" ")}$`, "m"), "the chip's ports are its terminals");
  // The report captured from Magic and Netgen on the real library.
  const good = readSignoffRun(job, ranWith(job, { "layout.spice": "* extracted", "lvs.txt": readFileSync(new URL("./fixtures/signoff/netgen-blackbox-ownpad-match.txt", import.meta.url), "utf8") }));
  assert.equal(good.clean, true, good.summary);
  assert.match(good.summary, /the core and the ring's wiring match the schematic \(pad cells compared as closed boxes\)/);
  // A core supply pad where the core ground pad belongs: Netgen cuts its columns at 43 characters, so
  // these long names leave only "**M" of its mismatch marker; both counts are still read.
  const kind = readSignoffRun(job, ranWith(job, { "layout.spice": "* extracted", "lvs.txt": readFileSync(new URL("./fixtures/signoff/netgen-blackbox-ownpad-wrong-kind.txt", import.meta.url), "utf8") }));
  assert.equal(kind.clean, false);
  assert.ok(kind.findings.some((f) => f.message === `${structureOf("io_vccd")}: 2 in the layout, 1 in the schematic.`), JSON.stringify(kind.findings.map((f) => f.message)));
  assert.ok(kind.findings.some((f) => f.message === `${structureOf("io_vssd")}: none in the layout, 1 in the schematic.`));
  // The input pad on the output's net, from Netgen 1.5.336 (IIC-OSIC-TOOLS 2026.12), which pairs nets of one name
  // and lists their different pins beneath ("Net: in |Net: in"), where 1.5.272 wrote "(no matching net)".
  const net = readSignoffRun(job, ranWith(job, { "layout.spice": "* extracted", "lvs.txt": readFileSync(new URL("./fixtures/signoff/netgen-blackbox-ownpad-wrong-net.txt", import.meta.url), "utf8") }));
  assert.equal(net.clean, false);
  assert.deepEqual(net.findings.map((f) => f.message), ["These nets connect differently in the layout and the schematic: out, in."]);
  // The opened-up netlist (the tapeout's) takes its subcircuits from all the package's files.
  const open = padRingCircuit(circuit, chip, sky);
  assert.equal(open.instances.length, circuit.instances.length + chip.refs!.filter((r) => /^(CORNER|FILL|PAD|LINK)_/.test(r.id)).length);
  assert.ok(open.rawSubckts!.some((t) => /helper_clamp a b/.test(t)), "a helper the pads call comes along");
  const spice = padRingChipSpice(circuit, chip, sky, chip.ports, "chip_top");
  assert.match(spice, /^R0 P_PAD P_CORE 1$/m);
  assert.match(spice, new RegExp(`^\\.subckt chip_top ${chip.ports.join(" ")}$`, "m"));
  // Without the netlists installed the chip cannot be compared: the message says how to install them.
  const bare = { ...sky, id: "sky130-bare" } as Pdk;
  const { layout: l2 } = generatePadRing(core, bare, { pads: suggestPads(core, bare) });
  assert.throws(() => padRingCircuit(circuit, l2, bare), /not installed.*npm run setup/);
});

test("Magic DRC reads the ring cells as abstract views and says so; KLayout DRC gets their geometry; Magic's antenna check leaves out what it reports inside them", () => {
  const chip = generatePadRing(core, sky, { pads: suggestPads(core, sky) }).layout;
  const opaque = magicDrcAbstracts(sky, chip);
  assert.deepEqual([...opaque].sort(), [...lvsBlackBoxes(sky, chip)].sort());
  assert.deepEqual(magicDrcAbstracts(sky, core), []);
  assert.equal(signoffAbstractLef(sky, chip, ["drc-magic"]), L.lvsBlackBox!.lef);
  assert.equal(signoffAbstractLef(sky, chip, ["drc-klayout"]), null);
  assert.equal(signoffAbstractLef(sky, core, ["drc-magic", "lvs-netgen"]), null);
  const magic = buildSignoffJob("drc-magic", { pdk: sky, layout: chip });
  assert.deepEqual([magic.abstractCells!.structures, magic.abstractCells!.why], [opaque, L.lvsBlackBox!.magicOpaque]);
  assert.ok(magic.abstractCells!.ours!.length, "the ring's wires land on the pads' pins, inside their boxes");
  const tcl = fileOf(magic, "drc.tcl").split("\n");
  assert.ok(tcl.indexOf("lef read abstracts.lef") >= 0 && tcl.indexOf("lef read abstracts.lef") < tcl.indexOf("gds noduplicates true") && tcl.indexOf("gds noduplicates true") < tcl.indexOf(`gds read ${chip.name}.gds`), tcl.join("; "));
  assert.doesNotMatch(fileOf(magic, "abstracts.lef"), /\bOBS\b/);
  const klayout = buildSignoffJob("drc-klayout", { pdk: sky, layout: chip });
  assert.equal(klayout.abstractCells, undefined);
  assert.ok(!klayout.files.some((f) => f.name === "abstracts.lef"));
  const slim = gdsOf(magic), full = gdsOf(klayout);
  for (const name of opaque) {
    const st = slim.cells.find((x) => x.name === name)!;
    assert.ok(st && !st.boxes?.length && !st.polygons?.length && !st.paths?.length && !st.refs?.length, `${name} written empty for Magic`);
    assert.ok(full.cells.find((x) => x.name === name)!.boxes?.length, `${name} in full for KLayout`);
  }
  // A core alone is checked as ever.
  const plain = buildSignoffJob("drc-magic", { pdk: sky, layout: core });
  assert.equal(plain.abstractCells, undefined);
  assert.ok(!fileOf(plain, "drc.tcl").includes("lef read"));
  // The reports.
  const um = (v: number) => (v / 1000).toString();
  const clean = readSignoffRun(magic, ranWith(magic, { "drc.txt": "style\tdrc(full)\ndone\n" }));
  assert.equal(clean.clean, true);
  assert.equal(clean.summary, "DRC with Magic: clean (foundry ring cells as abstract views).");
  assert.match(clean.note!, /were read as abstract views, their pins only, so this run checked your own wiring and the core against the cells' pins\. Magic's SKY130 rules do not describe the I\/O library from the inside.*KLayout DRC deck checks the cells' real geometry/);
  const at = chip.refs!.find((r) => r.id === chip.chip!.core)!;
  const inCore = [um(at.x + core.bbox.x1 + 100), um(at.y + core.bbox.y1 + 100), um(at.x + core.bbox.x1 + 200), um(at.y + core.bbox.y1 + 200)];
  const own = readSignoffRun(magic, ranWith(magic, { "drc.txt": ["style\tdrc(full)", ["rule", "Metal1 spacing < 0.14um (met1.2)", ...inCore].join("\t"), "done", ""].join("\n") }));
  assert.equal(own.clean, false);
  assert.match(own.summary, /^DRC with Magic: 1 violation \(foundry ring cells as abstract views\)\.$/);

  // Antenna with Magic: the pads in full (their diodes count), what Magic reports inside them left out.
  const antenna = buildSignoffJob("antenna-magic", { pdk: sky, layout: chip });
  assert.deepEqual(antenna.opaqueCells, { structures: opaque, why: L.lvsBlackBox!.magicOpaque });
  assert.equal(antenna.abstractCells, undefined);
  assert.ok(gdsOf(antenna).cells.find((x) => x.name === opaque[0])!.boxes?.length, "the pads in full");
  assert.equal(buildSignoffJob("antenna-magic", { pdk: sky, layout: core }).opaqueCells, undefined);
  const pad = antenna.foundryCells!.find((c) => c.id === chip.chip!.pads[0].id)!;
  const inPad = (dx: number) => ["antenna", "", um(pad.box.x1 + dx), um(pad.box.y1 + 1000), um(pad.box.x1 + dx + 300), um(pad.box.y1 + 1300)].join("\t");
  const theirs = readSignoffRun(antenna, ranWith(antenna, { "antenna.txt": [inPad(1000), inPad(3000), "done", ""].join("\n") }));
  assert.equal(theirs.clean, true, theirs.summary);
  assert.equal(theirs.findings.length, 0);
  assert.equal(theirs.summary, "Antenna with Magic: clean (2 inside the foundry's ring cells left out).");
  assert.match(theirs.note!, new RegExp(`^2 findings inside the foundry's ring cells \\(${pad.structure}\\) were left out: this run checked your own wiring, with the pads' own diodes counted\\. Magic's SKY130 rules`));
  const mine = readSignoffRun(antenna, ranWith(antenna, { "antenna.txt": [inPad(1000), ["antenna", "", ...inCore].join("\t"), "done", ""].join("\n") }));
  assert.equal(mine.clean, false);
  assert.equal(mine.findings.length, 1);
  assert.equal(mine.findings[0].foundryCell, undefined);
  assert.match(mine.summary, /1 violation \(1 inside the foundry's ring cells left out\)\.$/);
  const none = readSignoffRun(antenna, ranWith(antenna, { "antenna.txt": "done\n" }));
  assert.equal(none.clean, true);
  assert.equal(none.summary, "Antenna with Magic: clean.");
  assert.match(none.note!, /^Nothing was reported inside the foundry's ring cells/);
});

test("a hierarchical KLayout deck reports a finding in the cell it lies in: one inside a foundry cell is placed in the chip, one in a structure inside the foundry's cells fails the run, one in the top cell is the user's own", () => {
  const chip = generatePadRing(core, sky, { pads: suggestPads(core, sky) }).layout;
  const job = buildSignoffJob("drc-klayout", { pdk: sky, layout: chip });
  const pad = job.foundryCells!.find((c) => c.id === chip.chip!.pads.find((p) => p.kind === "vccd")!.id)!;
  const item = (cell: string, rule: string, a: [number, number], b: [number, number]) =>
    `<item><tags/><category>'${rule}'</category><cell>${cell}</cell><visited>false</visited><multiplicity>1</multiplicity><values><value>edge-pair: (${a[0]},${a[1]};${a[0]},${b[1]})|(${b[0]},${b[1]};${b[0]},${a[1]})</value></values></item>`;
  const report = (items: string[]) => `<?xml version="1.0" encoding="utf-8"?>\n<report-database><top-cell>${chip.name}</top-cell><categories><category><name>via3.2</name><description>via3.2 : min. via3 spacing : 0.2um</description></category></categories><cells/><items>${items.join("")}</items></report-database>`;
  // In the pad's own coordinates.
  const local = { x1: 76_000, y1: 41_000, x2: 76_200, y2: 41_300 };
  const inPad = item(pad.structure, "via3.2", [local.x1 / 1000, local.y1 / 1000], [local.x2 / 1000, local.y2 / 1000]);
  const parsed = parseKlayoutReport(report([inPad]));
  assert.equal(parsed[0].inCell, pad.structure);
  assert.deepEqual(parsed[0].bbox, local);
  // A flat report (no top cell named, or the item in the top cell) carries no cell.
  assert.equal(parseKlayoutReport(report([item(chip.name, "via3.2", [1, 1], [2, 2])]))[0].inCell, undefined);
  const read = (items: string[]) => readSignoffRun(job, ranWith(job, { "drc.lyrdb": report(items) }));
  const theirs = read([inPad]);
  assert.equal(theirs.clean, false);
  const f = theirs.findings[0];
  assert.equal(f.foundryCell, pad.structure);
  assert.equal(f.foundryPlacement, pad.id);
  assert.equal((f as { inCell?: string }).inCell, undefined);
  // Shown where it is in the chip: the placement's transform, and back again.
  assert.deepEqual(f.bbox, cellTopBox(pad.place!, local));
  assert.deepEqual(cellLocalBox(pad.place!, f.bbox!), local);
  assert.match(f.message, new RegExp(`^Inside the foundry's cell ${pad.structure} \\(${pad.id}\\): `));
  assert.match(theirs.summary, /nothing in your own layout; 1 inside the foundry's cells, not what the package records/);
  // A cell placed several times: shown in the first, and said.
  const fill = job.foundryCells!.filter((c) => c.structure === structureOf("io_fill20"));
  assert.ok(fill.length > 1);
  assert.match(read([item(fill[0].structure, "via3.2", [1, 1], [1.2, 1.3])]).findings[0].message, new RegExp(`each of its ${fill.length} placements; shown in ${fill[0].id}`));
  // A structure the foundry's cells place: no placement of the chip's own, and never recorded.
  const deep = read([item("sky130_fd_io__overlay_vssd_lvc", "via3.2", [0.78, 39.7], [0.98, 39.9])]);
  assert.equal(deep.clean, false);
  assert.equal(deep.findings[0].foundryCell, "sky130_fd_io__overlay_vssd_lvc");
  assert.equal(deep.findings[0].bbox, undefined);
  assert.match(deep.findings[0].message, /^Inside the foundry's structure sky130_fd_io__overlay_vssd_lvc at \(0\.78, 39\.7, 0\.98, 39\.9\) µm in the cell's own coordinates: /);
  assert.match(deep.note!, /sky130_fd_io__overlay_vssd_lvc \(a structure inside the foundry's cells\): the package records none, the run found 1 finding \("via3\.2"\)/);
  // The user's own, in the top cell.
  const at = chip.refs!.find((r) => r.id === chip.chip!.core)!;
  const mine = read([item(chip.name, "via3.2", [(at.x + 100) / 1000, (at.y + 100) / 1000], [(at.x + 300) / 1000, (at.y + 400) / 1000])]);
  assert.equal(mine.clean, false);
  assert.equal(mine.findings[0].foundryCell, undefined);
  assert.equal(mine.summary, "DRC with KLayout: 1 violation.");
  assert.equal(read([]).clean, true);
});

test("cli padring on such a package: plans, checks and saves the chip without a seal ring, writes its GDS, and --remove puts the core back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-padring-own-"));
  try {
    writeProjectDir(dir, project);
    const plan = await runCli(["padring", dir, "--json"]);
    assert.equal(plan.code, 0, plan.stderr + plan.stdout);
    const j = JSON.parse(plan.stdout);
    assert.equal(j.ok, true);
    assert.equal(j.sealRing, false);
    assert.equal(j.builtin.drc, 0);
    assert.equal(j.builtin.lvs, true, j.builtin.lvsSummary);
    assert.ok(j.notes.some((n: string) => /^No seal ring/.test(n)));
    assert.deepEqual(j.pads.map((p: { net: string }) => p.net).sort(), ["in_pad", "out_pad", "vccd_pad", "vddio_pad", "vssd_pad", "vssio_pad"]);
    const bad = await runCli(["padring", dir, "--pads", "S:analog:in"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /needs at least one Core supply/);
    const saved = await runCli(["padring", dir, "--save", "--die", "1000x900", "--out", join(dir, "out")]);
    assert.equal(saved.code, 0, saved.stderr + saved.stdout);
    assert.match(saved.stdout, /1000 × 900 µm die/);
    const chip = readProjectDir(dir).cells[0].layout;
    assert.ok(chip?.chip, "saved as the cell's layout");
    const names = readGds(new Uint8Array(readFileSync(join(dir, "out", `${chip!.name}.gds`)))).cells.map((c) => c.name);
    assert.ok(names.includes(chip!.name) && names.includes(structureOf(pr.corner)), names.join(", "));
    const removed = await runCli(["padring", dir, "--remove"]);
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal(readProjectDir(dir).cells[0].layout?.chip, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
