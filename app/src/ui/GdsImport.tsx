// Import GDS / OASIS into the layout editor: pick a file, choose the cell, see which layers the
// PDK has no layout layer for (and read any of them as one), then import. The conversion,
// the layer report and the DRC are core/gds-import.ts; the layout goes in through
// layoutActions.importLayout (one undo step, live DRC).

import { useMemo } from "react";
import { create } from "zustand";
import { gdsCells, gdsLayerUse, importGds, readLayoutStream } from "../../../core/gds-import.ts";
import type { GdsLibrary } from "../../../core/gds.ts";
import { LAYERS, layerTitle, maskLayer, type LayerName } from "../../../core/layout.ts";
import { layoutActions } from "../model/layout-store.ts";
import { actions, derived, useApp } from "../store.ts";
import { Select } from "./Select.tsx";

interface GdsImportState {
  name: string;
  bytes: Uint8Array | null;
  lib: GdsLibrary | null;
  cell: string;
  /** GDS layer ("81/4") -> layout layer to read it as. */
  map: Record<string, LayerName>;
}

export const useGdsImport = create<GdsImportState>(() => ({ name: "", bytes: null, lib: null, cell: "", map: {} }));

/** Reads a picked file; shows the import dialog, or says why the file cannot be read. */
export function openGdsFile(name: string, bytes: Uint8Array) {
  try {
    const lib = readLayoutStream(bytes);
    const cells = gdsCells(lib);
    if (!cells.length) throw new Error("it has no cells");
    useGdsImport.setState({ name, bytes, lib, cell: cells[0], map: {} });
    useApp.setState({ modal: "gds-import" });
  } catch (e) {
    actions.toast(`${name} could not be read as GDSII or OASIS (${(e as Error).message}). Export it again from the tool that made it.`);
  }
}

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
    if (f) openGdsFile(f.name, new Uint8Array(await f.arrayBuffer()));
  };
  input.click();
}

export function GdsImportBody() {
  const { name, bytes, lib, cell, map } = useGdsImport();
  const pdk = derived()?.env.pdk;
  const cells = useMemo(() => (lib ? gdsCells(lib) : []), [lib]);
  const use = useMemo(() => (lib && pdk ? gdsLayerUse(lib, pdk, { cell }) : null), [lib, pdk, cell]);
  if (!lib || !bytes || !pdk || !use) return <p className="muted">Pick a GDSII or OASIS file first (Layout → Export → Import GDS).</p>;
  const layers = LAYERS.filter((l) => maskLayer(pdk, l.name));
  const run = () => {
    try {
      const r = importGds(bytes, pdk, { cell, map });
      layoutActions.importLayout(r.layout);
      useApp.setState({ modal: null });
      if (r.drc.length) layoutActions.openDrawer("drc");
      actions.toast(`${r.summary} Ctrl+Z undoes the import.`);
    } catch (e) {
      actions.toast((e as Error).message);
    }
  };
  return (
    <div className="gds-import" data-gds="dialog">
      <div className="kv" title="The imported cell replaces the layout of the open schematic cell; Ctrl+Z brings the old one back. Polygons and paths become the rectangles the editor draws with."><span>{name}</span><b>{cells.length} cell{cells.length === 1 ? "" : "s"}</b></div>
      <label className="field">
        <span className="field-label">Cell to import</span>
        <span className="field-input">
          <Select data-gds="cell" value={cell} onChange={(e) => useGdsImport.setState({ cell: e.target.value })}>
            {cells.map((c) => <option key={c} value={c}>{c}</option>)}
          </Select>
        </span>
      </label>
      {use.unmapped.length ? (
        <>
          <h4 style={{ margin: "12px 0 4px" }}>Layers with no {pdk.manifest.name} layout layer</h4>
          <table className="data small" data-gds="unmapped">
            <thead>
              <tr><th>GDS layer</th><th>Shapes</th><th>Read as</th><th>What to do</th></tr>
            </thead>
            <tbody>
              {use.unmapped.map((u) => {
                const k = `${u.layer}/${u.datatype}`;
                return (
                  <tr key={k} data-gds-layer={k}>
                    <td>{k}{u.name ? ` (${u.name})` : ""}</td>
                    <td>{u.shapes + u.texts}</td>
                    <td>
                      <Select aria-label={`Read ${k} as`} value={map[k] ?? ""} onChange={(e) => {
                        const next = { ...map };
                        if (e.target.value) next[k] = e.target.value as LayerName;
                        else delete next[k];
                        useGdsImport.setState({ map: next });
                      }}>
                        <option value="">Leave out</option>
                        {layers.map((l) => <option key={l.name} value={l.name}>{layerTitle(pdk, l.name)}</option>)}
                      </Select>
                    </td>
                    <td className="muted">{map[k] ? `Read as ${layerTitle(pdk, map[k])}.` : u.fix}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      ) : (
        <p className="small" data-gds="all-mapped">Every layer in this cell has a {pdk.manifest.name} layout layer.</p>
      )}
      {use.regenerated.length > 0 && <p className="muted small">{use.regenerated.map((u) => u.fix).join(" ")}</p>}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
        <button className="ghost" onClick={() => useApp.setState({ modal: null })}>Cancel</button>
        <button className="primary" data-gds="import" onClick={run}>Import {cell}</button>
      </div>
    </div>
  );
}
