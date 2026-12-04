// What a package offers for chip finishing (`chipFinishing`: its pad library and seal ring, or
// why not and what to do), the sides of a pad ring, and the package lookups the pad-ring
// modules share. Pure and PDK-agnostic: everything comes from the package.

import type { Pdk, PdkPadKind, PdkPadRing } from "./pdk.ts";
import type { ChipPad } from "./layout-types.ts";

export type PadSide = ChipPad["side"];
export const PAD_SIDES: PadSide[] = ["S", "E", "N", "W"];
export const PAD_SIDE_NAMES: Record<PadSide, string> = { S: "south (bottom)", E: "east (right)", N: "north (top)", W: "west (left)" };

/** What a package offers for chip finishing, and, where it offers nothing, why and what to do. */
export interface ChipFinishingInfo {
  padRing: boolean;
  sealRing: boolean;
  library?: string;
  kinds: { id: string; label: string; role: PdkPadKind["role"]; core: string[] }[];
  /** Pad kinds a chip needs at least one of. */
  required: string[];
  padRingNote?: string;
  sealRingNote?: string;
}

export const um = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "")} µm`;

export function chipFinishing(pdk: Pdk): ChipFinishingInfo {
  const pr = pdk.layout?.padRing;
  const name = pdk.manifest.name;
  const areas = Object.values(pdk.layout?.harnesses ?? {}).map((h) => h.label);
  const harness = areas.length ? ` To place the core in a shuttle's user area the package declares (${areas.join(", ")}), use Harness instead (Layout → Chip → Harness; "harness <project>" on the command line; the harness tool for an agent).` : "";
  return {
    padRing: !!pr,
    sealRing: !!pdk.layout?.sealRing,
    ...(pr ? { library: pr.library } : {}),
    kinds: pr ? Object.entries(pr.kinds).map(([id, k]) => ({ id, label: k.label, role: k.role, core: k.core ?? [] })) : [],
    required: pr?.required ?? [],
    ...(pr ? {} : { padRingNote: (pdk.layout?.chipNotes?.padRing ?? `The ${name} package declares no pad library, so Latchworks cannot draw a pad ring for it. Submit the core to a shuttle that supplies the pad ring (its harness has the pads), or add the foundry's I/O cells under layout.padRing in the package (docs/pdk-package-format.md).`) + harness }),
    ...(pdk.layout?.sealRing ? {} : { sealRingNote: pdk.layout?.chipNotes?.sealRing ?? `The ${name} package describes no seal ring, so Latchworks cannot draw one. Ask the shuttle whether it adds the seal ring (most multi-project runs do), or add the foundry's seal-ring rules under layout.sealRing in the package (docs/pdk-package-format.md).` }),
  };
}

export function padRingOf(pdk: Pdk): PdkPadRing {
  const pr = pdk.layout?.padRing;
  if (!pr) throw new Error(chipFinishing(pdk).padRingNote!);
  return pr;
}

/** The pad-ring cell's width along its side (from its declared outline). */
export function cellWidth(pdk: Pdk, id: string): number {
  const c = pdk.layout?.cells?.[id];
  if (!c) throw new Error(`The ${pdk.manifest.name} pad library names cell "${id}", which layout.cells does not declare. Fix the package's pdk.json.`);
  return Math.abs(c.bbox[2] - c.bbox[0]);
}
