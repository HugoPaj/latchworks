// Compare two layouts of a cell: the XOR overlay (unchanged dimmed, added in green, removed
// in red, moved devices as dashed arrows), side by side with one view and a mirrored cursor,
// or a swipe curtain. Beside it, the scorecard (area, DRC, LVS, constraints, parasitics) and
// the hunks, devices and nets that changed. Used by Compare (versions and AI proposals).
// The diff itself is core/layout-diff.ts; this file only draws it.

import { useEffect, useMemo, useRef, useState } from "react";
import { Switch } from "./Switch.tsx";
import { create } from "zustand";
import { LAYERS, diffLayouts, flattenLayout, formatCapDelta, formatResDelta, type Box, type DiffHunk, type LayerName, type LayoutCell, type LayoutConstraint, type LayoutDiff } from "../../../core/layout.ts";
import type { Circuit } from "../../../core/netlist.ts";
import type { Pdk } from "../../../core/pdk.ts";
import "./layout-compare.css";

/** Which tab Compare opens on next ("layout" from the proposal's layout diff); read once, then cleared. */
export const useCompareKind = create<{ kind: "schematic" | "layout" | null }>(() => ({ kind: null }));

export interface LayoutCompareProps {
  before: LayoutCell | null | undefined;
  after: LayoutCell | null | undefined;
  /** The schematic of `after` (and of `before`, unless `beforeCircuit` is given): LVS and parasitics. */
  circuit?: Circuit;
  beforeCircuit?: Circuit;
  pdk?: Pdk | null;
  beforeConstraints?: LayoutConstraint[];
  afterConstraints?: LayoutConstraint[];
  beforeLabel?: string;
  afterLabel?: string;
  theme?: string;
  /** Proposal review: shown beside the scorecard. */
  onAccept?: () => void;
  onReject?: () => void;
  /** Pins a review comment at a place in the layout (nm). */
  onCommentAt?: (at: { x: number; y: number; layer?: LayerName }, text: string) => void;
}

type Mode = "overlay" | "side" | "swipe";
type Tab = "hunks" | "devices" | "nets";

interface View {
  /** Pixels per nm, and the layout point (nm) at the centre. */
  k: number;
  x: number;
  y: number;
}

const COLOR = new Map(LAYERS.map((l) => [l.name, l.color]));
const ORDER = new Map(LAYERS.map((l, i) => [l.name, i]));
const um = (nm: number) => (nm / 1000).toFixed(2);
const signed = (n: number, digits = 1) => `${n > 0 ? "+" : n < 0 ? "−" : "±"}${Math.abs(n).toFixed(digits)}`;

function emptyLike(l: LayoutCell): LayoutCell {
  return { ...l, shapes: [], labels: [], pins: [], devices: [], terminals: [], refs: undefined, library: undefined, layoutConstraints: undefined };
}

function palette() {
  const s = getComputedStyle(document.documentElement);
  const v = (n: string, d: string) => s.getPropertyValue(n).trim() || d;
  return { bg: v("--sheet", "#fcfcfc"), ink: v("--ink", "#1a1a1a"), dim: v("--ink-dim", "#737373"), added: v("--good", "#2b8a46"), removed: v("--error", "#cf3434"), moved: v("--warn", "#a86d12"), focus: v("--sheet-select", "#2563eb"), line: v("--line-strong", "#d4d4d4") };
}

interface Paint {
  /** The layout drawn in layer colours (alpha), with only the visible layers. */
  layout: LayoutCell | null;
  alpha: number;
  /** XOR boxes to draw over it. */
  added: boolean;
  removed: boolean;
  /** Outline only (side by side), or filled (overlay, swipe). */
  outline?: boolean;
  moves?: boolean;
}

