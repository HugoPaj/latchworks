// Main screen: title row, ribbon, browser, the sheet with its floating panels, and the
// results dock (checks and waveforms).

import { useCallback, useEffect, useRef, useState } from "react";
import { SchematicCanvas } from "../canvas/SchematicCanvas.tsx";
import { command, installShortcuts } from "../shortcuts.ts";
import { actions, useApp } from "../store.ts";
import { onProbeSignal, toggleSplitLayout } from "../model/crossprobe.ts";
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
import { Specs, SpecsTab } from "../ui/Specs.tsx";
import { Waveforms } from "../ui/Waveforms.tsx";
import { panelActions, useDrag, usePanels } from "../ui/panels.ts";
import { MaxButton } from "../ui/MaxButton.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { PanelBoundary } from "../ui/ErrorBoundary.tsx";
import { closePopoutWindow, openPopoutWindow, PopoutPortal } from "../ui/PopoutWindow.tsx";
import { Lazy, lazyNamed } from "../ui/Lazy.tsx";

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
  wire: "Wire: click to start, click to add corners, click a pin or wire to finish. Esc to stop.",
  probe: "Probe: click a wire or pin to add it to the plot. Esc to stop.",
  place: "Click on the sheet to place. R rotates, M mirrors, Shift-click places several. Esc to cancel.",
};

const RESULT_TAB_LABEL: Record<string, string> = { waves: "waveforms", checks: "checks", op: "operating point", specs: "specs" };

/**
 * A panel that can be moved into a separate OS window (a second monitor) and docked back: the
 * window is opened inside the click, and closing it docks the panel again.
 */
function usePopout(opts: { name: string; title: string; width: number; height: number }) {
  const [win, setWin] = useState<Window | null>(null);
  const popOut = () => {
    const w = openPopoutWindow(opts);
    if (!w) return actions.toast("Allow pop-ups to open this panel in a separate window.");
    setWin(w);
  };
  const dock = useCallback(() => setWin((w) => (closePopoutWindow(w), null)), []);
  const closed = useCallback(() => setWin(null), []);
  // The windows close with the editor (a project closing).
  const latest = useRef(win);
  latest.current = win;
  useEffect(() => () => closePopoutWindow(latest.current), []);
  return { win, popOut, dock, closed };
}

/** The Results tabs: Waveforms, Checks, Operating point and Specs. */
function ResultTabs({ shown }: { shown: boolean }) {
  const bottomTab = useApp((s) => s.bottomTab);
  const simStatus = useApp((s) => s.sim.status);
  const issues = useIssues();
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;
  const on = (t: string) => bottomTab === t && shown;
  return (
    <div className="bottom-tabs" role="tablist" aria-label="Results">
      <button role="tab" aria-selected={on("waves")} className={`btab${on("waves") ? " on" : ""}`} title="Waveforms" onClick={() => useApp.setState({ bottomTab: "waves", bottomOpen: true })}>
        <Icon name="waves" size={15} /><span className="btab-label">Waveforms</span>
        {simStatus === "error" && <span className="count error">!</span>}
      </button>
      <button role="tab" aria-selected={on("checks")} className={`btab${on("checks") ? " on" : ""}`} title="Checks" onClick={() => useApp.setState({ bottomTab: "checks", bottomOpen: true })}>
        <Icon name="checks" size={15} /><span className="btab-label">Checks</span>
        {errors > 0 && <span className="count error">{errors}</span>}
        {warnings > 0 && <span className="count warn">{warnings}</span>}
        {issues.length === 0 && <span className="count ok"><Icon name="check" size={11} /></span>}
      </button>
      <button role="tab" aria-selected={on("op")} className={`btab${on("op") ? " on" : ""}`} title="Operating point" onClick={() => useApp.setState({ bottomTab: "op", bottomOpen: true })}>
        <Icon name="opPoint" size={15} /><span className="btab-label">Operating point</span><span className="btab-short">Op point</span>
      </button>
      <SpecsTab on={on("specs")} />
    </div>
  );
}

/** The open Results tab's content. */
function ResultsBody() {
  const bottomTab = useApp((s) => s.bottomTab);
  return (
    <div className="bottom-body">
      <PanelBoundary key={bottomTab} panel={bottomTab} label={RESULT_TAB_LABEL[bottomTab] ?? "results"}>
        {bottomTab === "checks" ? <Checks /> : bottomTab === "op" ? <OpTable /> : bottomTab === "specs" ? <Specs /> : <Waveforms />}
      </PanelBoundary>
    </div>
  );
}

