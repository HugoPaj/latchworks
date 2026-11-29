// Title row: the mark (home), the project and its process, the File menu, one tab per
// schematic, and on the right only sharing and Simulate. Undo/redo live in the Edit tab.

import { useState } from "react";
import { command } from "../shortcuts.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Logo } from "./Logo.tsx";
import { Icon } from "./Icon.tsx";
import { elapsedText, runReadout } from "./RunStatus.tsx";
import { People } from "../collab/Share.tsx";

function MenuItem({ id, close, label }: { id: string; close: () => void; label?: string }) {
  const c = command(id);
  return (
    <button role="menuitem" onClick={() => (close(), c.run())}>
      <span className="menu-grow">{label ?? c.label}</span>
      {c.keys && <kbd>{c.keys}</kbd>}
    </button>
  );
}

export function TitleBar() {
  const project = useApp((s) => s.project)!;
  const cellId = useApp((s) => s.cellId);
  const hasFolder = useApp((s) => !!s.dir);
  const saveState = useApp((s) => s.saveState);
  const pdks = useApp((s) => s.pdks);
  const [renaming, setRenaming] = useState<string | null>(null);
  const pdk = pdkOf(project, pdks);
  const cell = project.cells.find((c) => c.id === cellId);
  const running = useApp((s) => s.sim.status === "running");
  const stopping = useApp((s) => !!s.sim.stopping);
  const runTime = useApp((s) => (s.sim.status === "running" ? elapsedText(s.sim.live?.seconds ?? 0) : ""));
  const runText = useApp((s) => (s.sim.status === "running" ? runReadout(s.sim).detail : ""));
  const saveText = !hasFolder ? "Not saved on this computer" : saveState === "saved" ? "All changes saved" : saveState === "error" ? "Could not save" : "Saving…";

  return (
    <header className="titlebar">
      <button className="app-mark" title="Home: recent projects, new project, preferences" aria-label="Home" onClick={() => actions.showBackstage("start")}>
        <Logo size={20} />
      </button>
      <span className="tb-project" title={pdk ? `${project.name} · ${pdk.manifest.name} ${project.pdk.version}, ${pdk.manifest.node}` : project.name}>
        <b>{project.name}</b>
        {pdk && <span>{pdk.manifest.name}</span>}
      </span>
      <span className="tb-sep" />
      <Dropdown className="tb-menu" button="File">
        {(close) => (
          <>
            <MenuItem id="home" close={close} label="Home" />
            <MenuItem id="new-project" close={close} label="New project…" />
            <MenuItem id="open-project" close={close} label="Open project…" />
            <hr />
            <MenuItem id="new-cell" close={close} label="New cell…" />
            {cell && <button role="menuitem" onClick={() => (close(), setRenaming(cell.id))}><span className="menu-grow">Rename “{cell.name}”</span></button>}
            {cell && project.cells.length > 1 && <button role="menuitem" className="danger" onClick={() => (close(), actions.deleteCell(cell.id))}><span className="menu-grow">Delete “{cell.name}”</span></button>}
            <hr />
            <MenuItem id="compare" close={close} label="Compare with an earlier version…" />
            <MenuItem id="keep-version" close={close} label="Keep this version" />
            <hr />
            <MenuItem id="export-spice" close={close} label="Export SPICE netlist…" />
            <MenuItem id="export-xschem" close={close} label="Export xschem files (.sch / .sym)" />
            <MenuItem id="export-png" close={close} label="Export waveforms as PNG…" />
            <MenuItem id="export-csv" close={close} label="Export waveforms as CSV…" />
            <hr />
            <MenuItem id="preferences" close={close} label="Preferences…" />
            <MenuItem id="about" close={close} />
            <MenuItem id="close" close={close} />
          </>
        )}
      </Dropdown>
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
        <button className="icon small" title="New schematic" aria-label="New schematic" data-tut-id="new-cell" onClick={command("new-cell").run}><Icon name="plus" size={13} /></button>
      </nav>
      <span className="spacer" />
      {saveState !== "saved" || !hasFolder ? <span className={`save ${saveState}`} title="Latchworks saves every change into the project folder.">{saveText}</span> : null}
      <People />
      {running ? (
        <button className="tb-run stop" disabled={stopping} title={`Stop the simulation · ${runText}`} onClick={() => actions.stopSimulation()}><Icon name="stop" size={11} /> {stopping ? "Stopping…" : "Stop"}<span className="tb-run-time">{runTime}</span></button>
      ) : (
        <button className="tb-run" title="Simulate (F5)" onClick={() => void actions.simulate()}><Icon name="play" size={11} /> Simulate</button>
      )}
    </header>
  );
}
