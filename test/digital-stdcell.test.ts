// Foundry standard cells for the digital flow (core/digital-stdcell.ts): the multi-macro LEF
// reader, the library on the package's layers, the pin-access table on three stacks (local
// interconnect pins with periodic taps, end caps with tie fillers, self-tapped cells), the
// row-level pattern selection, and the Phase 0 qualification layout through the built-in DRC and
// a hierarchical sign-off job. The libraries are synthetic, drawn on each package's real rules.

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLef, parseLefMacros, parseLiberty, subsetLiberty } from "../core/macro-char.ts";
import { layoutStdCellCdl } from "../core/digital-pnr.ts";
import {
  buildRowQualificationLayout,
  buildStdCellLibrary,
  generatePinAccessTable,
  pinAccessTableHash,
  selectRowPinPatterns,
  tieCellPort,
  usableStdCells,
  type PinAccessEntry,
  type PinAccessPattern,
  type PinAccessPoint,
  type PinAccessTable,
  type StdCellLibrary,
} from "../core/digital-stdcell.ts";
import { deriveRules, runDrc, type Box } from "../core/layout.ts";
import { routerStack } from "../core/digital-router.ts";
import { buildSignoffJob } from "../core/signoff.ts";
import { provideFoundryGds } from "../core/foundry-cells.ts";
import { readGds, writeGds } from "../core/gds.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Pdk, PdkStdCellConfig } from "../core/pdk.ts";
import type { Circuit } from "../core/netlist.ts";

// ---------- a synthetic library per stack ----------

interface Stack {
  pdkId: string;
  cfg: PdkStdCellConfig;
  /** Signal pin rectangle: width across x and its y range, nm. */
  pinW: number;
  pinY: [number, number];
}

const baseCfg = (over: Partial<PdkStdCellConfig>): PdkStdCellConfig => ({
  libraryName: "syn",
  site: { name: "core", width: 460, height: 2720 },
  pinAccessLayer: "MET1",
  accessViaLayer: "VIA1",
  firstRouteLayer: "MET2",
  routeLayers: [],
  defaultMaxRouteLayer: "MET4",
  powerGrid: { railLayer: "MET2", railWidth: 480, strapLayers: ["MET4"], strapWidth: 1600, strapPitch: 50000, vddName: "VPWR", vssName: "VGND" },
  tapPolicy: "self_tapped",
  fillCells: ["syn_fill_2", "syn_fill_1"],
  decapCells: [],
  delayCells: [],
  clockBufferCells: [],
  bufferCells: [],
  nwellHaloNm: 1000,
  corners: { ss: "lib/ss.lib", tt: "lib/tt.lib", ff: "lib/ff.lib" },
  lef: { tech: "lef/tech.lef", cells: "lef/cells.lef" },
  gds: "cells/syn_std.gds",
  cdl: "cells/syn_std.cdl",
  qualifiedCells: [],
  tieHiCell: "syn_tiehi",
  ...over,
});

const STACKS: Record<string, Stack> = {
  // local interconnect pins, horizontal first metal, periodic taps
  li: {
    pdkId: "sky130",
    pinW: 170,
    pinY: [400, 1300],
    cfg: baseCfg({
      routeLayers: [
        { layer: "MET2", direction: "H", pitch: 340, width: 140, offset: 170 },
        { layer: "MET3", direction: "V", pitch: 460, width: 140, offset: 230 },
      ],
      powerGrid: { railLayer: "MET2", railWidth: 480, strapLayers: ["MET4"], strapWidth: 1600, strapPitch: 50000, vddName: "VPWR", vssName: "VGND", bulkVddName: "VPB", bulkVssName: "VNB" },
      tapPolicy: "periodic",
      tapCell: "syn_tap_1",
      tapPitchNm: 8000,
    }),
  },
  // lowest-metal pins, vertical first route layer, end caps and tie fillers
  endcap: {
    pdkId: "gf180mcu",
    pinW: 260,
    pinY: [800, 3000],
    cfg: baseCfg({
      site: { name: "core7t", width: 560, height: 3920 },
      routeLayers: [
        { layer: "MET2", direction: "V", pitch: 560, width: 280, offset: 280 },
        { layer: "MET3", direction: "H", pitch: 560, width: 280, offset: 280 },
      ],
      powerGrid: { railLayer: "MET1", railWidth: 600, strapLayers: ["MET4"], strapWidth: 2000, strapPitch: 60000, vddName: "VDD", vssName: "VSS" },
      tapPolicy: "endcap_and_filltie",
      endcapLeft: "syn_endcap_l",
      endcapRight: "syn_endcap_r",
    }),
  },
  // lowest-metal pins, horizontal first route layer, cells that tie themselves
  self: {
    pdkId: "ihp-sg13g2",
    pinW: 210,
    pinY: [700, 3000],
    cfg: baseCfg({
      site: { name: "CoreSite", width: 480, height: 3780 },
      routeLayers: [
        { layer: "MET2", direction: "H", pitch: 420, width: 200, offset: 210 },
        { layer: "MET3", direction: "V", pitch: 480, width: 200, offset: 240 },
      ],
      powerGrid: { railLayer: "MET1", railWidth: 440, strapLayers: ["MET4"], strapWidth: 2000, strapPitch: 60000, vddName: "VDD", vssName: "VSS" },
      tapPolicy: "self_tapped",
    }),
  },
};

const pdkWith = (s: Stack): Pdk => {
  const pdk = loadPdk(s.pdkId);
  return { ...pdk, layout: { ...pdk.layout!, stdCells: s.cfg } };
};

const um = (nm: number) => (nm / 1000).toFixed(3);
const rect = (layer: string, b: Box) => `        RECT ${um(b.x1)} ${um(b.y1)} ${um(b.x2)} ${um(b.y2)} ;`;