/** Shown where a panel was while it is in its own window. */
function PoppedOut({ what, onDock }: { what: string; onDock: () => void }) {
  return (
    <div className="popped-out" data-popped={what.toLowerCase()}>
      <Icon name="popout" size={14} />
      <span>{what} is in a separate window</span>
      <button className="ghost small popout-dock-btn" onClick={onDock}><Icon name="dockIn" size={12} /> Dock back</button>
    </div>
  );
}

/** Small floating bar for canvas viewport & split-view controls (drawing tools live in the ribbon). */
function ViewBar({ layoutPopped, onPopLayout }: { layoutPopped: boolean; onPopLayout: () => void }) {
  const grid = useApp((s) => s.grid);
  const splitLayout = useCrossProbe().splitLayout;
  const item = (id: string, on = false) => {
    const c = command(id);
    return (
      <Tooltip key={id} title={c.label} keys={c.keys} hint={c.hint} side="left">
        <button className={`icon${on ? " on" : ""}`} aria-label={c.label} onClick={c.run}>
          <Icon name={c.icon!} size={17} />
        </button>
      </Tooltip>
    );
  };
  return (
    <div className="viewbar" role="toolbar" aria-label="View">
      {item("zoom-out")}
      {item("zoom-in")}
      {item("fit")}
      {item("grid", grid)}
      <span className="tb-sep" />
      <Tooltip title="Split layout" hint="Show schematic and layout side by side with live cross-probing" side="left">
        <button
          className={`icon${splitLayout ? " on" : ""}`}
          aria-label="Split layout"
          aria-pressed={splitLayout}
          onClick={() => toggleSplitLayout()}
        >
          <Icon name="split" size={17} />
        </button>
      </Tooltip>
      <Tooltip title={layoutPopped ? "Dock layout" : "Pop out layout"} hint={layoutPopped ? "Bring the layout back into this window" : "Show the layout in a separate window, with live cross-probing (for a second monitor)"} side="left">
        <button className={`icon${layoutPopped ? " on" : ""}`} aria-label={layoutPopped ? "Dock layout" : "Pop out layout"} aria-pressed={layoutPopped} data-popout="layout" onClick={onPopLayout}>
          <Icon name={layoutPopped ? "dockIn" : "popout"} size={17} />
        </button>
      </Tooltip>
      <MaxButton id="sheet" label="drawing" size={17} side="left" />
    </div>
  );
}

