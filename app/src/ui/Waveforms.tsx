// Waveform viewer: overlay or stacked lanes, two cursors, zoom and pan, PNG and CSV export.

import { useEffect, useMemo, useRef, useState } from "react";
import { backend, type PlotData } from "../bridge.ts";
import { actions, simData, useApp } from "../store.ts";
import { traceColor } from "./colors.ts";
import { eng } from "./format.ts";
import { delays, stats, valueAt } from "../../../core/measure.ts";

const LEFT = 66;
const RIGHT = 18;
const TOP = 22;
const BOTTOM = 28;
const LANE_GAP = 10;
const FONT = "Inter, system-ui, sans-serif";

function column(plot: PlotData, net: string): number[] | null {
  const i = plot.vars.findIndex((v) => v.name === `v(${net})`);
  return i < 0 ? null : plot.data[i];
}

/** Index of the last time point at or before t. */
function indexAt(time: number[], t: number): number {
  let lo = 0;
  let hi = time.length - 1;
  if (t <= time[0]) return 0;
  if (t >= time[hi]) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (time[mid] <= t) lo = mid;
    else hi = mid;
  }
  return lo;
}

interface Ticks {
  step: number;
  major: number[];
  minor: number[];
}

/** Major ticks on 1/2/5 steps, with minor ticks dividing each step in five (or four for 2). */
function ticks(lo: number, hi: number, count: number): Ticks {
  const span = hi - lo;
  if (!(span > 0)) return { step: 1, major: [lo], minor: [] };
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const m = [1, 2, 5, 10].find((x) => x * mag >= raw * (1 - 1e-9))!;
  const step = m * mag;
  const sub = step / (m === 2 ? 4 : 5);
  const major: number[] = [];
  const minor: number[] = [];
  const eps = sub * 1e-6;
  for (let k = Math.ceil((lo - eps) / sub); k * sub <= hi + eps; k++) {
    const v = k * sub;
    const onMajor = Math.abs(v / step - Math.round(v / step)) < 1e-6;
    (onMajor ? major : minor).push(onMajor ? Math.round(v / step) * step : v);
  }
  return { step, major, minor };
}

