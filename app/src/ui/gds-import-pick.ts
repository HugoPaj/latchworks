// Layout → Import GDS: the file picker. Reading the file and the import dialog (GdsImport.tsx,
// with the GDSII/OASIS readers) load only once a file is picked.

import { actions, derived } from "../store.ts";

/** Opens the file picker for a .gds / .oas file. */
export function pickGdsFile() {
  if (!derived()) {
    actions.toast("Open a schematic cell first: the imported layout becomes its layout.");
    return;
  }
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".gds,.gds2,.gdsii,.oas,.oasis";
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    const [bytes, { openGdsFile }] = await Promise.all([f.arrayBuffer(), import("./GdsImport.tsx")]);
    openGdsFile(f.name, new Uint8Array(bytes));
  };
  input.click();
}
