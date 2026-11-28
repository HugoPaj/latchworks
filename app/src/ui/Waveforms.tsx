// Waveform viewer: overlay or stacked lanes, two cursors, zoom and pan, PNG and CSV export.

import { useEffect, useMemo, useRef, useState } from "react";
import { backend, type PlotData } from "../bridge.ts";
import { actions, simData, useApp } from "../store.ts";
import { traceColor } from "./colors.ts";
import { eng } from "./format.ts";

const LEFT = 58;
const RIGHT = 14;
const TOP = 10;
const BOTTOM = 24;

function column(plot: PlotData, net: string): number[] | null {
  const i = plot.vars.findIndex((v) => v.name === `v(${net})`);
  return i < 0 ? null : plot.data[i];
}

function valueAt(t: number[], v: number[], at: number): number {
  let lo = 0;
  let hi = t.length - 1;
  if (at <= t[0]) return v[0];
  if (at >= t[hi]) return v[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= at) lo = mid;
    else hi = mid;
  }
  return v[lo] + ((v[hi] - v[lo]) * (at - t[lo])) / (t[hi] - t[lo]);
}

function niceTicks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

export function Waveforms() {
  const sim = useApp((s) => s.sim);
  const traces = useApp((s) => s.traces);
  const theme = useApp((s) => s.theme);
  const tran = useApp((s) => simData(s).tran);
  const op = useApp((s) => simData(s).op);
  const dir = useApp((s) => s.dir);
  const cellName = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.name ?? "waves");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stacked, setStacked] = useState(true);
  const [range, setRange] = useState<[number, number] | null>(null);
  const [cursors, setCursors] = useState<{ a: number | null; b: number | null }>({ a: null, b: null });
  const [details, setDetails] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });

  const time = tran?.data[0] ?? null;
  const full: [number, number] = time ? [time[0], time[time.length - 1]] : [0, 1];
  const [t0, t1] = range ?? full;
  const shown = useMemo(() => (tran ? traces.map((n) => ({ net: n, v: column(tran, n) })).filter((x) => x.v) as { net: string; v: number[] }[] : []), [tran, traces]);
  const available = useMemo(() => (tran ? tran.vars.map((v) => /^v\(([^.)]+)\)$/.exec(v.name)?.[1]).filter((n): n is string => !!n && !traces.includes(n)) : []), [tran, traces]);

  useEffect(() => setRange(null), [tran]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [tran !== null]);

  // ---------- drawing ----------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !time) return;
    const css = getComputedStyle(document.documentElement);
    const col = (n: string) => css.getPropertyValue(n).trim();
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const c = canvas.getContext("2d")!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = col("--sheet");
    c.fillRect(0, 0, w, h);
    const pw = w - LEFT - RIGHT;
    const ph = h - TOP - BOTTOM;
    if (pw < 20 || ph < 20) return;
    const xOf = (t: number) => LEFT + ((t - t0) / (t1 - t0)) * pw;

    // Time axis.
    c.font = "10px Inter, system-ui, sans-serif";
    c.textBaseline = "top";
    c.textAlign = "center";
    for (const t of niceTicks(t0, t1, Math.max(2, Math.floor(pw / 90)))) {
      const x = xOf(t);
      c.strokeStyle = col("--grid");
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(x, TOP);
      c.lineTo(x, TOP + ph);
      c.stroke();
      c.fillStyle = col("--ink-dim");
      c.fillText(eng(t, "s"), x, TOP + ph + 6);
    }

    const lanes = stacked ? shown.map((s) => [s]) : shown.length ? [shown] : [];
    const laneH = lanes.length ? ph / lanes.length : ph;
    lanes.forEach((lane, li) => {
      const y0 = TOP + li * laneH;
      let lo = Infinity;
      let hi = -Infinity;
      for (const s of lane) for (const v of s.v) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (!(hi > lo)) {
        lo -= 0.5;
        hi += 0.5;
      }
      const pad = (hi - lo) * 0.12;
      lo -= pad;
      hi += pad;
      const yOf = (v: number) => y0 + laneH - ((v - lo) / (hi - lo)) * laneH;
      if (li > 0) {
        c.strokeStyle = col("--line");
        c.beginPath();
        c.moveTo(LEFT, y0);
        c.lineTo(LEFT + pw, y0);
        c.stroke();
      }
      c.textAlign = "right";
      c.textBaseline = "middle";
      for (const v of niceTicks(lo + pad, hi - pad, Math.max(1, Math.floor(laneH / 34)))) {
        const y = yOf(v);
        c.strokeStyle = col("--grid");
        c.beginPath();
        c.moveTo(LEFT, y);
        c.lineTo(LEFT + pw, y);
        c.stroke();
        c.fillStyle = col("--ink-dim");
        c.fillText(eng(v, "V", 3), LEFT - 6, y);
      }
      c.save();
      c.beginPath();
      c.rect(LEFT, y0, pw, laneH);
      c.clip();
      for (const s of lane) {
        c.strokeStyle = traceColor(traces.indexOf(s.net));
        c.lineWidth = 1.6;
        c.lineJoin = "round";
        c.beginPath();
        // Start one sample before the window so the line enters from the edge.
        let i = 0;
        while (i < time.length - 1 && time[i + 1] < t0) i++;
        let started = false;
        if (time.length > pw * 12) {
          // Many points per pixel: draw the min/max envelope of each column.
          let colX = -1, mn = 0, mx = 0, last = 0;
          const flush = () => {
            if (colX < 0) return;
            if (!started) {
              c.moveTo(colX, yOf(mn));
              started = true;
            }
            c.lineTo(colX, yOf(mn));
            c.lineTo(colX, yOf(mx));
            c.lineTo(colX, yOf(last));
          };
          for (; i < time.length; i++) {
            const x = Math.round(xOf(time[i]));
            if (x !== colX) {
              flush();
              colX = x;
              mn = mx = s.v[i];
            }
            mn = Math.min(mn, s.v[i]);
            mx = Math.max(mx, s.v[i]);
            last = s.v[i];
            if (time[i] > t1) break;
          }
          flush();
        } else {
          for (; i < time.length; i++) {
            const x = xOf(time[i]);
            const y = yOf(s.v[i]);
            if (started) c.lineTo(x, y);
            else {
              c.moveTo(x, y);
              started = true;
            }
            if (time[i] > t1) break;
          }
        }
        c.stroke();
      }
      c.restore();
      if (stacked && lane[0]) {
        c.fillStyle = traceColor(traces.indexOf(lane[0].net));
        c.font = "600 10px Inter, system-ui, sans-serif";
        c.textAlign = "left";
        c.textBaseline = "top";
        c.fillText(lane[0].net.toUpperCase(), LEFT + 6, y0 + 4);
        c.font = "10px Inter, system-ui, sans-serif";
      }
    });

    c.strokeStyle = col("--line");
    c.strokeRect(LEFT + 0.5, TOP + 0.5, pw, ph);

    for (const [key, t] of [["A", cursors.a], ["B", cursors.b]] as const) {
      if (t === null || t < t0 || t > t1) continue;
      const x = Math.round(xOf(t)) + 0.5;
      c.strokeStyle = col("--ink");
      c.setLineDash(key === "A" ? [] : [4, 3]);
      c.beginPath();
      c.moveTo(x, TOP);
      c.lineTo(x, TOP + ph);
      c.stroke();
      c.setLineDash([]);
      c.fillStyle = col("--ink");
      c.fillRect(x - 7, TOP, 14, 13);
      c.fillStyle = col("--sheet");
      c.font = "600 9px Inter, system-ui, sans-serif";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(key, x, TOP + 7);
    }
  }, [time, shown, traces, stacked, t0, t1, cursors, theme, size]);

  // ---------- interaction ----------
  const timeAt = (clientX: number) => {
    const r = canvasRef.current!.getBoundingClientRect();
    const f = (clientX - r.left - LEFT) / (r.width - LEFT - RIGHT);
    return t0 + Math.max(0, Math.min(1, f)) * (t1 - t0);
  };
  const clampRange = (a: number, b: number): [number, number] | null => {
    const span = Math.min(b - a, full[1] - full[0]);
    if (span >= (full[1] - full[0]) * 0.9999) return null;
    const lo = Math.max(full[0], Math.min(full[1] - span, a));
    return [lo, lo + span];
  };
  const drag = useRef<{ x: number; t0: number; t1: number; moved: boolean } | null>(null);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || !time) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const at = timeAt(e.clientX);
      const k = Math.exp(e.deltaY * 0.0015);
      setRange(clampRange(at - (at - t0) * k, at + (t1 - at) * k));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  async function exportPng() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const blob: Blob | null = await new Promise((r) => canvas.toBlob(r, "image/png"));
    if (blob) await (await backend()).saveFile(`${cellName}-waveforms.png`, new Uint8Array(await blob.arrayBuffer()), dir ?? undefined);
  }
  async function exportCsv() {
    if (!time) return;
    const rows = [["time_s", ...shown.map((s) => s.net)].join(",")];
    for (let i = 0; i < time.length; i++) rows.push([time[i], ...shown.map((s) => s.v[i])].join(","));
    await (await backend()).saveFile(`${cellName}-waveforms.csv`, rows.join("\n") + "\n", dir ?? undefined);
  }

  // The ribbon and the File menu export through here.
  const exporters = useRef({ png: exportPng, csv: exportCsv, ready: false });
  exporters.current = { png: exportPng, csv: exportCsv, ready: !!tran && !!time };
  useEffect(() => {
    const onExport = (e: Event) => {
      if (!exporters.current.ready) return;
      e.preventDefault();
      void exporters.current[(e as CustomEvent<"png" | "csv">).detail]();
    };
    window.addEventListener("latchworks:export-waves", onExport);
    return () => window.removeEventListener("latchworks:export-waves", onExport);
  }, []);

  if (sim.status === "error" && sim.error) {
    return (
      <div className="wave-empty">
        <div className="error-card">
          <h3>{sim.error.title}</h3>
          <p>{sim.error.hint}</p>
          {sim.error.log && (
            <>
              <button className="link" onClick={() => setDetails(!details)}>{details ? "Hide details" : "Details"}</button>
              {details && <pre className="log">{sim.error.log}</pre>}
            </>
          )}
        </div>
      </div>
    );
  }
  if (sim.status === "running" && !tran) return <div className="wave-empty"><p className="muted">Simulating…</p></div>;
  if (!tran || !time) {
    return (
      <div className="wave-empty">
        {op ? (
          <p className="muted">Operating point calculated. The voltages are written on the nets in the drawing.</p>
        ) : (
          <p className="muted">No results yet. Press <b>Simulate</b> to see how your circuit behaves over time.</p>
        )}
      </div>
    );
  }

  const dt = cursors.a !== null && cursors.b !== null ? cursors.b - cursors.a : null;
  return (
    <div className="waves">
      <div className="wave-side">
        <div className="wave-tools">
          <div className="seg" role="group" aria-label="Layout">
            <button className={stacked ? "on" : ""} onClick={() => setStacked(true)} title="One lane per signal">Stacked</button>
            <button className={!stacked ? "on" : ""} onClick={() => setStacked(false)} title="All signals on one axis">Overlay</button>
          </div>
          <button className="ghost" onClick={() => setRange(null)} title="Show the whole simulation (double-click the plot)">Fit</button>
        </div>
        <table className="trace-table">
          <thead>
            <tr><th>Signal</th><th>A</th><th>B</th><th /></tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.net}>
                <td><span className="chip" style={{ background: traceColor(traces.indexOf(s.net)) }} />{s.net.toUpperCase()}</td>
                <td>{cursors.a !== null ? eng(valueAt(time, s.v, cursors.a), "V", 4) : "–"}</td>
                <td>{cursors.b !== null ? eng(valueAt(time, s.v, cursors.b), "V", 4) : "–"}</td>
                <td><button className="x" title="Remove from plot" onClick={() => actions.toggleTrace(s.net)}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        {shown.length === 0 && <p className="muted small">Double-click a wire in the drawing to plot it, or pick a signal below.</p>}
        {available.length > 0 && (
          <select className="add-signal" value="" onChange={(e) => e.target.value && actions.toggleTrace(e.target.value)} aria-label="Add signal">
            <option value="">+ Add signal…</option>
            {available.map((n) => <option key={n} value={n}>{n.toUpperCase()}</option>)}
          </select>
        )}
        <div className="cursor-read">
          <div><span>A</span>{cursors.a !== null ? eng(cursors.a, "s", 5) : "click the plot"}</div>
          <div><span>B</span>{cursors.b !== null ? eng(cursors.b, "s", 5) : "Shift + click"}</div>
          <div><span>Δ</span>{dt !== null ? `${eng(dt, "s", 5)}${dt !== 0 ? `  ·  ${eng(1 / Math.abs(dt), "Hz", 4)}` : ""}` : "–"}</div>
        </div>
        <div className="wave-tools">
          <button className="ghost" onClick={exportPng}>Export PNG</button>
          <button className="ghost" onClick={exportCsv}>Export CSV</button>
        </div>
        {sim.stale && <p className="stale">The drawing changed. Simulate again to update.</p>}
      </div>
      <canvas
        ref={canvasRef}
        className="wave-canvas"
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, t0, t1, moved: false };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const r = e.currentTarget.getBoundingClientRect();
          const dx = e.clientX - d.x;
          if (Math.abs(dx) > 3) d.moved = true;
          if (d.moved && range) {
            const shift = (-dx / (r.width - LEFT - RIGHT)) * (d.t1 - d.t0);
            setRange(clampRange(d.t0 + shift, d.t1 + shift));
          }
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = null;
          if (d && !d.moved) {
            const t = timeAt(e.clientX);
            setCursors((c) => (e.shiftKey ? { ...c, b: t } : { ...c, a: t }));
          }
        }}
        onDoubleClick={() => setRange(null)}
      />
    </div>
  );
}
