// Layout workspace: generate a layout from the open schematic, interactively move/rotate/flip
// instances, route multi-layer Manhattan metal with automatic PDK via stacks, inspect live
// ratsnest flylines and rulers, cross-probe with Schematic & Waveforms, and run DRC / LVS / PEX.
//
// This file is the screen and its toolbar, dialogs and keyboard shortcuts. The canvas is
// LayoutCanvas.tsx (drawing in layout-draw.ts, view model in layout-view.ts); the layer palette
// and the DRC / LVS / PEX / density / export drawers are LayoutPanels.tsx.

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { LAYER, layerTitle, lvsVerdictText, routingStack, type LayerName } from "../../../core/layout.ts";
import { VIA_LAYERS } from "../../../core/layout-edit.ts";
import { clearHighlight, setActivePane, toggleSplitLayout } from "../model/crossprobe.ts";
import { useCrossProbe } from "../model/use-crossprobe.ts";
import { currentLayout, layoutActions, layoutPointer, liveAnalysis, ROUTE_MODES, useLayout, type LayoutTool, type SnapMode } from "../model/layout-store.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { projectMacroLayouts } from "../model/macros.ts";
import { Dropdown } from "../ui/Dropdown.tsx";
import { Icon } from "../ui/Icon.tsx";
import { PanelBoundary } from "../ui/ErrorBoundary.tsx";
import { PadRingDialog, useDialogDrag } from "../ui/PadRing.tsx";
import { RfLayoutDialog } from "../ui/RfLayoutDialog.tsx";
import { runScriptFromFile, TclConsole } from "../ui/TclConsole.tsx";
import { Select } from "../ui/Select.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { selectedOrientationNote, type ActiveRoute } from "./layout-view.ts";
import { commitRouteInMode, LayoutCanvas } from "./LayoutCanvas.tsx";
import { LayoutInspector } from "./LayoutInspector.tsx";
import { SpecBudgetBar } from "./SpecBudgetBar.tsx";
import { layoutXlActions, sourceDiff } from "../model/layout-xl-store.ts";
import { pexTools, usePexTools, type OverlayMode } from "../model/pex-tools.ts";
import { DockLayout, DockNotch, type DockPanelDefs } from "../ui/dock/DockLayout.tsx";
import { ExportPanel, LayerPalette, LayersVisibilityButton, PexPanel, usePdk } from "./LayoutPanels.tsx";
import { useVerifyIssues, VerifyPanel } from "./LayoutVerify.tsx";
import "../ui/silicon.css";

const TOOLS: [LayoutTool, string, string][] = [
  ["select", "Select", "Select shapes/instances to cross-probe and drag them on the grid (V); Shift/Alt+click net to plot"],
  ["move", "Move", "Drag instances, wires, vias and shapes on grid with live ratsnest (M)"],
  ["route", "Route", "Click-to-route Manhattan metal with auto-vias (W)"],
  ["ruler", "Ruler", "Measure Δx, Δy and distance in µm (K)"],
  ["rect", "Rect", "Draw a rectangle on the active layer (B)"],
  ["path", "Path", "Draw a path on the active layer (P)"],
  ["via", "Via", "Place a via stack (O)"],
  ["tap", "Tap", "Click a substrate or well tap, drag a row of them (T)"],
  ["stretch", "Stretch", "Stretch an edge of the selected shapes (S)"],
  ["chop", "Chop", "Cut a box out of the selected shapes (Shift+C)"],
  ["pin", "Pin", "Drag a pin box on the metal (Shift+L)"],
  ["label", "Label", "Click to label the net on the metal (L)"],
  ["marknet", "Mark", "Mark a net through vias and placed cells (N; Shift adds)"],
  ["zoombox", "Zoom box", "Drag a box to zoom into it (Z; Alt+Shift+drag with any tool)"],
];

const COMPACT_TOOLS = TOOLS.slice(0, 4);

