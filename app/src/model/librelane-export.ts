// The Digital workspace's Export → LibreLane design (ribbon: Digital → Output → LibreLane): the
// project's RTL as a LibreLane design folder, zipped for the browser and the desktop alike, the
// same files as `cli export --format librelane` (core/librelane.ts). Pure.

import { librelaneCommand, librelaneDesign } from "../../../core/librelane.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { packZip } from "../../../core/tapeout.ts";
import { hardenInput, type DigitalFiles } from "./digital-files.ts";

export type LibrelaneExport =
  | { ok: true; fileName: string; zip: Uint8Array; files: Record<string, string>; run: string; notes: string[] }
  | { ok: false; error: string; fix: string };

/** The RTL's LibreLane design as `<top>-librelane.zip`, its files under `<top>/`. */
export function librelaneExport(rtl: Pick<DigitalFiles, "verilogFiles" | "sdcText" | "top">, pdk: Pick<Pdk, "id" | "layout"> & { manifest?: { name?: string } }, clockMHz?: number): LibrelaneExport {
  const input = hardenInput(rtl.verilogFiles, { sdc: rtl.sdcText, top: rtl.top });
  if (!input) return { ok: false, error: "The RTL declares no module.", fix: "Write the design's Verilog, then export again." };
  if (!input.top) return { ok: false, error: "No top module found in the RTL.", fix: "Choose the top module in Files, then export again." };
  try {
    const d = librelaneDesign({ pdk, verilog: input.verilog, top: input.top, ...(input.sdc ? { sdc: input.sdc } : {}), ...(clockMHz !== undefined ? { clockMHz } : {}) });
    const zip = packZip(Object.fromEntries(Object.entries(d.files).map(([path, text]) => [`${input.top}/${path}`, text])));
    return { ok: true, fileName: `${input.top}-librelane.zip`, zip, files: d.files, run: librelaneCommand(d.config), notes: d.notes };
  } catch (e) {
    const [error, ...rest] = (e as Error).message.split(/(?<=\.) /);
    return { ok: false, error, fix: rest.join(" ") || "Check the RTL, then export again." };
  }
}
