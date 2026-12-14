// Compare the open schematic with an earlier version: side by side or overlaid, with a list
// of every change and whether the circuit is electrically the same.

import { useEffect, useMemo, useRef, useState } from "react";
import { backend, type Versions } from "../bridge.ts";
import { junctions } from "../../../core/model/connectivity.ts";
import { diffCells, type CellDiff, type PartChange, type WireChange } from "../../../core/model/diff.ts";
import { partBox, type Env } from "../../../core/model/symbols.ts";
import { drawPart, type Colors } from "../model/symbols-draw.ts";
import type { Cell, Part, Wire } from "../../../core/model/types.ts";
import { currentCell, pdkOf, useApp } from "../store.ts";
import { keepVersionNow, listVersions, load, restore, sourceLabel, when, type Loaded, type Source } from "../versions.ts";
import { Dialog } from "./Dialog.tsx";
import { Select } from "./Select.tsx";
import { review, useCollab } from "../collab/session.ts";
import { useProposalView } from "./proposal-view.ts";
import { LayoutCompare, useCompareKind } from "./LayoutCompare.tsx";
import { toCircuit } from "../../../core/model/circuit.ts";
import type { Circuit } from "../../../core/netlist.ts";
import { postComment } from "./ReviewDock.tsx";

type Status = "added" | "removed" | "changed";

interface View {
  /** Pixels per sheet unit, and the sheet point shown at the centre. */
  k: number;
  x: number;
  y: number;
}

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const wireBox = (w: Wire): Box => ({ x1: Math.min(w.x1, w.x2), y1: Math.min(w.y1, w.y2), x2: Math.max(w.x1, w.x2), y2: Math.max(w.y1, w.y2) });
const grow = (a: Box | null, b: Box): Box => (a ? { x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) } : b);

function bounds(cells: { cell: Cell; env: Env }[]): Box {
  let box: Box | null = null;
  for (const { cell, env } of cells) {
    for (const p of cell.parts) box = grow(box, safeBox(p, env));
    for (const w of cell.wires) box = grow(box, wireBox(w));
  }
  return box ?? { x1: 0, y1: 0, x2: 200, y2: 200 };
}

/** A part this version of the app cannot measure still gets a place on the sheet. */
function safeBox(part: Part, env: Env): Box {
  try {
    return partBox(part, env);
  } catch {
    return { x1: part.x - 20, y1: part.y - 20, x2: part.x + 20, y2: part.y + 20 };
  }
}

function palette(): Colors & { wire: string; added: string; removed: string; changed: string; line: string } {
  const s = getComputedStyle(document.documentElement);
  const v = (n: string) => s.getPropertyValue(n).trim();
  return { ink: v("--ink"), dim: v("--ink-dim"), accent: v("--accent"), pin: v("--pin"), bg: v("--sheet"), good: v("--good"), wire: v("--wire"), added: v("--good"), removed: v("--error"), changed: v("--warn"), line: v("--line") };
}

interface Layer {
  cell: Cell;
  env: Env;
  parts: Map<string, Status>;
  wires: Map<string, Status>;
}

interface Ghosts {
  env: Env;
  parts: Part[];
  wires: Wire[];
  /** Old and new position of each moved part. */
  moves: [Part, Part][];
}