/** A cell of `sites` sites with signal pins at the given site columns (centred on the vertical track grid). */
function macro(s: Stack, pdk: Pdk, name: string, cls: string, sites: number, pins: [string, number, string][], extra = ""): string {
  const W = sites * s.cfg.site.width, H = s.cfg.site.height;
  const L = (l: string) => pdk.layout!.layers[l].name;
  const rw = s.cfg.powerGrid.railWidth / 2;
  const lines = [`MACRO ${name}`, `  CLASS ${cls} ;`, `  ORIGIN 0 0 ;`, `  SIZE ${um(W)} BY ${um(H)} ;`, `  SYMMETRY X Y ;`, `  SITE ${s.cfg.site.name} ;`];
  for (const [pin, col, dir] of pins) {
    const cx = (col + 0.5) * s.cfg.site.width;
    lines.push(`  PIN ${pin}`, `    DIRECTION ${dir} ;`, `    USE SIGNAL ;`, `    PORT`, `      LAYER ${L(s.cfg.pinAccessLayer)} ;`, rect("", { x1: cx - s.pinW / 2, y1: s.pinY[0], x2: cx + s.pinW / 2, y2: s.pinY[1] }), `    END`, `  END ${pin}`);
  }
  const rail = L(s.cfg.powerGrid.railLayer);
  lines.push(`  PIN ${s.cfg.powerGrid.vddName}`, `    DIRECTION INOUT ;`, `    USE POWER ;`, `    SHAPE ABUTMENT ;`, `    PORT`, `      LAYER ${rail} ;`, rect("", { x1: 0, y1: H - rw, x2: W, y2: H + rw }), `    END`, `  END ${s.cfg.powerGrid.vddName}`);
  lines.push(`  PIN ${s.cfg.powerGrid.vssName}`, `    DIRECTION INOUT ;`, `    USE GROUND ;`, `    PORT`, `      LAYER ${rail} ;`, rect("", { x1: 0, y1: -rw, x2: W, y2: rw }), `    END`, `  END ${s.cfg.powerGrid.vssName}`);
  if (s.cfg.powerGrid.bulkVddName) lines.push(`  PIN ${s.cfg.powerGrid.bulkVddName}`, `    DIRECTION INOUT ;`, `    USE POWER ;`, `  END ${s.cfg.powerGrid.bulkVddName}`);
  if (extra) lines.push(extra);
  lines.push(`END ${name}`);
  return lines.join("\n");
}

function libraryLef(s: Stack, pdk: Pdk): string {
  const route = pdk.layout!.layers[s.cfg.firstRouteLayer].name;
  const H = s.cfg.site.height;
  const parts = [
    `VERSION 5.8 ;`,
    `BUSBITCHARS "[]" ;`,
    `UNITS\n  DATABASE MICRONS 1000 ;\nEND UNITS`,
    `SITE ${s.cfg.site.name}\n  CLASS CORE ;\n  SIZE ${um(s.cfg.site.width)} BY ${um(H)} ;\nEND ${s.cfg.site.name}`,
    macro(s, pdk, "syn_inv_1", "CORE", 3, [["A", 0, "INPUT"], ["Y", 2, "OUTPUT"]]),
    macro(s, pdk, "syn_nand2_1", "CORE", 4, [["A", 0, "INPUT"], ["B", 1, "INPUT"], ["Y", 3, "OUTPUT"]]),
    macro(s, pdk, "syn_tiehi", "CORE TIEHIGH", 2, [["HI", 1, "OUTPUT"]]),
    // its first routing layer is obstructed across the whole cell: no pin can be reached
    macro(s, pdk, "syn_blocked_1", "CORE", 3, [["A", 1, "INPUT"]], `  OBS\n    LAYER ${route} ;\n${rect("", { x1: 0, y1: 0, x2: 3 * s.cfg.site.width, y2: H })}\n  END`),
    macro(s, pdk, "syn_fill_1", "CORE SPACER", 1, []),
    macro(s, pdk, "syn_fill_2", "CORE SPACER", 2, []),
    macro(s, pdk, "syn_tap_1", "CORE WELLTAP", 1, []),
    macro(s, pdk, "syn_endcap_l", "ENDCAP PRE", 1, []),
    macro(s, pdk, "syn_endcap_r", "ENDCAP POST", 1, []),
    `END LIBRARY`,
  ];
  return parts.join("\n");
}

function setup(key: keyof typeof STACKS): { s: Stack; pdk: Pdk; lib: StdCellLibrary; table: PinAccessTable } {
  const s = STACKS[key];
  const pdk = pdkWith(s);
  const lib = buildStdCellLibrary(libraryLef(s, pdk), s.cfg, pdk);
  return { s, pdk, lib, table: generatePinAccessTable(lib, pdk) };
}

// ---------- LEF ----------

test("parseLefMacros reads every macro of a standard-cell LEF, and parseLef is the same reader", () => {
  const s = STACKS.li;
  const pdk = pdkWith(s);
  const text = libraryLef(s, pdk);
  const macros = parseLefMacros(text);
  assert.deepEqual(macros.map((m) => m.name), ["syn_inv_1", "syn_nand2_1", "syn_tiehi", "syn_blocked_1", "syn_fill_1", "syn_fill_2", "syn_tap_1", "syn_endcap_l", "syn_endcap_r"]);
  assert.deepEqual(parseLef(text), macros);
  const nand = macros[1];
  assert.equal(nand.cellClass, "CORE");
  assert.deepEqual(nand.symmetry, ["X", "Y"]);
  assert.equal(nand.site, "core");
  assert.deepEqual(nand.size, { width: 1.84, height: 2.72 });
  assert.deepEqual(nand.pins.map((p) => [p.name, p.direction, p.use]), [["A", "INPUT", "SIGNAL"], ["B", "INPUT", "SIGNAL"], ["Y", "OUTPUT", "SIGNAL"], ["VPWR", "INOUT", "POWER"], ["VGND", "INOUT", "GROUND"], ["VPB", "INOUT", "POWER"]]);
  assert.equal(nand.pins[3].shape, "ABUTMENT");
  assert.deepEqual(nand.pins[0].ports, [{ layer: "li1", x1: 0.145, y1: 0.4, x2: 0.315, y2: 1.3 }]);
  assert.equal(macros[3].obs.length, 1);
  assert.equal(macros[3].obs[0].layer, "met1");
  assert.equal(macros[6].cellClass, "CORE WELLTAP");
});

