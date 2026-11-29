// Title row: app, File menu, save, undo/redo, one tab per schematic, and the quiet controls.

import { useState } from "react";
import { command } from "../shortcuts.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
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
  const theme = useApp((s) => s.theme);
  const canUndo = useApp((s) => (s.sharedUndo ? s.sharedUndo.undo : s.past.length > 0));
  const canRedo = useApp((s) => (s.sharedUndo ? s.sharedUndo.redo : s.future.length > 0));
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
      <span className="app-mark" aria-hidden>
        <svg viewBox="0 0 32 32" width="20" height="20"><rect x="1" y="1" width="30" height="30" rx="8" fill="var(--mark)" /><path d="M8 16h5m0-6v12m3-12v12m0-9h4v-5m-4 11h4v5" stroke="var(--mark-ink)" strokeWidth="2.2" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </span>
      <b className="app-name">Latchworks</b>
      <button className="icon" title="Home: recent projects, new project, preferences" aria-label="Home" onClick={() => actions.showBackstage("start")}><Icon name="home" /></button>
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
      <button className={`icon save-${saveState}`} title={`${saveText}. Latchworks saves every change into the project folder.`} aria-label="Save" onClick={command("save").run}><Icon name="save" /></button>
      <button className="icon" title="Undo (Ctrl+Z)" disabled={!canUndo} onClick={actions.undo} aria-label="Undo"><Icon name="undo" /></button>
      <button className="icon" title="Redo (Ctrl+Shift+Z)" disabled={!canRedo} onClick={actions.redo} aria-label="Redo"><Icon name="redo" /></button>
      <span className="tb-sep" />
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
      <span className={`save ${saveState}`}>{saveText}</span>
      <People />
      {running ? (
        <button className="tb-run stop" disabled={stopping} title={`Stop the simulation · ${runText}`} onClick={() => actions.stopSimulation()}><Icon name="stop" size={11} /> {stopping ? "Stopping…" : "Stop"}<span className="tb-run-time">{runTime}</span></button>
      ) : (
        <button className="tb-run" title="Simulate (F5)" onClick={() => void actions.simulate()}><Icon name="play" size={11} /> Simulate</button>
      )}
      <span className="tb-project" title={`Project: ${project.name}`}>{project.name}</span>
      {pdk && <span className="tag accent" title={`${pdk.manifest.name} ${project.pdk.version}, ${pdk.manifest.node}`}>{pdk.manifest.name}</span>}
      <button className="icon" title="Keyboard shortcuts (?)" aria-label="Shortcuts" onClick={command("shortcuts").run}><Icon name="keyboard" size={17} /></button>
      <button className="icon" title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} aria-label="Theme" onClick={command("theme").run}><Icon name={theme === "dark" ? "sun" : "moon"} /></button>
      <button className="icon" title="About Latchworks" aria-label="About" onClick={command("about").run}><Icon name="help" /></button>
      <span className="tb-version">v{__APP_VERSION__}</span>
    </header>
  );
}
