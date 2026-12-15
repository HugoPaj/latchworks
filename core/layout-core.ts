// The core a finished layout places: inside a pad ring (`chip`), a shuttle's harness (`harness`)
// or an RF probe frame (`rfProbe`). Layout intent, parasitics and the digest are the core's, not
// the ring's, whose top cell has no devices of its own. No imports beyond types, so every layout
// module can use it.

import type { LayoutCell } from "./layout-types.ts";

/** The placement id of the core a chip, harness or RF frame places; undefined for any other layout. */
function coreId(layout: LayoutCell): string | undefined {
  return layout.chip?.core ?? layout.harness?.core ?? layout.rfProbe?.core;
}

/**
 * Whether the layout is a wrapper around a core (a chip, a harnessed layout, an RF probe frame): what
 * is checked against the cell's schematic, updated from it or placed as a block is its core.
 */
export const wrapsCore = (layout: LayoutCell): boolean => coreId(layout) !== undefined;

/** What wraps the layout's core, for messages: "pad ring", "harness" or "RF probe frame". */
export const wrapperName = (layout: LayoutCell): string => (layout.chip ? "pad ring" : layout.harness ? "harness" : layout.rfProbe ? "RF probe frame" : "");

/** The core a chip, harnessed layout or RF probe frame places; any other layout itself. Throws when the core placement is lost. */
export function layoutCore(layout: LayoutCell): LayoutCell {
  const id = coreId(layout);
  if (id === undefined) return layout;
  const ref = layout.refs?.find((r) => r.id === id);
  const def = ref ? layout.library?.[ref.cell] : undefined;
  if (!def) throw new Error(`${layout.name} has lost its core placement (${id}). Generate the ${layout.chip ? "pad ring" : layout.harness ? "harness placement" : "probe frame"} again from the core's layout.`);
  return def;
}

/**
 * The core to put in a new wrapper `next`: the layout itself when it wraps nothing; its core when it
 * is already in that kind of wrapper (made again) or in an RF probe frame (a test frame, replaced);
 * null when it is in another wrapper, which must be taken off first (a pad ring before a harness:
 * the shuttle provides the pads; a harness before a pad ring or a probe frame).
 */
export function coreForWrapper(layout: LayoutCell, next: "pad ring" | "harness" | "RF probe frame"): LayoutCell | null {
  const now = wrapperName(layout);
  if (!now) return layout;
  return now === next || now === "RF probe frame" ? layoutCore(layout) : null;
}

/** `layoutCore`, or the layout itself when its core placement is lost (for checks that report on what is there). */
export function layoutCoreOrSelf(layout: LayoutCell): LayoutCell {
  try {
    return layoutCore(layout);
  } catch {
    return layout;
  }
}
