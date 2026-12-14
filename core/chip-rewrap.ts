// A cell's layout regenerated while it was a finished chip (a pad ring around its core) or a core
// placed in a shuttle's harness: the new core is put back the same way, so regenerating the core
// does not silently drop the ring or the harness the cell's layout was.

import { placeInHarness } from "./harness.ts";
import type { LayoutCell } from "./layout-types.ts";
import { chipPadRequests, generatePadRing } from "./pad-ring.ts";
import type { Pdk } from "./pdk.ts";

export interface RewrapResult {
  layout: LayoutCell;
  /** What was done (or why the new core stands alone), with what to do next. */
  note: string;
  /** False when the new core could not be put back and is returned alone. */
  wrapped: boolean;
}

export { layoutCore, layoutCoreOrSelf } from "./layout-core.ts";

const um = (nm: number) => `${+(nm / 1000).toFixed(1)}`;

/**
 * `core` (a freshly generated layout of the cell) put back in what `previous` (the cell's layout
 * before) placed its core in: the same pads on the same sides, supplies and seal ring around it, on
 * the smallest die that holds it; or the same harness with the same wiring and power. Undefined
 * when `previous` was neither. A core that no longer fits is returned alone, with why.
 */
export function rewrapCore(previous: LayoutCell | undefined, core: LayoutCell, pdk: Pdk): RewrapResult | undefined {
  if (previous?.chip) {
    const c = previous.chip;
    try {
      const r = generatePadRing(core, pdk, { pads: chipPadRequests(previous, pdk), sealRing: c.sealRing, ...(c.supply ? { supply: c.supply } : {}), ...(c.ground ? { ground: c.ground } : {}), name: previous.name });
      const d = r.layout.chip!.die;
      return { layout: r.layout, wrapped: true, note: [`The cell's layout was a chip: the new core is in the same pad ring (${c.pads.length} pads, as before), on a ${um(d.x2 - d.x1)} × ${um(d.y2 - d.y1)} µm die.`, ...r.notes].join(" ") };
    } catch (e) {
      return { layout: core, wrapped: false, note: `The cell's layout was a chip, but its pad ring does not fit the new core (${(e as Error).message}), so this is the core alone. Generate the pad ring again (pad_ring) with pads that suit it.` };
    }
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
  if (previous?.rfProbe) return { layout: core, wrapped: false, note: "The cell's layout had RF probe pads round its core; this is the new core alone. Put the probe frame back (rf_layout probe_frame) if you need it." };
  return undefined;
}
