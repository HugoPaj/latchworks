// Dummy fill against the foundry's own fill rules, read from the KLayout DRC deck installed with
// each package (test/deck-fill-rules.ts), not from the package:
// - every layer a fill rule names that the package writes (a drawn layer, a mask it derives round a
//   device) has a keep-out in the package at least the rule's distance, so fill meets the rule by
//   construction and not by the luck of where its grid falls;
// - the package's own spacing between fill shapes is at least the deck's;
// - fill beside every signed-off device, at every phase of the fill grid in x and y (the chip's
//   edges move in steps of `STEP_NM`), keeps every rule's distance on the GDS the decks are given,
//   foundry cells flattened in; and with the package's mask keep-outs taken away it does not (the
//   check can fail).
// The real decks run on the same layouts in test/signoff-engine.test.ts ("fill beside every
// signed-off device"). Skipped without the decks unless LATCHWORKS_SIGNOFF_REQUIRED=1.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { densityRules } from "../core/density.ts";
import { addFill } from "../core/fill.ts";
import { generateLayoutFromCell, runDrc } from "../core/layout.ts";
import { gdsCellName, layoutToGds } from "../core/layout-gds.ts";
import type { LayoutCell } from "../core/layout-types.ts";
import { listPdkIds, loadPdk, techDir, type LoadedPdk } from "../core/pdk-node.ts";
import { deckFillRules, fillViolations, flatGdsShapes, keepout, writtenLayers, type DeckFillRule } from "./deck-fill-rules.ts";
import { everySignedOffBeside } from "./signoff-circuits.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();
const required = !!process.env.LATCHWORKS_SIGNOFF_REQUIRED;
/** The step of the chip's edges across one fill pitch, in x and in y. */
const STEP_NM = Number(process.env.LATCHWORKS_FILL_STEP_NM ?? 250);

/** Each rule a written layer has no keep-out for, at the rule's distance or more. */
function missingKeepouts(pdk: LoadedPdk, rules: DeckFillRule[]): string[] {
  const w = writtenLayers(pdk);
  const name = (g: string) => [...(w.layer.get(g) ?? []), ...(w.mask.get(g) ?? []), ...(w.fill.has(g) ? [`${w.fill.get(g)!.layer} fill`] : [])].join("/") || g;
  const out = new Set<string>();
  for (const r of rules)
    for (const term of r.other) {
      // A region the package never writes (an overlap with a layer it has none of) cannot be near its fill.
      if (term.some((g) => g !== r.fill && !w.layer.has(g) && !w.mask.has(g) && !w.fill.has(g))) continue;
      const best = Math.max(...term.map((g) => keepout(w, r.fill, g) ?? -1));
      if (best < r.um * 1000 - 0.5) out.add(`${w.fill.get(r.fill)!.layer} fill (${r.fill}) from ${term.map(name).join(" and ")}: the deck asks ${r.um} µm (${r.code}), the package keeps ${best < 0 ? "none" : `${best / 1000} µm`}`);
    }
  return [...out].sort();
}

for (const id of ids) {
  const pdk = loadPdk(id);
  const deckFile = pdk.layout?.signoff?.klayout?.file;
  const fills = densityRules(pdk).filter(([, r]) => r.fill);
  if (!fills.length || !deckFile) continue;
  const dir = join(techDir(pdk), dirname(deckFile));
  const skip = existsSync(dir) || required ? false : `the KLayout DRC deck is not installed (npm run setup ${id})`;
  const read = () => {
    const w = writtenLayers(pdk);
    return { w, ...deckFillRules(dir, new Set(w.fill.keys())) };
  };

  test(`[${id}] the KLayout deck's fill rules are all read, and hold every fill layer the package draws`, { skip }, () => {
    const { w, rules, unresolved } = read();
    assert.deepEqual(unresolved, [], "a rule on a fill layer this reader cannot follow: teach test/deck-fill-rules.ts its form");
    for (const [g, { layer }] of w.fill) assert.ok(rules.some((r) => r.fill === g), `no rule of the deck holds ${layer}'s fill (${g}): is its GDS layer the deck's?`);
  });

  test(`[${id}] every layer a fill rule names that the package writes has a keep-out at least the rule's distance`, { skip }, () => {
    const { rules } = read();
    assert.deepEqual(missingKeepouts(pdk, rules), []);
  });

  test(`[${id}] fill beside every signed-off device keeps the deck's fill rules at every phase of its grid`, { skip, timeout: 1_800_000 }, () => {
    const { rules } = read();
    const { circuit, devices } = everySignedOffBeside(pdk);
    const layout = generateLayoutFromCell(circuit, { pdk });
    assert.deepEqual(runDrc(layout), [], `built-in DRC before fill (${devices.join(", ")})`);
    const b = layout.bbox;
    const pitch = Math.max(...fills.map(([, r]) => r.fill!.size + r.fill!.spacing));
    const fillAt = (l: LayoutCell, p: typeof pdk, dx: number, dy: number) => addFill(l, p, { area: { x1: b.x1 - 20_000 + dx, y1: b.y1 - 20_000 + dy, x2: b.x2 + 20_000 + dx, y2: b.y2 + 20_000 + dy } }).layout;
    const violations = (l: LayoutCell) => fillViolations(flatGdsShapes(layoutToGds(l, { pdk, flatten: true }).cells, gdsCellName(l)), rules);
    const found = new Map<string, string>();
    let phases = 0;
    for (let dx = 0; dx < pitch; dx += STEP_NM)
      for (let dy = 0; dy < pitch; dy += STEP_NM) {
        phases++;
        for (const v of violations(fillAt(layout, pdk, dx, dy))) {
          const k = `${v.code} (${v.fill} from ${v.other}, ${v.um} µm)`;
          if (!found.has(k)) found.set(k, `${v.gapNm} nm at shift (${dx}, ${dy}) nm, fill ${JSON.stringify(v.at)}`);
        }
      }
    assert.deepEqual([...found].map(([k, v]) => `${k}: ${v}`), [], `${phases} phases`);
    // The check can fail: without the package's keep-outs from the masks it derives, fill comes too close.
    const density = Object.fromEntries(Object.entries(pdk.layout!.density ?? {}).map(([l, r]) => [l, r?.fill ? { ...r, fill: { ...r.fill, keepoutMasks: undefined } } : r]));
    const bare = { ...pdk, layout: { ...pdk.layout!, density } } as typeof pdk;
    assert.ok(densityRules(bare).every(([, r]) => !r.fill?.keepoutMasks));
    let caught = 0;
    for (let d = 0; d < pitch && !caught; d += STEP_NM) caught = violations(fillAt(layout, bare, d, d)).length;
    assert.ok(caught > 0, "fill with no mask keep-outs breaks no rule: the check sees nothing");
  });
}
