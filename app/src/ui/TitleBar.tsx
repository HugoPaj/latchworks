// Title row: the mark (home), the File menu (headed by the project and its process), undo and
// redo, the open projects as draggable/tear-off pill tabs, and on the right sharing and Simulate.

import { useState } from "react";
import { command, formatShortcut } from "../shortcuts.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { canRedo, canUndo, layoutActions, useLayout } from "../model/layout-store.ts";
import { useDigitalFlow, useDigitalRun } from "./digital-bridge.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Logo } from "./Logo.tsx";
import { Icon } from "./Icon.tsx";
import { NamePrompt } from "./NamePrompt.tsx";
import { ProjectTabBar } from "./ProjectTabBar.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { elapsedText, runReadout } from "./RunStatus.tsx";
import { People } from "../collab/Share.tsx";
import { useCrossProbe } from "../model/use-crossprobe.ts";

function MenuItem({ id, close, label }: { id: string; close: () => void; label?: string }) {
  const c = command(id);
  return (
    <button role="menuitem" onClick={() => (close(), c.run())}>
      <span className="menu-grow">{label ?? c.label}</span>
      {c.keys && <kbd>{formatShortcut(c.keys)}</kbd>}
    </button>
  );
}

export function TitleBar() {
  const project = useApp((s) => s.project)!;
  const cellId = useApp((s) => s.cellId);
  const hasFolder = useApp((s) => !!s.dir);
  const saveState = useApp((s) => s.saveState);
  const pdks = useApp((s) => s.pdks);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const pdk = pdkOf(project, pdks);
  const cell = project.cells.find((c) => c.id === cellId);
  const running = useApp((s) => s.sim.status === "running");
  const stopping = useApp((s) => !!s.sim.stopping);
  const runTime = useApp((s) => (s.sim.status === "running" ? elapsedText(s.sim.live?.seconds ?? 0) : ""));
  const runText = useApp((s) => (s.sim.status === "running" ? runReadout(s.sim).detail : ""));
  const workspace = useApp((s) => s.workspace);
  // In a live session undo lives in the shared document (sharedUndo), not in the local history.
  const canSchUndo = useApp((s) => (s.sharedUndo ? s.sharedUndo.undo : s.past.length > 0));
  const canSchRedo = useApp((s) => (s.sharedUndo ? s.sharedUndo.redo : s.future.length > 0));
  const canLayUndo = useLayout(canUndo);
  const canLayRedo = useLayout(canRedo);
  // Undo and Redo act on the layout in its workspace, and in the split view when the layout pane
  // was the last one clicked or focused; on the schematic otherwise.
  const cp = useCrossProbe();
  const history: "layout" | "schematic" | null = workspace === "layout" || (workspace === "schematic" && cp.splitLayout && cp.activePane === "layout") ? "layout" : workspace === "schematic" ? "schematic" : null;
  const undoEnabled = history === "layout" ? canLayUndo : history === "schematic" ? canSchUndo : false;
  const redoEnabled = history === "layout" ? canLayRedo : history === "schematic" ? canSchRedo : false;
  const digBusy = useDigitalFlow((d) => d.busy);
  const digRun = useDigitalFlow((d) => d.run);
  const digCancel = useDigitalFlow((d) => d.cancel);
  const digHarden = useDigitalFlow((d) => d.harden);
  const digCancelHarden = useDigitalFlow((d) => d.cancelHarden);
  // With the PDK's own standard cells, Harden is the digital workspace's main action; Preview stays in the ribbon.
  const digCanHarden = useDigitalFlow((d) => d.canHarden);
  const hardening = useDigitalRun((r) => r.macroBusy === "harden");
  const macroBusy = useDigitalRun((r) => r.macroBusy !== null);
  const saveText = !hasFolder ? "Not saved on this computer" : saveState === "saved" ? "All changes saved" : saveState === "error" ? "Could not save" : "Saving…";

  return (
    <header className="titlebar">
      <Tooltip title="Home" hint="Recent projects, starter circuits, and preferences">
        <button className="app-mark" aria-label="Home" onClick={() => actions.showBackstage("start")}>
          <Logo size={20} />
        </button>
      </Tooltip>
      <Dropdown className="tb-menu" button="File" tip={{ title: "File menu", hint: pdk ? `${project.name} · ${pdk.manifest.name} ${project.pdk.version}, ${pdk.manifest.node}` : project.name }}>
        {(close) => (
          <>
            <p className="menu-title" data-tb="project">{project.name}{pdk ? ` · ${pdk.manifest.name}` : ""}</p>
            <MenuItem id="home" close={close} label="Home" />
            <MenuItem id="new-project" close={close} label="New project…" />
            <MenuItem id="open-project" close={close} label="Open project…" />
            <hr />
            <MenuItem id="new-cell" close={close} label="New cell…" />
            {cell && <button role="menuitem" onClick={() => (close(), setRenaming({ id: cell.id, name: cell.name }))}><span className="menu-grow">Rename “{cell.name}”</span></button>}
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
      <Tooltip title="Undo" keys="Ctrl+Z" hint={`Undo the last ${history === "layout" ? "layout" : "schematic"} edit`} note={!undoEnabled ? "Nothing to undo" : undefined}>
        <button
          className="icon small"
          aria-label="Undo"
          disabled={!undoEnabled}
          onClick={() => (history === "layout" ? layoutActions.undo() : history === "schematic" ? actions.undo() : undefined)}
        >
          <Icon name="undo" size={14} />
        </button>
      </Tooltip>
      <Tooltip title="Redo" keys="Ctrl+Shift+Z" hint={`Re-apply the last undone ${history === "layout" ? "layout" : "schematic"} edit`} note={!redoEnabled ? "Nothing to redo" : undefined}>
        <button
          className="icon small"
          aria-label="Redo"
          disabled={!redoEnabled}
          onClick={() => (history === "layout" ? layoutActions.redo() : history === "schematic" ? actions.redo() : undefined)}
        >
          <Icon name="redo" size={14} />
        </button>
      </Tooltip>
      <span className="tb-sep" />
      <ProjectTabBar />
      <span className="spacer" />
      {saveState !== "saved" || !hasFolder ? <span className={`save ${saveState}`} title="Latchworks saves every change into the project folder.">{saveText}</span> : null}
      <People />
      {workspace === "digital" && digCanHarden && hardening ? (
        <Tooltip title="Cancel hardening" hint="Stop the harden run; nothing is written to macros/">
          <button className="tb-run stop" data-digital="stop-harden" onClick={() => digCancelHarden?.()}><Icon name="stop" size={11} /> Cancel</button>
        </Tooltip>
      ) : workspace === "digital" && digCanHarden ? (
        <Tooltip title="Harden onto foundry cells" hint="Synthesize, place and route the RTL on the PDK's own standard cells into macros/<top>/, and show the real foundry layout">
          <button className="tb-run" data-digital="tb-harden" disabled={!digHarden || macroBusy} onClick={() => digHarden?.()}>
            <Icon name="play" size={11} /> Harden
          </button>
        </Tooltip>
      ) : workspace === "digital" && digBusy ? (
        <Tooltip title="Stop the flow" hint="Cancel the RTL to GDS run in progress; the last result stays">
          <button className="tb-run stop" data-digital="stop" onClick={() => digCancel?.()}><Icon name="stop" size={11} /> Stop</button>
        </Tooltip>
      ) : workspace === "digital" ? (
        <Tooltip title="Run Instant Preview (estimate only)" keys="F5" hint="Synthesize the RTL onto generic cells, place and route it, and estimate area, timing and power; not foundry silicon">
          <button className="tb-run" disabled={!digRun} onClick={() => digRun?.()}>
            <Icon name="play" size={11} /> Preview
          </button>
        </Tooltip>
      ) : running ? (
        <Tooltip title="Stop simulation" hint={runText || "Stop the active simulation run"}>
          <button className="tb-run stop" disabled={stopping} onClick={() => actions.stopSimulation()}><Icon name="stop" size={11} /> {stopping ? "Stopping…" : "Stop"}<span className="tb-run-time">{runTime}</span></button>
        </Tooltip>
      ) : (
        <Tooltip title={workspace === "layout" ? "Simulate schematic" : "Simulate"} keys="F5" hint={workspace === "layout" ? "Run the open cell's schematic simulation analyses" : "Run the configured SPICE analyses and plot waveforms"}>
          <button className="tb-run" onClick={() => void actions.simulate()}><Icon name="play" size={11} /> {workspace === "layout" ? "Simulate schematic" : "Simulate"}</button>
        </Tooltip>
      )}
      {renaming && (
        <NamePrompt
          title="Rename cell"
          label="New name"
          action="Rename"
          initial={renaming.name}
          onClose={() => setRenaming(null)}
          onSubmit={(next) => {
            actions.renameCell(renaming.id, next);
            setRenaming(null);
          }}
        />
      )}
    </header>
  );
}