test("buildStdCellLibrary maps the LEF onto the package's layers, sizes in nm and sites, roles and a stable hash", () => {
  const { s, pdk, lib } = setup("li");
  const inv = lib.cells.find((c) => c.name === "syn_inv_1")!;
  assert.equal(inv.width, 1380);
  assert.equal(inv.sites, 3);
  assert.deepEqual(inv.pins.find((p) => p.name === "A")!.shapes, [{ layer: "MET1", x1: 145, y1: 400, x2: 315, y2: 1300 }]);
  assert.equal(inv.pins.find((p) => p.name === "VPWR")!.signal, false);
  const roles = Object.fromEntries(lib.cells.map((c) => [c.name, c.role]));
  assert.deepEqual(roles, { syn_blocked_1: "logic", syn_endcap_l: "endcap", syn_endcap_r: "endcap", syn_fill_1: "fill", syn_fill_2: "fill", syn_inv_1: "logic", syn_nand2_1: "logic", syn_tap_1: "tap", syn_tiehi: "tie_hi" });
  assert.deepEqual(lib.cells.map((c) => c.name), [...lib.cells.map((c) => c.name)].sort());
  assert.match(lib.cellLibraryHash, /^[0-9a-f]{64}$/);
  assert.equal(buildStdCellLibrary(libraryLef(s, pdk), s.cfg, pdk).cellLibraryHash, lib.cellLibraryHash);
  // a cell of the wrong height is skipped with why; an unmapped layer warns
  const odd = libraryLef(s, pdk).replace("END LIBRARY", `MACRO syn_tall\n  CLASS CORE ;\n  SIZE 0.460 BY 5.440 ;\nEND syn_tall\nMACRO syn_odd\n  CLASS CORE ;\n  SIZE 0.460 BY 2.720 ;\n  OBS\n    LAYER mystery ;\n    RECT 0 0 0.1 0.1 ;\n  END\nEND syn_odd\nEND LIBRARY`);
  const lib2 = buildStdCellLibrary(odd, s.cfg, pdk);
  assert.match(lib2.skipped.find((k) => k.cell === "syn_tall")!.reason, /not one core site/);
  assert.ok(lib2.warnings.some((w) => /syn_odd uses LEF layer mystery/.test(w)));
  assert.notEqual(lib2.cellLibraryHash, lib.cellLibraryHash);
});

// ---------- pin access ----------

const entry = (t: PinAccessTable, cell: string, o = "N") => t.entries.find((e) => e.cell === cell && e.orientation === o);

/** Every pattern's points are mutually clear and clear of the cell's obstacles, at the package's spacing. */
function assertPatternsLegal(pdk: Pdk, t: PinAccessTable) {
  const rules = deriveRules(pdk);
  const gap = (a: Box, b: Box) => {
    const dx = Math.max(0, b.x1 - a.x2, a.x1 - b.x2), dy = Math.max(0, b.y1 - a.y2, a.y1 - b.y2);
    return Math.sqrt(dx * dx + dy * dy);
  };
  for (const e of t.entries) {
    assert.ok(e.patterns.length >= 1 && e.patterns.length <= 3, `${e.cell} ${e.orientation}: 1..3 patterns`);
    const keys = new Set(e.patterns.map((p) => JSON.stringify(p.points.map((q) => [q.x, q.y, q.extension]))));
    assert.equal(keys.size, e.patterns.length, `${e.cell} ${e.orientation}: patterns differ`);
    for (const p of e.patterns) {
      for (let i = 0; i < p.points.length; i++) {
        const a = p.points[i];
        assert.ok(a.pad.x1 >= 0 && a.pad.x2 <= e.width && a.pad.y1 >= 0 && a.pad.y2 <= e.height, "landing inside the cell");
        assert.ok((a.pad.x2 - a.pad.x1) * (a.pad.y2 - a.pad.y1) >= (rules.minArea[t.firstRouteLayer] ?? 0), "landing has the minimum area");
        for (const b of p.points.slice(i + 1)) {
          assert.ok(gap(a.cut, b.cut) >= rules.minSpacing[t.accessViaLayer]!, `${e.cell} cuts ${a.pin}/${b.pin}`);
          assert.ok(gap(a.pad, b.pad) >= rules.minSpacing[t.firstRouteLayer]!, `${e.cell} landings ${a.pin}/${b.pin}`);
        }
        for (const o of e.obstacles) if (o.layer === t.firstRouteLayer) assert.ok(gap(a.pad, o) >= rules.minSpacing[t.firstRouteLayer]!, `${e.cell} landing ${a.pin} clear of the cell's metal`);
      }
    }
  }
}

for (const key of Object.keys(STACKS) as (keyof typeof STACKS)[]) {
  test(`pin access on the ${key} stack: min-area landings, mutually legal patterns, the blocked cell dropped, a stable hash`, () => {
    const { s, pdk, table } = setup(key);
    const rules = deriveRules(pdk);
    // every orientation of every reachable cell
    for (const c of ["syn_inv_1", "syn_nand2_1", "syn_tiehi"]) for (const o of ["N", "FN", "FS", "S"]) assert.ok(entry(table, c, o), `${c} ${o}`);
    assert.deepEqual(table.noAccessCells, ["syn_endcap_l", "syn_endcap_r", "syn_fill_1", "syn_fill_2", "syn_tap_1"]);
    // the min-area extension along the track
    const minArea = rules.minArea.MET2!;
    const cut = rules.cutSize!.VIA1!;
    const enc = rules.minEnclosure.filter((r) => r.inner === "VIA1" && r.outer.includes("MET2")).reduce((m, r) => Math.max(m, r.ends ?? r.value), 0);
    const plainLanding = (cut + 2 * enc) * Math.max(...table.entries[0].patterns[0].points.map((p) => (s.cfg.routeLayers[0].direction === "H" ? p.pad.y2 - p.pad.y1 : p.pad.x2 - p.pad.x1)));
    assert.ok(plainLanding < minArea, "the plain landing is under the minimum area, so it must be extended");
    const pts = table.entries.flatMap((e) => e.patterns.flatMap((p) => p.points));
    assert.ok(pts.every((p) => p.extension !== "none"));
    assert.ok(pts.every((p) => p.onTrack), "every point is on a track");
    const horizontal = s.cfg.routeLayers[0].direction === "H";
    // the router's via up from the landing: on a cross track, its landing as wide as routerStack draws it
    const { layers: rls } = routerStack(pdk, s.cfg.routeLayers[s.cfg.routeLayers.length - 1].layer);
    const cross = s.cfg.routeLayers.find((l) => l.direction !== s.cfg.routeLayers[0].direction)!;
    const upHalf = rls[0].padAlong / 2;
    for (const p of pts) {
      const across = horizontal ? p.pad.y2 - p.pad.y1 : p.pad.x2 - p.pad.x1;
      const along = horizontal ? p.pad.x2 - p.pad.x1 : p.pad.y2 - p.pad.y1;
      const [lo, hi] = horizontal ? [p.pad.x1, p.pad.x2] : [p.pad.y1, p.pad.y2];
      const off = cross.offset ?? cross.pitch / 2;
      const ups: number[] = [];
      for (let t = off + Math.ceil((lo - off) / cross.pitch) * cross.pitch; t <= hi; t += cross.pitch) if (t - upHalf >= lo && t + upHalf <= hi) ups.push(t);
      assert.ok(ups.length > 0, "the landing holds the via up on a cross track");
      const minimal = Math.ceil(minArea / across / 5) * 5;
      assert.ok(along * across >= minArea, "the landing has the minimum area");
      assert.ok(along === minimal || along < minimal + 2 * upHalf + 10, "extended exactly to the minimum area (on the grid), or just enough more to hold the via up");
      const t = horizontal ? p.y : p.x;
      assert.equal((t - table.track.offset) % table.track.pitch, 0, "the cut sits on a track");
    }
    assertPatternsLegal(pdk, table);
    assert.ok(table.entries.some((e) => e.patterns.length === 3), "three patterns where the cell has room for them");
    // the deliberately unaccessible cell is dropped in every orientation with what to do
    const drops = table.droppedCells.filter((d) => d.cell === "syn_blocked_1");
    assert.deepEqual(drops.map((d) => d.orientation), ["N", "FN", "FS", "S"]);
    assert.equal(drops[0].pin, "A");
    assert.match(drops[0].reason, /syn_blocked_1 \(N\): pin A cannot be reached: .* clear of its obstructions\. Leave syn_blocked_1 out of layout\.stdCells\.qualifiedCells/);
    assert.equal(table.entries.filter((e) => e.cell === "syn_blocked_1").length, 0);
    // deterministic
    const again = generatePinAccessTable(buildStdCellLibrary(libraryLef(s, pdk), s.cfg, pdk), pdk);
    assert.equal(again.hash, table.hash);
    assert.equal(pinAccessTableHash(table), table.hash);
    assert.match(table.hash, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(again), JSON.stringify(table));
    const moved = generatePinAccessTable(buildStdCellLibrary(libraryLef({ ...s, pinY: [s.pinY[0] + 5, s.pinY[1]] }, pdk), s.cfg, pdk), pdk);
    assert.notEqual(moved.hash, table.hash, "a moved pin changes the hash");
  });
}

