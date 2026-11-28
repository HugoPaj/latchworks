// Top bar: project, schematic tabs, corner, simulate, undo/redo, export, theme, help.

import { useState } from "react";
import { exportSpice, exportXschemFiles } from "../shortcuts.ts";
import { actions, derived, pdkOf, useApp } from "../store.ts";
import { Icon } from "./Icon.tsx";

export function TopBar() {
  const project = useApp((s) => s.project)!;
  const cellId = useApp((s) => s.cellId);
  const sim = useApp((s) => s.sim);
  const autoRun = useApp((s) => s.autoRun);
  const theme = useApp((s) => s.theme);
  const canUndo = useApp((s) => s.past.length > 0);
  const canRedo = useApp((s) => s.future.length > 0);
  const saveState = useApp((s) => s.saveState);
  const pdks = useApp((s) => s.pdks);
  const [menu, setMenu] = useState<null | "export" | "cell">(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const pdk = pdkOf(project, pdks);
  const errors = derived()?.issues.filter((i) => i.severity === "error").length ?? 0;
  if (!pdk) return null;
  const corners = pdk.simulator.ngspice.corners;
  const cell = project.cells.find((c) => c.id === cellId);

  return (
    <header className="topbar">
      <button className="icon" title="Back to projects" onClick={actions.closeProject} aria-label="Back to projects"><Icon name="back" /></button>
      <div className="proj">
        <b>{project.name}</b>
        <span className={`save ${saveState}`}>{saveState === "saved" ? "Saved" : saveState === "error" ? "Not saved" : "Saving…"}</span>
      </div>
      <nav className="tabs" aria-label="Schematics">
        {project.cells.map((c) =>
          renaming === c.id ? (
            <input
              key={c.id}
              className="tab-rename"
              autoFocus
              defaultValue={c.name}
              onBlur={(e) => (actions.renameCell(c.id, e.target.value), setRenaming(null))}
              onKeyDown={(e) => (e.key === "Enter" || e.key === "Escape") && (e.target as HTMLInputElement).blur()}
            />
          ) : (
            <button key={c.id} className={`tab${c.id === cellId ? " on" : ""}`} onClick={() => actions.openCell(c.id)} onDoubleClick={() => setRenaming(c.id)} title="Double-click to rename">
              {c.name}
            </button>
          ),
        )}
        <button className="tab add" title="New schematic" data-tut-id="new-cell" onClick={() => useApp.setState({ modal: "new-cell" })}><Icon name="plus" size={13} /></button>
        {cell && project.cells.length > 1 && (
          <span className="menu-wrap">
            <button className="icon small" title="Schematic options" onClick={() => setMenu(menu === "cell" ? null : "cell")}><Icon name="more" /></button>
            {menu === "cell" && (
              <div className="menu" onMouseLeave={() => setMenu(null)}>
                <button onClick={() => (setRenaming(cell.id), setMenu(null))}>Rename “{cell.name}”</button>
                <button className="danger" onClick={() => (actions.deleteCell(cell.id), setMenu(null))}>Delete “{cell.name}”</button>
              </div>
            )}
          </span>
        )}
      </nav>
      <div className="spacer" />
      <button className="icon" title="Undo (Ctrl+Z)" disabled={!canUndo} onClick={actions.undo} aria-label="Undo"><Icon name="undo" /></button>
      <button className="icon" title="Redo (Ctrl+Shift+Z)" disabled={!canRedo} onClick={actions.redo} aria-label="Redo"><Icon name="redo" /></button>
      <label className="corner" title="Process corner: how fast or slow the manufactured transistors turn out">
        Corner
        <select value={project.corner} onChange={(e) => actions.setCorner(e.target.value)}>
          {Object.entries(corners).map(([k, c]) => <option key={k} value={k}>{c.label}</option>)}
        </select>
      </label>
      <label className="check auto" title="Simulate again after every change">
        <input type="checkbox" checked={autoRun} onChange={(e) => useApp.setState({ autoRun: e.target.checked })} />
        Live
      </label>
      <button className={`primary sim${errors ? " blocked" : ""}`} data-tut-id="simulate" disabled={sim.status === "running"} onClick={() => void actions.simulate()} title="Simulate (F5)">
        {sim.status === "running" ? "Simulating…" : <><Icon name="play" size={12} /> Simulate</>}
      </button>
      <span className="menu-wrap">
        <button className="ghost" onClick={() => setMenu(menu === "export" ? null : "export")}>Export <Icon name="down" size={12} /></button>
        {menu === "export" && (
          <div className="menu right" onMouseLeave={() => setMenu(null)}>
            <button onClick={() => (void exportSpice(), setMenu(null))}>SPICE netlist…</button>
            <button onClick={() => (void exportXschemFiles(), setMenu(null))}>xschem files (.sch / .sym)</button>
            <p className="muted small">Waveforms export as PNG or CSV from the plot.</p>
          </div>
        )}
      </span>
      <button className="icon" title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} onClick={() => actions.setTheme(theme === "dark" ? "light" : "dark")} aria-label="Theme">
        <Icon name={theme === "dark" ? "sun" : "moon"} />
      </button>
      <button className="icon" title="Find a command (Ctrl+K)" onClick={() => useApp.setState({ modal: "commands" })} aria-label="Commands"><Icon name="search" /></button>
      <button className="icon" title="Keyboard shortcuts (?)" onClick={() => useApp.setState({ modal: "shortcuts" })} aria-label="Shortcuts"><Icon name="help" /></button>
    </header>
  );
}