function paintLayout(c: CanvasRenderingContext2D, w: number, h: number, view: View, diff: LayoutDiff, layers: Set<LayerName>, p: Paint, col: ReturnType<typeof palette>) {
  const sx = (x: number) => w / 2 + (x - view.x) * view.k;
  const sy = (y: number) => h / 2 - (y - view.y) * view.k;
  const vis = (b: Box) => sx(b.x2) >= 0 && sx(b.x1) <= w && sy(b.y1) >= 0 && sy(b.y2) <= h;
  const rect = (b: Box) => [sx(b.x1), sy(b.y2), Math.max(0.5, (b.x2 - b.x1) * view.k), Math.max(0.5, (b.y2 - b.y1) * view.k)] as const;
  if (p.layout) {
    const shapes = p.layout.shapes.filter((s) => s.layer !== "BOUNDARY" && layers.has(s.layer) && vis(s)).sort((a, b) => (ORDER.get(a.layer) ?? 99) - (ORDER.get(b.layer) ?? 99));
    c.globalAlpha = p.alpha;
    for (const s of shapes) {
      c.fillStyle = COLOR.get(s.layer) ?? "#888";
      c.fillRect(...rect(s));
    }
    c.globalAlpha = 1;
  }
  const xor = (kind: "added" | "removed", colour: string) => {
    c.fillStyle = colour;
    c.strokeStyle = colour;
    c.lineWidth = 1.5;
    for (const l of diff.layers) {
      if (!layers.has(l.layer)) continue;
      for (const b of l[kind]) {
        if (!vis(b)) continue;
        if (p.outline) c.strokeRect(...rect(b));
        else {
          c.globalAlpha = 0.62;
          c.fillRect(...rect(b));
          c.globalAlpha = 1;
          c.strokeRect(...rect(b));
        }
      }
    }
  };
  if (p.removed) xor("removed", col.removed);
  if (p.added) xor("added", col.added);
  if (p.moves) {
    c.strokeStyle = col.moved;
    c.fillStyle = col.moved;
    c.lineWidth = 1.6;
    for (const d of diff.devices) {
      if (!d.tags.includes("moved") || !d.before || !d.after) continue;
      const a = { x: sx((d.before.bbox.x1 + d.before.bbox.x2) / 2), y: sy((d.before.bbox.y1 + d.before.bbox.y2) / 2) };
      const b = { x: sx((d.after.bbox.x1 + d.after.bbox.x2) / 2), y: sy((d.after.bbox.y1 + d.after.bbox.y2) / 2) };
      c.setLineDash([6, 4]);
      c.beginPath();
      c.moveTo(a.x, a.y);
      c.lineTo(b.x, b.y);
      c.stroke();
      c.setLineDash([]);
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      c.beginPath();
      c.moveTo(b.x, b.y);
      c.lineTo(b.x - 9 * Math.cos(ang - 0.4), b.y - 9 * Math.sin(ang - 0.4));
      c.lineTo(b.x - 9 * Math.cos(ang + 0.4), b.y - 9 * Math.sin(ang + 0.4));
      c.closePath();
      c.fill();
    }
  }
}