test("the local-interconnect stack's landing is lengthened +, - and centred, each a separate option", () => {
  const { table } = setup("li");
  const inv = entry(table, "syn_inv_1")!;
  const exts = new Set(inv.patterns.flatMap((p) => p.points.map((q) => q.extension)));
  assert.ok(exts.size >= 2, `several extensions kept: ${[...exts]}`);
  // mirrored left-right the points mirror too
  const fn = entry(table, "syn_inv_1", "FN")!;
  const a = inv.patterns[0].points.find((p) => p.pin === "A")!;
  assert.ok(fn.patterns.some((p) => p.points.some((q) => q.pin === "A" && q.cut.x1 === inv.width - a.cut.x2 && q.cut.y1 === a.cut.y1)));
  const fs = entry(table, "syn_inv_1", "FS")!;
  assert.ok(fs.patterns.every((p) => p.points.every((q) => q.cut.y1 >= inv.height - 1300 && q.cut.y2 <= inv.height - 400)), "flipped top to bottom");
});

// ---------- row-level selection ----------

/** A hand-made table: cell L with patterns near its right edge or not, cell R with patterns near its left edge or not. */
function handTable(): PinAccessTable {
  const pt = (pin: string, x1: number, x2: number): PinAccessPoint => ({ pin, x: (x1 + x2) / 2, y: 510, onTrack: true, extension: "none", cut: { x1: (x1 + x2) / 2 - 85, y1: 425, x2: (x1 + x2) / 2 + 85, y2: 595 }, pad: { x1, y1: 395, x2, y2: 625 }, score: 0 });
  const pat = (index: number, score: number, p: PinAccessPoint, w: number): PinAccessPattern => ({ index, score, points: [p], left: p.pad.x1, right: w - p.pad.x2 });
  const e = (cell: string, patterns: PinAccessPattern[]): PinAccessEntry => ({ cell, orientation: "N", width: 920, height: 2720, patterns, obstacles: [] });
  const body: Omit<PinAccessTable, "hash"> = {
    schema: 1,
    libraryName: "hand",
    cellLibraryHash: "x",
    pinAccessLayer: "MET1",
    accessViaLayer: "VIA1",
    firstRouteLayer: "MET2",
    track: { direction: "H", pitch: 340, offset: 170 },
    siteWidth: 460,
    entries: [
      // L: the best pattern hugs the right edge; the other keeps away from it
      e("L", [pat(0, 100, pt("Y", 540, 910), 920), pat(1, 50, pt("Y", 300, 670), 920)]),
      // R: the best pattern hugs the left edge; the other keeps away from it
      e("R", [pat(0, 100, pt("A", 10, 380), 920), pat(1, 40, pt("A", 250, 620), 920)]),
      // T: one pattern only, at both edges
      e("T", [pat(0, 100, pt("A", 10, 910), 920)]),
    ],
    noAccessCells: ["F"],
    droppedCells: [],
  };
  return { ...body, hash: pinAccessTableHash(body) };
}

test("selectRowPinPatterns resolves a boundary clash by taking another pattern on one neighbour", () => {
  const pdk = loadPdk("sky130");
  const rules = deriveRules(pdk);
  const t = handTable();
  const r = selectRowPinPatterns([{ instName: "u1", cell: "L", x: 0, orientation: "N" }, { instName: "u2", cell: "R", x: 920, orientation: "N" }], t, rules);
  assert.ok(r.ok);
  // best pair (0, 0) clashes (gap 20 nm); (0, 1) scores 140, (1, 0) scores 150: the DP takes the best legal one
  assert.deepEqual(r.choices.map((c) => c.pattern), [1, 0]);
  assert.equal(r.score, 150);
  assert.deepEqual(r.choices[1].points[0].pad, { x1: 930, y1: 395, x2: 1300, y2: 625 }, "moved to the row");
  // a filler between them is transparent but its width separates them: both best patterns fit
  const spaced = selectRowPinPatterns([{ instName: "u1", cell: "L", x: 0, orientation: "N" }, { instName: "f", cell: "F", x: 920, orientation: "N" }, { instName: "u2", cell: "R", x: 1380, orientation: "N" }], t, rules);
  assert.ok(spaced.ok);
  assert.deepEqual(spaced.choices.map((c) => c.pattern), [0, -1, 0]);
});

test("selectRowPinPatterns reports the clashing pair with what to do when every pattern collides", () => {
  const rules = deriveRules(loadPdk("sky130"));
  const t = handTable();
  const r = selectRowPinPatterns([{ instName: "u1", cell: "R", x: 0, orientation: "N" }, { instName: "u2", cell: "T", x: 920, orientation: "N" }, { instName: "u3", cell: "T", x: 1840, orientation: "N" }], t, rules);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.conflict.leftInst, "u2");
  assert.equal(r.conflict.rightInst, "u3");
  assert.match(r.conflict.reason, /Every pin-access pattern of u2 \(T, N\) clashes with every one of u3 \(T, N\).*MET2 landings of pins A and A closer than 140 nm/);
  assert.match(r.conflict.fix, /one-site \(460 nm\) filler between u2 and u3/);
  // a cell missing from the table is named too
  const missing = selectRowPinPatterns([{ instName: "u9", cell: "nope", x: 0, orientation: "N" }], t, rules);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.conflict.fix, /Replace u9 with a qualified cell/);
});

