// Stand-ins for the foundry GDS files a package declares, so unit tests need no installed PDK
// (`npm test` runs without `npm run setup`; the real files are used by the engine tests).
import { writeGds, type GdsCell } from "../../core/gds.ts";
import { provideFoundryGds } from "../../core/foundry-cells.ts";
import type { Pdk } from "../../core/pdk.ts";

/**
 * One stand-in per foundry GDS file: every declared structure, with a child. Dated, so two
 * calls give the same bytes (each structure's record carries the date).
 */
export function standIn(pdk: Pdk): Map<string, Uint8Array> {
  const byFile = new Map<string, GdsCell[]>();
  for (const c of Object.values(pdk.layout?.cells ?? {})) {
    const cells = byFile.get(c.file) ?? [];
    const [x1, y1, x2, y2] = c.bbox;
    cells.push(
      { name: `${c.structure}_core`, boxes: [{ layer: 64, datatype: 20, x1: x1 + 10, y1: y1 + 10, x2: x2 - 10, y2: y2 - 10 }] },
      { name: c.structure, refs: [{ cell: `${c.structure}_core`, x: 0, y: 0 }], texts: [{ layer: 68, texttype: 5, x: x1, y: y1, text: "E" }] },
    );
    byFile.set(c.file, cells);
  }
  return new Map([...byFile].map(([f, cells]) => [f, writeGds({ name: "standin", userUnit: 0.001, dbUnit: 1e-9, modified: new Date(2020, 0, 1), cells })]));
}

/** Hands the exporter a stand-in for every foundry GDS file of these packages. */
export function provideStandIns(pdks: Pdk[]): void {
  for (const pdk of pdks) for (const [f, b] of standIn(pdk)) provideFoundryGds(pdk.id, f, b);
}