/** One canvas: wheel zooms about the pointer, dragging pans; the view and cursor are shared. */
function Pane(props: {
  label: string;
  view: View;
  onView: (v: View) => void;
  cursor: { x: number; y: number } | null;
  onCursor: (p: { x: number; y: number } | null) => void;
  draw: (c: CanvasRenderingContext2D, w: number, h: number) => void;
  focus: Box | null;
  deps: unknown[];
  children?: React.ReactNode;
  name: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const { view, cursor, focus } = props;
  useEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const canvas = ref.current!;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const c = canvas.getContext("2d")!;
    const col = palette();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = col.bg;
    c.fillRect(0, 0, w, h);
    props.draw(c, w, h);
    const sx = (x: number) => w / 2 + (x - view.x) * view.k;
    const sy = (y: number) => h / 2 - (y - view.y) * view.k;
    if (focus) {
      c.strokeStyle = col.focus;
      c.lineWidth = 2;
      c.setLineDash([6, 4]);
      c.strokeRect(sx(focus.x1) - 8, sy(focus.y2) - 8, (focus.x2 - focus.x1) * view.k + 16, (focus.y2 - focus.y1) * view.k + 16);
      c.setLineDash([]);
    }
    if (cursor) {
      c.strokeStyle = col.dim;
      c.lineWidth = 1;
      c.globalAlpha = 0.7;
      c.beginPath();
      c.moveTo(sx(cursor.x), 0);
      c.lineTo(sx(cursor.x), h);
      c.moveTo(0, sy(cursor.y));
      c.lineTo(w, sy(cursor.y));
      c.stroke();
      c.globalAlpha = 1;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, cursor, focus, size, ...props.deps]);
  const latest = useRef(props);
  latest.current = props;
  useEffect(() => {
    const el = ref.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { view: v, onView } = latest.current;
      const r = el.getBoundingClientRect();
      const px = e.clientX - r.left - r.width / 2, py = e.clientY - r.top - r.height / 2;
      const k = Math.max(1e-5, Math.min(2, v.k * Math.exp(-e.deltaY * 0.0015)));
      onView({ k, x: v.x + px / v.k - px / k, y: v.y - py / v.k + py / k });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  const drag = useRef<{ x: number; y: number; v: View } | null>(null);
  const toLayout = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: view.x + (e.clientX - r.left - r.width / 2) / view.k, y: view.y - (e.clientY - r.top - r.height / 2) / view.k };
  };
  return (
    <div className="cmp-pane" data-layout-pane={props.name}>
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
          if (d) props.onView({ k: d.v.k, x: d.v.x - (e.clientX - d.x) / d.v.k, y: d.v.y + (e.clientY - d.y) / d.v.k });
          props.onCursor(toLayout(e));
        }}
        onPointerUp={() => (drag.current = null)}
        onPointerLeave={() => props.onCursor(null)}
      />
      {props.children}
    </div>
  );
}

function Badge(props: { label: string; value: string; tone?: "good" | "bad" | "warn" | "plain"; title?: string; id: string }) {
  return (
    <span className={`lcmp-badge ${props.tone ?? "plain"}`} title={props.title} data-badge={props.id}>
      <small>{props.label}</small>
      <b>{props.value}</b>
    </span>
  );
}

function Scorecard({ diff }: { diff: LayoutDiff }) {
  const s = diff.scorecard;
  const g = s.geometry;
  return (
    <div className="lcmp-score" data-layout-compare="scorecard">
      <Badge id="verdict" label="Verdict" value={diff.identical ? "Identical" : "Changed"} tone={diff.identical ? "good" : "warn"} />
      <Badge id="area" label="Area" value={`${g.areaPct > 0 ? "+" : ""}${g.areaPct}%`} tone={g.areaPct > 0.5 ? "warn" : g.areaPct < -0.5 ? "good" : "plain"} title={`${g.widthBeforeUm} × ${g.heightBeforeUm} → ${g.widthAfterUm} × ${g.heightAfterUm} µm (${signed(g.areaUm2, 2)} µm²), ${g.shapeDelta >= 0 ? "+" : ""}${g.shapeDelta} shapes`} />
      {s.drc && <Badge id="drc" label="DRC" value={`${s.drc.fixed.length} fixed / ${s.drc.introduced.length} new`} tone={s.drc.introduced.length ? "bad" : s.drc.fixed.length ? "good" : "plain"} title={`Built-in DRC: ${s.drc.beforeCount} → ${s.drc.afterCount} violations`} />}
      {s.lvs && <Badge id="lvs" label="LVS" value={s.lvs.verdictBefore === s.lvs.verdictAfter ? s.lvs.verdictAfter : `${s.lvs.verdictBefore} → ${s.lvs.verdictAfter}`} tone={s.lvs.regression ? "bad" : s.lvs.afterClean ? "good" : "warn"} title={s.lvs.summaryAfter} />}
      {s.constraints && <Badge id="constraints" label="Constraints" value={`${s.constraints.passingBefore}/${s.constraints.totalBefore} → ${s.constraints.passingAfter}/${s.constraints.totalAfter}`} tone={s.constraints.regression ? "bad" : s.constraints.failingAfter ? "warn" : "good"} />}
      {s.pex && <Badge id="pex" label="PEX ΔC / ΔR" value={`${formatCapDelta(s.pex.totalCapDelta_F)} / ${formatResDelta(s.pex.totalResDelta_ohm)}`} title={`Coupling ${formatCapDelta(s.pex.couplingCapDelta_F)}`} />}
      {s.irEm && <Badge id="ir" label="IR / EM" value={`${signed(s.irEm.worstDropDelta_mV, 2)} mV / ${signed(s.irEm.worstEmDeltaPct)}%`} tone={s.irEm.worstDropDelta_mV > 0 ? "warn" : "plain"} />}
    </div>
  );
}

