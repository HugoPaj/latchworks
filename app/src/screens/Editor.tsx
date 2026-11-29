// Main screen: title row, ribbon, browser, the sheet with its floating panels, and the
// results dock (checks and waveforms).

import { useEffect, useRef, useState } from "react";
import { SchematicCanvas } from "../canvas/SchematicCanvas.tsx";
import { command, installShortcuts } from "../shortcuts.ts";
import { actions, useApp } from "../store.ts";
import { layoutActions } from "../model/layout-store.ts";
import { LayoutWorkspace } from "./LayoutWorkspace.tsx";
import { DigitalWorkspace } from "./DigitalWorkspace.tsx";
import { Browser } from "../ui/Browser.tsx";
import { Checks, useIssues } from "../ui/Checks.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Modals } from "../ui/Modals.tsx";
import { OpLegend, OpTable } from "../ui/OperatingPoint.tsx";
import { Properties } from "../ui/Properties.tsx";
import { Ribbon } from "../ui/Ribbon.tsx";
import { TitleBar } from "../ui/TitleBar.tsx";
import { Tutorial } from "../ui/Tutorial.tsx";
import { Compare } from "../ui/Compare.tsx";
import { Specs, SpecsTab } from "../ui/Specs.tsx";
import { Waveforms } from "../ui/Waveforms.tsx";

const TOOL_HINT: Record<string, string> = {
  wire: "Wire: click to start, click to add corners, click a pin or wire to finish. Esc to stop.",
  probe: "Probe: click a wire or pin to add it to the plot. Esc to stop.",
  place: "Click on the sheet to place. R rotates, M mirrors, Shift-click places several. Esc to cancel.",
};

/** Small floating bar for the view controls used all the time. */
function ViewBar() {
  const tool = useApp((s) => s.tool);
  const grid = useApp((s) => s.grid);
  const item = (id: string, on = false) => {
    const c = command(id);
    return (
      <button key={id} className={`icon${on ? " on" : ""}`} title={`${c.label}${c.keys ? `  (${c.keys})` : ""}`} aria-label={c.label} onClick={c.run}>
        <Icon name={c.icon!} size={17} />
      </button>
    );
  };
  return (
    <div className="viewbar" role="toolbar" aria-label="View">
      {item("select", tool.type === "select")}
      {item("wire", tool.type === "wire")}
      {item("probe", tool.type === "probe")}
      <span className="tb-sep" />
      {item("zoom-out")}
      {item("zoom-in")}
      {item("fit")}
      {item("grid", grid)}
    </div>
  );
}

export function Editor() {
  const bottomTab = useApp((s) => s.bottomTab);
  const bottomOpen = useApp((s) => s.bottomOpen);
  const browserOpen = useApp((s) => s.browserOpen);
  const tutorial = useApp((s) => s.tutorial);
  const tool = useApp((s) => s.tool);
  const simStatus = useApp((s) => s.sim.status);
  const hierarchyStack = useApp((s) => s.hierarchyStack);
  const workspace = useApp((s) => s.workspace);
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const issues = useIssues();
  const [height, setHeight] = useState(270);
  const drag = useRef<{ y: number; h: number } | null>(null);
  useEffect(() => installShortcuts(), []);
  useEffect(() => {
    if (workspace === "layout") layoutActions.syncFromSchematic();
  }, [workspace]);

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;

  return (
    <div className="editor">
      <TitleBar />
      <Ribbon />
      {workspace === "layout" ? (
        <div className="work" style={{ flex: 1, minHeight: 0 }}>
          <LayoutWorkspace onBack={() => actions.setWorkspace("schematic")} />
        </div>
      ) : workspace === "digital" ? (
        <div className="work" style={{ flex: 1, minHeight: 0 }}>
          <DigitalWorkspace onBack={() => actions.setWorkspace("schematic")} />
        </div>
      ) : (
      <div className="work">
        {browserOpen && <Browser />}
        <main className="center">
          <div className="sheet-wrap card">
            <SchematicCanvas />
            {hierarchyStack.length > 0 && project && (
              <div className="hier-bar" role="navigation" aria-label="Hierarchy">
                {hierarchyStack.map((frame, i) => {
                  const c = project.cells.find((x) => x.id === frame.cellId);
                  return (
                    <span key={`${frame.cellId}-${i}`} className="hier-seg">
                      <button className="ghost small" onClick={() => actions.ascendHierarchy(i)}>{c?.name ?? "cell"}</button>
                      <span className="muted">› {frame.instanceName} ›</span>
                    </span>
                  );
                })}
                <b>{project.cells.find((x) => x.id === cellId)?.name ?? ""}</b>
                <button className="ghost small" onClick={() => actions.ascendHierarchy()}>↑ Ascend</button>
              </div>
            )}
            {TOOL_HINT[tool.type] && <div className="tool-hint">{TOOL_HINT[tool.type]}</div>}
            {tutorial && <Tutorial />}
            <Properties />
            <OpLegend />
            <ViewBar />
          </div>
          <div className="bottom card" style={{ height: bottomOpen ? height : 36 }}>
            <div
              className="bottom-bar"
              onPointerDown={(e) => {
                if ((e.target as HTMLElement).closest("button")) return;
                drag.current = { y: e.clientY, h: height };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => drag.current && setHeight(Math.max(120, Math.min(window.innerHeight - 320, drag.current.h + drag.current.y - e.clientY)))}
              onPointerUp={() => (drag.current = null)}
            >
              <button className={`btab${bottomTab === "waves" && bottomOpen ? " on" : ""}`} onClick={() => useApp.setState({ bottomTab: "waves", bottomOpen: true })}>
                <Icon name="waves" size={15} /> Waveforms
                {simStatus === "error" && <span className="count error">!</span>}
              </button>
              <button className={`btab${bottomTab === "checks" && bottomOpen ? " on" : ""}`} onClick={() => useApp.setState({ bottomTab: "checks", bottomOpen: true })}>
                <Icon name="checks" size={15} /> Checks
                {errors > 0 && <span className="count error">{errors}</span>}
                {warnings > 0 && <span className="count warn">{warnings}</span>}
                {issues.length === 0 && <span className="count ok"><Icon name="check" size={11} /></span>}
              </button>
              <button className={`btab${bottomTab === "op" && bottomOpen ? " on" : ""}`} onClick={() => useApp.setState({ bottomTab: "op", bottomOpen: true })}>
                <Icon name="opPoint" size={15} /> Operating point
              </button>
              <SpecsTab on={bottomTab === "specs" && bottomOpen} />
              <span className="spacer" />
              <button className="icon small" title={bottomOpen ? "Hide results (B)" : "Show results (B)"} onClick={() => useApp.setState({ bottomOpen: !bottomOpen })}><Icon name={bottomOpen ? "down" : "up"} size={13} /></button>
            </div>
            {bottomOpen && <div className="bottom-body">{bottomTab === "checks" ? <Checks /> : bottomTab === "op" ? <OpTable /> : bottomTab === "specs" ? <Specs /> : <Waveforms />}</div>}
          </div>
        </main>
      </div>
      )}
      <Modals />
      <Compare />
    </div>
  );
}
