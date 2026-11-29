// New cell dialog: a blank schematic or a starter circuit built for the project's PDK,
// with a preview, a name and one Create button. Also serves the ribbon's "Templates".

import { useMemo, useState } from "react";
import { createTemplateCell, freeCellName, STARTER_TEMPLATES } from "../model/templates.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { CellThumb } from "./CellThumb.tsx";
import { Icon } from "./Icon.tsx";

const close = () => useApp.setState({ modal: null });
const clean = (s: string) => s.trim().replace(/[^A-Za-z0-9_-]+/g, "_");

export function NewCellDialog(props: { template?: string | null }) {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const pdk = pdkOf(project, pdks);
  const [template, setTemplate] = useState<string | null>(props.template ?? null);
  const [name, setName] = useState(() => (props.template && project ? freeCellName(project, props.template) : ""));
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState("");
  const preview = useMemo(() => {
    if (!template || !pdk) return null;
    try {
      return createTemplateCell(template, pdk);
    } catch {
      return null;
    }
  }, [template, pdk]);

  if (!project || !pdk) return null;
  const chosen = STARTER_TEMPLATES.find((t) => t.id === template);

  const pick = (id: string | null) => {
    setTemplate(id);
    setError("");
    if (!touched) setName(id ? freeCellName(project, id) : "");
  };
  const create = () => {
    const n = clean(name);
    if (!n) return;
    try {
      if (!template) actions.addCell(n);
      else {
        if (project.cells.some((c) => c.name.toLowerCase() === n.toLowerCase())) throw new Error(`There is already a cell called "${n}".`);
        const cell = createTemplateCell(template, pdk, n);
        actions.editProject((p) => ({ ...p, cells: [...p.cells, cell] }));
        actions.openCell(cell.id);
        actions.toast(`Added "${n}" for ${pdk.manifest.name}. Press F5 to simulate it.`);
      }
      close();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dialog wide new-cell" role="dialog" aria-label="New schematic">
        <div className="dialog-head">
          <h2>New cell</h2>
          <button className="x" onClick={close} aria-label="Close">×</button>
        </div>
        <div className="nc-body">
          <div className="np-list" role="listbox" aria-label="Start from">
            <button role="option" aria-selected={!template} className={`np-item${!template ? " on" : ""}`} onClick={() => pick(null)}>
              <Icon name="sheet" size={16} />
              <span><b>Blank schematic</b><small>Empty sheet</small></span>
            </button>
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
              {preview ? <CellThumb cell={preview} pdk={pdk} width={340} height={190} /> : <Icon name="sheet" size={28} />}
            </div>
            {chosen ? (
              <>
                <b>{chosen.name}</b>
                <p className="muted small">{chosen.description}</p>
                <p className="small"><span className="muted">Set up for: </span>{chosen.analyses.join(", ")}</p>
              </>
            ) : (
              <p className="muted small">An empty schematic. Give it input and output pins and it can be placed inside other cells as a block, for example a NAND2 inside a larger logic cell.</p>
            )}
            <label className="field">
              <span className="field-label">Cell name</span>
              <span className="field-input">
                <input autoFocus value={name} placeholder="nand2" spellCheck={false} onChange={(e) => (setName(e.target.value), setTouched(true), setError(""))} onKeyDown={(e) => e.key === "Enter" && clean(name) && create()} />
              </span>
              {error ? <span className="field-note bad">{error}</span> : <span className="field-note">Letters, digits, _ and -. Used as the subcircuit name in netlists.</span>}
            </label>
          </div>
        </div>
        <div className="dialog-foot">
          <button className="ghost" onClick={close}>Cancel</button>
          <button className="primary" disabled={!clean(name)} onClick={create}>Create</button>
        </div>
      </div>
    </div>
  );
}
