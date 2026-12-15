// The KLayout deck reader of test/deck-fill-rules.ts on small decks written in each form the
// installed foundry decks use, a form it cannot follow, and the distance check on boxes, polygons
// and placed structures. The foundry decks themselves are read in test/fill-rules-engine.test.ts.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Pdk } from "../core/pdk.ts";
import { deckFillRules, fillViolations, flatGdsShapes, keepout, writtenLayers } from "./deck-fill-rules.ts";

function deck(files: Record<string, string>, fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "lw-deck-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const brief = (r: ReturnType<typeof deckFillRules>) => r.rules.map((x) => `${x.op} ${x.fill} ${x.other.map((t) => t.join("&")).join(",")} ${x.um}`).sort();

test("IHP's form: get_polygons layers, joined groups, values from the deck's JSON, and a zip loop in one file", () => {
  deck(
    {
      "layers_def.drc": "activ_drw = get_polygons(1, 0)\nactiv_filler = get_polygons(1, 22)\ncont_drw = get_polygons(6, 0)\ngatpoly_drw = get_polygons(5, 0)\nm1 = get_polygons(8, 0)\nm1f = get_polygons(8, 22)\nm2 = get_polygons(10, 0)\nm2f = get_polygons(10, 22)\npwell_block = get_polygons(46, 21)\nnsd_block = get_polygons(7, 21)\n",
      "rules.json": '{ "AFil_c": 1.1, "AFil_c1": 0.42, "MFil_c": 0.42, "AFil_j": 0.25 }',
      "feol/activ.drc": [
        "  # Rule AFil.c: a comment that is not read: activ_filler.sep(cont_drw, 9.um)",
        "  afil_c_g = cont_drw.join(gatpoly_drw)",
        "  afil_c_value = drc_rules['AFil_c'].to_f",
        "  afil_c_l = afil_c_g.sep(activ_filler, afil_c_value.um, euclidian)",
        "  afil_c1_value = drc_rules['AFil_c1'].to_f",
        "  x = activ_drw.join(activ_filler).space(0.21.um, euclidian)",
        "  afil_j_l1 = nsd_block.and(pwell_block)",
        "  afil_j_value = drc_rules['AFil_j'].to_f",
        "  y = afil_j_l1.enclosing(activ_filler, afil_j_value.um, euclidian)",
      ].join("\n"),
      // The same list names in another file stand for other layers there (IHP's density.drc).
      "beol/metal.drc": "  fills = [m1f, m2f]\n  mets = [m1, m2]\n  mfil_c_value = drc_rules['MFil_c'].to_f\n  fills.zip(mets).each_with_index do |(fl, ml), index|\n    l = ml.sep(fl, mfil_c_value.um, euclidian)\n  end\n",
      "density.drc": "  fills = [m2f]\n  mets = [cont_drw]\n",
    },
    (dir) => {
      const r = deckFillRules(dir, new Set(["1/22", "8/22", "10/22"]));
      assert.deepEqual(r.unresolved, []);
      assert.deepEqual(brief(r), ["enclosing 1/22 7/21&46/21 0.25", "sep 1/22 6/0,5/0 1.1", "sep 10/22 10/0 0.42", "sep 8/22 8/0 0.42", "space 1/22 1/0,1/22 0.21"]);
    },
  );
});

test("GF180's form: call(:name, L, D) layers, literal values, and a constant map of hashes read through ctx", () => {
  deck(
    {
      "generic_layers.rb": "extract.call(:comp, 22, 0)\nextract.call(:comp_dummy, 22, 4)\nextract.call(:dualgate, 55, 0)\nextract.call(:metal1_drawn, 34, 0)\nextract.call(:metal1_dummy, 34, 4)\nextract.call(:metal2_drawn, 36, 0)\nextract.call(:metal2_dummy, 36, 4)\nextract.call(:poly2_drawn, 30, 0)\nextract.call(:poly2_dummy, 30, 4)\n" +
        // Another map of the same keys, read elsewhere for other rules: it binds nothing here.
        "METAL_MAP = {\n  0 => { metal_drawn: :poly2_drawn, metal_dummy: :poly2_dummy },\n}.freeze\n",
      "rule_decks/dummy_comp.rb": "  dcf2b = comp_dummy.space(1.9.um, euclidian)\n  dcf4 = comp_dummy.separation(comp, 3.5.um, euclidian)\n  dcf6d = comp_dummy.separation(dualgate, 1.3.um, euclidian)\n",
      "rule_decks/dummy_metal.rb": "def dummy_metal_rules(idx:)\n  metal_dummy = ctx[METAL_MAP_DUMMY[idx][:metal_dummy]]\n  metal_drawn = ctx[METAL_MAP_DUMMY[idx][:metal_drawn]]\n  dm3 = metal_dummy.separation(metal_drawn, 2.um, euclidian)\nend\nMETAL_MAP_DUMMY = {\n  1 => { metal_dummy: 'metal1_dummy', metal_drawn: 'metal1_drawn' },\n  2 => { metal_dummy: 'metal2_dummy', metal_drawn: 'metal2_drawn' }\n}.freeze\n",
      "rule_decks/metal.rb": "  metal_drawn = ctx[METAL_MAP[idx][:metal_drawn]]\n",
    },
    (dir) => {
      const r = deckFillRules(dir, new Set(["22/4", "34/4", "36/4"]));
      assert.deepEqual(r.unresolved, []);
      assert.deepEqual(brief(r), ["separation 22/4 22/0 3.5", "separation 22/4 55/0 1.3", "separation 34/4 34/0 2", "separation 36/4 36/0 2", "space 22/4 22/4 1.9"]);
    },
  );
});

test("a rule on a fill layer in a form the reader does not follow is unresolved, not dropped", () => {
  deck(
    {
      "layers.drc": "fill = get_polygons(1, 22)\nactiv = get_polygons(1, 0)\n",
      "rules.drc": "  a = activ.sized(0.1.um).sep(fill, 1.um, euclidian)\n  b = fill.sep(mystery_layer, 2.um, euclidian)\n  c = fill.sep(activ, unknown_value.um, euclidian)\n  d = activ.sep(other_dummy_thing, 1.um, euclidian)\n",
    },
    (dir) => {
      const r = deckFillRules(dir, new Set(["1/22"]));
      assert.deepEqual(r.rules, []);
      assert.deepEqual(r.unresolved.sort(), ["a = activ.sized(0.1.um).sep(fill, 1.um, euclidian)", "activ.sep(other_dummy_thing, 1.um", "fill.sep(activ, unknown_value.um", "fill.sep(mystery_layer, 2.um"]);
    },
  );
});

test("regions, values and lists are a file's own first; loop variables anywhere in a rule; calls across lines; trailing comments", () => {
  deck(
    {
      "layers.drc": "m1 = get_polygons(8, 0)\nm1f = get_polygons(8, 22)\nm2 = get_polygons(10, 0)\nm2f = get_polygons(10, 22)\ncont_drw = get_polygons(6, 0)\nnsd_block = get_polygons(7, 21)\n",
      "rules.json": '{ "V": 0.7, "W": 9 }',
      // Read before b.drc's, whose `grp` and `v_value` stand for other things there.
      "a.drc": "  grp = m1f.join(cont_drw)\n  v_value = drc_rules['V'].to_f\n  r1 = grp.sep(nsd_block, v_value.um, euclidian)\n",
      "b.drc": "  grp = m1.join(m2)\n  v_value = drc_rules['W'].to_f\n  fills = [m1f, m2f]\n  mets = [m1, m2]\n  fills.zip(mets).each do |fl, ml|\n    r = cont_drw.join(ml).sep(fl, 0.5.um, euclidian)\n  end\n",
      "c.drc": "  y = m1f.sep(\n    m1,\n    0.3.um, euclidian)\n  v = m2f.sep(m2, 0.4.um, euclidian) # m2f.sep(m2, 9.um)\n",
    },
    (dir) => {
      const r = deckFillRules(dir, new Set(["8/22", "10/22"]));
      assert.deepEqual(r.unresolved, []);
      assert.deepEqual(brief(r), ["sep 10/22 10/0 0.4", "sep 10/22 6/0,10/0 0.5", "sep 8/22 6/0,8/0 0.5", "sep 8/22 7/21 0.7", "sep 8/22 8/0 0.3"]);
    },
  );
});

test("a fill named through a region, an overlap with fill, or a chain across lines, in a form not followed, is unresolved", () => {
  deck(
    {
      "layers.drc": "m1 = get_polygons(8, 0)\nm1f = get_polygons(8, 22)\nnsd_block = get_polygons(7, 21)\n",
      "a.drc": [
        "  grp = m1f.join(m1)",
        "  a = grp.sized(0.1.um).sep(m1, 1.um, euclidian)",
        "  b = m1f.and(nsd_block).sep(m1, 1.um, euclidian)",
        "  c = m1f.sized(0.1.um)",
        "    .sep(m1, 2.um, euclidian)",
        "  d = m1.sized(0.2.um).sep(",
        "    grp, 3.um)",
      ].join("\n"),
      // `grp` here is no fill: a call on it in another file is not this file's business.
      "b.drc": "  grp = m1.join(nsd_block)\n  e = grp.sized(0.1.um).sep(m1, 1.um, euclidian)\n",
    },
    (dir) => {
      const r = deckFillRules(dir, new Set(["8/22"]));
      assert.deepEqual(r.rules, []);
      assert.deepEqual(r.unresolved.sort(), [
        "a = grp.sized(0.1.um).sep(m1, 1.um, euclidian)",
        "c = m1f.sized(0.1.um) .sep(m1, 2.um, euclidian)",
        "d = m1.sized(0.2.um).sep( grp, 3.um)",
        "m1f.and(nsd_block).sep(m1, 1.um",
      ]);
    },
  );
});

test("a chain, a region built another way, arithmetic, nested loops, a loop not followed and a name this file assigns otherwise are unresolved; any index name reads", () => {
  deck(
    {
      "layers.drc": "m1 = get_polygons(8, 0)\nm1f = get_polygons(8, 22)\nm2 = get_polygons(10, 0)\nm2f = get_polygons(10, 22)\npoly = get_polygons(5, 0)\n",
      "rules.json": '{ "K": 0.5 }',
      "a.drc": [
        "  a = m1f.edges.sep(m1, 1.um, euclidian)",
        "  b = m1f.merged.space(0.5.um, euclidian)",
        "  grp = m1f.sized(0.1.um)",
        "  c = grp.sep(m1, 1.um, euclidian)",
        "  grp2 = grp.or(m2)",
        "  d = grp2.space(0.5.um, euclidian)",
        "  e = m1f.sep(m1, 1.um + 0.5.um, euclidian)",
        "  fs = [m1f, m2f]",
        "  ms = [m1, m2]",
        "  fs.zip(ms).each do |fl, ml|",
        "    ms.zip(fs).each do |o, x|",
        "      f = fl.sep(o, 1.um, euclidian)",
        "    end",
        "  end",
        "  fs.zip(ms).each_with_index do |(fq, mq), i|",
        "    g = mq.sep(fq, 0.42.um, euclidian)",
        "  end",
      ].join("\n"),
      // c.drc's `v`, `w` and `rg` are not b.drc's: its `v` names a key the JSON lacks, its `w` and `rg` are of another form.
      "b.drc": "  v = drc_rules['K'].to_f\n  w = drc_rules['K'].to_f\n  rg = m1.join(poly)\n",
      "c.drc": "  v = drc_rules['MISSING'].to_f\n  rg = m1.sized(0.1.um)\n  h = rg.sep(m1f, 1.um, euclidian)\n  k = m2f.sep(m2, v.um, euclidian)\n  w = 2 * 0.3\n  k2 = m1f.sep(m1, w.um, euclidian)\n  [m1f].each do |fz|\n    q = m1.sep(fz, 2.um, euclidian)\n  end\n",
    },
    (dir) => {
      const r = deckFillRules(dir, new Set(["8/22", "10/22"]));
      assert.deepEqual(brief(r), ["sep 10/22 10/0 0.42", "sep 8/22 8/0 0.42"]);
      assert.deepEqual(r.unresolved.sort(), [
        "a = m1f.edges.sep(m1, 1.um, euclidian)",
        "b = m1f.merged.space(0.5.um, euclidian)",
        "e = m1f.sep(m1, 1.um + 0.5.um, euclidian)",
        "fl.sep(o, 1.um",
        "grp.sep(m1, 1.um",
        "grp2.space(0.5.um",
        "m1.sep(fz, 2.um",
        "m1f.sep(m1, w.um",
        "m2f.sep(m2, v.um",
        "rg.sep(m1f, 1.um",
      ]);
    },
  );
});

test("the package's keep-out from a GDS layer is the least of everything it writes there", () => {
  const pdk = (keepoutMasks?: Record<string, number>) =>
    ({
      layout: {
        layers: { DIFF: { gds: [1, 0] }, MET1: { gds: [8, 0] } },
        derived: [{ name: "pSD", gds: [1, 0] }],
        devices: { res: { layers: [{ name: "RES", gds: [9, 0] }] } },
        density: { DIFF: { fill: { gds: [1, 22], name: "f", size: 1000, spacing: 1500, keepout: 1000, keepoutLayers: { MET1: 300 }, keepoutMasks } } },
      },
    }) as unknown as Pdk;
  const w = writtenLayers(pdk());
  assert.equal(keepout(w, "1/22", "1/0"), -1, "the drawn layer's keep-out does not cover a mask on its GDS layer");
  assert.equal(keepout(w, "1/22", "8/0"), 300);
  assert.equal(keepout(w, "1/22", "9/0"), -1);
  assert.equal(keepout(w, "1/22", "1/22"), 1500, "the fill's own spacing");
  assert.equal(keepout(w, "1/22", "2/0"), undefined, "nothing written there");
  const w2 = writtenLayers(pdk({ pSD: 800, RES: 2000 }));
  assert.equal(keepout(w2, "1/22", "1/0"), 800);
  assert.equal(keepout(w2, "1/22", "9/0"), 2000);
});

test("the distance check: boxes, a slanted polygon, a placed and turned structure, and an overlap of two layers", () => {
  const fill = { layer: 1, datatype: 22 };
  const cells = [
    {
      name: "top",
      boxes: [
        { ...fill, x1: 0, y1: 0, x2: 1000, y2: 1000 },
        { ...fill, x1: 10_000, y1: 0, x2: 11_000, y2: 1000 },
        { ...fill, x1: 20_000, y1: 0, x2: 21_000, y2: 1000 },
        { ...fill, x1: 30_000, y1: 0, x2: 31_000, y2: 1000 },
        // Two layers whose boxes overlap 1.5 µm from this fill square, and each further alone.
        { layer: 7, datatype: 21, x1: 40_000, y1: 2500, x2: 45_000, y2: 5000 },
        { layer: 46, datatype: 21, x1: 35_000, y1: 2500, x2: 41_000, y2: 5000 },
        { ...fill, x1: 40_000, y1: 0, x2: 41_000, y2: 1000 },
      ],
      // 0.5 µm right of the first square.
      polygons: [{ layer: 6, datatype: 0, points: [[1500, 0], [2000, 0], [2000, 1000], [1500, 1000]] as [number, number][] }],
      refs: [{ cell: "dev", x: 22_000, y: 0, angle: 90 }],
    },
    // A 45° edge (x + y = 13 µm) faces the square's corner at (11 µm, 1 µm), 1/√2 µm away; its ends are 1 µm away.
    { name: "far", polygons: [{ layer: 6, datatype: 0, points: [[12_000, 1000], [12_000, 2000], [11_000, 2000]] as [number, number][] }] },
    // Placed at x = 22 µm turned a quarter: (x, y) → (22 µm − y, x), so the box lands 0.5 µm right of the third square... and is 1 µm wide.
    { name: "dev", boxes: [{ layer: 26, datatype: 0, x1: 0, y1: -500, x2: 1000, y2: 500 }] },
  ];
  cells[0].refs!.push({ cell: "far", x: 0, y: 0 } as never);
  const shapes = flatGdsShapes(cells as never, "top");
  const placed = shapes.get("26/0")!.flat();
  assert.deepEqual([Math.min(...placed.map((p) => p[0])), Math.max(...placed.map((p) => p[0]))], [21_500, 22_500], "a placed structure turned a quarter");
  const rule = (other: string[][], um: number) => ({ op: "sep" as const, fill: "1/22", other, um, code: "r" });
  const v = fillViolations(shapes, [rule([["6/0"]], 1), rule([["26/0"]], 1), rule([["7/21", "46/21"]], 2)]);
  assert.deepEqual(
    v.map((x) => [x.other, x.at.x1, x.gapNm]).sort(),
    [
      ["26/0", 20_000, 500],
      ["6/0", 0, 500],
      ["6/0", 10_000, 707],
      ["7/21&46/21", 40_000, 1500],
    ],
  );
  // At the rule's distance exactly, no finding (the decks flag only a smaller gap).
  assert.deepEqual(fillViolations(shapes, [rule([["6/0"]], 0.5)]).filter((x) => x.at.x1 === 0), []);
});