/** Rows, columns and pitch for arraying the selected shapes. */
function ArrayDialog() {
  const drag = useDialogDrag();
  const d = useLayout((s) => s.draw);
  const [rows, setRows] = useState(String(d.rows));
  const [cols, setCols] = useState(String(d.cols));
  const [px, setPx] = useState(String(d.pitchX / 1000));
  const [py, setPy] = useState(String(d.pitchY / 1000));
  const placed = useLayout((s) => (s.selected.length ? null : s.selectedRef));
  const apply = () => layoutActions.arraySelection(Number(rows), Number(cols), Math.round(Number(px) * 1000), Math.round(Number(py) * 1000));
  return (
    <div className="si-dialog" style={drag.style} data-layout="array-dialog" onKeyDown={(e) => e.key === "Enter" && apply()}>
      <div className="si-group-head" {...drag.headProps}>{placed ? `Array ${placed}` : "Array the selected shapes"}</div>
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

/** Picks another cell of the project, or one of its hardened macros, to place in this layout as a sub-cell. */
function PlaceCellDialog() {
  const drag = useDialogDrag();
  const cellId = useApp((s) => s.cellId);
  const cells = useApp((s) => s.project?.cells ?? []);
  const project = useApp((s) => s.project);
  const pdk = useApp((s) => pdkOf(s.project, s.pdks));
  const have = useLayout((s) => s.layouts);
  const macros = useMemo(() => (pdk ? Object.keys(projectMacroLayouts(project, pdk).cells).sort() : []), [project, pdk]);
  // A cell named after a macro is the macro's schematic stand-in: it is placed as the macro.
  const others = cells.filter((c) => c.id !== cellId && !macros.includes(c.name));
  return (
    <div className="si-dialog" style={drag.style} data-layout="place-dialog" onKeyDown={(e) => e.key === "Escape" && layoutActions.setPlaceOpen(false)}>
      <div className="si-group-head" {...drag.headProps}>Place a cell</div>
      {others.length || macros.length ? (
        <div className="si-list">
          {others.map((c) => (
            <button key={c.id} className="ghost small" data-place-cell={c.name} onClick={() => layoutActions.placeCell(c.id)}>
              {c.name} <span className="muted">{have[c.id] ? "(its layout)" : "(generate from schematic)"}</span>
            </button>
          ))}
          {macros.map((name) => (
            <button key={`macro-${name}`} className="ghost small" data-place-macro={name} title={`Place the hardened macro ${name} with access to its pins outside its keep-out`} onClick={() => layoutActions.placeMacro(name)}>
              {name} <span className="muted">(hardened macro)</span>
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
    const short = l.startsWith("TOPMETAL") ? `TM${l.slice(8)}` : l;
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

/** The Via tool's two layers, any pair of the package's conductors bottom up. */
function ViaLayers() {
  const pdk = usePdk();
  const viaFrom = useLayout((s) => s.draw.viaFrom);
  const viaTo = useLayout((s) => s.draw.viaTo);
  const layers = VIA_LAYERS.filter((l) => !pdk?.layout || pdk.layout.layers[l]);
  const at = (l: LayerName) => layers.indexOf(l);
  const pickFrom = (l: LayerName) => {
    const above = layers.slice(at(l) + 1).filter((x) => x !== "POLY");
    layoutActions.setDraw({ viaFrom: l, ...(at(viaTo) <= at(l) && above.length ? { viaTo: above[0] } : {}) });
  };
  return (
    <span className="si-routebar-group" data-layout="via-layers">
      <label className="small">Via from <Select aria-label="Via from" data-field="via-from" value={viaFrom} onChange={(e) => pickFrom(e.target.value as LayerName)}>
        {layers.slice(0, -1).map((l) => <option key={l} value={l}>{layerTitle(pdk ?? undefined, l)}</option>)}
      </Select></label>
      <label className="small">to <Select aria-label="Via to" data-field="via-to" value={viaTo} onChange={(e) => layoutActions.setDraw({ viaTo: e.target.value as LayerName })}>
        {layers.filter((l) => l !== "DIFF" && l !== "POLY" && at(l) > at(viaFrom)).map((l) => <option key={l} value={l}>{layerTitle(pdk ?? undefined, l)}</option>)}
      </Select></label>
    </span>
  );
}

/** Contextual bar for Route, Path, Via, Pin, Label, Mark Net, or edit-in-place. */
function RoutingBar() {
  const tool = useLayout((s) => s.tool);
  const mode = useLayout((s) => s.routeMode);
  const pathScale = useLayout((s) => s.draw.pathScale);
  const busNets = useLayout((s) => s.busNets);
  const shieldNet = useLayout((s) => s.shieldNet);
  const pinText = useLayout((s) => s.pinText);
  const marked = useLayout((s) => s.marked);
  const eip = useLayout((s) => s.eip);
  const inSub = useApp((s) => s.hierarchyStack.length > 0);
  if (tool !== "route" && tool !== "path" && tool !== "via" && tool !== "pin" && tool !== "label" && marked.length === 0 && !inSub) return null;
  return (
    <div className="si-routebar" data-layout="routebar">
      {tool === "route" && (
        <div className="seg" role="group" aria-label="Routing mode" data-layout="route-mode">
          {ROUTE_MODES.map(([id, label, title]) => (
            <Tooltip key={id} title={`Route: ${label}`} hint={title}>
              <button data-mode={id} className={mode === id ? "on" : ""} onClick={() => layoutActions.setRouteMode(id)}>{label}</button>
            </Tooltip>
          ))}
        </div>
      )}
      {tool === "route" && mode === "bus" && (
        <label className="small">Bus nets <input data-field="bus-nets" value={busNets} placeholder="d0 d1 d2 (empty: the net and its bus siblings)" onChange={(e) => layoutActions.setBusNets(e.target.value)} /></label>
      )}
      {tool === "route" && mode === "shield" && (
        <label className="small">Shield net <input data-field="shield-net" value={shieldNet} placeholder="the ground net" onChange={(e) => layoutActions.setShieldNet(e.target.value)} /></label>
      )}
      {tool === "path" && (
        <span className="si-routebar-group" data-layout="path-width">
          <span className="small muted">Path width</span>
          <div className="seg" role="group" aria-label="Path width">
            {[1, 2, 3, 5].map((k) => (
              <button key={k} className={pathScale === k ? "on" : ""} title={k === 1 ? "Minimum width of the active layer" : `${k}× the active layer's minimum width`} onClick={() => layoutActions.setDraw({ pathScale: k })}>{k}× min</button>
            ))}
          </div>
        </span>
      )}
      {tool === "via" && <ViaLayers />}
      {(tool === "pin" || tool === "label") && (
        <label className="small">Pin / Label <input data-field="pin-text" value={pinText} placeholder="the net there" onChange={(e) => layoutActions.setPinText(e.target.value)} /></label>
      )}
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

const OVERLAY_OPTS: [OverlayMode, string][] = [
  ["none", "None"],
  ["ir", "IR drop"],
  ["em", "Electromigration (EM)"],
  ["impact", "Spec impact"],
];

/** Slim 28px status bar below the canvas: cursor coordinates, Snap dropdown, DRD, and heatmap overlay. */
/**
 * The generator's notes, as the Layers card shows them: each ideal part inside the cell (the chip
 * needs a real device there) as one row, and any other note as it is. Testbench parts are left
 * out: they never go on the chip. The full notes stay on the layout for the CLI and MCP.
 */
function NotLaidOut({ notes }: { notes: string[] }) {
  const ideal: { id: string; what: string }[] = [];
  const other: string[] = [];
  for (const n of notes) {
    const m = /^(\S+): no physical layout \((.+) inside the cell;/.exec(n);
    if (m) ideal.push({ id: m[1], what: m[2] });
    else if (!/^\S+: no physical layout \(.+, testbench\)$/.test(n)) other.push(n);
  }
  if (!ideal.length && !other.length) return null;
  return (
    <div className="si-section" data-layout="not-laid-out">
      {ideal.length > 0 && (
        <>
          <div className="si-head" title="Ideal parts have no layout. Replace each with a PDK device in the schematic, then update the layout.">
            <span>Needs a PDK device</span><span className="spacer" /><span className="si-tab-n">{ideal.length}</span>
          </div>
          {ideal.map((p) => (
            <div key={p.id} className="si-kv" title={`${p.id} (${p.what}) is inside the cell, so the chip needs a real one. Replace it with a PDK device in the schematic.`}>
              <b>{p.id}</b><span className="muted">{p.what.replace(/^ideal /, "Ideal ")}</span>
            </div>
          ))}
        </>
      )}
      {other.map((n, i) => <div key={i} className="muted small">{n}</div>)}
    </div>
  );
}

function StatusBar({ coordsRef, statusText }: { coordsRef: RefObject<HTMLSpanElement | null>; statusText?: string }) {
  const snap = useLayout((s) => s.snap);
  const drd = useLayout((s) => s.drd);
  const overlayMode = usePexTools((s) => s.overlay);
  const activeSnaps = SNAPS.filter(([id]) => snap[id]);
  const snapSummary = activeSnaps.length === 0
    ? "Snap: Off"
    : activeSnaps.length <= 2
      ? `Snap: ${activeSnaps.map(([, l]) => l).join(", ")}`
      : `Snap (${activeSnaps.length})`;
  return (
    <div className="si-statusbar" data-layout="statusbar">
      <Dropdown
        className={`ghost small si-snap-btn${activeSnaps.length ? " on" : ""}`}
        tip={{ title: "Snap targets", hint: "Choose which geometry points the cursor snaps to while drawing and routing", side: "top" }}
        button={<><span>{snapSummary}</span><span className="si-caret" aria-hidden>▾</span></>}
      >
        {() => (
          <>
            {SNAPS.map(([id, label, title]) => (
              <button
                key={id}
                role="menuitemcheckbox"
                aria-checked={snap[id]}
                data-snap={id}
                title={title}
                onClick={() => layoutActions.toggleSnap(id)}
              >
                {label}
              </button>
            ))}
          </>
        )}
      </Dropdown>
      <Tooltip title="Design-rule snap (DRD)" hint="Show minimum-spacing halos around nearby shapes and snap corners cleanly to DRC limits" side="top">
        <button className={`ghost small${drd ? " on" : ""}`} data-layout="drd" onClick={() => layoutActions.setDrd(!drd)}>Rule snap</button>
      </Tooltip>
      {statusText && (
        <>
          <span className="si-sep" aria-hidden />
          <span className="si-status">{statusText}</span>
        </>
      )}
      <span className="spacer" />
      {/* The cursor's position, written by the canvas while the pointer is over it; empty otherwise. */}
      <span ref={coordsRef} className="si-status-coords" title="Cursor position" />
      <span className="si-sep" aria-hidden />
      <Tooltip title="Heatmap overlay" hint="Color wires by supply IR drop, electromigration current density, or parasitic spec impact" side="top">
        <label className="si-status-overlay">
          <span className="muted">Overlay</span>
          <Select aria-label="Heatmap overlay" value={overlayMode} data-layout="overlay-mode" onChange={(e) => pexTools.setOverlay(e.target.value as OverlayMode)}>
            {OVERLAY_OPTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </Select>
        </label>
      </Tooltip>
    </div>
  );
}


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
  const drcCount = useLayout((s) => s.drc.length);
  const verifyIssues = useVerifyIssues(layout ?? null);
  const lvs = useLayout((s) => s.lvs);
  const hiNet = useLayout((s) => s.highlightedNet);
  const cellNow = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId) ?? null);
  const eco = useMemo(() => (layout && cellNow ? sourceDiff(layout, cellNow) : null), [layout, cellNow]);
  const hiDev = useLayout((s) => s.highlightedDevice);
  const error = useLayout((s) => s.error);
  const arrayOpen = useLayout((s) => s.draw.arrayOpen);
  const placeOpen = useLayout((s) => s.placeOpen);
  const padRingOpen = useLayout((s) => s.padRingOpen);
  const rfOpen = useLayout((s) => s.rfOpen);
  const pdkForRing = usePdk();
  const selectedRef = useLayout((s) => s.selectedRef);
  const selection = useApp((s) => s.selection);
  const cp = useCrossProbe();

  const [activeRoute, setActiveRoute] = useState<ActiveRoute | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const coordsRef = useRef<HTMLSpanElement>(null);
  const lastVerifyRef = useRef<"drc" | "lvs" | "finish">("drc");
  const isVerify = drawer === "drc" || drawer === "lvs" || drawer === "finish";
  if (isVerify) lastVerifyRef.current = drawer;
  const consoleOpen = useLayout((s) => s.consoleOpen);
  const leftOpen = useLayout((s) => s.leftOpen);

  const orientation = useMemo(() => selectedOrientationNote(pdkForRing, layout, selectedInst, selectedRef), [pdkForRing, layout, selectedInst, selectedRef]);
  const ratsnestCount = useLayout((s) => liveAnalysis(s)?.ratsnest.length ?? 0);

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
      const win = rootRef.current?.ownerDocument.defaultView ?? window;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      // In split/compact mode only capture shortcuts when focus is inside the layout pane.
      if (compact && rootRef.current && !rootRef.current.contains(win.document.activeElement)) return;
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
        else if (low === "v") layoutActions.paste(layoutPointer.at ?? undefined);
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
      if (useLayout.getState().rfOpen && e.key === "Escape") { layoutActions.setRfOpen(false); return; }

      if (e.key === "Delete" || e.key === "Backspace") layoutActions.deleteSelected();
      else if (e.key === "Escape") { layoutActions.setTool("select"); layoutActions.select([], null); clearHighlight(); }
      else if (low === "p" && e.shiftKey) layoutActions.setTool("polygon");
      else if (low === "p") layoutActions.setTool("path");
      else if (low === "b") layoutActions.setTool("rect");
      else if (low === "o") layoutActions.setTool("via");
      else if (low === "t" && !e.shiftKey) layoutActions.setTool("tap");
      else if (low === "s") layoutActions.setTool("stretch");
      else if (low === "c" && e.shiftKey) layoutActions.setTool("chop");
      else if (low === "m" && e.shiftKey) layoutActions.mergeSelection();
      else if (low === "l" && e.shiftKey) layoutActions.setTool("pin");
      else if (low === "l") layoutActions.setTool("label");
      else if (low === "n" && e.shiftKey) layoutActions.clearMarkedNets();
      else if (low === "n") layoutActions.setTool("marknet");
      else if (low === "v") layoutActions.setTool("select");
      else if (low === "m") layoutActions.setTool("move");
      else if (low === "w") layoutActions.setTool("route");
      else if (low === "k") layoutActions.setTool("ruler");
      else if (low === "z" && !e.shiftKey) layoutActions.setTool("zoombox");
      else if (/^[1-7]$/.test(e.key) && !e.shiftKey) {
        const q = quick[Number(e.key) - 1];
        if (q) switchRouteLayer(q[0]);
      }
      else if (low === "r") layoutActions.rotateInstance();
      else if (low === "h") layoutActions.flipInstance(undefined, e.shiftKey ? "y" : "x");
      else if (low === "f" && !e.shiftKey) layoutActions.zoomTo();
      else if (low === "i") layoutActions.setPlaceOpen(true);
      else if (low === "x" && e.shiftKey) layoutActions.returnUp();
      else if (low === "x") layoutActions.descend();
      else if (low === "q") layoutXlActions.toggleInspector();
    };
    const win = rootRef.current?.ownerDocument.defaultView ?? window;
    win.addEventListener("keydown", key);
    return () => win.removeEventListener("keydown", key);
  }, [activeRoute, compact, quick]);

  const probeDevices = [...cp.highlightedDevices];
  const probeNets = [...cp.highlightedNets];
  const probeDevLabel = probeDevices[0] ?? hiDev;
  const probeNetLabel = probeNets[0] ?? hiNet;
  const hierDepth = useApp((s) => s.hierarchyStack.length);
  const hasHierarchy = hierDepth > 0 || (layout?.refs?.length ?? 0) > 0;
  const statusText = layout
    ? `${drcCount ? `${drcCount} DRC ${drcCount === 1 ? "error" : "errors"}` : "DRC clean"}${lvs ? ` · ${lvsVerdictText(lvs).status}` : ""}${ratsnestCount > 0 ? ` · ${ratsnestCount} unrouted` : ""}`
    : undefined;

  const probeChip = (probeNetLabel || probeDevLabel) && (
    <span className="si-probe" data-layout="probe-chip">
      <span
        className="si-probe-text"
        title={`Probing ${[probeDevLabel, probeNetLabel ? `net ${probeNetLabel}` : ""].filter(Boolean).join(" · ")}`}
      >
        Probing {probeDevLabel ? <b>{probeDevLabel}</b> : null}
        {probeDevLabel && probeNetLabel ? " · " : ""}
        {probeNetLabel ? <>net <b>{probeNetLabel}</b></> : null}
      </span>
      <button
        className="si-probe-clear"
        aria-label="Clear probe highlight"
        title="Clear highlight (Esc)"
        onClick={() => { layoutActions.probe(null, null); clearHighlight(); }}
      >
        ×
      </button>
    </span>
  );

  const mainEl = (
    <main className="si-main">
      {compact ? (
        <>
          <div className="card-head si-compact-head">
            <span className="si-compact-title">
              <b className="si-title">Layout · {cellName}</b>
              <HierarchyBar />
            </span>
            <span className="card-head-end si-compact-actions">
              {layout && eco && !eco.inSync && (
                <Tooltip title="Update from schematic" hint={`The schematic changed: ${eco.summary}. Update the layout in place, keeping placement and hand edits.`} side="bottom">
                  <button className="ghost small" data-layout="eco" onClick={() => layoutXlActions.updateFromSource()}>
                    Update<i className="si-eco-badge" aria-label="out of sync" />
                  </button>
                </Tooltip>
              )}
              {layout && drcCount > 0 && (
                <Tooltip title="DRC findings" hint={`${drcCount} DRC ${drcCount === 1 ? "error" : "errors"} — open Verify in the Layout workspace`} side="bottom">
                  <button
                    className="ghost small si-drc-bad"
                    onClick={() => { layoutActions.runDrcNow(); layoutActions.openDrawer("drc"); actions.setWorkspace("layout"); }}
                  >
                    DRC ({drcCount})
                  </button>
                </Tooltip>
              )}
              {layout && (
                <>
                  <Tooltip title="Zoom to fit (F)" hint="Fit the entire layout in view" side="bottom">
                    <button className="icon small" aria-label="Zoom to fit" onClick={() => layoutActions.zoomTo()}>
                      <Icon name="fit" size={14} />
                    </button>
                  </Tooltip>
                  <Tooltip title="Regenerate layout" hint="Regenerate layout from schematic" side="bottom">
                    <button className="icon small" aria-label="Regenerate layout" onClick={() => layoutActions.generateFromSchematic()}>
                      <Icon name="generate" size={14} />
                    </button>
                  </Tooltip>
                </>
              )}
              <Tooltip title="Open Layout workspace" hint="Switch to the full Layout workspace with Layers, Verify, PEX and Export" side="bottom">
                <button className="icon small" aria-label="Open Layout workspace" onClick={() => actions.setWorkspace("layout")}>
                  <Icon name="maximize" size={14} />
                </button>
              </Tooltip>
              <Tooltip title="Close split view" hint="Hide the side-by-side layout pane" side="bottom">
                <button className="x" aria-label="Close split layout view" onClick={() => toggleSplitLayout(false)}>×</button>
              </Tooltip>
            </span>
          </div>
          {layout && (
            <div className="si-compact-bar">
              <div className="seg small" role="group" aria-label="Layout tools">
                {COMPACT_TOOLS.map(([id, label, title]) => (
                  <button key={id} className={tool === id ? "on" : ""} title={title} onClick={() => layoutActions.setTool(id)}>
                    {label}
                  </button>
                ))}
              </div>
              <label className="si-status-metal" title="Active routing metal (1–7)">
                <i className="si-swatch-dot" style={{ background: LAYER[activeLayer].color }} />
                <Select aria-label="Routing metal layer" value={activeLayer} onChange={(e) => switchRouteLayer(e.target.value as LayerName)}>
                  {quick.map(([layer, label]) => <option key={layer} value={layer}>{label}</option>)}
                  {!quick.some(([l]) => l === activeLayer) && <option value={activeLayer}>{LAYER[activeLayer].label}</option>}
                </Select>
              </label>
              <span className="spacer" />
              {probeChip}
            </div>
          )}
        </>
      ) : (
        <DockNotch id="layout-canvas" label="layout" />
      )}
      {layout && !peek && <RoutingBar />}
      {layout && !peek && !compact && <PanelBoundary panel="layout-spec-budget" label="spec budget strip"><SpecBudgetBar /></PanelBoundary>}
      <div className="si-stage">
      {!compact && (hasHierarchy || probeChip || (layout && eco && !eco.inSync)) && (
        <div className="si-canvas-bar">
          <HierarchyBar />
          {probeChip}
          {layout && eco && !eco.inSync && (
            <button className="ghost small" data-layout="eco" onClick={() => layoutXlActions.updateFromSource()} title={`The schematic changed: ${eco.summary}. Update the layout in place, keeping placement and hand edits.`}>
              Update from schematic<i className="si-eco-badge" aria-label="out of sync" />
            </button>
          )}
        </div>
      )}
      {/* The split view has no side panel: the selected device's orientation note sits above the canvas. */}
      {compact && orientation && <div className="small si-signoff-fix" data-layout="orientation-note">{orientation.id}: {orientation.note}</div>}
      {layout ? (
        <>
          <PanelBoundary panel="layout-canvas" label="layout canvas" className="si-canvas">
            {peek && layout.refs?.some((r) => r.id === peek.ref) ? <LayoutCanvas layout={peek.layout} readOnly coordsRef={coordsRef} /> : <LayoutCanvas layout={layout} activeRoute={activeRoute} setActiveRoute={setActiveRoute} coordsRef={coordsRef} />}
          </PanelBoundary>
          {!peek && <StatusBar coordsRef={coordsRef} statusText={compact ? undefined : statusText} />}
          {arrayOpen && <PanelBoundary panel="layout-array" label="array dialog"><ArrayDialog /></PanelBoundary>}
          {placeOpen && <PanelBoundary panel="layout-place" label="Place cell dialog"><PlaceCellDialog /></PanelBoundary>}
          {padRingOpen && pdkForRing && <PanelBoundary panel="layout-padring" label="Pad Ring dialog"><PadRingDialog key={`${cellId}:${layout.chip ? "chip" : layout.rfProbe ? "rf" : layout.harness ? "harness" : layout.ports.join(",")}`} layout={layout} pdk={pdkForRing} /></PanelBoundary>}
          {rfOpen && pdkForRing && <PanelBoundary panel="layout-rf" label="RF device dialog"><RfLayoutDialog pdk={pdkForRing} /></PanelBoundary>}
        </>
      ) : (
        <div className="si-empty-state">
          <p><b>{cellName}</b> has no layout yet. Generate it from the schematic.</p>
          <div className="si-empty-actions">
            <button className="primary" data-layout="generate" onClick={() => layoutActions.generateFromSchematic()}>Generate layout</button>
            <button className="ghost" data-layout="rf-device" onClick={() => layoutActions.setRfOpen(true)} title="Make this cell an RF device: inductor, transformer, line or MOM capacitor">Insert RF device</button>
            <button className="ghost" data-layout="run-script" onClick={runScriptFromFile} title="Run a Tcl script with Magic's layout commands, such as Tiny Tapeout's template">Run Tcl script</button>
          </div>
          {error && <p className="si-bad small">{error}</p>}
          {rfOpen && pdkForRing && <PanelBoundary panel="layout-rf" label="RF device dialog"><RfLayoutDialog pdk={pdkForRing} /></PanelBoundary>}
        </div>
      )}
      </div>
    </main>
  );
  const hidden = new Set<string>();
  if (!leftOpen) hidden.add("layout-layers");
  if (!consoleOpen || peek) hidden.add("layout-console");
  if (!layout || !drawerOpen) hidden.add("layout-side");
  const rootProps = { ref: rootRef, tabIndex: 0, "data-layout": "workspace", onPointerDownCapture: () => setActivePane("layout"), onFocusCapture: () => setActivePane("layout") };

  if (compact) {
    return (
      <div className="silicon compact" {...rootProps}>
        <div className="si-body">
          <div className="si-center">
            {mainEl}
          </div>
        </div>
      </div>
    );
  }

  const panels: DockPanelDefs = {
    "layout-layers": {
      render: () => (
        <aside className="si-left card" aria-label="Layers">
          <div className="si-inset">
            {/* Above the layer list, so it is seen without scrolling. */}
            {orientation && <div className="si-section" data-layout="orientation-note"><div className="si-head"><span>{orientation.id}</span></div><div className="small si-signoff-fix">{orientation.note}</div></div>}
            <PanelBoundary panel="layout-layers" label="layer palette"><LayerPalette /></PanelBoundary>
            {layout && <NotLaidOut notes={layout.notes} />}
          </div>
        </aside>
      ),
      boundary: "layout-left",
      popout: { width: 320, height: 680 },
    },
    "layout-canvas": { render: () => mainEl, boundary: "layout-main", popout: { width: 1100, height: 760, title: cellName ? `Layout · ${cellName}` : "Layout" } },
    "layout-console": {
      render: () => (
        <div className="si-console">
          <PanelBoundary panel="layout-console" label="Tcl console"><TclConsole /></PanelBoundary>
        </div>
      ),
      boundary: "layout-console-dock",
      popout: { width: 860, height: 420 },
    },
    "layout-side": {
      label: isVerify ? "Verify" : drawer === "inspect" ? "Inspect" : drawer === "pex" ? "PEX" : drawer === "export" ? "Export" : "Inspect",
      render: () =>
        layout ? (
          <aside className="si-right card" data-layout={drawer === "inspect" ? "inspector-panel" : undefined}>
            <div className="card-head si-tabs-row">
              <div className="seg si-tabs" role="tablist" aria-label="Layout panels">
                <button role="tab" aria-selected={drawer === "inspect"} className={drawer === "inspect" ? "on" : ""} onClick={() => layoutActions.openDrawer("inspect")}>Inspect</button>
                <button role="tab" aria-selected={isVerify} className={isVerify ? "on" : ""} onClick={() => layoutActions.openDrawer(lastVerifyRef.current)}>
                  Verify{verifyIssues > 0 && <span className="si-tab-n" aria-label={`${verifyIssues} to fix`}>{verifyIssues}</span>}
                </button>
                <button role="tab" aria-selected={drawer === "pex"} className={drawer === "pex" ? "on" : ""} onClick={() => layoutActions.openDrawer("pex")}>PEX</button>
                <button role="tab" aria-selected={drawer === "export"} className={drawer === "export" ? "on" : ""} onClick={() => layoutActions.openDrawer("export")}>Export</button>
              </div>
              <button className="x" title="Hide panel" aria-label="Close panel" onClick={() => layoutActions.toggleDrawer()}>×</button>
            </div>
            <div className="si-inset">
              <PanelBoundary key={isVerify ? "verify" : drawer} panel={`layout-${isVerify ? "verify" : drawer}`} label={`${isVerify ? "Verify" : drawer === "inspect" ? "Inspect" : drawer.toUpperCase()} panel`}>
                {drawer === "inspect" && <LayoutInspector layout={layout} />}
                {isVerify && <VerifyPanel layout={layout} drawer={drawer} />}
                {drawer === "pex" && <PexPanel />}
                {drawer === "export" && <ExportPanel layout={layout} onBack={onBack} />}
              </PanelBoundary>
            </div>
          </aside>
        ) : null,
      boundary: "layout-side",
      popout: { width: 460, height: 760 },
    },
  };

  return (
    <div className="silicon si-cards" {...rootProps}>
      <DockLayout
        ws="layout"
        label="Layout workspace"
        panels={panels}
        hidden={hidden}
        maximizable
        headerExtra={({ active, collapsed }) => (!collapsed && active === "layout-layers" ? <LayersVisibilityButton /> : null)}
      />
    </div>
  );
}

export default LayoutWorkspace;
