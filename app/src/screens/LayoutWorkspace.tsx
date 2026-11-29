// Layout workspace: generate a layout from the open schematic, edit it on a Canvas2D view
// of the GDS layers, and check it with live DRC, LVS and parasitic extraction.

import { useEffect, useMemo, useRef, useState } from "react";
import { LAYER, LAYERS, type Box, type DrcViolation, type LayerName, type LayoutCell } from "../../../core/layout.ts";
import { formatParasitic } from "../../../core/pex.ts";
import { currentLayout, layoutActions, layoutExtraction, useLayout, type LayoutDrawer, type LayoutTool } from "../model/layout-store.ts";
import { useApp } from "../store.ts";
import "../ui/silicon.css";

// ---------- canvas ----------

interface View {
  /** Pixels per nm. */
  scale: number;
  /** Screen position of world (0, 0). */
  ox: number;
  oy: number;
}

const toScreen = (v: View, x: number, y: number) => ({ x: x * v.scale + v.ox, y: v.oy - y * v.scale });
const toWorld = (v: View, sx: number, sy: number) => ({ x: (sx - v.ox) / v.scale, y: (v.oy - sy) / v.scale });

function fitView(b: Box, w: number, h: number): View {
  const bw = Math.max(1, b.x2 - b.x1), bh = Math.max(1, b.y2 - b.y1);
  const scale = Math.min((w - 40) / bw, (h - 40) / bh);
  const s = Number.isFinite(scale) && scale > 0 ? scale : 0.01;
  return { scale: s, ox: w / 2 - ((b.x1 + b.x2) / 2) * s, oy: h / 2 + ((b.y1 + b.y2) / 2) * s };
}

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