function DiffCanvas(props: { layer: Layer; ghosts?: Ghosts; dim: boolean; view: View; onView: (v: View) => void; focus: Box | null; theme: string; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const { layer, ghosts, dim, view, focus } = props;

  useEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = ref.current!;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const c = canvas.getContext("2d")!;
    const col = palette();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = col.bg;
    c.fillRect(0, 0, w, h);
    c.translate(w / 2, h / 2);
    c.scale(view.k, view.k);
    c.translate(-view.x, -view.y);
    c.lineCap = "round";
    c.lineJoin = "round";
    const tint = (s: Status) => col[s];
    const quiet = dim ? 0.38 : 1;

    const wire = (wr: Wire, colour: string, width: number, dash: number[] = []) => {
      c.strokeStyle = colour;
      c.lineWidth = width;
      c.setLineDash(dash);
      c.beginPath();
      c.moveTo(wr.x1, wr.y1);
      c.lineTo(wr.x2, wr.y2);
      c.stroke();
      c.setLineDash([]);
    };
    const part = (p: Part, env: Env, ink: string) => {
      try {
        drawPart(c, p, env, col, ink);
      } catch {
        // A part kind this version cannot draw: show its place and name.
        const b = safeBox(p, env);
        c.strokeStyle = ink;
        c.lineWidth = 1.2;
        c.strokeRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1);
        c.fillStyle = ink;
        c.font = "10px Inter, system-ui, sans-serif";
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.fillText(p.name || p.kind, (b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2);
      }
    };
    const halo = (b: Box, colour: string, dash: number[] = []) => {
      c.beginPath();
      c.roundRect(b.x1 - 7, b.y1 - 7, b.x2 - b.x1 + 14, b.y2 - b.y1 + 14, 6);
      c.fillStyle = colour;
      c.globalAlpha = 0.13;
      c.fill();
      c.globalAlpha = 0.9;
      c.strokeStyle = colour;
      c.lineWidth = 1.2 / Math.min(1, view.k);
      c.setLineDash(dash);
      c.stroke();
      c.setLineDash([]);
      c.globalAlpha = 1;
    };

    // What was there before and is gone or elsewhere now (overlay only).
    if (ghosts) {
      for (const [from, to] of ghosts.moves) {
        c.strokeStyle = col.changed;
        c.globalAlpha = 0.7;
        c.lineWidth = 1;
        c.setLineDash([3, 3]);
        c.beginPath();
        c.moveTo(from.x, from.y);
        c.lineTo(to.x, to.y);
        c.stroke();
        c.setLineDash([]);
        c.globalAlpha = 1;
      }
      for (const wr of ghosts.wires) wire(wr, col.removed, 1.8, [5, 4]);
      for (const p of ghosts.parts) {
        halo(safeBox(p, ghosts.env), col.removed, [5, 4]);
        c.globalAlpha = 0.75;
        part(p, ghosts.env, col.removed);
        c.globalAlpha = 1;
      }
    }

    for (const wr of layer.cell.wires) {
      const s = layer.wires.get(wr.id);
      c.globalAlpha = s ? 1 : quiet;
      wire(wr, s ? tint(s) : col.wire, s ? 2.4 : 1.6, s === "removed" ? [5, 4] : []);
    }
    c.globalAlpha = quiet;
    c.fillStyle = col.wire;
    for (const j of junctions(layer.cell)) {
      c.beginPath();
      c.arc(j.x, j.y, 2.4, 0, Math.PI * 2);
      c.fill();
    }
    for (const p of layer.cell.parts) {
      const s = layer.parts.get(p.id);
      if (s) {
        c.globalAlpha = 1;
        halo(safeBox(p, layer.env), tint(s), s === "removed" ? [5, 4] : []);
      }
      c.globalAlpha = s ? 1 : quiet;
      part(p, layer.env, s ? tint(s) : col.ink);
    }
    c.globalAlpha = 1;

    if (focus) {
      c.strokeStyle = col.accent;
      c.lineWidth = 2 / view.k;
      c.setLineDash([6 / view.k, 4 / view.k]);
      c.beginPath();
      c.roundRect(focus.x1 - 14, focus.y1 - 14, focus.x2 - focus.x1 + 28, focus.y2 - focus.y1 + 28, 8);
      c.stroke();
      c.setLineDash([]);
    }
  }, [layer, ghosts, dim, view, focus, size, props.theme]);

  // Wheel zooms about the pointer; dragging pans. Both panes share the view.
  const latest = useRef(props);
  latest.current = props;
  useEffect(() => {
    const el = ref.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { view: v, onView } = latest.current;
      const r = el.getBoundingClientRect();
      const px = e.clientX - r.left - r.width / 2;
      const py = e.clientY - r.top - r.height / 2;
      const k = Math.max(0.15, Math.min(8, v.k * Math.exp(-e.deltaY * 0.0015)));
      onView({ k, x: v.x + px / v.k - px / k, y: v.y + py / v.k - py / k });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  const drag = useRef<{ x: number; y: number; v: View } | null>(null);

  return (
    <div className="cmp-pane">
      <div className="cmp-pane-label">{props.label}</div>
      <canvas
        ref={ref}
        className="cmp-canvas"
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, y: e.clientY, v: view };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (d) props.onView({ k: d.v.k, x: d.v.x - (e.clientX - d.x) / d.v.k, y: d.v.y - (e.clientY - d.y) / d.v.k });
        }}
        onPointerUp={() => (drag.current = null)}
      />
    </div>
  );
}

