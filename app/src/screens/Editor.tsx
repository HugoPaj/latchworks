// Main screen: title row, ribbon, browser, the sheet with its floating panels, and the
// results dock (checks and waveforms).

import { useEffect } from "react";
import { SchematicCanvas } from "../canvas/SchematicCanvas.tsx";
import { command, installShortcuts } from "../shortcuts.ts";
import { actions, useApp } from "../store.ts";
import { onProbeSignal, toggleSplitLayout } from "../model/crossprobe.ts";
import { useCrossProbe } from "../model/use-crossprobe.ts";
import { traceVariable } from "../model/results.ts";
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
import { ProposalBanner, ReviewDock } from "../ui/ReviewDock.tsx";
import { Specs, SpecsTab } from "../ui/Specs.tsx";
import { Waveforms } from "../ui/Waveforms.tsx";
import { panelActions, useDrag, usePanels } from "../ui/panels.ts";
import { MaxButton } from "../ui/MaxButton.tsx";
import { PanelBoundary } from "../ui/ErrorBoundary.tsx";

const TOOL_HINT: Record<string, string> = {
  wire: "Wire: click to start, click to add corners, click a pin or wire to finish. Esc to stop.",
  probe: "Probe: click a wire or pin to add it to the plot. Esc to stop.",
  place: "Click on the sheet to place. R rotates, M mirrors, Shift-click places several. Esc to cancel.",
};

const RESULT_TAB_LABEL: Record<string, string> = { waves: "waveforms", checks: "checks", op: "operating point", specs: "specs" };