const fmtUm = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "") || "0"} µm`;

export interface LayoutCanvasProps {
  layout: LayoutCell | null;
  /** Preview only: no editing, every layer drawn, no DRC markers. */
  readOnly?: boolean;
}

/** Canvas2D view of a layout: pan / zoom, GDS layers, flightlines, DRC markers, editing tools. */
export function LayoutCanvas({ layout, readOnly }: LayoutCanvasProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 600, h: 400 });
  const [view, setView] = useState<View | null>(null);
  const [drag, setDrag] = useState<{ kind: "pan" | "rect" | "route" | "measure"; sx: number; sy: number; x: number; y: number; cx: number; cy: number; ov?: View } | null>(null);
  const [hover, setHover] = useState<{ sx: number; sy: number; text: string } | null>(null);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const st = useLayout();
  const theme = useApp((s) => s.theme);
  const visible = readOnly ? (Object.fromEntries(LAYERS.map((l) => [l.name, l.name !== "BOUNDARY"])) as Record<LayerName, boolean>) : st.visible;
  const tool: LayoutTool = readOnly ? "select" : st.tool;
  const drc = readOnly ? [] : st.drc;
  const flight = useMemo(() => (layout && !readOnly && st.showFlightlines ? layoutExtraction(layout).flightlines : []), [layout, readOnly, st.showFlightlines]);
  const netOfShape = useMemo(() => (layout ? layoutExtraction(layout).ex.netOfShape : new Map<string, string>()), [layout]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: Math.max(50, el.clientWidth), h: Math.max(50, el.clientHeight) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // fit on new layout / zoom requests
  const zoomN = st.zoomRequest.n;
  const lastLayoutName = useRef<string | null>(null);
  useEffect(() => {
    if (!layout) return;
    if (!readOnly && st.zoomRequest.box) {
      const b = st.zoomRequest.box;
      const pad = Math.max(b.x2 - b.x1, b.y2 - b.y1, 20 * layout.lambda);
      setView(fitView({ x1: b.x1 - pad, y1: b.y1 - pad, x2: b.x2 + pad, y2: b.y2 + pad }, size.w, size.h));
    } else setView(fitView(layout.bbox, size.w, size.h));
    lastLayoutName.current = layout.name;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomN, readOnly ? layout : null]);
  useEffect(() => {
    if (layout && (!view || lastLayoutName.current !== layout.name)) {
      setView(fitView(layout.bbox, size.w, size.h));
      lastLayoutName.current = layout.name;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, size.w, size.h]);

  // draw
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(size.w * dpr);
    c.height = Math.round(size.h * dpr);
    const g = c.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = cssVar("--sheet", "#fbfbfc");
    g.fillRect(0, 0, size.w, size.h);
    if (!layout || !view) return;
    // grid: 10 nm, coarsened so lines stay at least 8 px apart
    let step = 10;
    for (let k = 0; step * view.scale < 8 && k < 40; k++) step = [10, 20, 50][(k + 1) % 3] * 10 ** Math.floor((k + 1) / 3);
    const tl = toWorld(view, 0, 0), br = toWorld(view, size.w, size.h);
    g.strokeStyle = cssVar("--grid", "#d5d8de");
    g.globalAlpha = 0.5;
    g.lineWidth = 1;
    g.beginPath();
    for (let x = Math.floor(tl.x / step) * step; x <= br.x; x += step) {
      const sx = Math.round(toScreen(view, x, 0).x) + 0.5;
      g.moveTo(sx, 0);
      g.lineTo(sx, size.h);
    }
    for (let y = Math.floor(br.y / step) * step; y <= tl.y; y += step) {
      const sy = Math.round(toScreen(view, 0, y).y) + 0.5;
      g.moveTo(0, sy);
      g.lineTo(size.w, sy);
    }
    g.stroke();
    g.globalAlpha = 1;

    const hiNet = readOnly ? null : st.highlightedNet;
    const hiDev = readOnly ? null : st.highlightedDevice;
    const sel = new Set(readOnly ? [] : st.selected);
    const inView = (b: Box) => b.x2 >= tl.x && b.x1 <= br.x && b.y2 >= br.y && b.y1 <= tl.y;
    for (const def of LAYERS) {
      if (!visible[def.name]) continue;
      const shapes = layout.shapes.filter((s) => s.layer === def.name && inView(s));
      if (!shapes.length) continue;
      const marker = def.kind === "marker" || def.kind === "implant" || def.kind === "well";
      for (const s of shapes) {
        const a = toScreen(view, s.x1, s.y2);
        const w = (s.x2 - s.x1) * view.scale, h = (s.y2 - s.y1) * view.scale;
        const net = netOfShape.get(s.id) ?? s.net;
        const lit = (hiNet && net === hiNet) || (hiDev && s.device === hiDev);
        g.globalAlpha = marker ? 0.12 : def.kind === "cut" ? 0.85 : lit ? 0.75 : hiNet || hiDev ? 0.18 : 0.42;
        g.fillStyle = def.color;
        g.fillRect(a.x, a.y, w, h);
        g.globalAlpha = marker ? 0.5 : 0.95;
        g.strokeStyle = def.color;
        g.lineWidth = lit ? 2 : 1;
        if (marker) g.setLineDash([4, 3]);
        g.strokeRect(a.x + 0.5, a.y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
        g.setLineDash([]);
        if (sel.has(s.id)) {
          g.globalAlpha = 1;
          g.strokeStyle = cssVar("--select", "#e0660b");
          g.lineWidth = 2;
          g.setLineDash([5, 3]);
          g.strokeRect(a.x - 1, a.y - 1, w + 2, h + 2);
          g.setLineDash([]);
        }
      }
    }
    g.globalAlpha = 1;
    // highlighted device outline
    if (hiDev) {
      const d = layout.devices.find((x) => x.id === hiDev);
      if (d) {
        const a = toScreen(view, d.bbox.x1, d.bbox.y2);
        g.strokeStyle = cssVar("--accent", "#4f5bd5");
        g.lineWidth = 2;
        g.setLineDash([6, 4]);
        g.strokeRect(a.x - 3, a.y - 3, (d.bbox.x2 - d.bbox.x1) * view.scale + 6, (d.bbox.y2 - d.bbox.y1) * view.scale + 6);
        g.setLineDash([]);
      }
    }
    // labels
    if (view.scale * layout.lambda > 0.9) {
      g.font = "11px ui-sans-serif, system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      for (const t of layout.labels) {
        if (!visible[t.layer]) continue;
        const p = toScreen(view, t.x, t.y);
        if (p.x < -50 || p.x > size.w + 50 || p.y < -20 || p.y > size.h + 20) continue;
        g.fillStyle = cssVar("--ink", "#1b1f27");
        g.globalAlpha = 0.85;
        g.fillText(t.text, p.x, p.y);
      }
      g.globalAlpha = 1;
    }
    // flightlines
    if (flight.length) {
      g.strokeStyle = theme === "dark" ? "#f6e05e" : "#b7791f";
      g.lineWidth = 1.2;
      g.setLineDash([5, 4]);
      g.beginPath();
      for (const f of flight) {
        const a = toScreen(view, f.x1, f.y1), b = toScreen(view, f.x2, f.y2);
        g.moveTo(a.x, a.y);
        g.lineTo(b.x, b.y);
      }
      g.stroke();
      g.setLineDash([]);
    }
    // DRC markers
    for (const v of drc) {
      const a = toScreen(view, v.bbox.x1, v.bbox.y2);
      const w = Math.max(6, (v.bbox.x2 - v.bbox.x1) * view.scale), h = Math.max(6, (v.bbox.y2 - v.bbox.y1) * view.scale);
      const hot = st.hoverViolation === v.id;
      g.strokeStyle = cssVar("--error", "#d1343f");
      g.lineWidth = hot ? 3 : 1.6;
      g.strokeRect(a.x - 2, a.y - 2, w + 4, h + 4);
      g.beginPath();
      g.moveTo(a.x - 2, a.y - 2);
      g.lineTo(a.x + w + 2, a.y + h + 2);
      g.moveTo(a.x + w + 2, a.y - 2);
      g.lineTo(a.x - 2, a.y + h + 2);
      g.stroke();
    }
    // tool previews
    if (drag && (drag.kind === "rect" || drag.kind === "measure" || drag.kind === "route")) {
      const a = toScreen(view, drag.x, drag.y), b = toScreen(view, drag.cx, drag.cy);
      g.strokeStyle = drag.kind === "measure" ? cssVar("--accent", "#4f5bd5") : LAYER[st.activeLayer].color;
      g.lineWidth = 1.5;
      if (drag.kind === "rect") {
        g.fillStyle = LAYER[st.activeLayer].color;
        g.globalAlpha = 0.35;
        g.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
        g.globalAlpha = 1;
        g.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      } else {
        const horiz = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y);
        const end = drag.kind === "route" ? (horiz ? { x: b.x, y: a.y } : { x: a.x, y: b.y }) : b;
        g.beginPath();
        g.moveTo(a.x, a.y);
        g.lineTo(end.x, end.y);
        g.stroke();
        if (drag.kind === "measure") {
          const d = Math.hypot(drag.cx - drag.x, drag.cy - drag.y);
          g.fillStyle = cssVar("--ink", "#1b1f27");
          g.font = "12px ui-sans-serif, system-ui, sans-serif";
          g.fillText(`${fmtUm(d)}  (Δx ${fmtUm(Math.abs(drag.cx - drag.x))}, Δy ${fmtUm(Math.abs(drag.cy - drag.y))})`, (a.x + b.x) / 2 + 8, (a.y + b.y) / 2 - 8);
        }
      }
    }
  }, [layout, view, size, visible, st.highlightedNet, st.highlightedDevice, st.selected, st.hoverViolation, st.activeLayer, drc, flight, drag, theme, readOnly, netOfShape]);

  const point = (e: React.MouseEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { sx: e.clientX - r.left, sy: e.clientY - r.top };
  };
  const snapW = (v: number) => Math.round(v / 10) * 10;

  const hitShape = (x: number, y: number) => {
    if (!layout) return null;
    let best: { id: string; area: number; order: number } | null = null;
    const order = new Map(LAYERS.map((l, i) => [l.name, i]));
    for (const s of layout.shapes) {
      if (!visible[s.layer] || LAYER[s.layer].kind === "implant" || LAYER[s.layer].kind === "well" || s.layer === "BOUNDARY") continue;
      if (x < s.x1 || x > s.x2 || y < s.y1 || y > s.y2) continue;
      const area = (s.x2 - s.x1) * (s.y2 - s.y1);
      const o = order.get(s.layer) ?? 0;
      if (!best || o > best.order || (o === best.order && area < best.area)) best = { id: s.id, area, order: o };
    }
    return best?.id ?? null;
  };
  const hitViolation = (x: number, y: number): DrcViolation | null => {
    if (!view) return null;
    const pad = 6 / view.scale;
    return drc.find((v) => x >= v.bbox.x1 - pad && x <= v.bbox.x2 + pad && y >= v.bbox.y1 - pad && y <= v.bbox.y2 + pad) ?? null;
  };

  const onDown = (e: React.MouseEvent) => {
    if (!view) return;
    const { sx, sy } = point(e);
    const w = toWorld(view, sx, sy);
    const x = snapW(w.x), y = snapW(w.y);
    if (e.button === 1 || e.button === 2 || (tool === "select" && !e.shiftKey && !hitShape(w.x, w.y))) {
      if (tool === "select" && e.button === 0 && !readOnly) layoutActions.select([]);
      setDrag({ kind: "pan", sx, sy, x, y, cx: x, cy: y, ov: view });
      return;
    }
    if (tool === "select") {
      const id = hitShape(w.x, w.y);
      if (id && !readOnly) layoutActions.select(e.shiftKey ? [...new Set([...st.selected, id])] : [id]);
      return;
    }
    setDrag({ kind: tool === "rect" ? "rect" : tool === "route" ? "route" : "measure", sx, sy, x, y, cx: x, cy: y });
  };
  const onMove = (e: React.MouseEvent) => {
    if (!view) return;
    const { sx, sy } = point(e);
    const w = toWorld(view, sx, sy);
    setCursor({ x: w.x, y: w.y });
    if (drag?.kind === "pan" && drag.ov) {
      setView({ ...drag.ov, ox: drag.ov.ox + (sx - drag.sx), oy: drag.ov.oy + (sy - drag.sy) });
      return;
    }
    if (drag) {
      setDrag({ ...drag, cx: snapW(w.x), cy: snapW(w.y) });
      return;
    }
    const v = hitViolation(w.x, w.y);
    if (v) {
      setHover({ sx, sy, text: `${v.message}\n${v.fix}` });
      layoutActions.hoverViolation(v.id);
    } else {
      if (hover) setHover(null);
      layoutActions.hoverViolation(null);
    }
  };
  const onUp = () => {
    if (!drag) return;
    if (drag.kind === "rect") layoutActions.addRect({ x1: drag.x, y1: drag.y, x2: drag.cx, y2: drag.cy });
    if (drag.kind === "route") layoutActions.addWire({ x: drag.x, y: drag.y }, { x: drag.cx, y: drag.cy });
    setDrag(drag.kind === "measure" ? { ...drag, kind: "measure" } : null);
    if (drag.kind === "measure") setTimeout(() => setDrag(null), 1500);
  };
  const onWheel = (e: React.WheelEvent) => {
    if (!view) return;
    const { sx, sy } = point(e);
    const f = Math.exp(-e.deltaY * 0.0015);
    const w = toWorld(view, sx, sy);
    const scale = Math.min(50, Math.max(1e-5, view.scale * f));
    setView({ scale, ox: sx - w.x * scale, oy: sy + w.y * scale });
  };

  return (
    <div className="si-canvas" ref={wrap} onContextMenu={(e) => e.preventDefault()}>
      <canvas ref={canvas} style={{ width: size.w, height: size.h, cursor: tool === "select" ? (drag?.kind === "pan" ? "grabbing" : "default") : "crosshair" }} onMouseDown={onDown} onMouseMove={onMove} onMouseUp={onUp} onMouseLeave={() => { setHover(null); setCursor(null); }} onWheel={onWheel} data-layout="canvas" />
      {!layout && <div className="si-empty">No layout yet.</div>}
      {hover && <div className="si-tip" style={{ left: hover.sx + 14, top: hover.sy + 14 }}>{hover.text}</div>}
      {cursor && layout && <div className="si-coords">{fmtUm(cursor.x)}, {fmtUm(cursor.y)}</div>}
    </div>
  );
}

// ---------- panels ----------

function LayerPalette() {
  const visible = useLayout((s) => s.visible);
  const active = useLayout((s) => s.activeLayer);
  return (
    <div className="si-section">
      <div className="si-head">
        <span>Layers</span>
        <span className="spacer" />
        <button className="link small" onClick={() => layoutActions.setAllLayersVisible(true)}>All</button>
        <button className="link small" onClick={() => layoutActions.setAllLayersVisible(false)}>None</button>
      </div>
      <div className="si-layers" role="list">
        {LAYERS.map((l) => (
          <div key={l.name} className={`si-layer${active === l.name ? " on" : ""}`} role="listitem">
            <input type="checkbox" checked={visible[l.name]} onChange={(e) => layoutActions.setLayerVisible(l.name, e.target.checked)} title={`Show ${l.label}`} />
            <button className="si-layer-pick" onClick={() => layoutActions.setActiveLayer(l.name)} title={`Draw on ${l.label} (GDS ${l.gds.layer}/${l.gds.datatype})`}>
              <i style={{ background: l.color }} />
              <span>{l.label}</span>
              <span className="muted small">{l.gds.layer}/{l.gds.datatype}</span>
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function GenerateOptions() {
  const gen = useLayout((s) => s.gen);
  return (
    <div className="si-section">
      <div className="si-head"><span>Generate from schematic</span></div>
      <label className="si-check"><input type="checkbox" checked={gen.addDummies} onChange={(e) => layoutActions.setGen({ addDummies: e.target.checked })} /> Dummy fingers</label>
      <label className="si-check"><input type="checkbox" checked={!!gen.matchPairs} onChange={(e) => layoutActions.setGen({ matchPairs: e.target.checked ? "common-centroid" : false })} /> Match pairs</label>
      {gen.matchPairs && (
        <div className="seg si-seg">
          <button className={gen.matchPairs === "common-centroid" ? "on" : ""} onClick={() => layoutActions.setGen({ matchPairs: "common-centroid" })}>Common-centroid</button>
          <button className={gen.matchPairs === "interdigitated" ? "on" : ""} onClick={() => layoutActions.setGen({ matchPairs: "interdigitated" })}>Interdigitated</button>
        </div>
      )}
      <label className="si-check"><input type="checkbox" checked={gen.guardRings} onChange={(e) => layoutActions.setGen({ guardRings: e.target.checked })} /> Guard rings</label>
      <label className="si-check"><input type="checkbox" checked={gen.route} onChange={(e) => layoutActions.setGen({ route: e.target.checked })} /> Auto-route (metal 3 channel)</label>
      <button className="primary small wide-btn" data-layout="generate" onClick={() => layoutActions.generateFromSchematic()}>Generate layout</button>
    </div>
  );
}

function DrcPanel({ layout }: { layout: LayoutCell }) {
  const drc = useLayout((s) => s.drc);
  const live = useLayout((s) => s.liveDrc);
  const hover = useLayout((s) => s.hoverViolation);
  const byRule = useMemo(() => {
    const m = new Map<string, DrcViolation[]>();
    for (const v of drc) m.set(`${v.rule} · ${LAYER[v.layer].label}`, [...(m.get(`${v.rule} · ${LAYER[v.layer].label}`) ?? []), v]);
    return [...m.entries()];
  }, [drc]);
  return (
    <div className="si-panel" data-layout="drc">
      <div className="si-bar">
        <span className={`si-badge ${drc.length ? "bad" : "good"}`}>{drc.length ? `${drc.length} violation${drc.length > 1 ? "s" : ""}` : "DRC clean"}</span>
        <span className="spacer" />
        <label className="si-check inline"><input type="checkbox" checked={live} onChange={(e) => layoutActions.setLiveDrc(e.target.checked)} /> Live</label>
        <button className="ghost small" onClick={() => layoutActions.runDrcNow()}>Run DRC</button>
      </div>
      <p className="muted small">Rules scale with λ = {layout.lambda} nm (half the smallest gate length): width, spacing, enclosure and area.</p>
      {!drc.length && <p className="si-ok">Every shape meets the width, spacing, enclosure and area rules.</p>}
      {byRule.map(([rule, list]) => (
        <div key={rule} className="si-group">
          <div className="si-group-head">{rule} <span className="muted">({list.length})</span></div>
          {list.slice(0, 200).map((v) => (
            <button key={v.id} className={`si-row${hover === v.id ? " hot" : ""}`} onMouseEnter={() => layoutActions.hoverViolation(v.id)} onMouseLeave={() => layoutActions.hoverViolation(null)} onClick={() => layoutActions.zoomTo(v.bbox)}>
              <span>{v.message}</span>
              <span className="muted small">{v.fix}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

function LvsPanel() {
  const lvs = useLayout((s) => s.lvs);
  const layout = useLayout(currentLayout);
  if (!lvs)
    return (
      <div className="si-panel" data-layout="lvs">
        <p className="muted">Compare the layout with the schematic: every device (type, W, L, fingers) and the net on every terminal.</p>
        <button className="primary small" onClick={() => layoutActions.runLvsNow()}>Run LVS</button>
      </div>
    );
  const status = (sch: string) => {
    if (lvs.paramMismatches.some((p) => p.schematic === sch)) return "param";
    if (lvs.netMismatches.some((n) => n.device === sch)) return "net";
    return "ok";
  };
  const devBox = (id: string) => lvs.extraction.devices.find((d) => d.id === id)?.bbox ?? layout?.devices.find((d) => d.id === id)?.bbox;
  return (
    <div className="si-panel" data-layout="lvs">
      <div className="si-bar">
        <span className={`si-badge ${lvs.clean ? "good" : "bad"}`}>{lvs.clean ? "LVS clean" : "LVS mismatch"}</span>
        <span className="spacer" />
        <button className="ghost small" onClick={() => layoutActions.runLvsNow()}>Run again</button>
      </div>
      <p className="small">{lvs.summary}</p>
      <div className="si-cols">
        <div><b>{lvs.counts.schematicDevices}</b> <span className="muted">schematic devices</span></div>
        <div><b>{lvs.counts.layoutDevices}</b> <span className="muted">layout devices</span></div>
        <div><b>{lvs.counts.schematicNets}</b> <span className="muted">schematic nets</span></div>
        <div><b>{lvs.counts.layoutNets}</b> <span className="muted">layout nets</span></div>
      </div>
      <table className="si-table">
        <thead><tr><th>Schematic</th><th>Layout</th><th>Type</th><th>Status</th></tr></thead>
        <tbody>
          {lvs.matchedDevices.map((m) => {
            const s = status(m.schematic);
            return (
              <tr key={m.schematic} className={s === "ok" ? "" : "warn"} onClick={() => { layoutActions.probe(null, m.schematic); const b = devBox(m.layout); if (b) layoutActions.zoomTo(b); }}>
                <td>{m.schematic}</td><td>{m.layout}</td><td>{m.kind}</td>
                <td>{s === "ok" ? <span className="si-good">match</span> : s === "param" ? <span className="si-warn">size differs</span> : <span className="si-bad">wiring differs</span>}</td>
              </tr>
            );
          })}
          {lvs.missingInLayout.map((d) => <tr key={`m${d.id}`} className="bad" onClick={() => layoutActions.probe(null, d.id)}><td>{d.id}</td><td>—</td><td>{d.kind}</td><td><span className="si-bad">missing in layout</span></td></tr>)}
          {lvs.extraInLayout.map((d) => <tr key={`e${d.id}`} className="bad" onClick={() => { const b = devBox(d.id); if (b) layoutActions.zoomTo(b); }}><td>—</td><td>{d.id}</td><td>{d.kind}</td><td><span className="si-bad">extra in layout</span></td></tr>)}
        </tbody>
      </table>
      {lvs.paramMismatches.length > 0 && (
        <div className="si-group">
          <div className="si-group-head">Parameter mismatches</div>
          {lvs.paramMismatches.map((p, i) => <div key={i} className="si-line">{p.schematic}.{p.param}: schematic {p.schematicValue}, layout {p.layoutValue}</div>)}
        </div>
      )}
      {lvs.netMismatches.length > 0 && (
        <div className="si-group">
          <div className="si-group-head">Nets</div>
          {lvs.netMismatches.map((n, i) => <button key={i} className="si-row" onClick={() => layoutActions.probe(n.nets[0] ?? null, n.device ?? null)}><span className={n.kind === "short" ? "si-bad" : "si-warn"}>{n.kind}</span> {n.message}</button>)}
        </div>
      )}
    </div>
  );
}

function PexPanel() {
  const pex = useLayout((s) => s.pex);
  const imported = useLayout((s) => s.pexImported);
  const cmp = useLayout((s) => s.prePost);
  const pre = useLayout((s) => s.preMetrics);
  const post = useLayout((s) => s.postMetrics);
  const nets = useMemo(() => (pex ? [...pex.nets].sort((a, b) => b.c - a.c) : []), [pex]);
  return (
    <div className="si-panel" data-layout="pex">
      <div className="si-bar">
        <button className="primary small" data-layout="extract" onClick={() => layoutActions.extractPexToCellView()}>Extract to “extracted” view</button>
        <button className="ghost small" onClick={() => void layoutActions.importPexSpice()}>Import PEX SPICE…</button>
      </div>
      <p className="muted small">Wire R from sheet resistance and cuts, C from area, fringe and coupling, plus extra junction area. Switch a block instance to the “Extracted (PEX)” view to simulate post-layout.</p>
      {pex && (
        <>
          <div className="si-cols">
            <div><b>{pex.stats.resistors}</b> <span className="muted">R · {formatParasitic(pex.stats.totalR, "Ω")}</span></div>
            <div><b>{pex.stats.capacitors}</b> <span className="muted">C · {formatParasitic(pex.stats.totalC, "F")}</span></div>
            <div><b>{pex.stats.couplingCaps}</b> <span className="muted">coupling · {formatParasitic(pex.stats.totalCouplingC, "F")}</span></div>
          </div>
          <table className="si-table">
            <thead><tr><th>Net</th><th className="num">R</th><th className="num">C to ground</th><th className="num">Pins</th></tr></thead>
            <tbody>
              {nets.map((n) => (
                <tr key={n.net} onClick={() => layoutActions.probe(n.net, null)}><td>{n.net}</td><td className="num">{formatParasitic(n.r, "Ω")}</td><td className="num">{formatParasitic(n.c, "F")}</td><td className="num">{n.terminals}</td></tr>
              ))}
            </tbody>
          </table>
          {pex.coupling.length > 0 && (
            <div className="si-group">
              <div className="si-group-head">Coupled nets</div>
              {[...pex.coupling].sort((a, b) => b.c - a.c).slice(0, 20).map((c, i) => <div key={i} className="si-line">{c.a} ↔ {c.b}: {formatParasitic(c.c, "F")}</div>)}
            </div>
          )}
          <details className="si-details"><summary>Post-layout netlist</summary><pre className="si-pre">{pex.spice}</pre></details>
        </>
      )}
      {imported && (
        <div className="si-group">
          <div className="si-group-head">Imported: {imported.name}</div>
          <div className="si-line">{imported.stats.resistors} resistors, {formatParasitic(imported.stats.totalR, "Ω")} total</div>
          <div className="si-line">{imported.stats.capacitors} capacitors, {formatParasitic(imported.stats.totalC, "F")} total ({imported.stats.couplingCaps} coupling)</div>
          <div className="si-line">{imported.stats.devices} devices; {imported.stats.coupledNets.length} coupled net pairs</div>
        </div>
      )}
      <div className="si-group">
        <div className="si-group-head">Pre- vs post-layout</div>
        <p className="muted small">Run the specs on the schematic view and capture them, then switch the block to the extracted view, run again and capture.</p>
        <div className="si-bar">
          <button className="ghost small" onClick={() => layoutActions.captureMetrics("pre")}>Capture pre-layout {pre ? `(${Object.keys(pre).length})` : ""}</button>
          <button className="ghost small" onClick={() => layoutActions.captureMetrics("post")}>Capture post-layout {post ? `(${Object.keys(post).length})` : ""}</button>
          {(pre || post) && <button className="link small" onClick={() => layoutActions.setMetrics(null, null)}>Clear</button>}
        </div>
        {cmp && (
          <>
            <p className="small">{cmp.summary}</p>
            <table className="si-table">
              <thead><tr><th>Measurement</th><th className="num">Pre</th><th className="num">Post</th><th className="num">Δ</th><th className="num">%</th></tr></thead>
              <tbody>
                {cmp.rows.map((r) => (
                  <tr key={r.name} className={r.worse ? "warn" : ""}><td>{r.name}</td><td className="num">{r.pre.toPrecision(4)}</td><td className="num">{r.post.toPrecision(4)}</td><td className="num">{r.delta.toPrecision(3)}</td><td className="num">{Number.isFinite(r.pct) ? `${r.pct >= 0 ? "+" : ""}${r.pct.toFixed(1)}` : "—"}</td></tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );
}

function ExportPanel({ layout, onBack }: { layout: LayoutCell; onBack?: () => void }) {
  const counts = useMemo(() => {
    const m = new Map<LayerName, number>();
    for (const s of layout.shapes) m.set(s.layer, (m.get(s.layer) ?? 0) + 1);
    return [...m.entries()];
  }, [layout]);
  const w = (layout.bbox.x2 - layout.bbox.x1) / 1000, h = (layout.bbox.y2 - layout.bbox.y1) / 1000;
  return (
    <div className="si-panel" data-layout="export">
      <button className="primary small" data-layout="export-gds" onClick={() => void layoutActions.downloadGds()}>Export GDSII (.gds)</button>
      <p className="small">{layout.name}: {w.toFixed(2)} × {h.toFixed(2)} µm, {layout.shapes.length} shapes, {layout.labels.length} labels, {layout.pins.length} pins. 1 nm database unit.</p>
      <table className="si-table">
        <thead><tr><th>Layer</th><th className="num">GDS</th><th className="num">Shapes</th></tr></thead>
        <tbody>{counts.map(([l, n]) => <tr key={l}><td><i className="si-swatch" style={{ background: LAYER[l].color }} /> {LAYER[l].label}</td><td className="num">{LAYER[l].gds.layer}/{LAYER[l].gds.datatype}</td><td className="num">{n}</td></tr>)}</tbody>
      </table>
      <p className="muted small">The generic layer numbers can be remapped to a PDK's own layer map when it ships one.</p>
      {onBack && <button className="ghost small" onClick={onBack}>Back to schematic</button>}
    </div>
  );
}

const TOOLS: [LayoutTool, string, string][] = [
  ["select", "Select", "Select a shape to cross-probe its net and device (Esc)"],
  ["rect", "Rectangle", "Draw a rectangle on the active layer (R)"],
  ["route", "Route", "Draw a minimum-width wire on the active layer (W)"],
  ["measure", "Measure", "Measure a distance (M)"],
];

const DRAWERS: [LayoutDrawer, string][] = [["drc", "DRC"], ["lvs", "LVS"], ["pex", "PEX / Post-layout"], ["export", "Export"]];

/** The layout workspace screen. */
export function LayoutWorkspace({ onBack }: { onBack?: () => void }) {
  const cellId = useApp((s) => s.cellId);
  const cellName = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.name ?? "");
  const layout = useLayout((s) => s.layouts[cellId] ?? null);
  const tool = useLayout((s) => s.tool);
  const drawer = useLayout((s) => s.drawer);
  const drawerOpen = useLayout((s) => s.drawerOpen);
  const flight = useLayout((s) => s.showFlightlines);
  const drcCount = useLayout((s) => s.drc.length);
  const lvs = useLayout((s) => s.lvs);
  const hiNet = useLayout((s) => s.highlightedNet);
  const hiDev = useLayout((s) => s.highlightedDevice);
  const error = useLayout((s) => s.error);
  const selection = useApp((s) => s.selection);

  useEffect(() => layoutActions.syncFromSchematic(), [selection]);
  useEffect(() => {
    if (layout) layoutActions.runDrcNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cellId]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "Delete" || e.key === "Backspace") layoutActions.deleteSelected();
      else if (e.key === "Escape") { layoutActions.setTool("select"); layoutActions.select([]); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); layoutActions.undo(); }
      else if (e.key === "r") layoutActions.setTool("rect");
      else if (e.key === "w") layoutActions.setTool("route");
      else if (e.key === "m") layoutActions.setTool("measure");
      else if (e.key === "f") layoutActions.zoomTo();
      else return;
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  return (
    <div className="silicon" data-layout="workspace">
      <div className="si-toolbar">
        <b className="si-title">Layout · {cellName}</b>
        <div className="seg">
          {TOOLS.map(([id, label, title]) => <button key={id} className={tool === id ? "on" : ""} title={title} onClick={() => layoutActions.setTool(id)}>{label}</button>)}
        </div>
        <button className={`ghost small${flight ? " on" : ""}`} onClick={() => layoutActions.toggleFlightlines()} title="Show unrouted connections">Flightlines</button>
        <button className="ghost small" onClick={() => layoutActions.zoomTo()} title="Zoom to fit (F)">Fit</button>
        <button className="ghost small" onClick={() => layoutActions.undo()} title="Undo (Ctrl+Z)">Undo</button>
        <span className="spacer" />
        {(hiNet || hiDev) && <span className="si-probe">Probing {hiDev ? <b>{hiDev}</b> : null}{hiDev && hiNet ? " · " : ""}{hiNet ? <>net <b>{hiNet}</b></> : null} <button className="link small" onClick={() => layoutActions.probe(null, null)}>clear</button></span>}
        <button className="ghost small" disabled={!layout} onClick={() => { layoutActions.runDrcNow(); layoutActions.openDrawer("drc"); }}>DRC {layout ? (drcCount ? `(${drcCount})` : "✓") : ""}</button>
        <button className="ghost small" disabled={!layout} onClick={() => layoutActions.runLvsNow()}>LVS {lvs ? (lvs.clean ? "✓" : "✗") : ""}</button>
        <button className="ghost small" disabled={!layout} onClick={() => layoutActions.extractPexToCellView()}>Extract PEX</button>
        <button className="primary small" disabled={!layout} onClick={() => void layoutActions.downloadGds()}>Export GDSII</button>
        {onBack && <button className="ghost small" onClick={onBack}>Back to schematic</button>}
      </div>
      <div className="si-body">
        <aside className="si-left">
          <GenerateOptions />
          <LayerPalette />
          {layout?.notes.length ? <div className="si-section"><div className="si-head"><span>Not laid out</span></div>{layout.notes.map((n, i) => <div key={i} className="muted small">{n}</div>)}</div> : null}
        </aside>
        <main className="si-main">
          <LayoutCanvas layout={layout} />
          {!layout && (
            <div className="si-start">
              <p>Generate the layout of <b>{cellName}</b> from its schematic: PCells for every PDK device, matched pairs, guard rings and a routed channel.</p>
              <button className="primary" onClick={() => layoutActions.generateFromSchematic()}>Generate layout</button>
              {error && <p className="si-bad small">{error}</p>}
            </div>
          )}
        </main>
        {layout && drawerOpen && (
          <aside className="si-right">
            <div className="seg si-tabs" role="tablist">
              {DRAWERS.map(([id, label]) => <button key={id} className={drawer === id ? "on" : ""} onClick={() => layoutActions.openDrawer(id)}>{label}</button>)}
              <button title="Hide panel" onClick={() => layoutActions.toggleDrawer()}>×</button>
            </div>
            {drawer === "drc" && <DrcPanel layout={layout} />}
            {drawer === "lvs" && <LvsPanel />}
            {drawer === "pex" && <PexPanel />}
            {drawer === "export" && <ExportPanel layout={layout} onBack={onBack} />}
          </aside>
        )}
        {layout && !drawerOpen && <button className="si-drawer-open ghost small" onClick={() => layoutActions.toggleDrawer()}>Checks</button>}
      </div>
    </div>
  );
}

export default LayoutWorkspace;
