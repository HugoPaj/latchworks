// Starter circuit library: a gallery of ready-to-simulate topologies, built for the
// project's PDK and added as a new schematic.

import { useState } from "react";
import { createTemplateCell, freeCellName, STARTER_TEMPLATES, type StarterTemplate, type TemplateCategory } from "../model/templates.ts";
import { actions, pdkOf, useApp } from "../store.ts";

const CATEGORIES: TemplateCategory[] = ["Analog", "Mixed-Signal", "RF", "Oscillators"];

export function TemplatePickerBody(props: { onClose?: () => void } = {}) {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const pdk = pdkOf(project, pdks);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<TemplateCategory | "all">("all");
  const close = () => (props.onClose ? props.onClose() : useApp.setState({ modal: null }));

  if (!project || !pdk) return <p className="muted">Open a project first.</p>;

  const add = (t: StarterTemplate) => {
    setError(null);
    try {
      const cell = createTemplateCell(t.id, pdk, freeCellName(project, t.id));
      actions.editProject((p) => ({ ...p, cells: [...p.cells, cell] }));
      actions.openCell(cell.id);
      actions.toast(`Added "${cell.name}" for ${pdk.manifest.name}. Press F5 (Simulate) to run it.`);
      close();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const shown = CATEGORIES.filter((c) => filter === "all" || filter === c);
  return (
    <div className="template-picker">
      <div className="row-between" style={{ gap: 8 }}>
        <span className="muted small">Built for {pdk.manifest.name}: its own transistors, sizes within its limits, biased from its {pdk.supplies[pdk.defaultSupply].nominal} V supply.</span>
        <div className="seg" role="tablist" aria-label="Category">
          <button className={filter === "all" ? "on" : ""} onClick={() => setFilter("all")}>All</button>
          {CATEGORIES.map((c) => (
            <button key={c} className={filter === c ? "on" : ""} onClick={() => setFilter(c)}>{c}</button>
          ))}
        </div>
      </div>
      {error && <p className="form-error">{error}</p>}
      {shown.map((cat) => {
        const items = STARTER_TEMPLATES.filter((t) => t.category === cat);
        if (!items.length) return null;
        return (
          <section key={cat}>
            <h4>{cat}</h4>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 10 }}>
              {items.map((t) => (
                <article key={t.id} className="card" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 6 }}>
                  <b>{t.name}</b>
                  <p className="muted small" style={{ margin: 0 }}>{t.description}</p>
                  <ul className="small" style={{ margin: 0, paddingLeft: 16 }}>
                    {t.highlights.map((h) => <li key={h}>{h}</li>)}
                  </ul>
                  <p className="small" style={{ margin: 0 }}>
                    <span className="muted">Set up for: </span>{t.analyses.join(", ")}
                  </p>
                  <div style={{ marginTop: "auto", display: "flex", justifyContent: "flex-end" }}>
                    <button className="primary small" onClick={() => add(t)}>Add to project</button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        );
      })}
      <div className="dialog-foot">
        <button className="ghost" onClick={close}>Close</button>
      </div>
    </div>
  );
}
