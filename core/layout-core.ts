// The core a finished layout places: inside a pad ring (`chip`), a shuttle's harness (`harness`)
// or an RF probe frame (`rfProbe`). Layout intent, parasitics and the digest are the core's, not
// the ring's, whose top cell has no devices of its own. No imports beyond types, so every layout
// module can use it.

import type { LayoutCell } from "./layout-types.ts";

/** The placement id of the core a chip, harness or RF frame places; undefined for any other layout. */
function coreId(layout: LayoutCell): string | undefined {
  return layout.chip?.core ?? layout.harness?.core ?? layout.rfProbe?.core;
}

/** The core a chip, harnessed layout or RF probe frame places; any other layout itself. Throws when the core placement is lost. */
export function layoutCore(layout: LayoutCell): LayoutCell {
  const id = coreId(layout);
  if (id === undefined) return layout;
  const ref = layout.refs?.find((r) => r.id === id);
  const def = ref ? layout.library?.[ref.cell] : undefined;
  if (!def) throw new Error(`${layout.name} has lost its core placement (${id}). Generate the ${layout.chip ? "pad ring" : layout.harness ? "harness placement" : "probe frame"} again from the core's layout.`);
  return def;
}

/** `layoutCore`, or the layout itself when its core placement is lost (for checks that report on what is there). */
export function layoutCoreOrSelf(layout: LayoutCell): LayoutCell {
  try {
    return layoutCore(layout);
  } catch {
    return layout;
  }
}