/** Small floating bar for the view controls used all the time. */
function ViewBar() {
  const tool = useApp((s) => s.tool);
  const grid = useApp((s) => s.grid);
  const propsOpen = usePanels((s) => s.props);
  const splitLayout = useCrossProbe().splitLayout;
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
      <span className="tb-sep" />
      <button
        className={`icon${propsOpen ? " on" : ""}`}
        title="Properties inspector (Q)"
        aria-label="Properties inspector"
        aria-pressed={propsOpen}
        onClick={() => panelActions.showProps(!propsOpen)}
      >
        <Icon name="setup" size={17} />
      </button>
      <button
        className={`icon${splitLayout ? " on" : ""}`}
        title="Split layout: schematic and layout side by side, cross-probed"
        aria-label="Split layout"
        aria-pressed={splitLayout}
        onClick={() => toggleSplitLayout()}
      >
        <Icon name="split" size={17} />
      </button>
      <MaxButton id="sheet" label="drawing" size={17} />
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
  const splitLayout = useCrossProbe().splitLayout;
  const issues = useIssues();
  const height = usePanels((s) => s.resultsHeight);
  const browserWidth = usePanels((s) => s.browserWidth);
  const inspectorWidth = usePanels((s) => s.inspectorWidth);
  const propsOpen = usePanels((s) => s.props);
  const max = usePanels((s) => s.max);
  const hints = usePanels((s) => s.hints);
  const dragResults = useDrag("y", () => usePanels.getState().resultsHeight, panelActions.setResultsHeight, true);
  const dragBrowser = useDrag("x", () => usePanels.getState().browserWidth, panelActions.setBrowserWidth);
  const dragInspector = useDrag("x", () => usePanels.getState().inspectorWidth, panelActions.setInspectorWidth, true);
  useEffect(() => installShortcuts(), []);
  useEffect(() => {
    if (workspace === "layout" || splitLayout) layoutActions.syncFromSchematic();
  }, [workspace, splitLayout]);
  useEffect(() => {
    return onProbeSignal((rawSignal) => {
      const s = useApp.getState();
      // When Waveforms is already mounted and open, let Waveforms handle it directly.
      if (s.workspace === "schematic" && s.bottomOpen && s.bottomTab === "waves") return;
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

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;

  return (
    <div className="editor">
      <PanelBoundary panel="titlebar" label="title bar"><TitleBar /></PanelBoundary>
      <PanelBoundary panel="ribbon" label="ribbon"><Ribbon /></PanelBoundary>
      {workspace === "layout" ? (
        <div className="work" style={{ flex: 1, minHeight: 0 }}>
          <PanelBoundary panel="layout" label="layout workspace" className="center"><LayoutWorkspace onBack={() => actions.setWorkspace("schematic")} /></PanelBoundary>
        </div>
      ) : workspace === "digital" ? (
        <div className="work" style={{ flex: 1, minHeight: 0 }}>
          <PanelBoundary panel="digital" label="digital workspace" className="center"><DigitalWorkspace onBack={() => actions.setWorkspace("schematic")} /></PanelBoundary>
        </div>
      ) : (
      <div className={`work${max ? ` max-${max}` : ""}`} style={{ ["--browser-w" as string]: `${browserWidth}px`, ["--inspector-w" as string]: `${inspectorWidth}px` }}>
        {browserOpen && <PanelBoundary panel="browser" label="browser" className="browser"><Browser /></PanelBoundary>}
        {browserOpen && !max && <div className="splitter splitter-x" role="separator" aria-orientation="vertical" aria-label="Resize the browser" {...dragBrowser} onDoubleClick={() => panelActions.setBrowserWidth(248)} />}
        <main className="center">
          <div className={splitLayout ? "split-panes" : "sheet-wrap card"} style={splitLayout ? undefined : { flex: 1 }}>
            <div className={splitLayout ? "sheet-wrap card split-pane" : "sheet-wrap"} style={splitLayout ? undefined : { position: "absolute", inset: 0 }}>
              <PanelBoundary panel="schematic" label="schematic drawing" className="sheet"><SchematicCanvas /></PanelBoundary>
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
              <PanelBoundary panel="viewbar" label="view bar" className="panel-crash-float"><ViewBar /></PanelBoundary>
            </div>
            {splitLayout && (
              <div className="card split-pane" data-layout="split-pane">
                <PanelBoundary panel="layout-split" label="split layout"><LayoutWorkspace compact /></PanelBoundary>
              </div>
            )}
          </div>
          {bottomOpen && !max && <div className="splitter splitter-y" role="separator" aria-orientation="horizontal" aria-label="Resize the results" {...dragResults} onDoubleClick={() => panelActions.setResultsHeight(270)} />}
          <div className="bottom card" style={{ height: max === "results" ? undefined : bottomOpen ? height : 40 }}>
            <div
              className="bottom-bar"
              {...(max ? {} : dragResults)}
              onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && (useApp.setState({ bottomOpen: true }), panelActions.toggleMax("results"))}
            >
              <div className="bottom-tabs" role="tablist" aria-label="Results">
                <button role="tab" aria-selected={bottomTab === "waves" && bottomOpen} className={`btab${bottomTab === "waves" && bottomOpen ? " on" : ""}`} title="Waveforms" onClick={() => useApp.setState({ bottomTab: "waves", bottomOpen: true })}>
                  <Icon name="waves" size={15} /><span className="btab-label">Waveforms</span>
                  {simStatus === "error" && <span className="count error">!</span>}
                </button>
                <button role="tab" aria-selected={bottomTab === "checks" && bottomOpen} className={`btab${bottomTab === "checks" && bottomOpen ? " on" : ""}`} title="Checks" onClick={() => useApp.setState({ bottomTab: "checks", bottomOpen: true })}>
                  <Icon name="checks" size={15} /><span className="btab-label">Checks</span>
                  {errors > 0 && <span className="count error">{errors}</span>}
                  {warnings > 0 && <span className="count warn">{warnings}</span>}
                  {issues.length === 0 && <span className="count ok"><Icon name="check" size={11} /></span>}
                </button>
                <button role="tab" aria-selected={bottomTab === "op" && bottomOpen} className={`btab${bottomTab === "op" && bottomOpen ? " on" : ""}`} title="Operating point" onClick={() => useApp.setState({ bottomTab: "op", bottomOpen: true })}>
                  <Icon name="opPoint" size={15} /><span className="btab-label">Operating point</span><span className="btab-short">Op point</span>
                </button>
                <SpecsTab on={bottomTab === "specs" && bottomOpen} />
              </div>
              <span className="spacer" />
              {bottomOpen && <MaxButton id="results" label="results" small />}
              {max !== "results" && <button className="icon small" title={bottomOpen ? "Hide results (B)" : "Show results (B)"} onClick={() => useApp.setState({ bottomOpen: !bottomOpen })}><Icon name={bottomOpen ? "down" : "up"} size={13} /></button>}
            </div>
            {bottomOpen && (
              <div className="bottom-body">
                <PanelBoundary key={bottomTab} panel={bottomTab} label={RESULT_TAB_LABEL[bottomTab] ?? "results"}>
                  {bottomTab === "checks" ? <Checks /> : bottomTab === "op" ? <OpTable /> : bottomTab === "specs" ? <Specs /> : <Waveforms />}
                </PanelBoundary>
              </div>
            )}
          </div>
        </main>
        {propsOpen && !max && <div className="splitter splitter-x" role="separator" aria-orientation="vertical" aria-label="Resize the properties inspector" {...dragInspector} onDoubleClick={() => panelActions.setInspectorWidth(292)} />}
        {propsOpen && !max && <PanelBoundary panel="properties" label="properties" className="inspector"><Properties /></PanelBoundary>}
      </div>
      )}
      <PanelBoundary panel="dialogs" label="dialog" className="panel-crash-float"><Modals /></PanelBoundary>
      <PanelBoundary panel="compare" label="compare" className="panel-crash-float"><Compare /></PanelBoundary>
      <PanelBoundary panel="review" label="review dock" className="panel-crash-float"><ReviewDock /></PanelBoundary>
      <PanelBoundary panel="proposal" label="AI proposal" className="panel-crash-float"><ProposalBanner /></PanelBoundary>
    </div>
  );
}