export function Editor() {
  const bottomOpen = useApp((s) => s.bottomOpen);
  const browserOpen = useApp((s) => s.browserOpen);
  const tutorial = useApp((s) => s.tutorial);
  const tool = useApp((s) => s.tool);
  const hierarchyStack = useApp((s) => s.hierarchyStack);
  const workspace = useApp((s) => s.workspace);
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const splitLayout = useCrossProbe().splitLayout;
  const cellName = project?.cells.find((c) => c.id === cellId)?.name ?? "";
  const results = usePopout({ name: "lw-results", title: "Results", width: 960, height: 560 });
  const layoutTitle = cellName ? `Layout · ${cellName}` : "Layout";
  const layoutPop = usePopout({ name: "lw-layout", title: layoutTitle, width: 1100, height: 760 });
  const resultsPopped = !!results.win;
  const layoutPopped = !!layoutPop.win;
  const poppedRef = useRef(resultsPopped);
  poppedRef.current = resultsPopped;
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
    if (workspace === "layout" || splitLayout || layoutPopped) layoutActions.syncFromSchematic();
  }, [workspace, splitLayout, layoutPopped]);
  useEffect(() => {
    return onProbeSignal((rawSignal) => {
      const s = useApp.getState();
      // When Waveforms is already mounted and open, let Waveforms handle it directly.
      if (s.bottomTab === "waves" && (poppedRef.current || (s.workspace === "schematic" && s.bottomOpen))) return;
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

  return (
    <div className="editor">
      <PanelBoundary panel="titlebar" label="title bar"><TitleBar /></PanelBoundary>
      <PanelBoundary panel="ribbon" label="ribbon"><Ribbon /></PanelBoundary>
      {workspace === "layout" ? (
        <div className="work" style={{ flex: 1, minHeight: 0 }}>
          {layoutPopped ? (
            <main className="center"><PoppedOut what="Layout" onDock={layoutPop.dock} /></main>
          ) : (
            <PanelBoundary panel="layout" label="layout workspace" className="center"><Lazy center><LayoutWorkspace onBack={() => actions.setWorkspace("schematic")} /></Lazy></PanelBoundary>
          )}
        </div>
      ) : workspace === "digital" ? (
        <div className="work" style={{ flex: 1, minHeight: 0 }}>
          <PanelBoundary panel="digital" label="digital workspace" className="center"><Lazy center><DigitalWorkspace onBack={() => actions.setWorkspace("schematic")} /></Lazy></PanelBoundary>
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
              <PanelBoundary panel="viewbar" label="view bar" className="panel-crash-float"><ViewBar layoutPopped={layoutPopped} onPopLayout={layoutPopped ? layoutPop.dock : layoutPop.popOut} /></PanelBoundary>
            </div>
            {splitLayout && (
              <div className="card split-pane" data-layout="split-pane">
                {layoutPopped ? <PoppedOut what="Layout" onDock={layoutPop.dock} /> : <PanelBoundary panel="layout-split" label="split layout"><Lazy center><LayoutWorkspace compact /></Lazy></PanelBoundary>}
              </div>
            )}
          </div>
          {bottomOpen && !max && !resultsPopped && <div className="splitter splitter-y" role="separator" aria-orientation="horizontal" aria-label="Resize the results" {...dragResults} onDoubleClick={() => panelActions.setResultsHeight(270)} />}
          {resultsPopped ? (
            <div className="bottom card" style={{ height: 40 }}>
              <div className="bottom-bar"><PoppedOut what="Results" onDock={results.dock} /></div>
            </div>
          ) : (
          <div className="bottom card" style={{ height: max === "results" ? undefined : bottomOpen ? height : 40 }}>
            <div
              className="bottom-bar"
              {...(max ? {} : dragResults)}
              onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && (useApp.setState({ bottomOpen: true }), panelActions.toggleMax("results"))}
            >
              <ResultTabs shown={bottomOpen} />
              <span className="spacer" />
              {!max && (
                <Tooltip title="Pop out results" hint="Show the results in a separate window (for a second monitor)">
                  <button className="icon small" aria-label="Pop out results" data-popout="results" onClick={() => (useApp.setState({ bottomOpen: true }), results.popOut())}><Icon name="popout" size={13} /></button>
                </Tooltip>
              )}
              {bottomOpen && <MaxButton id="results" label="results" small />}
              {max !== "results" && <button className="icon small" title={bottomOpen ? "Hide results (Ctrl+J)" : "Show results (Ctrl+J)"} onClick={() => useApp.setState({ bottomOpen: !bottomOpen })}><Icon name={bottomOpen ? "down" : "up"} size={13} /></button>}
            </div>
            {bottomOpen && <ResultsBody />}
          </div>
          )}
        </main>
        {propsOpen && !max && <div className="splitter splitter-x" role="separator" aria-orientation="vertical" aria-label="Resize the properties inspector" {...dragInspector} onDoubleClick={() => panelActions.setInspectorWidth(292)} />}
        {propsOpen && !max && <PanelBoundary panel="properties" label="properties" className="inspector"><Properties /></PanelBoundary>}
      </div>
      )}
      {results.win && (
        <PopoutPortal win={results.win} title="Results" onDock={results.dock} onClose={results.closed}>
          <div className="popout-fill popout-results">
            <div className="bottom-bar"><ResultTabs shown /></div>
            <ResultsBody />
          </div>
        </PopoutPortal>
      )}
      {layoutPop.win && (
        <PopoutPortal win={layoutPop.win} title={layoutTitle} onDock={layoutPop.dock} onClose={layoutPop.closed}>
          <div className="popout-fill popout-layout">
            <PanelBoundary panel="layout-popout" label="layout window"><Lazy center><LayoutWorkspace /></Lazy></PanelBoundary>
          </div>
        </PopoutPortal>
      )}
      <PanelBoundary panel="dialogs" label="dialog" className="panel-crash-float"><Modals /></PanelBoundary>
      <PanelBoundary panel="compare" label="compare" className="panel-crash-float"><Compare /></PanelBoundary>
      <PanelBoundary panel="review" label="review dock" className="panel-crash-float"><ReviewDock /></PanelBoundary>
      <PanelBoundary panel="proposal" label="AI proposal" className="panel-crash-float"><ProposalBanner /></PanelBoundary>
    </div>
  );
}