test("selectRowPinPatterns keeps landings clear of the row's fixed shapes (a strap's via stack): another pattern, else the cell to move", () => {
  const rules = deriveRules(loadPdk("sky130"));
  const t = handTable();
  // A Metal2 pad of the power grid 60 nm right of L's best landing (540..910): too near it, not the other (300..670).
  const pad = { layer: "MET2" as const, x1: 970, y1: 300, x2: 1500, y2: 700 };
  const r = selectRowPinPatterns([{ instName: "u1", cell: "L", x: 0, orientation: "N" }], t, rules, [pad]);
  assert.ok(r.ok);
  assert.deepEqual(r.choices.map((c) => c.pattern), [1]);
  // The same pad over every landing of T: the cell itself has to move, and the conflict says so.
  const all = selectRowPinPatterns([{ instName: "u1", cell: "L", x: 0, orientation: "N" }, { instName: "u2", cell: "T", x: 920, orientation: "N" }], t, rules, [{ ...pad, x1: 1200, x2: 1400 }]);
  assert.equal(all.ok, false);
  if (all.ok) return;
  assert.equal(all.conflict.fixed, true);
  assert.equal(all.conflict.rightInst, "u2");
  assert.match(all.conflict.reason, /Every pin-access pattern of u2 \(T, N\) comes too near the power grid: the MET2 landing of pin A closer than \d+ nm/);
  // A cut of the grid's on the access via layer counts against the landings' cuts, the far one not at all.
  const cut = selectRowPinPatterns([{ instName: "u1", cell: "L", x: 0, orientation: "N" }], t, rules, [{ layer: "VIA1", x1: 860, y1: 425, x2: 1030, y2: 595 }]);
  assert.ok(cut.ok);
  assert.deepEqual(cut.choices.map((c) => c.pattern), [1]);
  assert.deepEqual(selectRowPinPatterns([{ instName: "u1", cell: "L", x: 0, orientation: "N" }], t, rules, [{ ...pad, x1: 9000, x2: 9500 }]), selectRowPinPatterns([{ instName: "u1", cell: "L", x: 0, orientation: "N" }], t, rules));
});

test("selectRowPinPatterns on generated tables: abutting inverters and nand gates in every stack", () => {
  for (const key of Object.keys(STACKS) as (keyof typeof STACKS)[]) {
    const { pdk, lib, table } = setup(key);
    const w = (n: string) => lib.cells.find((c) => c.name === n)!.width;
    const row = [];
    let x = 0;
    for (const [cell, o] of [["syn_inv_1", "N"], ["syn_inv_1", "N"], ["syn_nand2_1", "FN"], ["syn_tiehi", "N"], ["syn_inv_1", "FN"]] as const) {
      row.push({ instName: `u${row.length}`, cell, x, orientation: o });
      x += w(cell);
    }
    const r = selectRowPinPatterns(row, table, deriveRules(pdk));
    assert.ok(r.ok, `${key}: ${r.ok ? "" : r.conflict.reason}`);
  }
});

// ---------- Phase 0 qualification layout ----------

const emptyCircuit = (name: string): Circuit => ({ format: "latchworks.circuit/0", name, ground: "0", instances: [], analyses: [] }) as unknown as Circuit;
const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