const DEVICE_TAG: Record<string, string> = { moved: "moved", transformed: "turned or mirrored", resized: "resized", "override-changed": "overrides changed", rewired: "rewired", "nets-changed": "nets changed", "child-changed": "cell changed" };

export function LayoutCompare(props: LayoutCompareProps) {
  const base = props.after ?? props.before;
  const [ignoreFill, setIgnoreFill] = useState(true);
  const [mode, setMode] = useState<Mode>("overlay");
  const [tab, setTab] = useState<Tab>("hunks");
  const [hidden, setHidden] = useState<Set<LayerName>>(new Set());
  const [allLayers, setAllLayers] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [split, setSplit] = useState(0.5);
  const [note, setNote] = useState<string | null>(null);
  const stage = useRef<HTMLDivElement>(null);

  const before = useMemo(() => props.before ?? (base ? emptyLike(base) : null), [props.before, base]);
  const after = useMemo(() => props.after ?? (base ? emptyLike(base) : null), [props.after, base]);
  const result = useMemo<{ diff: LayoutDiff | null; error: string | null }>(() => {
    if (!before || !after) return { diff: null, error: null };
    try {
      const big = before.shapes.length + after.shapes.length > 40000;
      const env = props.pdk ? { pdk: props.pdk } : undefined;
      const diff = diffLayouts(before, after, {
        ignoreFill,
        ...(props.circuit && env ? { circuit: props.circuit, env, ...(props.beforeCircuit ? { beforeCircuit: props.beforeCircuit } : {}) } : {}),
        ...(props.beforeConstraints ? { beforeConstraints: props.beforeConstraints } : {}),
        ...(props.afterConstraints ? { afterConstraints: props.afterConstraints } : {}),
        pex: !big,
      });
      return { diff, error: null };
    } catch (e) {
      return { diff: null, error: (e as Error).message };
    }
  }, [before, after, ignoreFill, props.circuit, props.beforeCircuit, props.pdk, props.beforeConstraints, props.afterConstraints]);
  const diff = result.diff;
  const flatBefore = useMemo(() => (before ? flattenLayout(before) : null), [before]);
  const flatAfter = useMemo(() => (after ? flattenLayout(after) : null), [after]);

  const changedLayers = useMemo(() => (diff ? diff.layers.filter((l) => l.added.length || l.removed.length).map((l) => l.layer) : []), [diff]);
  const presentLayers = useMemo(() => {
    const set = new Set<LayerName>();
    for (const l of [flatBefore, flatAfter]) for (const s of l?.shapes ?? []) if (s.layer !== "BOUNDARY") set.add(s.layer);
    return [...set].sort((a, b) => (ORDER.get(a) ?? 99) - (ORDER.get(b) ?? 99));
  }, [flatBefore, flatAfter]);
  const visible = useMemo(() => new Set(presentLayers.filter((l) => !hidden.has(l))), [presentLayers, hidden]);

  // Fit both layouts once they are known, and again when the mode changes the panes' width.
  const fitted = useRef<string | null>(null);
  useEffect(() => {
    const el = stage.current;
    if (!el || !flatBefore || !flatAfter) return;
    const key = `${mode}:${flatBefore.name}:${flatAfter.name}`;
    if (fitted.current === key && view) return;
    fitted.current = key;
    fit([flatBefore.bbox, flatAfter.bbox]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flatBefore, flatAfter, mode]);

  function fit(boxes: Box[], keepZoomIn = false) {
    const el = stage.current;
    if (!el) return;
    const b = boxes.reduce((a, x) => ({ x1: Math.min(a.x1, x.x1), y1: Math.min(a.y1, x.y1), x2: Math.max(a.x2, x.x2), y2: Math.max(a.y2, x.y2) }));
    const w = (mode === "side" ? el.clientWidth / 2 : el.clientWidth) - 60;
    const h = el.clientHeight - 60;
    const k = Math.max(1e-5, Math.min(keepZoomIn ? 0.2 : 2, w / Math.max(500, b.x2 - b.x1), h / Math.max(500, b.y2 - b.y1)));
    setView({ k, x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 });
  }

  const hunk = diff?.hunks.find((h) => h.id === picked) ?? null;
  const jump = (h: DiffHunk) => {
    setPicked(h.id);
    const m = Math.max(1000, 0.25 * Math.max(h.bbox.x2 - h.bbox.x1, h.bbox.y2 - h.bbox.y1));
    fit([{ x1: h.bbox.x1 - m, y1: h.bbox.y1 - m, x2: h.bbox.x2 + m, y2: h.bbox.y2 + m }], true);
  };
  const jumpBox = (b: Box) => fit([{ x1: b.x1 - 2000, y1: b.y1 - 2000, x2: b.x2 + 2000, y2: b.y2 + 2000 }], true);

  // Keyboard: n / p step through the hunks.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!diff?.hunks.length || (e.target as HTMLElement)?.closest?.("input, textarea, select")) return;
      if (e.key !== "n" && e.key !== "p") return;
      const i = diff.hunks.findIndex((h) => h.id === picked);
      const next = e.key === "n" ? (i + 1) % diff.hunks.length : (i - 1 + diff.hunks.length) % diff.hunks.length;
      jump(diff.hunks[next]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!base) return <div className="lcmp-empty muted">Neither version has a layout. Generate one in the Layout workspace first.</div>;
  if (result.error) return <div className="lcmp-empty form-error">The layouts could not be compared: {result.error}</div>;
  if (!diff || !flatBefore || !flatAfter) return <div className="lcmp-empty muted">Comparing…</div>;

  const beforeLabel = props.beforeLabel ?? "Before";
  const afterLabel = props.afterLabel ?? "After";
  const focus = hunk?.bbox ?? null;
  const deps = [diff, visible, props.theme, mode, split];
  const col = () => palette();
  const toggleLayer = (l: LayerName) => setHidden((h) => {
    const n = new Set(h);
    if (n.has(l)) n.delete(l);
    else n.add(l);
    return n;
  });
  const shownLayers = allLayers ? presentLayers : presentLayers.filter((l) => changedLayers.includes(l));
  const counts = { devices: diff.devices.length + diff.refs.length + diff.pins.length + diff.labels.length + diff.constraints.length, nets: diff.nets.length };
  const pex = diff.scorecard.pex;
  const pexByNet = new Map(pex?.nets.map((n) => [n.net, n]) ?? []);
  const netRows = [...new Set([...diff.nets.map((n) => n.net), ...(pex?.nets.map((n) => n.net) ?? [])])];

  return (
    <div className="cmp-body lcmp" data-layout-compare="root" data-identical={diff.identical ? "1" : "0"}>
      <aside className="cmp-side lcmp-side">
        <div className={`cmp-summary${diff.identical ? " ok" : " warn"}`} data-layout-compare="summary">
          <b>{diff.summary}</b>
          {!diff.identical && <span>+{diff.addedAreaUm2} µm² added, −{diff.removedAreaUm2} µm² removed{diff.layers.length ? ` on ${changedLayers.join(", ") || "no layer"}` : ""}.</span>}
        </div>
        <Scorecard diff={diff} />
        {(props.onAccept || props.onReject) && (
          <div className="cmp-actions lcmp-decide">
            {props.onReject && <button className="ghost" data-review="layout-reject" onClick={props.onReject}>Reject</button>}
            {props.onAccept && <button className="primary" data-review="layout-accept" onClick={props.onAccept} title="Applies the whole proposal as one undo step">Accept proposal</button>}
          </div>
        )}
        <div className="lcmp-filters">
          <Switch label="Ignore dummy fill" checked={ignoreFill} data-layout-compare="ignore-fill" onChange={setIgnoreFill} />
          <div className="lcmp-layers toggle-chips" data-layout-compare="layers">
            {shownLayers.map((l) => (
              <label key={l} className={`toggle-chip lcmp-layer${changedLayers.includes(l) ? " changed" : ""}`} title={changedLayers.includes(l) ? "Changed on this layer" : "No change on this layer"}>
                <input type="checkbox" checked={!hidden.has(l)} onChange={() => toggleLayer(l)} />
                <i style={{ background: COLOR.get(l) }} />
                {l}
              </label>
            ))}
            {presentLayers.length > changedLayers.length && (
              <button className="link small" onClick={() => setAllLayers(!allLayers)}>{allLayers ? "Only changed layers" : `All ${presentLayers.length} layers`}</button>
            )}
          </div>
        </div>
        <div className="seg lcmp-tabs" role="tablist">
          {(["hunks", "devices", "nets"] as Tab[]).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} data-layout-tab={t} onClick={() => setTab(t)}>
              {t === "hunks" ? `Hunks (${diff.hunks.length})` : t === "devices" ? `Devices & refs (${counts.devices})` : `Nets (${counts.nets})`}
            </button>
          ))}
        </div>
        <div className="cmp-list" data-layout-compare="list">
          {tab === "hunks" && (diff.hunks.length ? diff.hunks.map((h) => (
            <button key={h.id} className={`cmp-item${picked === h.id ? " on" : ""}`} data-hunk={h.id} onClick={() => jump(h)}>
              <i className={h.addedCount && h.removedCount ? "changed" : h.addedCount ? "added" : h.removedCount ? "removed" : "changed"} />
              <span>
                <b>{h.id}</b> {h.summary}
                <small>at ({um(h.bbox.x1)}, {um(h.bbox.y1)}) µm · {h.addedCount} added, {h.removedCount} removed{h.changedCount ? `, ${h.changedCount} pin/label` : ""}</small>
              </span>
            </button>
          )) : <p className="muted small">{diff.identical ? "The two layouts are the same." : "No geometry changed; see Devices & refs."}</p>)}
          {tab === "devices" && (
            <>
              {diff.devices.length > 0 && <h4>Devices</h4>}
              {diff.devices.map((d) => (
                <button key={d.id} className="cmp-item" data-device={d.id} onClick={() => jumpBox((d.after ?? d.before)!.bbox)}>
                  <i className={d.status} />
                  <span>
                    <b>{d.id}</b> {d.status === "changed" ? d.tags.map((t) => DEVICE_TAG[t]).join(", ") : d.status}
                    {d.dxNm !== undefined && <small>by ({um(d.dxNm)}, {um(d.dyNm ?? 0)}) µm</small>}
                    {d.fields.map((f) => <small key={f.field}>{f.field}: {String(f.from)} → {String(f.to)}</small>)}
                    {d.nets.map((n) => <small key={n.pin}>{n.pin}: {n.from ?? "—"} → {n.to ?? "—"}</small>)}
                  </span>
                </button>
              ))}
              {diff.refs.length > 0 && <h4>Placed cells</h4>}
              {diff.refs.map((r) => (
                <div key={r.id} className="cmp-item static" data-ref={r.id}>
                  <i className={r.status} />
                  <span><b>{r.id}</b> {r.status === "changed" ? r.tags.map((t) => DEVICE_TAG[t]).join(", ") : r.status}</span>
                </div>
              ))}
              {diff.pins.length + diff.labels.length > 0 && <h4>Pins and labels</h4>}
              {diff.pins.map((p) => (
                <button key={`pin:${p.name}`} className="cmp-item" onClick={() => jumpBox((p.after ?? p.before)!)}>
                  <i className={p.status === "added" || p.status === "removed" ? p.status : "changed"} />
                  <span><b>Pin {p.name}</b> {p.status}{p.from ? ` (was ${p.from})` : ""}</span>
                </button>
              ))}
              {diff.labels.map((l, i) => (
                <div key={`label:${i}`} className="cmp-item static">
                  <i className={l.status === "added" || l.status === "removed" ? l.status : "changed"} />
                  <span><b>Label {l.text}</b> {l.status}{l.from ? ` (was ${l.from})` : ""}</span>
                </div>
              ))}
              {diff.constraints.length > 0 && <h4>Constraints</h4>}
              {diff.constraints.map((c) => (
                <div key={c.id} className="cmp-item static">
                  <i className={c.status} />
                  <span><b>{c.id}</b> {c.kind} {c.status}{c.fields.map((f) => <small key={f.field}>{f.field}: {String(f.from)} → {String(f.to)}</small>)}</span>
                </div>
              ))}
              {!counts.devices && <p className="muted small">No device, placement, pin or constraint changed.</p>}
            </>
          )}
          {tab === "nets" && (netRows.length ? (
            <table className="lcmp-nets">
              <thead><tr><th>Net</th><th>Routing</th><th>ΔC</th><th>ΔR</th></tr></thead>
              <tbody>
                {netRows.map((n) => {
                  const r = diff.nets.find((x) => x.net === n);
                  const p = pexByNet.get(n);
                  return (
                    <tr key={n} data-net={n}>
                      <td><b>{n}</b></td>
                      <td className="muted">{r ? `${r.status} (${r.layers.join(", ")})` : "—"}</td>
                      <td>{p ? formatCapDelta(p.cDelta) : "—"}</td>
                      <td>{p ? formatResDelta(p.rDelta) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : <p className="muted small">No net was rerouted.</p>)}
          {diff.scorecard.notes.map((n) => <p key={n} className="muted small">{n}</p>)}
        </div>
        {props.onCommentAt && (
          <div className="cmp-actions lcmp-comment">
            {note !== null && hunk ? (
              <>
                <textarea autoFocus aria-label={`Comment on ${hunk.id}`} data-layout-compare="comment-text" placeholder={`What should change in ${hunk.id}?`} value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setNote(null)} />
                <button className="ghost" onClick={() => setNote(null)}>Cancel</button>
                <button className="primary" disabled={!note.trim()} data-layout-compare="comment-post" onClick={() => (props.onCommentAt!({ x: Math.round((hunk.bbox.x1 + hunk.bbox.x2) / 2), y: Math.round((hunk.bbox.y1 + hunk.bbox.y2) / 2), layer: hunk.layers[0] }, `${hunk.id}: ${note.trim()}`), setNote(null))}>Comment</button>
              </>
            ) : (
              <>
                <button className="ghost" disabled={!hunk} data-layout-compare="comment" title={hunk ? `Pin a review comment on ${hunk.id}` : "Pick a hunk first, then pin a comment on it"} onClick={() => setNote("")}>Pin comment here</button>
                <span className="muted small">n / p step through the hunks</span>
              </>
            )}
          </div>
        )}
      </aside>
      <div className="lcmp-main">
        <div className="lcmp-toolbar">
          <div className="seg" role="group" aria-label="Layout diff view">
            <button className={mode === "overlay" ? "on" : ""} data-layout-mode="overlay" onClick={() => setMode("overlay")}>Overlay / XOR</button>
            <button className={mode === "side" ? "on" : ""} data-layout-mode="side" onClick={() => setMode("side")}>Side by side</button>
            <button className={mode === "swipe" ? "on" : ""} data-layout-mode="swipe" onClick={() => setMode("swipe")}>Swipe</button>
          </div>
          <span className="cmp-legend lcmp-legend">
            <span><i className="added" />Added</span>
            <span><i className="removed" />Removed</span>
            <span><i className="changed" />Moved</span>
          </span>
          <span className="spacer" />
          <button className="ghost" onClick={() => (setPicked(null), fit([flatBefore.bbox, flatAfter.bbox]))} title="Show both layouts completely">Fit</button>
        </div>
        <div className={`cmp-stage ${mode === "side" ? "side" : "overlay"}`} ref={stage}>
          {view && mode === "overlay" && (
            <Pane name="overlay" label={`${afterLabel}, against ${beforeLabel}`} view={view} onView={setView} cursor={null} onCursor={() => {}} focus={focus} deps={deps}
              draw={(c, w, h) => paintLayout(c, w, h, view, diff, visible, { layout: flatAfter, alpha: 0.2, added: true, removed: true, moves: true }, col())} />
          )}
          {view && mode === "side" && (
            <>
              <Pane name="before" label={`Before · ${beforeLabel}`} view={view} onView={setView} cursor={cursor} onCursor={setCursor} focus={focus} deps={deps}
                draw={(c, w, h) => paintLayout(c, w, h, view, diff, visible, { layout: flatBefore, alpha: 0.5, added: false, removed: true, outline: true }, col())} />
              <Pane name="after" label={afterLabel} view={view} onView={setView} cursor={cursor} onCursor={setCursor} focus={focus} deps={deps}
                draw={(c, w, h) => paintLayout(c, w, h, view, diff, visible, { layout: flatAfter, alpha: 0.5, added: true, removed: false, outline: true }, col())} />
            </>
          )}
          {view && mode === "swipe" && (
            <Pane name="swipe" label={`${beforeLabel} | ${afterLabel}`} view={view} onView={setView} cursor={null} onCursor={() => {}} focus={focus} deps={deps}
              draw={(c, w, h) => {
                const cut = Math.round(w * split);
                c.save();
                c.beginPath();
                c.rect(0, 0, cut, h);
                c.clip();
                paintLayout(c, w, h, view, diff, visible, { layout: flatBefore, alpha: 0.5, added: false, removed: true }, col());
                c.restore();
                c.save();
                c.beginPath();
                c.rect(cut, 0, w - cut, h);
                c.clip();
                paintLayout(c, w, h, view, diff, visible, { layout: flatAfter, alpha: 0.5, added: true, removed: false }, col());
                c.restore();
              }}>
              <SwipeHandle split={split} onSplit={setSplit} />
            </Pane>
          )}
        </div>
      </div>
    </div>
  );
}

function SwipeHandle(props: { split: number; onSplit: (s: number) => void }) {
  const drag = useRef(false);
  return (
    <div
      className="lcmp-swipe"
      style={{ left: `${props.split * 100}%` }}
      role="slider"
      aria-label="Swipe between before and after"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(props.split * 100)}
      tabIndex={0}
      data-layout-compare="swipe"
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") props.onSplit(Math.max(0, props.split - 0.05));
        if (e.key === "ArrowRight") props.onSplit(Math.min(1, props.split + 0.05));
      }}
      onPointerDown={(e) => {
        drag.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        e.stopPropagation();
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        const r = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
        props.onSplit(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
      }}
      onPointerUp={() => (drag.current = false)}
    >
      <span>⇔</span>
    </div>
  );
}
