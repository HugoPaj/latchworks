// Layout workspace: generate a layout from the open schematic, interactively move/rotate/flip
// instances, route multi-layer Manhattan metal with automatic PDK via stacks, inspect live
// ratsnest flylines and rulers, cross-probe with Schematic & Waveforms, and run DRC / LVS / PEX.
//
// This file is the screen and its toolbar, dialogs and keyboard shortcuts. The canvas is
// LayoutCanvas.tsx (drawing in layout-draw.ts, view model in layout-view.ts); the layer palette
// and the DRC / LVS / PEX / density / export drawers are LayoutPanels.tsx.

import { useEffect, useMemo, useRef, useState } from "react";
import { LAYER, lvsVerdictText, routingStack, type LayerName } from "../../../core/layout.ts";
import { clearHighlight, toggleSplitLayout } from "../model/crossprobe.ts";
import { useCrossProbe } from "../model/use-crossprobe.ts";
import { canRedo, canUndo, currentLayout, layoutActions, layoutExtraction, ROUTE_MODES, useLayout, type LayoutDrawer, type LayoutTool, type SnapMode } from "../model/layout-store.ts";
import { useApp } from "../store.ts";
import { PanelBoundary } from "../ui/ErrorBoundary.tsx";
import { PadRingDialog } from "../ui/PadRing.tsx";
import { selectedOrientationNote, type ActiveRoute } from "./layout-view.ts";
import { commitRouteInMode, LayoutCanvas } from "./LayoutCanvas.tsx";
import { LayoutInspector } from "./LayoutInspector.tsx";
import { SpecBudgetBar } from "./SpecBudgetBar.tsx";
import { layoutXlActions, sourceDiff, useLayoutXl } from "../model/layout-xl-store.ts";
import { DrcPanel, ExportPanel, FinishPanel, LayerPalette, LvsPanel, PexPanel, SignoffLvs, usePdk } from "./LayoutPanels.tsx";
import "../ui/silicon.css";

const TOOLS: [LayoutTool, string, string][] = [
  ["select", "Select", "Select shapes/instances to cross-probe (V); Shift/Alt+click net to plot"],
  ["move", "Move", "Drag instances on grid with live ratsnest (M)"],
  ["route", "Route", "Click-to-route Manhattan metal with auto-vias (R)"],
  ["ruler", "Ruler", "Measure Δx, Δy and distance in µm (K)"],
  ["rect", "Rect", "Draw a rectangle on the active layer (B)"],
  ["path", "Path", "Draw a path on the active layer (P)"],
  ["via", "Via", "Place a via stack (O)"],
  ["stretch", "Stretch", "Stretch an edge of the selected shapes (S)"],
  ["chop", "Chop", "Cut a box out of the selected shapes (Shift+C)"],
  ["pin", "Pin", "Drag a pin box on the metal (Shift+L)"],
  ["label", "Label", "Click to label the net on the metal (L)"],
  ["marknet", "Mark", "Mark a net through vias and placed cells (N; Shift adds)"],
];

/** Rows, columns and pitch for arraying the selected shapes. */
function ArrayDialog() {
  const d = useLayout((s) => s.draw);
  const [rows, setRows] = useState(String(d.rows));
  const [cols, setCols] = useState(String(d.cols));
  const [px, setPx] = useState(String(d.pitchX / 1000));
  const [py, setPy] = useState(String(d.pitchY / 1000));
  const apply = () => layoutActions.arraySelection(Number(rows), Number(cols), Math.round(Number(px) * 1000), Math.round(Number(py) * 1000));
  return (
    <div className="si-dialog" data-layout="array-dialog" onKeyDown={(e) => e.key === "Enter" && apply()}>
      <div className="si-group-head">Array the selected shapes</div>
      <p className="muted small">Copies the selected wires, vias and rectangles; the original stays at the bottom left. The pitch starts at the selection's size plus the minimum spacing.</p>
      <div className="si-form">
        <label>Rows <input type="number" min={1} step={1} value={rows} onChange={(e) => setRows(e.target.value)} data-field="rows" /></label>
        <label>Columns <input type="number" min={1} step={1} value={cols} onChange={(e) => setCols(e.target.value)} data-field="cols" /></label>
        <label>Pitch X (µm) <input type="number" step={0.005} value={px} onChange={(e) => setPx(e.target.value)} data-field="pitch-x" /></label>
        <label>Pitch Y (µm) <input type="number" step={0.005} value={py} onChange={(e) => setPy(e.target.value)} data-field="pitch-y" /></label>
      </div>
      <div className="si-bar">
        <button className="primary small" data-layout="array-apply" onClick={apply}>Array</button>
        <button className="ghost small" onClick={() => layoutActions.setDraw({ arrayOpen: false })}>Cancel</button>
      </div>
    </div>
  );
}