for (const key of Object.keys(STACKS) as (keyof typeof STACKS)[]) {
  test(`row qualification layout on the ${key} stack (${STACKS[key].cfg.tapPolicy}): every cell in every orientation, DRC-clean, hierarchical LVS job`, () => {
    const { s, pdk, lib, table } = setup(key);
    const q = buildRowQualificationLayout(lib, pdk, { table });
    assert.deepEqual(q.conflicts, []);
    const duts = q.placements.filter((p) => p.dut);
    for (const c of ["syn_inv_1", "syn_nand2_1", "syn_tiehi"]) assert.deepEqual(duts.filter((p) => p.cell === c).map((p) => p.orientation).sort(), ["FN", "FS", "N", "S"], c);
    assert.ok(!q.placements.some((p) => p.cell === "syn_blocked_1"), "the dropped cell is left out");
    assert.ok(q.notes.some((n) => /syn_blocked_1 was dropped/.test(n)));
    // each cell under test sits between two abutting neighbours in its row
    for (const d of duts) {
      const row = q.placements.filter((p) => p.row === d.row).sort((a, b) => a.x - b.x);
      const i = row.indexOf(d);
      const w = (n: string) => lib.cells.find((c) => c.name === n)!.width;
      assert.equal(row[i - 1].x + w(row[i - 1].cell), d.x);
      assert.equal(row[i + 1].x, d.x + w(d.cell));
      // upright rows carry N/FN, flipped rows FS/S
      assert.equal(d.row % 2 === 1, d.orientation === "FS" || d.orientation === "S");
    }
    // the tap policy
    const roles = q.placements.map((p) => p.role);
    if (s.cfg.tapPolicy === "periodic") {
      for (let r = 0; r < q.rows; r++) {
        const taps = q.placements.filter((p) => p.row === r && p.role === "tap").map((p) => p.x).sort((a, b) => a - b);
        assert.ok(taps.length >= 2);
        for (let k = 1; k < taps.length; k++) assert.ok(taps[k] - taps[k - 1] <= s.cfg.tapPitchNm!, `row ${r}: taps within the pitch`);
      }
    } else assert.ok(!roles.includes("tap"));
    if (s.cfg.tapPolicy === "endcap_and_filltie") {
      for (let r = 0; r < q.rows; r++) {
        const row = q.placements.filter((p) => p.row === r).sort((a, b) => a.x - b.x);
        assert.equal(row[0].cell, "syn_endcap_l");
        assert.equal(row[row.length - 1].cell, "syn_endcap_r");
      }
    } else assert.ok(!roles.includes("endcap"));
    // rows of one width, rails on every boundary
    const rowEnd = (r: number) => Math.max(...q.placements.filter((p) => p.row === r).map((p) => p.x + lib.cells.find((c) => c.name === p.cell)!.width));
    for (let r = 1; r < q.rows; r++) assert.equal(rowEnd(r), rowEnd(0));
    assert.equal(q.layout.shapes.filter((x) => x.role === "rail").length, q.rows + 1);
    assert.deepEqual(q.layout.ports.sort(), [s.cfg.powerGrid.vddName, s.cfg.powerGrid.vssName].sort());
    // bulk pins go to the one supply
    if (s.cfg.powerGrid.bulkVddName) assert.ok(q.layout.refs!.every((r) => !r.nets?.VPB || r.nets.VPB === "VPWR"));
    // access shapes drawn for every pin of every placed cell
    const pinsPlaced = q.placements.reduce((n, p) => n + lib.cells.find((c) => c.name === p.cell)!.pins.filter((x) => x.signal).length, 0);
    const supplies = [s.cfg.powerGrid.vddName, s.cfg.powerGrid.vssName];
    assert.equal(q.layout.shapes.filter((x) => x.layer === "VIA1" && !supplies.includes(x.net!)).length, pinsPlaced);
    // the built-in DRC passes
    const drc = runDrc(q.layout);
    assert.deepEqual(drc.map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
    // negative control: one landing slid onto its neighbour's in the row is caught
    const pads = q.layout.shapes.filter((x) => x.layer === "MET2" && x.role === "route");
    const [p0, p1] = [pads[0], pads.find((p) => p.net !== pads[0].net && p.y1 === pads[0].y1 && p.x1 > pads[0].x2)!];
    const bad = { ...q.layout, shapes: q.layout.shapes.map((x) => (x === p1 ? { ...x, x1: p0.x2 + 20, x2: p0.x2 + 20 + (p1.x2 - p1.x1) } : x)) };
    assert.ok(runDrc(bad).some((v) => v.rule === "spacing" && v.layer === "MET2"), "a crowded landing fails the DRC");
    // cells kept whole for hierarchical LVS
    assert.ok(Object.values(q.layout.library!).every((c) => c.hierarchicalLvs && c.foundry?.hierarchicalLvs));
    const used = [...new Set(q.placements.map((p) => p.cell))].sort();
    provideFoundryGds(pdk.id, s.cfg.gds, writeGds({
      name: "syn",
      userUnit: 0.001,
      dbUnit: 1e-9,
      modified: new Date(0),
      cells: lib.cells.map((c) => ({ name: c.name, boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: c.width, y2: 200 }] })),
    }));
    const check = pdk.layout!.signoff!.netgen ? "lvs-netgen" : "lvs-klayout";
    const job = buildSignoffJob(check, { pdk, layout: q.layout, circuit: emptyCircuit(q.layout.name) });
    assert.deepEqual([...(job.hierarchical ?? [])].sort(), used);
    const gds = readGds(b64(job.files.find((f) => f.name.endsWith(".gds"))!.base64!));
    for (const c of used) assert.ok(gds.cells.some((x) => x.name === c), `${c} kept as a structure`);
    const top = gds.cells.find((c) => c.name === q.layout.name)!;
    assert.equal(top.refs?.length, q.placements.length, "the top places every cell by reference");
    // DRC jobs stay flat
    const drcJob = buildSignoffJob(pdk.layout!.signoff!.magic ? "drc-magic" : "drc-klayout", { pdk, layout: q.layout });
    assert.equal(drcJob.hierarchical, undefined);
  });
}

