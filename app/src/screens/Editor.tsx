// Main screen: the project tabs, title row and ribbon over the open workspace. The schematic
// workspace is a dock (ui/dock/): Browser, the sheet, the Results panels and Properties, each of
// which can be moved, grouped, resized or popped out into a window of its own.

import { useEffect, useMemo } from "react";
import { SchematicCanvas } from "../canvas/SchematicCanvas.tsx";
import { installShortcuts } from "../shortcuts.ts";
import { actions, useApp } from "../store.ts";
import { onProbeSignal } from "../model/crossprobe.ts";
import { useCrossProbe } from "../model/use-crossprobe.ts";
import { traceVariable } from "../model/results.ts";
import { layoutActions } from "../model/layout-store.ts";
import { Browser } from "../ui/Browser.tsx";
import { Checks, useIssues } from "../ui/Checks.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Modals } from "../ui/Modals.tsx";
import { OpLegend, OpTable } from "../ui/OperatingPoint.tsx";
import { Properties } from "../ui/Properties.tsx";
import { Ribbon } from "../ui/Ribbon.tsx";
import { TitleBar } from "../ui/TitleBar.tsx";
import { Tutorial } from "../ui/Tutorial.tsx";
import { ProposalBanner, ReviewDock } from "../ui/ReviewDock.tsx";
import { Specs, SpecsBadge } from "../ui/Specs.tsx";
import { Waveforms } from "../ui/Waveforms.tsx";
import { panelActions, usePanels } from "../ui/panels.ts";
import { MaxButton } from "../ui/MaxButton.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { PanelBoundary } from "../ui/ErrorBoundary.tsx";
import { Lazy, lazyNamed } from "../ui/Lazy.tsx";
import { DockLayout, DockPopouts, useDockPanelDrag, type DockPanelDefs } from "../ui/dock/DockLayout.tsx";
import { dockActions } from "../ui/dock/dock-store.ts";
import { isResultPanel, RESULT_PANELS } from "../ui/dock/dock-panels.ts";

// The layout and digital workspaces and Compare load when first shown, each in a chunk of its own,
// so opening a project and drawing a schematic never waits for them.
const LayoutWorkspace = lazyNamed(() => import("./LayoutWorkspace.tsx"), "LayoutWorkspace");
const DigitalWorkspace = lazyNamed(() => import("./DigitalWorkspace.tsx"), "DigitalWorkspace");
const CompareView = lazyNamed(() => import("../ui/Compare.tsx"), "Compare");

/** Compare (Ctrl+Shift+D, a proposal's review): its code loads when it first opens. */
function Compare() {
  const open = useApp((s) => s.modal === "compare");
  return open ? <Lazy><CompareView /></Lazy> : null;
}

const TOOL_HINT: Record<string, string> = {
  wire: "Wire: click or drag from a pin; click to add corners, a pin or wire to finish. Tab or / flips the bend, Backspace undoes a corner, Enter or right-click ends, Esc cancels.",
  probe: "Probe: click a wire or pin to add it to the plot. Esc to stop.",
  place: "Click on the sheet to place; a two-pin part dropped on a wire goes in series. R rotates, M mirrors, Shift-click places several. Esc to cancel.",
  paste: "Click to place the pasted selection. R rotates, M mirrors, Shift-click pastes several. Esc to cancel.",
  zoombox: "Zoom: drag a box around what to zoom into. Esc to cancel.",
};

/** The Checks tab's counts: errors, warnings, or a tick when there is nothing to fix. */
function ChecksBadge() {
  const issues = useIssues();
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;
  return (
    <>
      {errors > 0 && <span className="count error">{errors}</span>}
      {warnings > 0 && <span className="count warn">{warnings}</span>}
      {issues.length === 0 && <span className="count ok"><Icon name="check" size={11} /></span>}
    </>
  );
}

/** The Waveforms tab's mark when the last run failed. */
function WavesBadge() {
  const failed = useApp((s) => s.sim.status === "error");
  return failed ? <span className="count error">!</span> : null;
}

const RESULTS = new Set<string>(RESULT_PANELS);
const NONE = new Set<string>();

/** Whether Waveforms is on screen now (docked and shown, or in its own window), so it takes probes itself. */
function wavesOnScreen(): boolean {
  return dockActions.isPopped("schematic", "waves") || !!document.querySelector('.dock-host[data-dock-panel="waves"]');
}

/**
 * Sculpted top-right gray notch over the full-bleed schematic canvas: exposes the same `--shell`
 * topbar as Browser and Waveforms with a drag grip, Full screen, and Pop out. Grabbing anywhere on
 * the notch drags the Schematic pane in the dock (or past the window edge to pop out).
 */
