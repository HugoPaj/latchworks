// New cell dialog: a blank schematic, a cell that starts from another view (a layout, a Verilog
// model, a SPICE .subckt) or a starter circuit built for the project's PDK, with a preview, a
// name and one Create button. Also serves the ribbon's "Templates".

import { useMemo, useState } from "react";
import { createTemplateCell, freeCellName, STARTER_TEMPLATES } from "../../../core/model/templates.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import type { CellStart } from "../store/edit-actions.ts";
import { CellThumb } from "./CellThumb.tsx";
import { Dialog } from "./Dialog.tsx";
import { Icon } from "./Icon.tsx";

const close = () => useApp.setState({ modal: null });

/** The views a new cell can start from, before the starter circuits. */
export const CELL_STARTS: { id: CellStart; name: string; sub: string; icon: "sheet" | "chip" | "verilog" | "netlist"; about: string }[] = [
  { id: "schematic", name: "Blank schematic", sub: "Empty sheet", icon: "sheet", about: "An empty schematic. Give it input and output pins and it can be placed inside other cells as a block, for example a NAND2 inside a larger logic cell." },
  { id: "layout", name: "Layout-only cell", sub: "Empty layout", icon: "chip", about: "A cell with an empty layout and no schematic, opened in the Layout workspace. Its pins become the block's ports, so other cells can place it." },
  { id: "behavioral", name: "Behavioural (Verilog)", sub: "Verilog module", icon: "verilog", about: "A cell described by a Verilog module, opened in the view editor. Its module ports are the block's ports, and a block placing it simulates the model." },
  { id: "spice", name: "SPICE (.subckt)", sub: "Subcircuit text", icon: "netlist", about: "A cell described by a SPICE .subckt, opened in the view editor. Its ports are the block's ports, and a block placing it simulates the subcircuit." },
];
const startOf = (t: string | null): CellStart | null => (t?.startsWith("start:") ? (t.slice(6) as CellStart) : null);
const clean = (s: string) => s.trim().replace(/[^A-Za-z0-9_-]+/g, "_");

export function NewCellDialog(props: { template?: string | null }) {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const pdk = pdkOf(project, pdks);
  // A starter circuit's id, or `start:<view>` for an empty cell of that view (null: a blank schematic).
  const [template, setTemplate] = useState<string | null>(props.template ?? null);
  const [name, setName] = useState(() => (props.template && project ? freeCellName(project, props.template) : ""));
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState("");
  const preview = useMemo(() => {
    if (!template || !pdk || startOf(template)) return null;
    try {
      return createTemplateCell(template, pdk);
    } catch {
      return null;
    }
  }, [template, pdk]);

  if (!project || !pdk) return null;
  const chosen = STARTER_TEMPLATES.find((t) => t.id === template);
  const start = template ? startOf(template) : "schematic";
  const startInfo = CELL_STARTS.find((c) => c.id === start);

  const pick = (id: string | null) => {
    setTemplate(id);
    setError("");
    if (!touched) setName(id && !startOf(id) ? freeCellName(project, id) : "");
  };
  const create = () => {
    const n = clean(name);
    if (!n) return;
    try {
      if (start) actions.addCell(n, start);
      else {
        if (project.cells.some((c) => c.name.toLowerCase() === n.toLowerCase())) throw new Error(`There is already a cell called "${n}".`);
        const cell = createTemplateCell(template!, pdk, n);
        actions.editProject((p) => ({ ...p, cells: [...p.cells, cell] }));
        actions.openCell(cell.id);
        actions.toast(`Added "${n}" for ${pdk.manifest.name}. Press F5 to simulate it.`);
      }
      // Behavioural and SPICE cells open straight into the view editor modal; don't dismiss it.
      if (start !== "behavioral" && start !== "spice") close();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Dialog title="New cell" ariaLabel="New cell" wide className="new-cell" onClose={close}>
      <div className="nc-body">
          <div className="np-list" role="listbox" aria-label="Start from">
            {CELL_STARTS.map((c) => {
              const on = c.id === "schematic" ? !template : template === `start:${c.id}`;
              return (
                <button key={c.id} role="option" aria-selected={on} data-cell-start={c.id} className={`np-item${on ? " on" : ""}`} onClick={() => pick(c.id === "schematic" ? null : `start:${c.id}`)}>
                  <Icon name={c.icon} size={16} />
                  <span><b>{c.name}</b><small>{c.sub}</small></span>
                </button>
              );
            })}
            <div className="np-group">Starter circuits · {pdk.manifest.name}</div>
            {STARTER_TEMPLATES.map((t) => (
              <button key={t.id} role="option" aria-selected={template === t.id} className={`np-item${template === t.id ? " on" : ""}`} onClick={() => pick(t.id)}>
                <Icon name="schematic" size={16} />
                <span><b>{t.name}</b><small>{t.category}</small></span>
              </button>
            ))}
          </div>
          <div className="nc-side">
            <div className="thumb-frame big">
              {preview ? <CellThumb cell={preview} pdk={pdk} width={340} height={190} /> : <Icon name={startInfo?.icon ?? "sheet"} size={28} />}
            </div>
            {chosen ? (
              <>
                <b>{chosen.name}</b>
                <p className="muted small">{chosen.description}</p>
                <p className="small"><span className="muted">Set up for: </span>{chosen.analyses.join(", ")}</p>
              </>
            ) : (
              <>
                <b>{startInfo?.name}</b>
                <p className="muted small">{startInfo?.about}</p>
              </>
            )}
            <label className="field" title="Letters, digits, _ and -. Used as the subcircuit name in netlists.">
              <span className="field-label">Cell name</span>
              <span className="field-input">
                <input autoFocus value={name} placeholder="nand2" spellCheck={false} onChange={(e) => (setName(e.target.value), setTouched(true), setError(""))} onKeyDown={(e) => e.key === "Enter" && clean(name) && create()} />
              </span>
              {error && <span className="field-note bad">{error}</span>}
            </label>
          </div>
        </div>
        <div className="dialog-foot">
          <button className="ghost" onClick={close}>Cancel</button>
          <button className="primary" disabled={!clean(name)} onClick={create}>Create</button>
        </div>
    </Dialog>
  );
}