test("end caps with a tie filler (tapCell): the row starts on its end cap, tie fillers at most tapPitchNm apart up to the far one, DRC-clean", () => {
  const s: Stack = { ...STACKS.endcap, cfg: { ...STACKS.endcap.cfg, tapCell: "syn_tap_1", tapPitchNm: 6000 } };
  const pdk = pdkWith(s);
  const lib = buildStdCellLibrary(libraryLef(s, pdk), s.cfg, pdk);
  const q = buildRowQualificationLayout(lib, pdk, { table: generatePinAccessTable(lib, pdk) });
  const width = (n: string) => lib.cells.find((c) => c.name === n)!.width;
  for (let r = 0; r < q.rows; r++) {
    const row = q.placements.filter((p) => p.row === r).sort((a, b) => a.x - b.x);
    assert.equal(row[0].cell, "syn_endcap_l");
    assert.equal(row[1].cell, "syn_tap_1", "a tie filler right after the end cap");
    assert.equal(row[row.length - 1].cell, "syn_endcap_r");
    const ties = row.filter((p) => p.cell === "syn_tap_1").map((p) => p.x);
    assert.ok(ties.length >= 2, `row ${r}: ties along it`);
    for (let k = 1; k < ties.length; k++) assert.ok(ties[k] - ties[k - 1] <= s.cfg.tapPitchNm!, `row ${r}: ties within the pitch`);
    assert.ok(row[row.length - 1].x - ties[ties.length - 1] <= s.cfg.tapPitchNm!, `row ${r}: the last tie within the pitch of the end`);
    assert.equal(row[row.length - 1].x + width("syn_endcap_r") - row[0].x, row.reduce((n, p) => n + width(p.cell), 0), "abutting");
  }
  assert.deepEqual(runDrc(q.layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  // a tie filler without its pitch is refused with what to do
  const noPitch = { ...s.cfg, tapPitchNm: undefined };
  const p2 = { ...pdk, layout: { ...pdk.layout!, stdCells: noPitch } };
  assert.throws(() => buildRowQualificationLayout(buildStdCellLibrary(libraryLef(s, pdk), noPitch, p2), p2), /endcap_and_filltie tap policy needs layout\.stdCells\.tapPitchNm/);
});

test("rails below the first routing layer: fillers under the straps' via stacks, so no pin landing meets their pads", () => {
  const { s, pdk, lib, table } = setup("self");
  const q = buildRowQualificationLayout(lib, pdk, { table });
  const pg = s.cfg.powerGrid;
  // The stacks from the Metal1 rails to the Metal4 straps leave Metal2 pads on the rails.
  const stackPads = q.layout.shapes.filter((x) => x.layer === s.cfg.firstRouteLayer && (x.net === pg.vddName || x.net === pg.vssName));
  assert.ok(stackPads.length > 0);
  const width = (n: string) => lib.cells.find((c) => c.name === n)!.width;
  for (const p of q.placements.filter((x) => lib.cells.find((c) => c.name === x.cell)!.pins.some((pin) => pin.signal))) {
    for (const pad of stackPads) assert.ok(p.x >= pad.x2 || p.x + width(p.cell) <= pad.x1, `${p.instName} (${p.cell}) is clear of the strap at ${pad.x1}..${pad.x2}`);
  }
  for (let r = 0; r < q.rows; r++) {
    const row = q.placements.filter((p) => p.row === r).sort((a, b) => a.x - b.x);
    assert.equal(row[0].role, "fill");
    assert.equal(row[row.length - 1].role, "fill");
  }
  assert.deepEqual(runDrc(q.layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
});

test("a ready schematic netlist goes to each deck in its form: Netgen gets the package's subcircuit calls, KLayout the elements and the hierarchical run mode", () => {
  const { pdk, lib, table } = setup("self");
  const q = buildRowQualificationLayout(lib, pdk, { table, cells: ["syn_inv_1"] });
  const cdl = [...new Set(q.placements.map((p) => p.cell))].map((c) => `.SUBCKT ${c} ${c === "syn_inv_1" ? "Y A VDD VSS" : "VDD VSS"}${c === "syn_inv_1" ? "\nMN0 Y A VSS VSS sg13_lv_nmos m=1 w=640.00n l=130.00n ng=1\nMP0 Y A VDD VDD sg13_lv_pmos m=1 w=1.12u l=130.00n ng=1\nDD1 VSS A dantenna m=1 w=780n l=780n a=608.4f p=3.12u" : ""}\n.ENDS`).join("\n");
  const netlist = `${cdl}\n${layoutStdCellCdl(q.layout, cdl)}`;
  const text = (job: ReturnType<typeof buildSignoffJob>) => job.files.find((f) => f.name === "schematic.spice")!.text!;
  const ng = text(buildSignoffJob("lvs-netgen", { pdk, layout: q.layout, schematicNetlist: netlist }));
  assert.match(ng, /^XMN0 Y A VSS VSS sg13_lv_nmos m=1 w=640\.00n l=130\.00n ng=1$/m);
  assert.match(ng, /^XMP0 Y A VDD VDD sg13_lv_pmos /m);
  // the diode keeps what the package's own line writes (w, l, m): Magic's extraction gives no area or perimeter
  assert.match(ng, /^XDD1 VSS A dantenna m=1 w=780n l=780n$/m);
  const kJob = buildSignoffJob("lvs-klayout", { pdk, layout: q.layout, schematicNetlist: netlist });
  assert.match(text(kJob), /^MN0 Y A VSS VSS sg13_lv_nmos /m);
  assert.match(text(kJob), /^DD1 VSS A dantenna m=1 w=780n l=780n a=608\.4f p=3\.12u$/m);
  const args = kJob.steps[0].args.join(" ");
  assert.match(args, /run_mode=deep/, "the standard cells stay whole: the deck runs hierarchically");
  assert.doesNotMatch(args, /run_mode=flat/);
  // a layout without kept cells keeps the package's flat mode
  const flat = buildSignoffJob("lvs-klayout", { pdk, layout: q.layout, schematicNetlist: netlist, hierarchicalStdCells: false });
  assert.match(flat.steps[0].args.join(" "), /run_mode=flat/);
});

test("the qualification layout refuses a tap policy whose cells the LEF lacks, saying what to do", () => {
  const { s, pdk } = setup("li");
  const lef = libraryLef(s, pdk).replace(/MACRO syn_tap_1[\s\S]*?END syn_tap_1\n/, "");
  const lib = buildStdCellLibrary(lef, s.cfg, pdk);
  assert.throws(() => buildRowQualificationLayout(lib, pdk), /periodic tap policy needs a tap cell \(syn_tap_1\).*Name a cell of the LEF/);
});

// ---------- foundry libraries: direct access, ties, the qualified subset, the powered CDL ----------

test("a pin no track crosses where a via fits gets a landing that runs across to the nearest track, DRC-clean", () => {
  const { s, pdk } = setup("endcap");
  // Pin A centred between two vertical tracks (IHP's a221oi A2, and4 D, xor2 X are drawn so).
  const off = macro(s, pdk, "syn_off_1", "CORE", 3, [["A", 0.5, "INPUT"], ["Y", 2, "OUTPUT"]]);
  const lib = buildStdCellLibrary(libraryLef(s, pdk).replace("END LIBRARY", `${off}\nEND LIBRARY`), s.cfg, pdk);
  const t = generatePinAccessTable(lib, pdk);
  assert.ok(!t.droppedCells.some((d) => d.cell === "syn_off_1"), JSON.stringify(t.droppedCells));
  const route = s.cfg.routeLayers[0];
  const onTrack = (x: number) => (x - route.offset!) % route.pitch === 0;
  for (const o of ["N", "FN", "S", "FS"]) {
    const e = entry(t, "syn_off_1", o);
    if (!e) continue;
    for (const pattern of e.patterns) {
      const a = pattern.points.find((p) => p.pin === "A")!;
      assert.equal(a.onTrack, false, `${o}: A is off every track`);
      // The landing holds a whole wire on a track beside the cut, as the router lands there.
      const tracks = [];
      for (let x = Math.ceil((a.pad.x1 + route.width / 2 - route.offset!) / route.pitch) * route.pitch + route.offset!; x + route.width / 2 <= a.pad.x2; x += route.pitch) tracks.push(x);
      assert.ok(tracks.length && tracks.every(onTrack), `${o}: A's landing ${JSON.stringify(a.pad)} reaches a track`);
      assert.ok(a.pad.x1 <= a.cut.x1 && a.pad.x2 >= a.cut.x2, `${o}: and still covers its cut`);
    }
  }
  const q = buildRowQualificationLayout(lib, pdk, { table: t, cells: ["syn_off_1"] });
  assert.deepEqual(runDrc(q.layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
});

test("a pin drawn only on the first routing layer is reached directly on its own metal, with no cut", () => {
  const { s, pdk } = setup("li");
  const route = pdk.layout!.layers[s.cfg.firstRouteLayer].name;
  // a flop-style reset pin on met1 only: a horizontal bar across the cell, on a met1 track
  const W = 4 * s.cfg.site.width;
  const extra = macro(s, pdk, "syn_dfr_1", "CORE", 4, [["D", 0, "INPUT"]]).replace(
    "  PIN VPWR",
    `  PIN RESET_B\n    DIRECTION INPUT ;\n    USE SIGNAL ;\n    PORT\n      LAYER ${route} ;\n${rect("", { x1: 200, y1: 1630, x2: W - 200, y2: 1780 })}\n    END\n  END RESET_B\n  PIN VPWR`,
  );
  const lef = libraryLef(s, pdk).replace("END LIBRARY", `${extra}\nEND LIBRARY`);
  const lib = buildStdCellLibrary(lef, s.cfg, pdk);
  const t = generatePinAccessTable(lib, pdk);
  assert.ok(!t.droppedCells.some((d) => d.cell === "syn_dfr_1"), JSON.stringify(t.droppedCells));
  const e = entry(t, "syn_dfr_1")!;
  const rst = e.patterns[0].points.find((p) => p.pin === "RESET_B")!;
  assert.equal(rst.direct, true);
  assert.deepEqual(rst.cut, rst.pad);
  // the landing sits inside the pin's bar
  assert.ok(rst.pad.y1 >= 1630 - 1 && rst.pad.y2 <= 1780 + 1 && rst.pad.x1 >= 200);
  const d = e.patterns[0].points.find((p) => p.pin === "D")!;
  assert.ok(!d.direct);
  // the qualification layout draws no cut for it and stays DRC-clean
  const q = buildRowQualificationLayout(lib, pdk, { table: t, cells: ["syn_dfr_1"] });
  const cuts = q.layout.shapes.filter((x) => x.layer === s.cfg.accessViaLayer && /_RESET_B$/.test(x.net ?? ""));
  assert.equal(cuts.length, 0);
  assert.ok(q.layout.shapes.some((x) => x.layer === s.cfg.firstRouteLayer && /_RESET_B$/.test(x.net ?? "")));
  assert.deepEqual(runDrc(q.layout).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
});

test("tieCellPort: the package's named port, else the only output, else the name; usableStdCells adds the role cells", () => {
  const conb = { pins: [{ name: "HI", signal: true, direction: "OUTPUT" }, { name: "LO", signal: true, direction: "OUTPUT" }] } as unknown as StdCellLibrary["cells"][number];
  assert.equal(tieCellPort(conb, "1", {}), "HI");
  assert.equal(tieCellPort(conb, "0", {}), "LO");
  assert.equal(tieCellPort(conb, "0", { tieLoPort: "HI" }), "HI");
  assert.equal(tieCellPort(conb, "1", { tieHiPort: "Z" }), undefined, "a named port the cell lacks");
  const one = { pins: [{ name: "Z", signal: true, direction: "OUTPUT" }] } as unknown as StdCellLibrary["cells"][number];
  assert.equal(tieCellPort(one, "0", {}), "Z");
  const cfg = baseCfg({});
  assert.equal(usableStdCells(cfg), null, "nothing qualified: every cell of the LEF");
  assert.deepEqual(usableStdCells({ ...cfg, qualifiedCells: ["syn_inv_1"], tapCell: "syn_tap_1" }), ["syn_fill_1", "syn_fill_2", "syn_inv_1", "syn_tap_1", "syn_tiehi"]);
  const { s, pdk } = setup("li");
  const only = buildStdCellLibrary(libraryLef(s, pdk), s.cfg, pdk, { cells: ["syn_inv_1", "syn_tap_1"] });
  assert.deepEqual(only.cells.map((c) => c.name).sort(), ["syn_inv_1", "syn_tap_1"]);
});

test("subsetLiberty keeps the library header and the named cells byte for byte, braces in strings and comments ignored", () => {
  const lib = `library (x) {\n  time_unit : "1ns" ;\n  /* cell (fake) { */\n  cell (a) {\n    pin (Y) { function : "(!A)" ; direction : output ; }\n    pin (A) { direction : input ; }\n  }\n  cell (b) {\n    area : 1 ;\n    comment : "a } inside" ;\n  }\n  cell ("c") { area : 2 ; }\n}\n`;
  const r = subsetLiberty(lib, ["a", "c"]);
  assert.deepEqual(r.kept, ["a", "c"]);
  assert.equal(r.dropped, 1);
  assert.doesNotMatch(r.text, /cell \(b\)/);
  assert.match(r.text, /cell \(a\) \{\n    pin \(Y\)/);
  assert.match(r.text, /time_unit : "1ns"/);
  assert.match(r.text, /cell \("c"\)/);
  assert.equal(r.text.trimEnd().at(-1), "}");
  assert.deepEqual(parseLiberty(r.text).cells.map((c) => c.name).sort(), ["a", "c"]);
});

test("layoutStdCellCdl writes the placements in the CDL's pin order; LVS against it is a Magic extraction then Netgen", () => {
  const { s, pdk, lib, table } = setup("li");
  const q = buildRowQualificationLayout(lib, pdk, { table, cells: ["syn_inv_1"] });
  const cdl = [...new Set(q.placements.map((p) => p.cell))].map((c) => `.SUBCKT ${c} ${c === "syn_inv_1" ? "Y A VPB VGND VPWR" : "VGND VPB VPWR"}\n.ENDS`).join("\n");
  const top = layoutStdCellCdl(q.layout, cdl);
  assert.match(top, new RegExp(`^\\.SUBCKT ${q.layout.name} `, "m"));
  const inv = q.placements.find((p) => p.dut)!;
  assert.match(top, new RegExp(`^X${inv.instName} ${inv.instName}_Y ${inv.instName}_A VPWR VGND VPWR syn_inv_1$`, "m"));
  assert.equal(top.split("\n").filter((l) => l.startsWith("X")).length, q.placements.length);
  assert.throws(() => layoutStdCellCdl(q.layout, ".SUBCKT other A\n.ENDS"), /defines no subcircuit for .*Check that the CDL and LEF/);
  const job = buildSignoffJob("lvs-netgen", { pdk, layout: q.layout, schematicNetlist: `${cdl}\n${top}` });
  assert.deepEqual(job.steps.map((st) => st.tool), ["magic", "netgen"]);
  assert.ok(job.files.some((f) => "text" in f && f.text === `${cdl}\n${top}`));
  assert.throws(() => buildSignoffJob("lvs-netgen", { pdk, layout: q.layout, schematicNetlist: cdl }), /no \.subckt/);
  void s;
});

// ---------- purity ----------

test("core/digital-stdcell.ts is pure: no Node or DOM imports, no PDK names, only deterministic Math", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "core", "digital-stdcell.ts"), "utf8");
  const specs = [...src.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1] ?? m[2]);
  assert.ok(specs.length > 0);
  for (const sp of specs) assert.match(sp, /^\.\/[a-z0-9-]+\.ts$/, `relative core import only: ${sp}`);
  assert.doesNotMatch(src, /\b(require|process|window|document|globalThis|Date|performance)\b\s*[.(]/);
  assert.doesNotMatch(src, /sky130|gf180|ihp|sg13|skywater|globalfoundries|tsmc|freepdk|asap7/i);
  const allowed = new Set(["sqrt", "abs", "floor", "ceil", "round", "trunc", "min", "max", "imul", "sign"]);
  const used = [...src.matchAll(/\bMath\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(used.length > 0);
  for (const f of used) assert.ok(allowed.has(f), `Math.${f} is not allowed`);
  assert.doesNotMatch(src, /localeCompare|Math\[/);
});