function SheetNotch({ dock }: { dock: ReturnType<typeof useDockPanelDrag> }) {
  if (!dock || !dock.alone) return null;
  return (
    <div
      className="sheet-notch draggable"
      role="toolbar"
      aria-label="Schematic controls"
      title="Drag to move Schematic, or past the window edge to pop out"
      data-dock-drag="schematic"
      onPointerDown={dock.onPointerDown}
    >
      <svg className="sheet-notch-curve" viewBox="0 0 22 34" preserveAspectRatio="none" aria-hidden="true">
        <path className="sheet-notch-fill" d="M 0 0 L 22 0 L 22 34 C 11 34, 11 0, 0 0 Z" />
        <path className="sheet-notch-stroke" d="M 0 0.5 C 11 0.5, 11 33.5, 22 33.5" />
      </svg>
      <div className="sheet-notch-bar">
        <span className="sheet-notch-grip" aria-hidden="true">
          <Icon name="grip" size={12} />
        </span>
        <MaxButton id="sheet" label="drawing" small />
        <Tooltip title="Pop out schematic" hint="Show the schematic in a separate window (for a second monitor)" side="bottom">
          <button className="icon small dock-pop" aria-label="Pop out schematic" data-popout="schematic" onClick={dock.popOut}>
            <Icon name="popout" size={13} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

/** The sheet: the schematic canvas (with the layout beside it in the split view) and what floats over it. */
function SheetArea() {
  const tutorial = useApp((s) => s.tutorial);
  const tool = useApp((s) => s.tool);
  const hierarchyStack = useApp((s) => s.hierarchyStack);
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const hints = usePanels((s) => s.hints);
  const splitLayout = useCrossProbe().splitLayout;
  const dock = useDockPanelDrag("schematic");
  return (
    <main className="center dock-sheet">
      <div className={splitLayout ? "split-panes sheet-stage" : "sheet-wrap sheet-stage"} style={splitLayout ? undefined : { flex: 1 }}>
        <div className={splitLayout ? "sheet-wrap card split-pane" : "sheet-wrap"} style={splitLayout ? undefined : { position: "absolute", inset: 0 }}>
          <PanelBoundary panel="schematic" label="schematic drawing" className="sheet"><SchematicCanvas /></PanelBoundary>
          <PanelBoundary panel="viewbar" label="schematic controls" className="panel-crash-float"><SheetNotch dock={dock} /></PanelBoundary>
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
          {(hints || tutorial) && TOOL_HINT[tool.type] && <div className="tool-hint">{TOOL_HINT[tool.type]}</div>}
          {tutorial && <PanelBoundary panel="tutorial" label="tutorial" className="panel-crash-float"><Tutorial /></PanelBoundary>}
          <PanelBoundary panel="op-legend" label="operating-point legend" className="panel-crash-float"><OpLegend /></PanelBoundary>
        </div>
        {splitLayout && (
          <div className="card split-pane" data-layout="split-pane">
            <PanelBoundary panel="layout-split" label="split layout"><Lazy center><LayoutWorkspace compact /></Lazy></PanelBoundary>
          </div>
        )}
      </div>
    </main>
  );
}

/** One Results panel's content, framed as the Results dock frames it. */
function ResultBody({ id }: { id: string }) {
  return <div className="bottom-body">{id === "checks" ? <Checks /> : id === "op" ? <OpTable /> : id === "specs" ? <Specs /> : <Waveforms />}</div>;
}

export function Editor() {
  const bottomOpen = useApp((s) => s.bottomOpen);
  const browserOpen = useApp((s) => s.browserOpen);
  const bottomTab = useApp((s) => s.bottomTab);
  const workspace = useApp((s) => s.workspace);
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const splitLayout = useCrossProbe().splitLayout;
  const cellName = project?.cells.find((c) => c.id === cellId)?.name ?? "";
  const schematicTitle = cellName ? `Schematic · ${cellName}` : "Schematic";
  const propsOpen = usePanels((s) => s.props);
  const max = usePanels((s) => s.max);
  useEffect(() => installShortcuts(), []);
  useEffect(() => {
    if (workspace === "layout" || splitLayout) layoutActions.syncFromSchematic();
  }, [workspace, splitLayout]);
  useEffect(() => {
    return onProbeSignal((rawSignal) => {
      const s = useApp.getState();
      // When Waveforms is on screen it takes the probe itself.
      if (s.bottomTab === "waves" && s.bottomOpen && wavesOnScreen()) return;
      if (dockActions.isPopped("schematic", "waves")) return;
      const target = rawSignal.trim();
      if (!target) return;
      const low = target.toLowerCase();
      const bareNet = /^v\(([^)]+)\)$/i.exec(target)?.[1]?.trim();
      const vars = s.sim.plots.flatMap((p) => p.vars.map((v) => v.name));
      const matched =
        vars.find((v) => v.toLowerCase() === low) ??
        (bareNet ? vars.find((v) => v.toLowerCase() === `v(${bareNet.toLowerCase()})`) : undefined) ??
        vars.find((v) => v.toLowerCase() === `v(${low})`);
      const toStore = matched
        ? (/^v\(([^)]+)\)$/i.exec(matched)?.[1] ?? matched)
        : (bareNet ?? target);
      if (!toStore || toStore === "0") return;
      const targetVar = traceVariable(toStore).toLowerCase();
      const exists = s.traces.some((t) => t.toLowerCase() === toStore.toLowerCase() || traceVariable(t).toLowerCase() === targetVar);
      useApp.setState({
        ...(exists ? {} : { traces: [...s.traces, toStore] }),
        bottomTab: "waves",
        bottomOpen: true,
      });
    });
  }, []);

  // Browser, Properties and the Results panels show and hide with their toggles (Ctrl+B, Q,
  // Ctrl+J) and keep their place in the dock while hidden. Hidden Results stay as a tab bar.
  const hidden = useMemo(() => {
    const h = new Set<string>();
    if (!browserOpen) h.add("browser");
    if (!propsOpen) h.add("properties");
    if (!bottomOpen) for (const r of RESULT_PANELS) h.add(r);
    return h;
  }, [browserOpen, propsOpen, bottomOpen]);
  // Sync programmatic bottomTab changes (e.g. Simulate, probe, shortcuts) into the dock's active tab,
  // while still letting non-result panels (like Browser or Properties) share that tab group and be active.
  useEffect(() => {
    if (bottomOpen) dockActions.activate("schematic", bottomTab);
  }, [bottomTab, bottomOpen]);
  const dockMax = max === "sheet" ? "schematic" : max === "results" ? bottomTab : max === "browser" ? "browser" : null;
  const panels: DockPanelDefs = {
    browser: { render: () => <Browser />, className: "browser", popout: { width: 380, height: 680 } },
    schematic: { render: () => <SheetArea />, popout: { width: 1100, height: 760, title: schematicTitle } },
    waves: { render: () => <ResultBody id="waves" />, tabClass: "btab", badge: <WavesBadge />, popout: { width: 1000, height: 600 } },
    checks: { render: () => <ResultBody id="checks" />, tabClass: "btab", badge: <ChecksBadge />, popout: { width: 720, height: 520 } },
    op: { render: () => <ResultBody id="op" />, tabClass: "btab", popout: { width: 820, height: 560 } },
    specs: { render: () => <ResultBody id="specs" />, tabClass: "btab", badge: <SpecsBadge />, tabData: { specs: "tab" }, popout: { width: 960, height: 600 } },
    properties: { render: () => <Properties />, className: "inspector", popout: { width: 380, height: 680 } },
  };

  return (
    <div className="editor">
      <PanelBoundary panel="titlebar" label="title bar"><TitleBar /></PanelBoundary>
      <PanelBoundary panel="ribbon" label="ribbon"><Ribbon /></PanelBoundary>
      {workspace === "layout" ? (
        <div className="work" style={{ flex: 1, minHeight: 0 }}>
          <PanelBoundary panel="layout" label="layout workspace" className="center"><Lazy center><LayoutWorkspace onBack={() => actions.setWorkspace("schematic")} /></Lazy></PanelBoundary>
        </div>
      ) : workspace === "digital" ? (
        <div className="work" style={{ flex: 1, minHeight: 0 }}>
          <PanelBoundary panel="digital" label="digital workspace" className="center"><Lazy center><DigitalWorkspace onBack={() => actions.setWorkspace("schematic")} /></Lazy></PanelBoundary>
        </div>
      ) : (
        <div className={`work${max ? ` max-${max}` : ""}`}>
          <DockLayout
            ws="schematic"
            label="Schematic workspace"
            panels={panels}
            hidden={hidden}
            collapsed={bottomOpen ? NONE : RESULTS}
            max={dockMax}
            popouts={false}
            onActivate={(id) => isResultPanel(id) && useApp.setState({ bottomTab: id, bottomOpen: true })}
            onHeaderDoubleClick={({ tabs }) => {
              if (tabs.some(isResultPanel)) {
                useApp.setState({ bottomOpen: true });
                panelActions.toggleMax("results");
              } else if (tabs.includes("browser")) panelActions.toggleMax("browser");
            }}
            headerExtra={({ tabs, collapsed }) =>
              tabs.some(isResultPanel) ? (
                <>
                  {max !== "results" && (
                    <button className="icon small" title={bottomOpen ? "Hide results (Ctrl+J)" : "Show results (Ctrl+J)"} aria-label={bottomOpen ? "Hide results" : "Show results"} onClick={() => useApp.setState({ bottomOpen: !bottomOpen })}>
                      <Icon name={bottomOpen ? "down" : "up"} size={13} />
                    </button>
                  )}
                  {!collapsed && tabs.includes(bottomTab) && <MaxButton id="results" label="results" small />}
                </>
              ) : tabs.includes("browser") && !collapsed ? (
                <MaxButton id="browser" label="browser" small />
              ) : null
            }
          />
        </div>
      )}
      <DockPopouts ws="schematic" panels={panels} />
      <PanelBoundary panel="dialogs" label="dialog" className="panel-crash-float"><Modals /></PanelBoundary>
      <PanelBoundary panel="compare" label="compare" className="panel-crash-float"><Compare /></PanelBoundary>
      <PanelBoundary panel="review" label="review dock" className="panel-crash-float"><ReviewDock /></PanelBoundary>
      <PanelBoundary panel="proposal" label="AI proposal" className="panel-crash-float"><ProposalBanner /></PanelBoundary>
    </div>
  );
}