/** Picks another cell of the project to place in this layout as a sub-cell. */
function PlaceCellDialog() {
  const cellId = useApp((s) => s.cellId);
  const cells = useApp((s) => s.project?.cells ?? []);
  const have = useLayout((s) => s.layouts);
  const others = cells.filter((c) => c.id !== cellId);
  return (
    <div className="si-dialog" data-layout="place-dialog" onKeyDown={(e) => e.key === "Escape" && layoutActions.setPlaceOpen(false)}>
      <div className="si-group-head">Place a cell</div>
      <p className="muted small">Its layout goes to the right of this one as a placed cell: drag it, turn it (T), mirror it (F), and descend into it (X) to edit it. Its pins join the nets of the same name here, so route to them and run LVS. A cell without a layout gets one generated from its schematic.</p>
      {others.length ? (
        <div className="si-list">
          {others.map((c) => (
            <button key={c.id} className="ghost small" data-place-cell={c.name} onClick={() => layoutActions.placeCell(c.id)}>
              {c.name} <span className="muted">{have[c.id] ? "(its layout)" : "(generate from schematic)"}</span>
            </button>
          ))}
        </div>
      ) : (
        <p className="small">This project has no other cell. Add one (File, New cell), draw or generate it, then place it here.</p>
      )}
      <div className="si-bar">
        <button className="ghost small" onClick={() => layoutActions.setPlaceOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}

/** Where the open layout sits in the hierarchy, with Return when descended into a placed cell. */
function HierarchyBar() {
  const stack = useApp((s) => s.hierarchyStack);
  const cells = useApp((s) => s.project?.cells ?? []);
  const cellName = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.name ?? "");
  const refs = useLayout((s) => currentLayout(s)?.refs?.length ?? 0);
  const peek = useLayout((s) => s.foundryPeek);
  if (!stack.length && !refs) return null;
  return (
    <span className="si-hier" data-layout="hierarchy">
      {stack.map((f) => `${cells.find((c) => c.id === f.cellId)?.name ?? "cell"} / ${f.instanceName} / `).join("")}
      <b>{cellName}</b>
      {peek ? <> / {peek.ref} / <b data-layout="foundry-peek">{peek.label}</b> <span className="muted">(foundry cell, read-only)</span></> : null}
      {refs && !peek ? <span className="muted"> · {refs} placed cell{refs > 1 ? "s" : ""}</span> : null}
      {peek ? <button className="ghost small" data-layout="return" onClick={() => layoutActions.returnUp()} title="Back to the cell that places it (Shift+X)">Return</button> : null}
      {stack.length && !peek ? <button className="ghost small" data-layout="return" onClick={() => layoutActions.returnUp()} title="Return to the cell above, with this cell's edits (Shift+X)">Return</button> : null}
    </span>
  );
}

/** The routing metals of the package, bottom up, with their short names and keys (1–7). */
function quickLayers(layout: Parameters<typeof routingStack>[0] | null): [LayerName, string, string][] {
  const stack = layout ? routingStack(layout) : (["MET1", "MET2", "MET3"] as LayerName[]);
  return stack.slice(0, 7).map((l, i) => {
    const short = l.startsWith("MET") ? `M${l.slice(3)}` : l.startsWith("TOPMETAL") ? `TM${l.slice(8)}` : l;
    return [l, short, `${LAYER[l].label} (${i + 1})`];
  });
}

const SNAPS: [SnapMode, string, string][] = [
  ["grid", "Grid", "Snap to the grid"],
  ["pin", "Pin", "Snap to terminals and pins"],
  ["vertex", "Vertex", "Snap to shape corners"],
  ["edge", "Edge", "Snap to shape edges"],
  ["centerline", "Center", "Snap to a wire's centre line"],
];

/** Routing mode, its fields, snapping, DRD halos and the marked nets: one strip under the toolbar. */
function RoutingBar() {
  const tool = useLayout((s) => s.tool);
  const mode = useLayout((s) => s.routeMode);
  const busNets = useLayout((s) => s.busNets);
  const shieldNet = useLayout((s) => s.shieldNet);
  const snap = useLayout((s) => s.snap);
  const drd = useLayout((s) => s.drd);
  const pinText = useLayout((s) => s.pinText);
  const marked = useLayout((s) => s.marked);
  const eip = useLayout((s) => s.eip);
  const inSub = useApp((s) => s.hierarchyStack.length > 0);
  return (
    <div className="si-routebar" data-layout="routebar">
      {tool === "route" && (
        <div className="seg" role="group" aria-label="Routing mode" data-layout="route-mode">
          {ROUTE_MODES.map(([id, label, title]) => (
            <button key={id} data-mode={id} className={mode === id ? "on" : ""} title={title} onClick={() => layoutActions.setRouteMode(id)}>{label}</button>
          ))}
        </div>
      )}
      {tool === "route" && mode === "bus" && (
        <label className="small">Bus nets <input data-field="bus-nets" value={busNets} placeholder="d0 d1 d2 (empty: the net and its bus siblings)" onChange={(e) => layoutActions.setBusNets(e.target.value)} /></label>
      )}
      {tool === "route" && mode === "shield" && (
        <label className="small">Shield net <input data-field="shield-net" value={shieldNet} placeholder="the ground net" onChange={(e) => layoutActions.setShieldNet(e.target.value)} /></label>
      )}
      {(tool === "pin" || tool === "label") && (
        <label className="small">Pin / Label <input data-field="pin-text" value={pinText} placeholder="the net there" onChange={(e) => layoutActions.setPinText(e.target.value)} /></label>
      )}
      <span className="si-routebar-group" role="group" aria-label="Snap">
        <span className="muted small">Snap</span>
        {SNAPS.map(([id, label, title]) => (
          <button key={id} data-snap={id} className={`ghost small${snap[id] ? " on" : ""}`} title={title} onClick={() => layoutActions.toggleSnap(id)}>{label}</button>
        ))}
      </span>
      <button className={`ghost small${drd ? " on" : ""}`} data-layout="drd" title="Design-rule-driven editing: spacing halos of the other nets while routing and drawing, and corners pulled out to the minimum spacing" onClick={() => layoutActions.setDrd(!drd)}>DRD</button>
      {inSub && (
        <button className={`ghost small${eip ? " on" : ""}`} data-layout="eip" title="Edit in place: show the cell above, dimmed, around this one" onClick={() => layoutActions.setEip(!eip)}>In place</button>
      )}
      {marked.length > 0 && (
        <span className="si-routebar-group" data-layout="marked-nets">
          {marked.map((m) => <span key={m.net} className="si-mark-chip" style={{ borderColor: m.color, color: m.color }}>{m.net}</span>)}
          <button className="ghost small" onClick={() => layoutActions.clearMarkedNets()} title="Clear the marked nets (Shift+N)">Clear marks</button>
        </span>
      )}
    </div>
  );
}

const DRAWERS: [LayoutDrawer, string][] = [["drc", "DRC"], ["lvs", "LVS"], ["pex", "PEX"], ["finish", "Density"], ["export", "Export"]];

/** The layout workspace screen (supports full-screen and compact Split View). */
export function LayoutWorkspace({ onBack, compact }: { onBack?: () => void; compact?: boolean }) {
  const cellId = useApp((s) => s.cellId);
  const cellName = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.name ?? "");
  const layout = useLayout((s) => s.layouts[cellId] ?? null);
  const tool = useLayout((s) => s.tool);
  const peek = useLayout((s) => s.foundryPeek);
  const activeLayer = useLayout((s) => s.activeLayer);
  const selectedInst = useLayout((s) => s.selectedInstance);
  const drawer = useLayout((s) => s.drawer);
  const drawerOpen = useLayout((s) => s.drawerOpen);
  const showRatsnest = useLayout((s) => s.showRatsnest);
  const rulers = useLayout((s) => s.rulers);
  const drcCount = useLayout((s) => s.drc.length);
  const lvs = useLayout((s) => s.lvs);
  const hiNet = useLayout((s) => s.highlightedNet);
  const inspectorOpen = useLayoutXl((s) => s.inspectorOpen);
  const cellNow = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId) ?? null);
  const eco = useMemo(() => (layout && cellNow ? sourceDiff(layout, cellNow) : null), [layout, cellNow]);
  const hiDev = useLayout((s) => s.highlightedDevice);
  const undoOk = useLayout(canUndo);
  const redoOk = useLayout(canRedo);
  const error = useLayout((s) => s.error);
  const arrayOpen = useLayout((s) => s.draw.arrayOpen);
  const placeOpen = useLayout((s) => s.placeOpen);
  const padRingOpen = useLayout((s) => s.padRingOpen);
  const pdkForRing = usePdk();
  const selectedRef = useLayout((s) => s.selectedRef);
  const selection = useApp((s) => s.selection);
  const cp = useCrossProbe();

  const [activeRoute, setActiveRoute] = useState<ActiveRoute | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const orientation = useMemo(() => selectedOrientationNote(pdkForRing, layout, selectedInst, selectedRef), [pdkForRing, layout, selectedInst, selectedRef]);
  const ratsnestCount = useMemo(() => (layout ? layoutExtraction(layout).ratsnest.length : 0), [layout]);

  const quick = useMemo(() => quickLayers(layout), [layout?.rules]);

  // Changing metal (keys 1–7 or the ribbon) carries a route in progress onto the new layer with a via.
  const switchRouteLayer = (nextLayer: LayerName) => layoutActions.setActiveLayer(nextLayer);
  useEffect(() => {
    setActiveRoute((cur) => {
      if (!cur || cur.layer === activeLayer) return cur;
      const lastPt = cur.points[cur.points.length - 1];
      const nextRuns = cur.points.length >= 2
        ? [...cur.runs, { layer: cur.layer, points: cur.points, startLayer: cur.runs.length === 0 ? cur.startLayer : cur.runs[cur.runs.length - 1].layer }]
        : cur.runs;
      return { ...cur, runs: nextRuns, layer: activeLayer, points: [lastPt] };
    });
  }, [activeLayer]);

  useEffect(() => layoutActions.syncFromSchematic(), [selection]);
  useEffect(() => {
    if (layout) layoutActions.runDrcNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cellId]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      // In split/compact mode only capture shortcuts when focus is inside the layout pane.
      if (compact && rootRef.current && !rootRef.current.contains(document.activeElement)) return;
      const low = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && low === "z") {
        e.preventDefault();
        if (e.shiftKey) layoutActions.redo();
        else layoutActions.undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && low === "y") {
        e.preventDefault();
        layoutActions.redo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (low === "c" || low === "v" || low === "d")) {
        e.preventDefault();
        if (low === "c") layoutActions.copySelection();
        else if (low === "v") layoutActions.paste();
        else layoutActions.duplicateSelection();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (activeRoute) {
        if (e.code === "Space") {
          e.preventDefault();
          setActiveRoute((r) => (r ? { ...r, vertFirst: !r.vertFirst } : null));
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          commitRouteInMode(activeRoute);
          setActiveRoute(null);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setActiveRoute(null);
          return;
        }
      }

      // A polygon or path being drawn: Enter finishes, Backspace drops the last corner, Escape cancels.
      const draft = useLayout.getState().draft;
      if (draft.length) {
        if (e.key === "Enter") { e.preventDefault(); layoutActions.finishDraft(); return; }
        if (e.key === "Backspace") { e.preventDefault(); layoutActions.undoDraftPoint(); return; }
        if (e.key === "Escape") { e.preventDefault(); layoutActions.cancelDraft(); return; }
      }
      if (useLayout.getState().draw.arrayOpen && e.key === "Escape") { layoutActions.setDraw({ arrayOpen: false }); return; }
      if (useLayout.getState().placeOpen && e.key === "Escape") { layoutActions.setPlaceOpen(false); return; }
      if (useLayout.getState().padRingOpen && e.key === "Escape") { layoutActions.setPadRingOpen(false); return; }

      if (e.key === "Delete" || e.key === "Backspace") layoutActions.deleteSelected();
      else if (e.key === "Escape") { layoutActions.setTool("select"); layoutActions.select([], null); clearHighlight(); }
      else if (low === "p" && e.shiftKey) layoutActions.setTool("polygon");
      else if (low === "p") layoutActions.setTool("path");
      else if (low === "b") layoutActions.setTool("rect");
      else if (low === "o") layoutActions.setTool("via");
      else if (low === "s") layoutActions.setTool("stretch");
      else if (low === "c" && e.shiftKey) layoutActions.setTool("chop");
      else if (low === "m" && e.shiftKey) layoutActions.mergeSelection();
      else if (low === "l" && e.shiftKey) layoutActions.setTool("pin");
      else if (low === "l") layoutActions.setTool("label");
      else if (low === "n" && e.shiftKey) layoutActions.clearMarkedNets();
      else if (low === "n") layoutActions.setTool("marknet");
      else if (low === "v") layoutActions.setTool("select");
      else if (low === "m") layoutActions.setTool("move");
      else if (low === "r") layoutActions.setTool("route");
      else if (low === "k") layoutActions.setTool("ruler");
      else if (/^[1-7]$/.test(e.key) && !e.shiftKey) {
        const q = quick[Number(e.key) - 1];
        if (q) switchRouteLayer(q[0]);
      }
      else if (low === "t") layoutActions.rotateInstance();
      else if (low === "f") layoutActions.flipInstance(undefined, e.shiftKey ? "y" : "x");
      else if (low === "i") layoutActions.setPlaceOpen(true);
      else if (low === "x" && e.shiftKey) layoutActions.returnUp();
      else if (low === "x") layoutActions.descend();
      else if (low === "q") layoutXlActions.toggleInspector();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [activeRoute, compact, quick]);

  const probeDevices = [...cp.highlightedDevices];
  const probeNets = [...cp.highlightedNets];
  const probeDevLabel = probeDevices[0] ?? hiDev;
  const probeNetLabel = probeNets[0] ?? hiNet;

  return (
    <div className={`silicon${compact ? " compact" : ""}`} ref={rootRef} tabIndex={0} data-layout="workspace">
      <div className="si-toolbar">
        <b className="si-title">Layout · {cellName}</b>
        <HierarchyBar />
        {compact && (
          <>
        <div className="seg" role="group" aria-label="Layout tools">
          {TOOLS.map(([id, label, title]) => (
            <button key={id} className={tool === id ? "on" : ""} title={title} onClick={() => layoutActions.setTool(id)}>
              {label}
            </button>
          ))}
        </div>
        <div className="seg si-metal-seg" role="group" aria-label="Routing metal layer">
          {quick.map(([layer, label, title]) => (
            <button
              key={layer}
              className={activeLayer === layer ? "on" : ""}
              title={title}
              onClick={() => switchRouteLayer(layer)}
            >
              <i className="si-swatch-dot" style={{ background: LAYER[layer].color }} />
              {label}
            </button>
          ))}
        </div>
        <button className="ghost small" disabled={!selectedInst && !selectedRef} onClick={() => layoutActions.rotateInstance()} title="Rotate selected instance 90° (T)">Rotate</button>
        <button className="ghost small" disabled={!selectedInst && !selectedRef} onClick={() => layoutActions.flipInstance(undefined, "x")} title="Flip selected instance horizontally (F, Shift+F vertical)">Flip</button>
        <button className={`ghost small${showRatsnest ? " on" : ""}`} onClick={() => layoutActions.setShowRatsnest(!showRatsnest)} title="Show unrouted ratsnest flylines">
          Ratsnest{layout && ratsnestCount > 0 ? ` (${ratsnestCount})` : ""}
        </button>
        {rulers.length > 0 && (
          <button className="ghost small" onClick={() => layoutActions.clearRulers()} title="Clear all measurement rulers">
            Clear rulers ({rulers.length})
          </button>
        )}
        <button className="ghost small" onClick={() => layoutActions.zoomTo()} title="Zoom to fit">Fit</button>
        <button className="ghost small" disabled={!undoOk} onClick={() => layoutActions.undo()} title="Undo (Ctrl+Z)">Undo</button>
        <button className="ghost small" disabled={!redoOk} onClick={() => layoutActions.redo()} title="Redo (Ctrl+Shift+Z)">Redo</button>
          </>
        )}
        <span className="spacer" />
        {(probeNetLabel || probeDevLabel) && (
          <span className="si-probe">
            Probing {probeDevLabel ? <b>{probeDevLabel}</b> : null}
            {probeDevLabel && probeNetLabel ? " · " : ""}
            {probeNetLabel ? <>net <b>{probeNetLabel}</b></> : null}{" "}
            <button className="link small" onClick={() => { layoutActions.probe(null, null); clearHighlight(); }}>clear</button>
          </span>
        )}
        {compact ? (
          <button className="ghost small" disabled={!layout} onClick={() => { layoutActions.runDrcNow(); layoutActions.openDrawer("drc"); }}>
            DRC {layout ? (drcCount ? `(${drcCount})` : "✓") : ""}
          </button>
        ) : layout && (
          <span className="si-status">
            {drcCount ? `${drcCount} DRC ${drcCount === 1 ? "error" : "errors"}` : "DRC clean"}
            {lvs ? ` · ${lvsVerdictText(lvs).status}` : ""}
            {ratsnestCount > 0 ? ` · ${ratsnestCount} unrouted` : ""}
          </span>
        )}
        {layout && eco && !eco.inSync && (
          <button className="ghost small" data-layout="eco" onClick={() => layoutXlActions.updateFromSource()} title={`The schematic changed: ${eco.summary}. Update the layout in place, keeping placement and hand edits.`}>
            Update from schematic<i className="si-eco-badge" aria-label="out of sync" />
          </button>
        )}
        {!compact && layout && (
          <button className={`ghost small${inspectorOpen ? " on" : ""}`} data-layout="inspector-toggle" onClick={() => layoutXlActions.toggleInspector()} title="Properties of the selection, constraints and schematic sync (Q)">Inspector</button>
        )}
        {compact && (
          <>
            <button className="ghost small" onClick={() => layoutActions.generateFromSchematic()} title="Regenerate layout from schematic">
              {layout ? "Regenerate" : "Generate"}
            </button>
            <button className="ghost small" onClick={() => toggleSplitLayout(false)} title="Close split layout view">×</button>
          </>
        )}
      </div>
      {layout && !peek && <RoutingBar />}
      {layout && !peek && !compact && <PanelBoundary panel="layout-spec-budget" label="spec budget strip"><SpecBudgetBar /></PanelBoundary>}
      <div className="si-body">
        {!compact && (
          <aside className="si-left">
            {/* Above the layer list, so it is seen without scrolling. */}
            {orientation && <div className="si-section" data-layout="orientation-note"><div className="si-head"><span>{orientation.id}</span></div><div className="small si-signoff-fix">{orientation.note}</div></div>}
            <PanelBoundary panel="layout-layers" label="layer palette"><LayerPalette /></PanelBoundary>
            {layout?.notes.length ? <div className="si-section"><div className="si-head"><span>Not laid out</span></div>{layout.notes.map((n, i) => <div key={i} className="muted small">{n}</div>)}</div> : null}
          </aside>
        )}
        <main className="si-main">
          {/* The split view has no side panel: the selected device's orientation note sits above the canvas. */}
          {compact && orientation && <div className="small si-signoff-fix" data-layout="orientation-note">{orientation.id}: {orientation.note}</div>}
          {layout ? (
            <>
              <PanelBoundary panel="layout-canvas" label="layout canvas" className="si-canvas">
                {peek && layout.refs?.some((r) => r.id === peek.ref) ? <LayoutCanvas layout={peek.layout} readOnly /> : <LayoutCanvas layout={layout} activeRoute={activeRoute} setActiveRoute={setActiveRoute} />}
              </PanelBoundary>
              {arrayOpen && <PanelBoundary panel="layout-array" label="array dialog"><ArrayDialog /></PanelBoundary>}
              {placeOpen && <PanelBoundary panel="layout-place" label="Place cell dialog"><PlaceCellDialog /></PanelBoundary>}
              {padRingOpen && pdkForRing && <PanelBoundary panel="layout-padring" label="Pad Ring dialog"><PadRingDialog key={`${cellId}:${layout.chip ? "chip" : layout.ports.join(",")}`} layout={layout} pdk={pdkForRing} /></PanelBoundary>}
            </>
          ) : (
            <div className="si-empty-state">
              <p>No layout for <b>{cellName}</b> yet. Generate it from the schematic.</p>
              <button className="primary" data-layout="generate" onClick={() => layoutActions.generateFromSchematic()}>Generate layout</button>
              {error && <p className="si-bad small">{error}</p>}
            </div>
          )}
        </main>
        {!compact && layout && inspectorOpen && (
          <aside className="si-right" data-layout="inspector-panel">
            <PanelBoundary panel="layout-inspector" label="inspector"><LayoutInspector layout={layout} /></PanelBoundary>
          </aside>
        )}
        {!compact && layout && drawerOpen && (
          <aside className="si-right">
            <div className="si-tabs-row">
              <div className="seg si-tabs" role="tablist" aria-label="Layout checks">
                {DRAWERS.map(([id, label]) => (
                  <button key={id} role="tab" aria-selected={drawer === id} className={drawer === id ? "on" : ""} onClick={() => layoutActions.openDrawer(id)}>{label}</button>
                ))}
              </div>
              <button className="x" title="Hide panel" aria-label="Close panel" onClick={() => layoutActions.toggleDrawer()}>×</button>
            </div>
            <PanelBoundary key={drawer} panel={`layout-${drawer}`} label={`${drawer.toUpperCase()} panel`}>
              {drawer === "drc" && <DrcPanel layout={layout} />}
              {drawer === "lvs" && <><LvsPanel /><SignoffLvs layout={layout} /></>}
              {drawer === "pex" && <PexPanel />}
              {drawer === "finish" && <FinishPanel layout={layout} />}
              {drawer === "export" && <ExportPanel layout={layout} onBack={onBack} />}
            </PanelBoundary>
          </aside>
        )}
        {!compact && layout && !drawerOpen && <button className="si-drawer-open ghost small" onClick={() => layoutActions.toggleDrawer()}>Checks</button>}
      </div>
    </div>
  );
}

export default LayoutWorkspace;
