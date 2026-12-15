// A cell's layout regenerated while it was a finished chip (a pad ring around its core), a core
// placed in a shuttle's harness or a core in an RF probe frame: the new core is put back the same
// way, so regenerating the core does not silently drop the wrapper the cell's layout was.

import { placeInHarness } from "./harness.ts";
import type { LayoutCell } from "./layout-types.ts";
import { chipPadRequests, generatePadRing, generateRfProbeFrame, rfProbeFrameOptions, suggestPads, type PadRequest } from "./pad-ring.ts";
import type { Pdk } from "./pdk.ts";

export interface RewrapResult {
  layout: LayoutCell;
  /** What was done (or why the new core stands alone), with what to do next. */
  note: string;
  /** False when the new core could not be put back and is returned alone. */
  wrapped: boolean;
}

export { layoutCore, layoutCoreOrSelf } from "./layout-core.ts";

/**
 * The previous pads with the sides of the planner's pads, in the planner's order (a side's pads are
 * placed in list order, clockwise as their pins, so no two connections cross). Each planned pad takes
 * a previous one of its kind and net, one already on its side first (two supply pads of one kind
 * stay where they were when the plan only lists them the other way round), else a previous pad on
 * its net of another kind (a digital or ESD pad the user chose), which keeps its kind. A pad the
 * planner has no match for keeps its side, after the others. `changed` names each pad moved.
 */
export function residePads(pads: PadRequest[], planned: PadRequest[]): { pads: PadRequest[]; changed: string[] } {
  const key = (p: PadRequest) => `${p.kind}|${p.net ?? ""}`;
  const left = pads.map((p) => ({ p, used: false }));
  const changed: string[] = [];
  const out: PadRequest[] = [];
  // Three passes over the plan, so a pad that stays on its side is never taken by an earlier
  // planned pad that only matches its kind and net.
  const match: (typeof left)[number][] = [];
  const passes: ((x: (typeof left)[number], q: PadRequest) => boolean)[] = [
    (x, q) => key(x.p) === key(q) && x.p.side === q.side,
    (x, q) => key(x.p) === key(q),
    (x, q) => !!q.net && x.p.net === q.net,
  ];
  for (const ok of passes)
    planned.forEach((q, i) => {
      if (match[i]) return;
      const m = left.find((x) => !x.used && ok(x, q));
      if (!m) return;
      m.used = true;
      match[i] = m;
    });
  for (const [i, q] of planned.entries()) {
    const m = match[i];
    if (!m) continue;
    if (m.p.side !== q.side) changed.push(`${m.p.net ? `the ${m.p.net} pad` : `a ${m.p.kind} pad`} (${m.p.side} to ${q.side})`);
    out.push({ ...m.p, side: q.side });
  }
  for (const x of left) if (!x.used) out.push(x.p);
  return { pads: out, changed };
}

const um = (nm: number) => `${+(nm / 1000).toFixed(1)}`;

/**
 * `core` (a freshly generated layout of the cell) put back in what `previous` (the cell's layout
 * before) placed its core in: the same pads on the same sides, supplies and seal ring around it, on
 * the smallest die that holds it; the same harness with the same wiring and power; or the same RF
 * probe frame (`rfProbeFrameOptions`). Undefined when `previous` was none of them. A core that no
 * longer fits is returned alone, with why.
 */
export function rewrapCore(previous: LayoutCell | undefined, core: LayoutCell, pdk: Pdk): RewrapResult | undefined {
  if (previous?.chip) {
    const c = previous.chip;
    const pads = chipPadRequests(previous, pdk);
    const ring = (list: PadRequest[]) => generatePadRing(core, pdk, { pads: list, sealRing: c.sealRing, ...(c.supply ? { supply: c.supply } : {}), ...(c.ground ? { ground: c.ground } : {}), name: previous.name });
    const die = (l: LayoutCell) => `${um(l.chip!.die.x2 - l.chip!.die.x1)} × ${um(l.chip!.die.y2 - l.chip!.die.y1)} µm die`;
    let why: string;
    try {
      const r = ring(pads);
      return { layout: r.layout, wrapped: true, note: [`The cell's layout was a chip: the new core is in the same pad ring (${c.pads.length} pads, as before), on a ${die(r.layout)}.`, ...r.notes].join(" ") };
    } catch (e) {
      why = (e as Error).message;
    }
    // A core regenerated on another floorplan may bring a pin out on another edge: the same pads
    // (kinds and nets), each on the side the planner gives it for the new core.
    try {
      const moved = residePads(pads, suggestPads(core, pdk, { ...(c.supply ? { supply: c.supply } : {}), ...(c.ground ? { ground: c.ground } : {}) }));
      // Tried when a pad moves side, or only the order along a side changes (two pins swapped).
      const placement = (list: PadRequest[]) => list.map((p) => `${p.side}:${p.kind}:${p.net ?? ""}`).join(" ");
      if (placement(moved.pads) !== placement(pads)) {
        const r = ring(moved.pads);
        const how = moved.changed.length ? `with ${moved.changed.join(", ")}, each moved to the side its pin now faces on the new core` : "each side's pads in the order of their pins on the new core";
        return { layout: r.layout, wrapped: true, note: [`The cell's layout was a chip: the new core is in a ring of the same ${c.pads.length} pads on a ${die(r.layout)}, ${how}.`, ...r.notes].join(" ") };
      }
    } catch {
      // The pads cannot be placed round the new core either way: said below with the first reason.
    }
    return { layout: core, wrapped: false, note: `The cell's layout was a chip, but its pad ring does not fit the new core (${why}), so this is the core alone. Generate the pad ring again (pad_ring) with pads that suit it.` };
  }
  if (previous?.harness) {
    const h = previous.harness;
    try {
      const r = placeInHarness(core, pdk, { harness: h.id, connections: h.connections, power: h.power, name: previous.name });
      return { layout: r.layout, wrapped: true, note: [`The cell's layout was placed in the ${h.label}: the new core is placed there again, wired as before.`, ...r.notes].join(" ") };
    } catch (e) {
      return { layout: core, wrapped: false, note: `The cell's layout was placed in the ${h.label}, but the new core cannot be wired there as before (${(e as Error).message}), so this is the core alone. Place it in the harness again (harness) with wiring that suits it.` };
    }
  }
  if (previous?.rfProbe) {
    try {
      const r = generateRfProbeFrame(core, pdk, rfProbeFrameOptions(previous.rfProbe, core, previous.name));
      return { layout: r.layout, wrapped: true, note: [`The cell's layout had RF probe pads round its core: the new core is in the same ${previous.rfProbe.pattern} probe frame.`, ...r.notes].join(" ") };
    } catch (e) {
      return { layout: core, wrapped: false, note: `The cell's layout had RF probe pads round its core, but the frame does not fit the new core (${(e as Error).message}), so this is the core alone. Put the probe frame back (rf_layout probe_frame) with pads that suit it.` };
    }
  }
  return undefined;
}
