// Title row: the mark (home), the File menu (headed by the project and its process), undo and
// redo, one closable tab per open schematic, and on the right only sharing and Simulate.

import { useEffect, useState } from "react";
import { command } from "../shortcuts.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { canRedo, canUndo, layoutActions, useLayout } from "../model/layout-store.ts";
import { useDigitalFlow } from "./digital-bridge.ts";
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

// Closed tabs only hide a schematic from the row (nothing is deleted); remembered per project on this computer.
const closedKey = (dir: string | null, name: string) => `latchworks.closedTabs:${dir ?? name}`;
function readClosed(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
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
  const dir = useApp((s) => s.dir);
  const workspace = useApp((s) => s.workspace);
  // In a live session undo lives in the shared document (sharedUndo), not in the local history.
  const canSchUndo = useApp((s) => (s.sharedUndo ? s.sharedUndo.undo : s.past.length > 0));
  const canSchRedo = useApp((s) => (s.sharedUndo ? s.sharedUndo.redo : s.future.length > 0));
  const canLayUndo = useLayout(canUndo);
  const canLayRedo = useLayout(canRedo);
  const undoEnabled = workspace === "layout" ? canLayUndo : workspace === "schematic" ? canSchUndo : false;
  const redoEnabled = workspace === "layout" ? canLayRedo : workspace === "schematic" ? canSchRedo : false;
  const digBusy = useDigitalFlow((d) => d.busy);
  const digRun = useDigitalFlow((d) => d.run);
  const key = closedKey(dir, project.name);
  const [closed, setClosedState] = useState<string[]>(() => readClosed(key));
  useEffect(() => setClosedState(readClosed(key)), [key]);
  const setClosed = (next: string[]) => {
    setClosedState(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* private window: tabs just reopen next time */
    }
  };
  // Opening a closed schematic from anywhere (the browser, descending into a block) brings its tab back.
  useEffect(() => {
    if (cellId && closed.includes(cellId)) setClosed(closed.filter((id) => id !== cellId));
  }, [cellId]);
  const open = project.cells.filter((c) => !closed.includes(c.id) || c.id === cellId);
  const hidden = project.cells.filter((c) => !open.includes(c));
  const closeTab = (id: string) => {
    if (open.length <= 1) return;
    if (id === cellId) {
      const i = open.findIndex((c) => c.id === id);
      actions.openCell((open[i + 1] ?? open[i - 1]).id);
    }
    setClosed([...closed.filter((x) => project.cells.some((c) => c.id === x)), id]);
  };
  const saveText = !hasFolder ? "Not saved on this computer" : saveState === "saved" ? "All changes saved" : saveState === "error" ? "Could not save" : "Saving…";

  return (
    <header className="titlebar">
      <button className="app-mark" title="Home: recent projects, new project, preferences" aria-label="Home" onClick={() => actions.showBackstage("start")}>
        <Logo size={20} />
      </button>
      <Dropdown className="tb-menu" button="File" title={pdk ? `${project.name} · ${pdk.manifest.name} ${project.pdk.version}, ${pdk.manifest.node}` : project.name}>
        {(close) => (
          <>
            <p className="menu-title" data-tb="project">{project.name}{pdk ? ` · ${pdk.manifest.name}` : ""}</p>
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
            <MenuItem id="export-svg" close={close} label="Export schematic as SVG…" />
            <MenuItem id="print-schematic" close={close} label="Print schematic / PDF…" />
            <MenuItem id="export-png" close={close} label="Export waveforms as PNG…" />
            <MenuItem id="export-csv" close={close} label="Export waveforms as CSV…" />
            <hr />
            <MenuItem id="share" close={close} label="Share…" />
            <MenuItem id="agent" close={close} label="Connect an AI agent…" />
            <hr />
            <MenuItem id="preferences" close={close} label="Preferences…" />
            <MenuItem id="about" close={close} />
            <MenuItem id="close" close={close} />
          </>
        )}
      </Dropdown>
      <button
        className="icon small"
        title="Undo (Ctrl+Z)"
        aria-label="Undo"
        disabled={!undoEnabled}
        onClick={() => (workspace === "layout" ? layoutActions.undo() : workspace === "schematic" ? actions.undo() : undefined)}
      >
        <Icon name="undo" size={14} />
      </button>
      <button
        className="icon small"
        title="Redo (Ctrl+Shift+Z)"
        aria-label="Redo"
        disabled={!redoEnabled}
        onClick={() => (workspace === "layout" ? layoutActions.redo() : workspace === "schematic" ? actions.redo() : undefined)}
      >
        <Icon name="redo" size={14} />
      </button>
      <span className="tb-sep" />
      <nav className="tabs" aria-label="Schematics">
        {open.map((c) =>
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
            <span key={c.id} className={`tab${open.length > 1 ? " closable" : ""}${c.id === cellId ? " on" : ""}`}>
              <button className="tab-name" onClick={() => actions.openCell(c.id)} onDoubleClick={() => setRenaming(c.id)} onAuxClick={(e) => e.button === 1 && closeTab(c.id)} title="Double-click to rename">
                {c.name}
              </button>
              {open.length > 1 && (
                <button className="tab-close" title={`Close ${c.name} (it stays in the project)`} aria-label={`Close ${c.name}`} onClick={() => closeTab(c.id)}><Icon name="close" size={10} /></button>
              )}
            </span>
          ),
        )}
      </nav>
      {hidden.length ? (
        <Dropdown className="icon small" title="New schematic, or open a closed one" tutId="new-cell" button={<Icon name="plus" size={13} />}>
          {(close) => (
            <>
              <MenuItem id="new-cell" close={close} label="New schematic…" />
              <hr />
              <p className="menu-title">Closed</p>
              {hidden.map((c) => <button key={c.id} role="menuitem" onClick={() => (close(), actions.openCell(c.id))}>{c.name}</button>)}
            </>
          )}
        </Dropdown>
      ) : (
        <button className="icon small" title="New schematic" aria-label="New schematic" data-tut-id="new-cell" onClick={command("new-cell").run}><Icon name="plus" size={13} /></button>
      )}
      <span className="spacer" />
      {saveState !== "saved" || !hasFolder ? <span className={`save ${saveState}`} title="Latchworks saves every change into the project folder.">{saveText}</span> : null}
      <People />
      {workspace === "digital" ? (
        <button className="tb-run" disabled={digBusy || !digRun} title="Run RTL to GDS flow (F5)" onClick={() => digRun?.()}>
          <Icon name="play" size={11} /> {digBusy ? "Running…" : "Run flow"}
        </button>
      ) : running ? (
        <button className="tb-run stop" disabled={stopping} title={`Stop the simulation · ${runText}`} onClick={() => actions.stopSimulation()}><Icon name="stop" size={11} /> {stopping ? "Stopping…" : "Stop"}<span className="tb-run-time">{runTime}</span></button>
      ) : (
        <button className="tb-run" title="Simulate (F5)" onClick={() => void actions.simulate()}><Icon name="play" size={11} /> Simulate</button>
      )}
    </header>
  );
}