const PREFIX: [number, string][] = [[1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"], [1e-18, "a"]];

/**
 * Formats axis labels for one axis: every label uses the same prefix and as many decimals
 * as the tick step needs, so neighbouring labels never round to the same text.
 */
function axisFormat(lo: number, hi: number, step: number, unit: string): (v: number) => string {
  const ref = Math.max(Math.abs(lo), Math.abs(hi));
  const [scale, prefix] = PREFIX.find(([s]) => ref >= s * 0.9999) ?? PREFIX[PREFIX.length - 1];
  const dec = Math.max(0, Math.min(12, Math.ceil(-Math.log10(step / scale) - 1e-9)));
  return (v) => `${(v / scale).toFixed(dec)} ${prefix}${unit}`;
}

interface Hover {
  t: number;
  x: number;
  y: number;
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
  const [points, setPoints] = useState(false);
  const [range, setRange] = useState<[number, number] | null>(null);
  const [cursors, setCursors] = useState<{ a: number | null; b: number | null }>({ a: null, b: null });
  const [hover, setHover] = useState<Hover | null>(null);
  const [band, setBand] = useState<[number, number] | null>(null);
  const [details, setDetails] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });

  const time = tran?.data[0] ?? null;
  const full: [number, number] = time ? [time[0], time[time.length - 1]] : [0, 1];
  const [t0, t1] = range ?? full;
  const shown = useMemo(() => (tran ? traces.map((n) => ({ net: n, v: column(tran, n) })).filter((x) => x.v) as { net: string; v: number[] }[] : []), [tran, traces]);
  const available = useMemo(() => (tran ? tran.vars.map((v) => /^v\(([^.)]+)\)$/.exec(v.name)?.[1]).filter((n): n is string => !!n && !traces.includes(n)) : []), [tran, traces]);

  // Measurements cover the span between the cursors when both are set, otherwise what is visible.
  const both = cursors.a !== null && cursors.b !== null && cursors.a !== cursors.b;
  const m0 = both ? Math.min(cursors.a!, cursors.b!) : t0;
  const m1 = both ? Math.max(cursors.a!, cursors.b!) : t1;
  const measured = useMemo(() => (time ? shown.map((s) => stats(time, s.v, m0, m1)) : []), [time, shown, m0, m1]);
  const delay = useMemo(() => (time && shown.length >= 2 ? delays(time, shown[0].v, shown[1].v, m0, m1) : []), [time, shown, m0, m1]);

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
    const sheet = col("--sheet");
    const ink = col("--ink");
    const dim = col("--ink-dim");
    const grid = col("--grid");
    const frame = col("--line");
    c.fillStyle = sheet;
    c.fillRect(0, 0, w, h);
    const pw = w - LEFT - RIGHT;
    const ph = h - TOP - BOTTOM;
    if (pw < 40 || ph < 30) return;
    const xOf = (t: number) => LEFT + ((t - t0) / (t1 - t0)) * pw;
    const px = (v: number) => Math.round(v) + 0.5;
    const hline = (y: number, x0: number, x1: number) => {
      c.beginPath();
      c.moveTo(x0, px(y));
      c.lineTo(x1, px(y));
      c.stroke();
    };
    const vline = (x: number, y0: number, y1: number) => {
      c.beginPath();
      c.moveTo(px(x), y0);
      c.lineTo(px(x), y1);
      c.stroke();
    };

    const lanes = stacked ? shown.map((s) => [s]) : shown.length ? [shown] : [];
    const count = Math.max(1, lanes.length);
    const laneH = (ph - LANE_GAP * (count - 1)) / count;
    const laneTop = (i: number) => TOP + i * (laneH + LANE_GAP);
    const xt = ticks(t0, t1, Math.max(2, Math.floor(pw / 96)));
    const xfmt = axisFormat(t0, t1, xt.step, "s");
    c.lineWidth = 1;

    const first = indexAt(time, t0);
    const last = Math.min(time.length - 1, indexAt(time, t1) + 1);
    const visible = last - first + 1;
    const dense = visible > pw * 3;
    const sparse = points || visible < pw / 7;

    const laneScale: { top: number; yOf: (v: number) => number }[] = [];
    for (let li = 0; li < count; li++) {
      const lane = lanes[li] ?? [];
      const y0 = laneTop(li);
      let lo = Infinity;
      let hi = -Infinity;
      for (const s of lane) for (const v of s.v) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (!Number.isFinite(lo)) {
        lo = 0;
        hi = 1;
      }
      if (!(hi > lo)) {
        const d = Math.abs(lo) * 0.1 || 0.5;
        lo -= d;
        hi += d;
      }
      const yt = ticks(lo, hi, Math.max(1, Math.floor(laneH / 20)));
      const pad = Math.max((hi - lo) * 0.06, ((hi - lo) / laneH) * 6);
      lo -= pad;
      hi += pad;
      const yOf = (v: number) => y0 + laneH - ((v - lo) / (hi - lo)) * laneH;
      laneScale.push({ top: y0, yOf });
      const yfmt = axisFormat(lo + pad, hi - pad, yt.step, "V");

      // Grid: minor lines faint, major lines stronger, zero line strongest.
      c.strokeStyle = grid;
      c.globalAlpha = 0.3;
      for (const t of xt.minor) vline(xOf(t), y0, y0 + laneH);
      for (const v of yt.minor) hline(yOf(v), LEFT, LEFT + pw);
      c.globalAlpha = 1;
      for (const t of xt.major) vline(xOf(t), y0, y0 + laneH);
      for (const v of yt.major) hline(yOf(v), LEFT, LEFT + pw);
      if (lo < 0 && hi > 0) {
        c.strokeStyle = dim;
        c.globalAlpha = 0.55;
        hline(yOf(0), LEFT, LEFT + pw);
        c.globalAlpha = 1;
      }

      // Voltage axis.
      c.strokeStyle = dim;
      c.fillStyle = dim;
      c.font = `10.5px ${FONT}`;
      c.textAlign = "right";
      c.textBaseline = "middle";
      for (const v of yt.minor) hline(yOf(v), LEFT - 3, LEFT);
      for (const v of yt.major) {
        hline(yOf(v), LEFT - 5, LEFT);
        c.fillText(yfmt(v), LEFT - 8, Math.round(yOf(v)) + 0.5);
      }

      // Traces: every simulator time point is drawn. When there are more points than
      // pixels, each pixel column shows the full min-max range, so no peak is lost.
      c.save();
      c.beginPath();
      c.rect(LEFT, y0, pw + 1, laneH + 1);
      c.clip();
      for (const s of lane) {
        const colour = traceColor(traces.indexOf(s.net));
        c.strokeStyle = colour;
        c.lineWidth = 1.4;
        c.lineJoin = "bevel";
        c.lineCap = "butt";
        c.beginPath();
        if (dense) {
          let colX = -1, mn = 0, mx = 0, enter = 0, leave = 0, started = false;
          const flush = () => {
            if (colX < 0) return;
            const x = colX + 0.5;
            if (!started) {
              c.moveTo(x, yOf(enter));
              started = true;
            } else c.lineTo(x, yOf(enter));
            if (enter <= leave) {
              c.lineTo(x, yOf(mn));
              c.lineTo(x, yOf(mx));
            } else {
              c.lineTo(x, yOf(mx));
              c.lineTo(x, yOf(mn));
            }
            c.lineTo(x, yOf(leave));
          };
          for (let i = first; i <= last; i++) {
            const x = Math.floor(xOf(time[i]));
            if (x !== colX) {
              flush();
              colX = x;
              mn = mx = enter = s.v[i];
            }
            if (s.v[i] < mn) mn = s.v[i];
            if (s.v[i] > mx) mx = s.v[i];
            leave = s.v[i];
          }
          flush();
        } else {
          for (let i = first; i <= last; i++) {
            const x = xOf(time[i]);
            const y = yOf(s.v[i]);
            if (i === first) c.moveTo(x, y);
            else c.lineTo(x, y);
          }
        }
        c.stroke();
        if (sparse && !dense) {
          c.fillStyle = colour;
          for (let i = first; i <= last; i++) {
            c.beginPath();
            c.arc(xOf(time[i]), yOf(s.v[i]), 2, 0, Math.PI * 2);
            c.fill();
          }
        }
      }
      c.restore();

      // Frame and legend.
      c.strokeStyle = frame;
      c.lineWidth = 1;
      c.strokeRect(LEFT + 0.5, Math.round(y0) + 0.5, pw, Math.round(laneH));
      c.font = `600 10.5px ${FONT}`;
      c.textAlign = "left";
      c.textBaseline = "top";
      let lx = LEFT + 7;
      for (const s of lane) {
        const name = s.net.toUpperCase();
        const tw = c.measureText(name).width;
        c.fillStyle = sheet;
        c.globalAlpha = 0.85;
        c.fillRect(lx - 3, y0 + 4, tw + 6, 14);
        c.globalAlpha = 1;
        c.fillStyle = traceColor(traces.indexOf(s.net));
        c.fillText(name, lx, y0 + 6);
        lx += tw + 12;
      }
    }

    // Time axis under the last lane.
    const axisY = TOP + ph;
    c.strokeStyle = dim;
    c.fillStyle = dim;
    c.font = `10.5px ${FONT}`;
    c.textBaseline = "top";
    c.textAlign = "center";
    for (const t of xt.minor) vline(xOf(t), axisY, axisY + 3);
    for (const t of xt.major) {
      const x = xOf(t);
      vline(x, axisY, axisY + 5);
      const label = xfmt(t);
      const half = c.measureText(label).width / 2;
      c.fillText(label, Math.max(half + 2, Math.min(w - half - 2, Math.round(x))), axisY + 9);
    }

    // Zoom selection.
    if (band) {
      const x0 = xOf(Math.max(t0, Math.min(band[0], band[1])));
      const x1 = xOf(Math.min(t1, Math.max(band[0], band[1])));
      c.fillStyle = col("--accent");
      c.globalAlpha = 0.14;
      c.fillRect(x0, TOP, x1 - x0, ph);
      c.globalAlpha = 0.9;
      c.strokeStyle = col("--accent");
      vline(x0, TOP, TOP + ph);
      vline(x1, TOP, TOP + ph);
      c.globalAlpha = 1;
    }

    const valueLabels = (t: number, x: number, flip: boolean) => {
      c.font = `600 10.5px ${FONT}`;
      c.textBaseline = "middle";
      lanes.forEach((lane, li) => {
        for (const s of lane) {
          const v = valueAt(time, s.v, t);
          const y = laneScale[li].yOf(v);
          const colour = traceColor(traces.indexOf(s.net));
          c.beginPath();
          c.arc(px(x), y, 3, 0, Math.PI * 2);
          c.fillStyle = sheet;
          c.fill();
          c.strokeStyle = colour;
          c.lineWidth = 1.5;
          c.stroke();
          const label = eng(v, "V", 5);
          const tw = c.measureText(label).width;
          const left = flip ? x - tw - 14 : x + 8;
          const ly = Math.max(laneScale[li].top + 9, Math.min(laneScale[li].top + laneH - 9, y - 10));
          c.fillStyle = sheet;
          c.globalAlpha = 0.9;
          c.fillRect(left - 3, ly - 8, tw + 6, 16);
          c.globalAlpha = 1;
          c.fillStyle = colour;
          c.textAlign = "left";
          c.fillText(label, left, ly);
        }
      });
      c.lineWidth = 1;
    };

    // Cursors.
    for (const [key, t] of [["A", cursors.a], ["B", cursors.b]] as const) {
      if (t === null || t < t0 || t > t1) continue;
      const x = xOf(t);
      c.strokeStyle = ink;
      c.setLineDash(key === "A" ? [] : [5, 3]);
      vline(x, TOP, TOP + ph);
      c.setLineDash([]);
      valueLabels(t, x, x > LEFT + pw - 90);
      c.fillStyle = ink;
      c.beginPath();
      c.roundRect(Math.round(x) - 8, TOP - 16, 17, 14, 3);
      c.fill();
      c.fillStyle = sheet;
      c.font = `700 9.5px ${FONT}`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(key, Math.round(x) + 0.5, TOP - 8.5);
    }

    // Pointer read-out: time on the axis, and the value of every signal at that time.
    if (hover && !band && hover.t >= t0 && hover.t <= t1) {
      const x = xOf(hover.t);
      c.strokeStyle = dim;
      c.setLineDash([2, 3]);
      vline(x, TOP, TOP + ph);
      c.setLineDash([]);
      valueLabels(hover.t, x, x > LEFT + pw - 90);
      const fine = axisFormat(t0, t1, xt.step / 1000, "s")(hover.t);
      c.font = `600 10.5px ${FONT}`;
      const tw = c.measureText(fine).width + 10;
      const bx = Math.max(LEFT, Math.min(LEFT + pw - tw, x - tw / 2));
      c.fillStyle = ink;
      c.beginPath();
      c.roundRect(bx, axisY + 6, tw, 16, 3);
      c.fill();
      c.fillStyle = sheet;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(fine, bx + tw / 2, axisY + 14.5);
    }
  }, [time, shown, traces, stacked, points, t0, t1, cursors, hover, band, theme, size]);

  // ---------- interaction ----------
  const fracAt = (clientX: number) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return (clientX - r.left - LEFT) / (r.width - LEFT - RIGHT);
  };
  const timeAt = (clientX: number) => t0 + Math.max(0, Math.min(1, fracAt(clientX))) * (t1 - t0);
  const clampRange = (a: number, b: number): [number, number] | null => {
    const whole = full[1] - full[0];
    const span = Math.max(Math.min(b - a, whole), whole * 1e-9);
    if (span >= whole * 0.9999) return null;
    const lo = Math.max(full[0], Math.min(full[1] - span, a));
    return [lo, lo + span];
  };
  const drag = useRef<{ x: number; t: number; moved: boolean; cursor: "a" | "b" | null } | null>(null);
  /** The cursor whose line is within a few pixels of the pointer. */
  const cursorNear = (clientX: number): "a" | "b" | null => {
    const r = canvasRef.current!.getBoundingClientRect();
    const xOf = (t: number) => r.left + LEFT + ((t - t0) / (t1 - t0)) * (r.width - LEFT - RIGHT);
    let best: "a" | "b" | null = null;
    let dist = 6;
    for (const k of ["a", "b"] as const) {
      const t = cursors[k];
      if (t === null) continue;
      const d = Math.abs(xOf(t) - clientX);
      if (d < dist) {
        dist = d;
        best = k;
      }
    }
    return best;
  };

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || !time) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        // Pan.
        const d = ((e.shiftKey ? e.deltaY || e.deltaX : e.deltaX) / (el.clientWidth - LEFT - RIGHT)) * (t1 - t0);
        if (range) setRange(clampRange(t0 + d, t1 + d));
        return;
      }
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
  const at = (v: number[], t: number | null) => (t !== null ? eng(valueAt(time, v, t), "V", 5) : "–");
  const num = (v: number | null | undefined, unit: string) => (v === null || v === undefined ? "–" : eng(v, unit, 4));
  const rows: [string, string, (i: number) => string][] = [
    ["Min", "Lowest value", (i) => num(measured[i]?.min, "V")],
    ["Max", "Highest value", (i) => num(measured[i]?.max, "V")],
    ["Pk-Pk", "Highest minus lowest", (i) => (measured[i] ? num(measured[i]!.max - measured[i]!.min, "V") : "–")],
    ["Mean", "Time-weighted average", (i) => num(measured[i]?.mean, "V")],
    ["RMS", "Root mean square", (i) => num(measured[i]?.rms, "V")],
    ["Freq", "From the 50 % rising crossings", (i) => (measured[i]?.period ? num(1 / measured[i]!.period!, "Hz") : "–")],
    ["Period", "From the 50 % rising crossings", (i) => num(measured[i]?.period, "s")],
    ["Duty", "Share of a period above 50 %", (i) => (measured[i]?.duty != null ? `${(measured[i]!.duty! * 100).toFixed(2)} %` : "–")],
    ["Rise", "10 % to 90 %, first rising edge", (i) => num(measured[i]?.rise, "s")],
    ["Fall", "90 % to 10 %, first falling edge", (i) => num(measured[i]?.fall, "s")],
  ];
  const arrow = (d: "rise" | "fall") => (d === "rise" ? "↑" : "↓");
  return (
    <div className="waves">
      <div className="wave-side">
        <div className="wave-tools">
          <div className="seg" role="group" aria-label="Layout">
            <button className={stacked ? "on" : ""} onClick={() => setStacked(true)} title="One lane per signal">Stacked</button>
            <button className={!stacked ? "on" : ""} onClick={() => setStacked(false)} title="All signals on one axis">Overlay</button>
          </div>
          <button className="ghost" onClick={() => setRange(null)} title="Show the whole simulation (double-click the plot)">Fit</button>
          <button className={`ghost${points ? " on" : ""}`} onClick={() => setPoints(!points)} title="Mark every time point the simulator calculated" aria-pressed={points}>Points</button>
        </div>
        <table className="trace-table">
          <thead>
            <tr><th>Signal</th><th>A</th><th>B</th><th>B − A</th><th /></tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.net}>
                <td><span className="chip" style={{ background: traceColor(traces.indexOf(s.net)) }} />{s.net.toUpperCase()}</td>
                <td>{at(s.v, cursors.a)}</td>
                <td>{at(s.v, cursors.b)}</td>
                <td>{cursors.a !== null && cursors.b !== null ? eng(valueAt(time, s.v, cursors.b) - valueAt(time, s.v, cursors.a), "V", 5) : "–"}</td>
                <td><button className="x" title="Remove from plot" onClick={() => actions.toggleTrace(s.net)}>×</button></td>
              </tr>
            ))}
            <tr className="time-row">
              <td>Time</td>
              <td>{cursors.a !== null ? eng(cursors.a, "s", 6) : "click"}</td>
              <td>{cursors.b !== null ? eng(cursors.b, "s", 6) : "Shift + click"}</td>
              <td>{dt !== null ? eng(dt, "s", 6) : "–"}</td>
              <td />
            </tr>
          </tbody>
        </table>
        {dt !== null && dt !== 0 && <div className="cursor-read"><span>1/Δt</span>{eng(1 / Math.abs(dt), "Hz", 6)}</div>}
        {shown.length === 0 && <p className="muted small">Double-click a wire in the drawing to plot it, or pick a signal below.</p>}
        {available.length > 0 && (
          <select className="add-signal" value="" onChange={(e) => e.target.value && actions.toggleTrace(e.target.value)} aria-label="Add signal">
            <option value="">+ Add signal…</option>
            {available.map((n) => <option key={n} value={n}>{n.toUpperCase()}</option>)}
          </select>
        )}
        {shown.length > 0 && (
          <>
            <div className="meas-head">
              <b>Measurements</b>
              <span>{both ? "between A and B" : range ? "visible range" : "whole run"}</span>
            </div>
            <table className="trace-table meas">
              <thead>
                <tr><th />{shown.map((s) => <th key={s.net} style={{ color: traceColor(traces.indexOf(s.net)) }}>{s.net.toUpperCase()}</th>)}</tr>
              </thead>
              <tbody>
                {rows.map(([name, tip, get]) => (
                  <tr key={name} title={tip}><td>{name}</td>{shown.map((s, i) => <td key={s.net}>{get(i)}</td>)}</tr>
                ))}
              </tbody>
            </table>
            {delay.length > 0 && (
              <table className="trace-table meas">
                <tbody>
                  {delay.map((d) => (
                    <tr key={d.from} title="Between the 50 % crossings of the first two signals">
                      <td>Delay {shown[0].net.toUpperCase()}{arrow(d.from)} → {shown[1].net.toUpperCase()}{arrow(d.to)}</td>
                      <td>{eng(d.time, "s", 4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
        <div className="wave-tools">
          <button className="ghost" onClick={exportPng}>Export PNG</button>
          <button className="ghost" onClick={exportCsv}>Export CSV</button>
        </div>
        <p className="muted small">Drag to zoom · wheel zooms · Shift + wheel pans · drag a cursor to move it</p>
        {sim.stale && <p className="stale">The drawing changed. Simulate again to update.</p>}
      </div>
      <canvas
        ref={canvasRef}
        className="wave-canvas"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          drag.current = { x: e.clientX, t: timeAt(e.clientX), moved: false, cursor: e.shiftKey ? null : cursorNear(e.clientX) };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const f = fracAt(e.clientX);
          const d = drag.current;
          e.currentTarget.style.cursor = d?.cursor || (!d && cursorNear(e.clientX)) ? "ew-resize" : "crosshair";
          setHover(f < 0 || f > 1 ? null : { t: timeAt(e.clientX), x: e.clientX - r.left, y: e.clientY - r.top });
          if (!d) return;
          if (Math.abs(e.clientX - d.x) > 3) d.moved = true;
          if (!d.moved) return;
          const t = timeAt(e.clientX);
          if (d.cursor) setCursors((c) => ({ ...c, [d.cursor!]: t }));
          else setBand([d.t, t]);
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = null;
          setBand(null);
          if (!d) return;
          const t = timeAt(e.clientX);
          if (!d.moved) setCursors((c) => (e.shiftKey ? { ...c, b: t } : { ...c, a: t }));
          else if (!d.cursor && t !== d.t) setRange(clampRange(Math.min(d.t, t), Math.max(d.t, t)));
        }}
        onPointerLeave={() => setHover(null)}
        onDoubleClick={() => setRange(null)}
      />
    </div>
  );
}