const TAG_TEXT: Record<string, string> = { moved: "moved", rotated: "rotated", mirrored: "mirrored", renamed: "renamed", values: "values changed", rewired: "rewired" };
const partName = (p: PartChange) => (p.after ?? p.before)!.name || (p.after ?? p.before)!.kind;

export function Compare() {
  const open = useApp((s) => s.modal === "compare");
  return open ? <CompareView /> : null;
}

function CompareView() {
  const openProject = useApp((s) => s.project);
  const openCell = useApp((s) => currentCell(s));
  // Reviewing an AI agent's proposal: the design now is "before", the design with the proposal "after".
  const proposalId = useProposalView((s) => s.id) ?? undefined;
  const proposalKey = useCollab((s) => (proposalId ? s.remote.find((r) => r.id === proposalId) ?? null : s.proposal));
  const proposing = useProposalView((s) => s.on) && !!proposalKey;
  const pair = useMemo(() => (proposing ? review.projects(proposalId) : null), [proposing, proposalKey, proposalId, openProject]);
  const project = pair?.proposed ?? openProject;
  const cell = pair ? pair.proposed.cells.find((c) => c.id === openCell?.id) ?? pair.proposed.cells[0] ?? null : openCell;
  const pdks = useApp((s) => s.pdks);
  const theme = useApp((s) => s.theme);
  const dir = useApp((s) => s.dir);
  const pdk = pdkOf(project, pdks);
  const [versions, setVersions] = useState<Versions | null>(null);
  const [source, setSource] = useState<Source | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"side" | "overlay">("side");
  const [view, setView] = useState<View | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  // Schematic or layout: what Compare was opened for (the proposal's layout diff), else the workspace.
  const [kind, setKind] = useState<"schematic" | "layout">(() => useCompareKind.getState().kind ?? (useApp.getState().workspace === "layout" ? "layout" : "schematic"));
  useEffect(() => useCompareKind.setState({ kind: null }), []);
  const stage = useRef<HTMLDivElement>(null);
  const close = () => (useProposalView.setState({ on: false }), useApp.setState({ modal: null }));
  const cellId = cell?.id;

  // A proposal is compared with the design as it is, not with a kept version.
  useEffect(() => {
    if (!pair || !cell) return;
    const base = pair.base.cells.find((c) => c.id === cell.id) ?? { ...cell, parts: [], wires: [] };
    setLoaded({ cell: base, project: pair.base });
    setError(null);
  }, [pair, cell?.id]);

  // What can be compared against. The first choice is the newest version that differs.
  useEffect(() => {
    if (!cell || proposing) return;
    let stale = false;
    void (async () => {
      let v: Versions = { snapshots: [], commits: null };
      try {
        v = await listVersions(cell);
      } catch {}
      if (stale) return;
      setVersions(v);
      const candidates: Source[] = [...v.snapshots.map((s) => ({ type: "snapshot" as const, ...s })), { type: "opened" }, { type: "disk" }];
      for (const candidate of candidates) {
        try {
          const l = await load(candidate, cell);
          if (stale) return;
          const env = { pdk: pdk!, project: l.project };
          if (!diffCells(l.cell, cell, env, { pdk: pdk!, project: project! }).identical) return setSource(candidate);
        } catch {}
      }
      if (!stale) setSource(candidates[0]);
    })();
    return () => {
      stale = true;
    };
  }, [cellId]);

  useEffect(() => {
    if (!source || !cell || proposing) return;
    let stale = false;
    setError(null);
    load(source, cell).then(
      (l) => !stale && (setLoaded(l), setPicked(null), setConfirm(false)),
      (e) => !stale && (setLoaded(null), setError((e as Error).message)),
    );
    return () => {
      stale = true;
    };
  }, [source, cellId]);

  const envNow = useMemo<Env | null>(() => (pdk && project ? { pdk, project } : null), [pdk, project]);
  const envOld = useMemo<Env | null>(() => (pdk && loaded ? { pdk, project: loaded.project } : null), [pdk, loaded]);
  const diff = useMemo<CellDiff | null>(() => (cell && loaded && envNow && envOld ? diffCells(loaded.cell, cell, envOld, envNow) : null), [cell, loaded, envNow, envOld]);

  // Fit both versions when a version is loaded.
  const fitted = useRef<Loaded | null>(null);
  useEffect(() => {
    if (!loaded || !cell || !envNow || !envOld || fitted.current === loaded) return;
    const el = stage.current;
    if (!el) return;
    fitted.current = loaded;
    const b = bounds([{ cell, env: envNow }, { cell: loaded.cell, env: envOld }]);
    // Room for the highlight boxes, the part names beside the symbols and the pane label.
    const w = (mode === "side" ? el.clientWidth / 2 : el.clientWidth) - 130;
    const h = el.clientHeight - 130;
    const k = Math.max(0.15, Math.min(2.2, w / Math.max(60, b.x2 - b.x1), h / Math.max(60, b.y2 - b.y1)));
    setView({ k, x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 });
  }, [loaded, cell, envNow, envOld, mode]);

  const layers = useMemo(() => {
    if (!diff || !cell || !loaded || !envNow || !envOld) return null;
    const mark = <T extends { id: string; status: string }>(list: T[], keepIf: (s: string) => boolean) =>
      new Map(list.filter((x) => keepIf(x.status)).map((x) => [x.id, (x.status === "moved" ? "changed" : x.status) as Status]));
    const before: Layer = { cell: loaded.cell, env: envOld, parts: mark(diff.parts, (s) => s !== "added"), wires: mark(diff.wires, (s) => s !== "added") };
    const after: Layer = { cell, env: envNow, parts: mark(diff.parts, (s) => s !== "removed"), wires: mark(diff.wires, (s) => s !== "removed") };
    const geometry = (p: PartChange) => p.tags.some((t) => t === "moved" || t === "rotated" || t === "mirrored");
    const ghosts: Ghosts = {
      env: envOld,
      parts: diff.parts.filter((p) => p.status === "removed" || (p.status === "changed" && geometry(p))).map((p) => p.before!),
      wires: diff.wires.filter((w) => w.status !== "added").map((w) => w.before!),
      moves: diff.parts.filter((p) => p.status === "changed" && p.tags.includes("moved")).map((p) => [p.before!, p.after!]),
    };
    return { before, after, ghosts };
  }, [diff, cell, loaded, envNow, envOld]);

  const hasLayout = !!(cell?.layout || loaded?.cell.layout);
  const showLayout = kind === "layout" && hasLayout;
  const circuitOf = (c: Cell | undefined, env: Env | null): Circuit | undefined => {
    if (!c || !env) return undefined;
    try {
      return toCircuit(c, env).circuit;
    } catch {
      return undefined;
    }
  };
  const circuitNow = useMemo(() => (showLayout ? circuitOf(cell ?? undefined, envNow) : undefined), [showLayout, cell, envNow]);
  const circuitOld = useMemo(() => (showLayout ? circuitOf(loaded?.cell, envOld) : undefined), [showLayout, loaded, envOld]);

  if (!cell || !project || !pdk) return null;

  const boxOf = (id: string): Box | null => {
    if (!diff || !envNow || !envOld) return null;
    const p = diff.parts.find((x) => `p:${x.id}` === id);
    if (p) return grow(p.after ? safeBox(p.after, envNow) : null, p.before ? safeBox(p.before, envOld) : safeBox(p.after!, envNow));
    const w = diff.wires.find((x) => `w:${x.id}` === id);
    if (w) return grow(w.after ? wireBox(w.after) : null, w.before ? wireBox(w.before) : wireBox(w.after!));
    return null;
  };
  const focus = picked ? boxOf(picked) : null;
  const jump = (id: string) => {
    setPicked(id);
    const b = boxOf(id);
    if (b && view) setView({ k: Math.max(view.k, 1.2), x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 });
  };

  const value = !source ? "" : source.type === "snapshot" ? `snapshot:${source.name}` : source.type === "commit" ? `commit:${source.sha}` : source.type;
  const choose = async (v: string) => {
    if (v === "opened" || v === "disk") return setSource({ type: v });
    if (v.startsWith("snapshot:")) {
      const s = versions?.snapshots.find((x) => x.name === v.slice(9));
      return s && setSource({ type: "snapshot", ...s });
    }
    if (v.startsWith("commit:")) {
      const c = versions?.commits?.find((x) => x.sha === v.slice(7));
      return c && setSource({ type: "commit", ...c });
    }
    try {
      const b = await backend();
      if (v === "pick-file") {
        const f = await b.pickTextFile("Choose a schematic file (.cell.json)", dir ?? undefined);
        if (f) setSource({ type: "file", ...f });
      } else if (v === "pick-folder") {
        const d = await b.pickFolder("Choose a Latchworks project folder", dir ?? undefined);
        if (d) setSource({ type: "folder", dir: d });
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const wireText = (w: WireChange) => `Wire ${w.status}`;
  const nothing = diff?.identical;
  const oldLabel = proposing ? "Now" : source ? sourceLabel(source) : "…";
  const nowLabel = proposing ? `With ${proposalKey?.agents.join(", ") ?? "the agent"}'s proposal` : "Now";

  return (
    <Dialog bare className="cmp" ariaLabel="Compare versions" onClose={close}>
      <div className="cmp-head">
        <h2>{proposing ? `Proposal for “${cell.name}”` : `Compare “${cell.name}”`}</h2>
        {!proposing && (
        <label className="cmp-with">
          <span>Now, against</span>
          <Select value={value} onChange={(e) => void choose(e.target.value)} aria-label="Version to compare with">
            {source && (source.type === "file" || source.type === "folder") && <option value={source.type}>{sourceLabel(source)}</option>}
            <optgroup label="This session">
              <option value="opened">When the project was opened</option>
              <option value="disk">Last saved file</option>
            </optgroup>
            {versions && versions.snapshots.length > 0 && (
              <optgroup label="Kept versions">
                {versions.snapshots.map((s) => <option key={s.name} value={`snapshot:${s.name}`}>{when(s.at)}</option>)}
              </optgroup>
            )}
            {versions?.commits && versions.commits.length > 0 && (
              <optgroup label="Git history">
                {versions.commits.map((c) => <option key={c.sha} value={`commit:${c.sha}`}>{c.sha.slice(0, 7)} · {c.subject} · {when(c.at)} · {c.author}</option>)}
              </optgroup>
            )}
            <optgroup label="Elsewhere">
              <option value="pick-file">Choose a schematic file…</option>
              <option value="pick-folder">Choose another project folder…</option>
            </optgroup>
          </Select>
        </label>
        )}
        {loaded?.choices && loaded.choices.length > 1 && source?.type === "folder" && (
          <Select value={loaded.cell.id} onChange={(e) => setSource({ ...source, cell: e.target.value })} aria-label="Schematic in that project">
            {loaded.choices.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        )}
        <span className="spacer" />
        {hasLayout && (
          <div className="seg" role="group" aria-label="What to compare">
            <button className={!showLayout ? "on" : ""} data-compare-kind="schematic" onClick={() => setKind("schematic")}>Schematic</button>
            <button className={showLayout ? "on" : ""} data-compare-kind="layout" onClick={() => setKind("layout")}>Layout</button>
          </div>
        )}
        {!showLayout && (
          <>
            <div className="seg" role="group" aria-label="Layout">
              <button className={mode === "side" ? "on" : ""} onClick={() => (setMode("side"), (fitted.current = null))}>Side by side</button>
              <button className={mode === "overlay" ? "on" : ""} onClick={() => (setMode("overlay"), (fitted.current = null))}>Overlay</button>
            </div>
            <button className="ghost" onClick={() => (fitted.current = null, setLoaded((l) => (l ? { ...l } : l)))} title="Show both versions completely">Fit</button>
          </>
        )}
        <button className="x" onClick={close} aria-label="Close">×</button>
      </div>

      {showLayout ? (
        <LayoutCompare
          before={loaded?.cell.layout}
          after={cell.layout}
          circuit={circuitNow}
          beforeCircuit={circuitOld}
          pdk={pdk}
          beforeConstraints={loaded?.cell.layoutConstraints}
          afterConstraints={cell.layoutConstraints}
          beforeLabel={oldLabel}
          afterLabel={nowLabel}
          theme={theme}
          {...(proposing
            ? {
                onAccept: () => review.accept(proposalId) && close(),
                onReject: () => (review.reject(proposalId), close()),
                onCommentAt: (at: { x: number; y: number; layer?: string }, text: string) => postComment({ kind: "layout", cell: cell.id, x: at.x, y: at.y, ...(at.layer ? { layer: at.layer } : {}) }, text),
              }
            : {})}
        />
      ) : (
      <div className="cmp-body">
        <aside className="cmp-side">
          <div className={`cmp-summary${diff ? (diff.connectivityChanged ? " warn" : " ok") : ""}`}>
            {error ? <b>{error}</b> : !diff ? "Loading…" : <b>{diff.summary}</b>}
            {diff && !nothing && <span>{diff.connectivityChanged ? "The circuit is wired differently." : "The circuit is wired the same; only the drawing or values differ."}</span>}
          </div>
          <div className="cmp-legend">
            <span><i className="added" />Added</span>
            <span><i className="removed" />Removed</span>
            <span><i className="changed" />Changed</span>
          </div>
          {diff && (
            <div className="cmp-list">
              {diff.parts.length > 0 && <h4>Parts</h4>}
              {diff.parts.map((p) => (
                <button key={p.id} className={`cmp-item${picked === `p:${p.id}` ? " on" : ""}`} onClick={() => jump(`p:${p.id}`)}>
                  <i className={p.status} />
                  <span>
                    <b>{partName(p)}</b> {p.status === "changed" ? p.tags.map((t) => TAG_TEXT[t]).join(", ") : p.status}
                    {p.fields.filter((f) => f.field !== "position").map((f) => <small key={f.field}>{f.field}: {f.from} → {f.to}</small>)}
                  </span>
                </button>
              ))}
              {diff.wires.length > 0 && <h4>Wires</h4>}
              {diff.wires.map((w) => (
                <button key={w.id} className={`cmp-item${picked === `w:${w.id}` ? " on" : ""}`} onClick={() => jump(`w:${w.id}`)}>
                  <i className={w.status === "moved" ? "changed" : w.status} />
                  <span>{wireText(w)}</span>
                </button>
              ))}
              {diff.pins.length > 0 && <h4>Connections</h4>}
              {diff.pins.map((p) => (
                <button key={p.label + p.part} className={`cmp-item${picked === `p:${p.part}` ? " on" : ""}`} onClick={() => jump(`p:${p.part}`)}>
                  <i className={p.from === null ? "added" : p.to === null ? "removed" : "changed"} />
                  <span><b>{p.label}</b> {p.from === null ? `now on ${p.to}` : p.to === null ? `was on ${p.from}` : <>{p.from} → {p.to}</>}</span>
                </button>
              ))}
              {diff.settings.length > 0 && <h4>Settings</h4>}
              {diff.settings.map((f) => (
                <div key={f.field} className="cmp-item static">
                  <i className="changed" />
                  <span><b>{f.field}</b> {f.from} → {f.to}</span>
                </div>
              ))}
              {nothing && <p className="muted small">This version is the same as what is open now. Pick another version above.</p>}
            </div>
          )}
          <div className="cmp-actions">
            {proposing ? (
              <>
                <span className="small">{proposalKey?.summary}</span>
                <button className="ghost" data-review="cmp-reject" onClick={() => (review.reject(proposalId), close())}>Reject</button>
                <button className="primary" data-review="cmp-accept" onClick={() => review.accept(proposalId) && close()}>Accept</button>
              </>
            ) : confirm ? (
              <>
                <span className="small">Replace the open drawing with this version? Undo brings it back.</span>
                <button className="primary" onClick={() => loaded && void restore(loaded.cell).then(close)}>Restore</button>
                <button className="ghost" onClick={() => setConfirm(false)}>Cancel</button>
              </>
            ) : (
              <>
                <button className="ghost" disabled={!loaded || !!nothing} onClick={() => setConfirm(true)} title="Go back to the version shown as Before">Restore this version</button>
                <button className="ghost" onClick={() => void keepVersionNow().then(() => listVersions(cell).then(setVersions, () => {}))} title="Record the current state so you can compare with it later">Keep version</button>
              </>
            )}
          </div>
        </aside>
        <div className={`cmp-stage ${mode}`} ref={stage}>
          {layers && view && mode === "side" && (
            <>
              <DiffCanvas layer={layers.before} dim={!nothing} view={view} onView={setView} focus={focus} theme={theme} label={`Before · ${oldLabel}`} />
              <DiffCanvas layer={layers.after} dim={!nothing} view={view} onView={setView} focus={focus} theme={theme} label={nowLabel} />
            </>
          )}
          {layers && view && mode === "overlay" && (
            <DiffCanvas layer={layers.after} ghosts={layers.ghosts} dim={!nothing} view={view} onView={setView} focus={focus} theme={theme} label={`${nowLabel}, over ${oldLabel} (dashed)`} />
          )}
        </div>
      </div>
      )}
    </Dialog>
  );
}
