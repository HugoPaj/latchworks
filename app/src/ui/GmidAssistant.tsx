// gm/ID sizing assistant: pick a transistor, length and bias, scrub gm/ID directly on the
// synchronized curves (ID/W, gm·ro, fT), and get the width. The table starts as an instant
// EKV estimate and auto-characterises with ngspice using the PDK's own models.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildAnalyticalGmidTable,
  clampParam,
  interpolateGmid,
  inversionRegion,
  mosDevices,
  sizeFromGmid,
  usableBranch,
  type GmidSizing,
  type GmidTable,
} from "../../../core/gmid.ts";
import type { Pdk, PdkDevice } from "../../../core/pdk.ts";
import { backend } from "../bridge.ts";
import { updatePart } from "../../../core/model/edit.ts";
import { actions, derived, useApp } from "../store.ts";
import { Icon } from "./Icon.tsx";
import { eng, parseEng } from "../../../core/format.ts";
import { Select } from "./Select.tsx";
import { traceColor } from "./colors.ts";

const REGION_LABEL = { weak: "weak", moderate: "moderate", strong: "strong" } as const;

/** In-memory cache of live ngspice gm/ID tables keyed by (pdkId, device, length, vds, corner). */
const gmidTableCache = new Map<string, GmidTable>();
const MAX_GMID_CACHE = 64;

function gmidCacheKey(pdkId: string, device: string, length: number, vds: number, corner: string): string {
  return `${pdkId}|${device}|${length.toPrecision(6)}|${vds.toPrecision(4)}|${corner}`;
}

function cacheGmidTable(key: string, table: GmidTable) {
  if (gmidTableCache.size >= MAX_GMID_CACHE) {
    const first = gmidTableCache.keys().next().value;
    if (first !== undefined) gmidTableCache.delete(first);
  }
  gmidTableCache.set(key, table);
}

function lengthLimits(dev: PdkDevice): { min: number; max: number } {
  const l = dev.params.l;
  if (l?.choices?.length) return { min: Math.min(...l.choices), max: Math.max(...l.choices) };
  return { min: l?.min ?? l?.default ?? 0.1, max: l?.max ?? 10 };
}

function deviceOptionLabel(dev: PdkDevice): string {
  const kind = dev.kind.toUpperCase();
  return dev.label.toUpperCase().includes(kind) ? dev.label : `${dev.label} (${kind})`;
}

/** Parameters for a device with the sized W, L, fingers and multiplier, keeping any others. */
function sizedParams(dev: PdkDevice, base: Record<string, number> | undefined, sizing: GmidSizing): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, def] of Object.entries(dev.params)) out[k] = base?.[k] ?? def.default;
  for (const [k, v] of Object.entries(sizing.params ?? { w: sizing.w, l: sizing.l, m: sizing.m })) if (k in dev.params) out[k] = clampParam(dev.params[k], v);
  return out;
}

/** "20 µm (4 × 5 µm) × 2": the total width, its fingers and the multiplier. */
function shapeText(s: GmidSizing): string {
  const fingers = s.fingers ?? 1;
  return `${s.w} µm${fingers > 1 ? ` (${fingers} × ${s.wFinger} µm)` : ""}${s.m > 1 ? ` × ${s.m}` : ""}`;
}

/** Round, human-friendly tick marks spanning [min, max]. */
function niceLinearTicks(min: number, max: number, targetCount = 4): number[] {
  const span = max - min;
  if (!(span > 0) || !Number.isFinite(span)) return [min];
  const rawStep = span / Math.max(1, targetCount - 1);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const nice = norm <= 1.2 ? 1 : norm <= 2.2 ? 2 : norm <= 3.2 ? 2.5 : norm <= 5.5 ? 5 : 10;
  const step = nice * mag;
  const start = Math.ceil((min - step * 1e-9) / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= max + step * 1e-9 && ticks.length < 10; v += step) {
    ticks.push(Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(6)));
  }
  return ticks.length >= 2 ? ticks : [min, max];
}

function logDecadeTicks(minExp: number, maxExp: number): number[] {
  const lo = Math.ceil(minExp - 1e-9);
  const hi = Math.floor(maxExp + 1e-9);
  if (hi < lo) return [minExp, maxExp];
  const all: number[] = [];
  for (let e = lo; e <= hi; e++) all.push(e);
  if (all.length <= 5) return all;
  const stride = Math.ceil(all.length / 4);
  return all.filter((_, i) => i % stride === 0 || i === all.length - 1);
}

/** Crisp native-pixel SVG plot with gridlines, nice ticks, trace colour and optional scrubbing. */
export function MiniPlot(props: {
  title: string;
  xs: number[];
  ys: number[];
  xLabel?: string;
  yLabel?: string;
  logX?: boolean;
  logY?: boolean;
  marker?: { x: number; y: number } | null;
  readout?: string;
  color?: string;
  height?: number;
  xDomain?: [number, number];
  yFormat?: (v: number) => string;
  xBands?: { at: number; labelLeft?: string; labelRight?: string }[];
  hoverX?: number | null;
  onHoverX?: (x: number | null) => void;
  onSelectX?: (x: number) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(420);
  const dragging = useRef(false);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0]?.contentRect.width ?? 0);
      if (w >= 120) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const H = props.height ?? 126;
  const pad = { l: 54, r: 12, t: props.xBands ? 16 : 8, b: props.xLabel ? 30 : 20 };
  const fx = (v: number) => (props.logX ? Math.log10(Math.max(v, 1e-30)) : v);
  const fy = (v: number) => (props.logY ? Math.log10(Math.max(v, 1e-30)) : v);

  const pts = props.xs
    .map((x, i) => [fx(x), fy(props.ys[i]), x, props.ys[i]] as const)
    .filter(([tx, ty, rx, ry]) => Number.isFinite(tx) && Number.isFinite(ty) && (!props.logX || rx > 0) && (!props.logY || ry > 0))
    .sort((a, b) => a[0] - b[0]);

  if (pts.length < 2) {
    return (
      <div className="mini-plot" ref={hostRef}>
        <div className="mini-plot-head">
          <span className="mini-plot-title">{props.title}</span>
        </div>
        <div className="mini-plot-empty">No data</div>
      </div>
    );
  }

  const x0 = props.xDomain ? fx(props.xDomain[0]) : pts[0][0];
  const x1 = props.xDomain ? fx(props.xDomain[1]) : pts[pts.length - 1][0];
  const rawY0 = Math.min(...pts.map((p) => p[1]));
  const rawY1 = Math.max(...pts.map((p) => p[1]));
  let y0: number;
  let y1: number;
  if (props.logY) {
    y0 = rawY0 - 0.12;
    y1 = rawY1 + 0.12;
  } else {
    y0 = Math.min(0, rawY0);
    const span = rawY1 - y0 || 1;
    y1 = rawY1 + span * 0.08;
  }

  const plotW = Math.max(40, width - pad.l - pad.r);
  const plotH = Math.max(30, H - pad.t - pad.b);
  const sx = (x: number) => pad.l + ((x - x0) / (x1 - x0 || 1)) * plotW;
  const sy = (y: number) => pad.t + (1 - (y - y0) / (y1 - y0 || 1)) * plotH;

  const d = pts.map(([x, y], i) => `${i ? "L" : "M"}${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(" ");
  const ticksX = props.logX ? logDecadeTicks(x0, x1) : niceLinearTicks(x0, x1, 6);
  const ticksY = props.logY ? logDecadeTicks(y0, y1) : niceLinearTicks(y0, y1, 4);

  const m =
    props.marker &&
    Number.isFinite(fx(props.marker.x)) &&
    Number.isFinite(fy(props.marker.y)) &&
    (!props.logX || props.marker.x > 0) &&
    (!props.logY || props.marker.y > 0)
      ? { x: sx(fx(props.marker.x)), y: sy(fy(props.marker.y)) }
      : null;

  const hx = props.hoverX != null && Number.isFinite(fx(props.hoverX)) ? sx(fx(props.hoverX)) : null;

  const clientToDataX = (clientX: number, el: SVGSVGElement): number => {
    const rect = el.getBoundingClientRect();
    const px = Math.max(pad.l, Math.min(pad.l + plotW, clientX - rect.left));
    const tx = x0 + ((px - pad.l) / plotW) * (x1 - x0);
    return props.logX ? 10 ** tx : tx;
  };

  const interactive = Boolean(props.onSelectX || props.onHoverX);
  const stroke = props.color ?? traceColor(0);

  return (
    <div className="mini-plot" ref={hostRef}>
      <div className="mini-plot-head">
        <span className="mini-plot-title">{props.title}</span>
        {props.readout && <span className="mini-plot-readout">{props.readout}</span>}
      </div>
      <svg
        width={width}
        height={H}
        viewBox={`0 0 ${width} ${H}`}
        className={interactive ? "mini-plot-svg interactive" : "mini-plot-svg"}
        role="img"
        aria-label={props.title}
        onPointerDown={(e) => {
          if (!props.onSelectX) return;
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          props.onSelectX(clientToDataX(e.clientX, e.currentTarget));
        }}
        onPointerMove={(e) => {
          const val = clientToDataX(e.clientX, e.currentTarget);
          if (dragging.current && props.onSelectX) props.onSelectX(val);
          props.onHoverX?.(val);
        }}
        onPointerUp={(e) => {
          if (dragging.current) {
            dragging.current = false;
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onPointerLeave={() => {
          dragging.current = false;
          props.onHoverX?.(null);
        }}
      >
        {/* Horizontal gridlines */}
        {ticksY.map((t) => {
          const y = sy(t);
          return (
            <g key={`y-${t}`}>
              <line x1={pad.l} y1={y} x2={pad.l + plotW} y2={y} className="mp-grid" />
              <text x={pad.l - 6} y={y + 3.5} textAnchor="end" className="mp-tick">
                {props.logY ? (props.yFormat ? props.yFormat(10 ** t) : eng(10 ** t, "", 1)) : props.yFormat ? props.yFormat(t) : Number(t.toPrecision(3))}
              </text>
            </g>
          );
        })}

        {/* Vertical gridlines */}
        {ticksX.map((t) => {
          const x = sx(t);
          return (
            <g key={`x-${t}`}>
              <line x1={x} y1={pad.t} x2={x} y2={pad.t + plotH} className="mp-grid" />
              <text x={x} y={pad.t + plotH + 13} textAnchor="middle" className="mp-tick">
                {props.logX ? eng(10 ** t, "", 1) : Number(t.toPrecision(3))}
              </text>
            </g>
          );
        })}

        {/* Optional region bands (e.g. strong / moderate / weak inversion) */}
        {props.xBands?.map((b, idx) => {
          const bx = sx(fx(b.at));
          if (bx <= pad.l + 4 || bx >= pad.l + plotW - 4) return null;
          return (
            <g key={`band-${idx}`}>
              <line x1={bx} y1={pad.t} x2={bx} y2={pad.t + plotH} className="mp-band-line" />
              {b.labelLeft && (
                <text x={bx - 5} y={pad.t - 4} textAnchor="end" className="mp-band-label">
                  {b.labelLeft}
                </text>
              )}
              {b.labelRight && (
                <text x={bx + 5} y={pad.t - 4} textAnchor="start" className="mp-band-label">
                  {b.labelRight}
                </text>
              )}
            </g>
          );
        })}

        {/* Axes */}
        <line x1={pad.l} y1={pad.t + plotH} x2={pad.l + plotW} y2={pad.t + plotH} className="mp-axis" />
        <line x1={pad.l} y1={pad.t} x2={pad.l} y2={pad.t + plotH} className="mp-axis" />

        {props.xLabel && (
          <text x={pad.l + plotW / 2} y={H - 4} textAnchor="middle" className="mp-axis-label">
            {props.xLabel}
          </text>
        )}

        {/* Trace */}
        <path d={d} fill="none" stroke={stroke} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />

        {/* Synchronized hover crosshair */}
        {hx !== null && hx >= pad.l && hx <= pad.l + plotW && (
          <line x1={hx} y1={pad.t} x2={hx} y2={pad.t + plotH} className="mp-hover" />
        )}

        {/* Operating point marker */}
        {m && (
          <g>
            <line x1={m.x} y1={pad.t} x2={m.x} y2={pad.t + plotH} className="mp-cursor" />
            <circle cx={m.x} cy={m.y} r={4} className="mp-dot" />
          </g>
        )}
      </svg>
    </div>
  );
}

/** Inline engineering-notation input for SI targets (ID in A, gm in S). */
function TargetEngInput(props: { value: number; unit: string; ariaLabel: string; onChange: (si: number) => void }) {
  const [text, setText] = useState(() => eng(props.value, props.unit, 4));
  const [bad, setBad] = useState(false);

  useEffect(() => {
    setText(eng(props.value, props.unit, 4));
    setBad(false);
  }, [props.value, props.unit]);

  const commit = () => {
    const parsed = parseEng(text);
    if (parsed === null || !(parsed > 0)) {
      setBad(true);
      return;
    }
    setBad(false);
    if (Math.abs(parsed - props.value) / Math.max(props.value, 1e-18) > 1e-6) props.onChange(parsed);
    else setText(eng(parsed, props.unit, 4));
  };

  const nudge = (dir: number) => {
    const factor = dir > 0 ? 1.1 : 1 / 1.1;
    const next = Number((props.value * factor).toPrecision(3));
    if (next > 0) props.onChange(next);
  };

  return (
    <input
      type="text"
      inputMode="decimal"
      className={bad ? "gmid-eng-input bad" : "gmid-eng-input"}
      value={text}
      aria-label={props.ariaLabel}
      title="Accepts engineering suffixes such as 500n, 10u, 1.2m"
      onChange={(e) => {
        setText(e.target.value);
        if (bad) setBad(false);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "ArrowUp") {
          e.preventDefault();
          nudge(1);
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          nudge(-1);
        }
      }}
    />
  );
}

export function GmidAssistantBody(props: { onClose?: () => void } = {}) {
  useApp((s) => s.project);
  const selection = useApp((s) => s.selection);
  const d = derived();
  const pdk: Pdk | null = d?.env.pdk ?? null;
  const devices = useMemo(() => (pdk ? mosDevices(pdk) : []), [pdk]);
  const selected =
    d && selection.parts.length === 1
      ? d.cell.parts.find((p) => p.id === selection.parts[0] && p.kind === "device" && devices.some((x) => x.id === p.device))
      : undefined;

  const [deviceId, setDeviceId] = useState<string>(() => selected?.device ?? pdk?.defaultDevices.nmos ?? devices[0]?.id ?? "");
  const dev = devices.find((x) => x.id === deviceId) ?? devices[0];
  const limits = dev ? lengthLimits(dev) : { min: 0.15, max: 10 };
  const devVdd = pdk && dev ? (pdk.supplies[dev.supply]?.nominal ?? pdk.supplies[pdk.defaultSupply].nominal) : 1.8;
  const defaultVds = Number((devVdd / 2).toPrecision(3));
  const corners = useMemo(() => Object.keys(pdk?.simulator.ngspice.corners ?? {}), [pdk]);
  const defaultCorner = d?.env.project.corner ?? pdk?.simulator.ngspice.defaultCorner ?? "tt";

  const [l, setL] = useState<number>(() => selected?.params?.l ?? Math.max(limits.min, Math.min(limits.max, 2 * limits.min)));
  const [vds, setVds] = useState<number>(defaultVds);
  const [corner, setCorner] = useState<string>(defaultCorner);
  const [gmId, setGmId] = useState(15);
  const [mode, setMode] = useState<"id" | "gm">("id");
  const [targetSi, setTargetSi] = useState(10e-6); // A when mode === "id", S when mode === "gm"
  const [hoverGmId, setHoverGmId] = useState<number | null>(null);
  const [table, setTable] = useState<GmidTable | null>(null);
  const [verifiedSizing, setVerifiedSizing] = useState<GmidSizing | null>(null);
  const [busy, setBusy] = useState(false);
  const [fallbackNote, setFallbackNote] = useState<string | null>(null);
  const reqSeq = useRef(0);

  useEffect(() => {
    setVds(defaultVds);
  }, [dev?.id, defaultVds]);

  useEffect(() => {
    if (corners.length && !corners.includes(corner)) setCorner(defaultCorner);
  }, [corners, corner, defaultCorner]);

  const lUsed = dev ? clampParam(dev.params.l, l) : l;
  const vdsUsed = Math.min(devVdd, Math.max(0.05, Number.isFinite(vds) ? vds : defaultVds));
  const cacheKey = pdk && dev ? gmidCacheKey(pdk.id, dev.id, lUsed, vdsUsed, corner) : "";

  const analytical = useMemo(() => (pdk && dev ? buildAnalyticalGmidTable(pdk, dev.id, lUsed, { vds: vdsUsed }) : null), [pdk, dev, lUsed, vdsUsed]);

  const runCharacterize = useCallback(
    async (opts: { force?: boolean; refine?: boolean } = {}) => {
      if (!pdk || !dev) return;
      const key = gmidCacheKey(pdk.id, dev.id, lUsed, vdsUsed, corner);
      if (!opts.force && !opts.refine) {
        const cached = gmidTableCache.get(key);
        if (cached) {
          setTable(cached);
          setVerifiedSizing(null);
          setFallbackNote(null);
          return;
        }
      }
      const seq = ++reqSeq.current;
      setBusy(true);
      setFallbackNote(null);
      try {
        const api = await backend();
        const res = await api.characterizeGmid({
          pdkId: pdk.id,
          device: dev.id,
          length: lUsed,
          vds: vdsUsed,
          corner,
          ...(opts.refine ? { targetGmid: gmId, ...(mode === "id" ? { targetId: targetSi } : { targetGm: targetSi }) } : {}),
        });
        if (seq !== reqSeq.current) return;
        if (!res?.table) {
          setTable(null);
          setVerifiedSizing(null);
          setFallbackNote("Backend live ngspice characterization is unavailable; using EKV analytical fallback.");
          return;
        }
        cacheGmidTable(key, res.table);
        setTable(res.table);
        setVerifiedSizing(res.sizing ?? null);
      } catch (e) {
        if (seq !== reqSeq.current) return;
        setTable(null);
        setVerifiedSizing(null);
        setFallbackNote(`Live ngspice unavailable (${(e as Error).message}); using analytical fallback.`);
      } finally {
        if (seq === reqSeq.current) setBusy(false);
      }
    },
    [pdk, dev, lUsed, vdsUsed, corner, gmId, mode, targetSi],
  );

  useEffect(() => {
    setVerifiedSizing(null);
    if (!cacheKey) {
      setTable(null);
      return;
    }
    const cached = gmidTableCache.get(cacheKey);
    if (cached) {
      setTable(cached);
      setFallbackNote(null);
      return;
    }
    setTable(null);
    const timer = setTimeout(() => {
      void runCharacterize();
    }, 220);
    return () => {
      clearTimeout(timer);
      reqSeq.current++;
    };
  }, [cacheKey]);

  const active = table ?? analytical;
  const isLive = active?.source === "ngspice";

  const isVerified = useMemo(() => {
    if (!verifiedSizing || !isLive || Math.abs(verifiedSizing.gmId - gmId) >= 0.05) return false;
    return mode === "id"
      ? Math.abs(verifiedSizing.id - targetSi) / Math.max(targetSi, 1e-12) < 0.05
      : Math.abs(verifiedSizing.gm - targetSi) / Math.max(targetSi, 1e-12) < 0.05;
  }, [verifiedSizing, isLive, gmId, mode, targetSi]);

  const sizing = useMemo(() => {
    if (isVerified && verifiedSizing) return verifiedSizing;
    if (!active || !pdk) return null;
    try {
      const target = mode === "id" ? { gmId, id: targetSi } : { gmId, gm: targetSi };
      return sizeFromGmid(active, target, pdk);
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [active, pdk, gmId, mode, targetSi, verifiedSizing, isVerified]);

  const branch = useMemo(() => (active ? usableBranch(active) : []), [active]);
  const gmBounds = useMemo<[number, number]>(() => {
    if (branch.length < 2) return [4, 28];
    const hi = branch[0].gmId;
    const lo = branch[branch.length - 1].gmId;
    const min = Math.max(1, Math.floor(lo * 2) / 2);
    const max = Math.max(min + 1, Math.ceil(hi * 2) / 2);
    return [min, max];
  }, [branch]);

  const hoverPoint = useMemo(() => {
    if (hoverGmId === null || !active || !branch.length) return null;
    try {
      return interpolateGmid(active, hoverGmId).point;
    } catch {
      return null;
    }
  }, [hoverGmId, active, branch.length]);

  if (!d || !pdk) return <p className="muted">Open a project first.</p>;
  if (!dev) return <p className="muted">{pdk.manifest.name} has no MOS transistors to size.</p>;

  const ok = sizing && !("error" in sizing) ? sizing : null;
  const region = inversionRegion(gmId);
  const close = () => (props.onClose ? props.onClose() : useApp.setState({ modal: null }));

  const switchMode = (next: "id" | "gm") => {
    if (next === mode) return;
    setMode(next);
    if (ok) setTargetSi(next === "id" ? ok.id : ok.gm);
    else setTargetSi(next === "id" ? targetSi / Math.max(gmId, 1) : targetSi * gmId);
  };

  const scrubGmId = (raw: number) => {
    const clamped = Math.max(gmBounds[0], Math.min(gmBounds[1], raw));
    setGmId(Math.round(clamped * 10) / 10);
  };

  const apply = () => {
    if (!ok || !selected) return;
    const params = sizedParams(dev, selected.params, ok);
    actions.edit((c) => updatePart(c, selected.id, { device: dev.id, params }));
    actions.toast(`${selected.name}: W = ${shapeText(ok)}, L = ${ok.l} µm`);
  };

  const place = () => {
    if (!ok) return;
    actions.setTool({ type: "place", proto: { kind: "device", device: dev.id, params: sizedParams(dev, undefined, ok), rot: 0, flip: false } });
    close();
  };

  const shown = hoverPoint ?? ok;
  const gmRoDb = shown ? (20 * Math.log10(Math.max(shown.gmRo, 1e-9))).toFixed(1) : null;
  const sourceLabel = busy ? "Characterising…" : isVerified ? `Verified · ${active?.corner}` : isLive ? `ngspice · ${active?.corner}` : "Estimate";
  const sourceTitle = isLive && active
    ? `Corner ${active.corner}, VDS = ${active.vds} V, Wref = ${active.wRef} µm${isVerified ? " (re-characterised at sized finger width)" : ""}`
    : "EKV analytical estimate";

  const xBands = [
    { at: 10, labelLeft: "strong", labelRight: "moderate" },
    { at: 20, labelRight: "weak" },
  ];

  return (
    <div className="gmid-assistant">
      <div className="gmid-layout">
        <div className="gmid-left">
          <div className="gmid-form">
            <span className="gmid-label">Transistor</span>
            <div className="gmid-ctrl">
              <Select value={dev.id} aria-label="Transistor" onChange={(e) => setDeviceId(e.target.value)}>
                {devices.map((x) => (
                  <option key={x.id} value={x.id}>{deviceOptionLabel(x)}</option>
                ))}
              </Select>
            </div>

            <label className="gmid-label" htmlFor="gmid-l" title={`${limits.min} to ${limits.max} µm${lUsed !== l ? `; ${lUsed} µm is used` : ""}`}>
              Length L
            </label>
            <div className="gmid-ctrl">
              <span className="gmid-unit-field" title={`${limits.min} to ${limits.max} µm${lUsed !== l ? `; ${lUsed} µm is used` : ""}`}>
                <input
                  id="gmid-l"
                  type="number"
                  min={limits.min}
                  max={limits.max}
                  step={dev.params.l?.step ?? 0.01}
                  value={l}
                  aria-label="Channel length"
                  onChange={(e) => setL(Number(e.target.value) || limits.min)}
                />
                <i>µm</i>
              </span>
            </div>

            <label className="gmid-label" htmlFor="gmid-vds" title={`0.05 to ${devVdd} V`}>
              Drain V<sub>DS</sub>
            </label>
            <div className="gmid-ctrl">
              <span className="gmid-unit-field" title={`0.05 to ${devVdd} V`}>
                <input
                  id="gmid-vds"
                  type="number"
                  min={0.05}
                  max={devVdd}
                  step={0.05}
                  value={vds}
                  aria-label="Drain bias"
                  onChange={(e) => setVds(Number(e.target.value) || defaultVds)}
                />
                <i>V</i>
              </span>
            </div>

            {corners.length > 1 && (
              <>
                <span className="gmid-label">Corner</span>
                <div className="gmid-ctrl">
                  <Select value={corner} aria-label="Corner" onChange={(e) => setCorner(e.target.value)}>
                    {corners.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </Select>
                </div>
              </>
            )}

            <span className="gmid-label">Target</span>
            <div className="gmid-ctrl gmid-target-ctrl">
              <span className="seg small" role="group" aria-label="Target quantity">
                <button type="button" className={mode === "id" ? "on" : ""} onClick={() => switchMode("id")}>I<sub>D</sub></button>
                <button type="button" className={mode === "gm" ? "on" : ""} onClick={() => switchMode("gm")}>g<sub>m</sub></button>
              </span>
              <TargetEngInput
                value={targetSi}
                unit={mode === "id" ? "A" : "S"}
                ariaLabel={mode === "id" ? "Target drain current" : "Target transconductance"}
                onChange={setTargetSi}
              />
            </div>

            <label className="gmid-label" htmlFor="gmid-gmid" title="Low gm/ID is strong inversion (fast), high gm/ID is weak inversion (efficient)">
              g<sub>m</sub>/I<sub>D</sub>
            </label>
            <div className="gmid-ctrl">
              <span className="gmid-unit-field">
                <input
                  id="gmid-gmid"
                  type="number"
                  min={gmBounds[0]}
                  max={gmBounds[1]}
                  step={0.5}
                  value={gmId}
                  aria-label="Target gm/ID value"
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v > 0) setGmId(v);
                  }}
                />
                <i>V⁻¹</i>
              </span>
            </div>

            <span className="gmid-region">{REGION_LABEL[region]}</span>
            <div className="gmid-ctrl gmid-slider-ctrl">
              <input
                type="range"
                min={gmBounds[0]}
                max={gmBounds[1]}
                step={0.5}
                value={Math.max(gmBounds[0], Math.min(gmBounds[1], gmId))}
                onChange={(e) => setGmId(Number(e.target.value))}
                aria-label="Target gm/ID"
              />
            </div>
          </div>

          {ok && (
            <div className="gmid-hero">
              <div className="gmid-hero-head">
                <span className="gmid-hero-label">Sized device</span>
                <span className={isVerified ? "gmid-source good" : "gmid-source"} title={sourceTitle}>{sourceLabel}</span>
              </div>
              <div className="gmid-hero-dims">
                <div className="gmid-dim">
                  <span>W</span>
                  <b>{shapeText(ok)}</b>
                </div>
                <div className="gmid-dim">
                  <span>L</span>
                  <b>{ok.l} µm</b>
                </div>
              </div>
              <div className="gmid-hero-grid">
                <div className="gmid-kv"><span>V<sub>GS</sub></span><b>{eng(ok.vgs, "V")}</b></div>
                <div className="gmid-kv"><span>V<sub>ov</sub></span><b>{eng(ok.vov, "V")}</b></div>
                <div className="gmid-kv"><span>I<sub>D</sub></span><b>{eng(ok.id, "A")}</b></div>
                <div className="gmid-kv"><span>g<sub>m</sub></span><b>{eng(ok.gm, "S")}</b></div>
              </div>
            </div>
          )}
        </div>

        <div className="gmid-plots">
          <MiniPlot
            title="Current density ID/W"
            xs={branch.map((p) => p.gmId)}
            ys={branch.map((p) => p.idPerW)}
            logY
            xDomain={gmBounds}
            color={traceColor(0)}
            height={120}
            xBands={xBands}
            yFormat={(v) => eng(v, "", 1)}
            readout={shown ? `${eng(shown.idPerW, "A/µm", 3)}${hoverPoint ? ` @ ${hoverPoint.gmId.toFixed(1)}` : ""}` : undefined}
            marker={ok ? { x: ok.gmId, y: ok.idPerW } : null}
            hoverX={hoverGmId}
            onHoverX={setHoverGmId}
            onSelectX={scrubGmId}
          />
          <MiniPlot
            title="Intrinsic gain gm·ro"
            xs={branch.map((p) => p.gmId)}
            ys={branch.map((p) => p.gmRo)}
            xDomain={gmBounds}
            color={traceColor(2)}
            height={110}
            readout={shown ? `${shown.gmRo.toFixed(1)} (${gmRoDb} dB)` : undefined}
            marker={ok ? { x: ok.gmId, y: ok.gmRo } : null}
            hoverX={hoverGmId}
            onHoverX={setHoverGmId}
            onSelectX={scrubGmId}
          />
          <MiniPlot
            title={`Transit frequency fT${ok?.ftEstimated ? " (est.)" : ""}`}
            xs={branch.map((p) => p.gmId)}
            ys={branch.map((p) => p.ft)}
            logY
            xLabel="gm/ID (1/V)"
            xDomain={gmBounds}
            color={traceColor(3)}
            height={122}
            yFormat={(v) => eng(v, "Hz", 1)}
            readout={shown ? eng(shown.ft, "Hz", 3) : undefined}
            marker={ok ? { x: ok.gmId, y: ok.ft } : null}
            hoverX={hoverGmId}
            onHoverX={setHoverGmId}
            onSelectX={scrubGmId}
          />
        </div>
      </div>

      {ok && (
        <div className="gmid-metrics">
          <div className="figure"><span>Output resistance r<sub>o</sub></span><b>{Number.isFinite(ok.ro) ? eng(ok.ro, "Ω") : "∞"}</b></div>
          <div className="figure"><span>Intrinsic gain g<sub>m</sub>r<sub>o</sub></span><b>{ok.gmRo.toFixed(1)} ({(20 * Math.log10(Math.max(ok.gmRo, 1e-9))).toFixed(1)} dB)</b></div>
          <div className="figure" title={ok.ftEstimated ? "Estimated from the oxide the supply implies, not from the models' gate capacitance" : "gm / (2π Cgg) from the models"}>
            <span>f<sub>T</sub>{ok.ftEstimated ? " (est.)" : ""}</span><b>{eng(ok.ft, "Hz")}</b>
          </div>
          <div className="figure"><span>I<sub>D</sub>/W</span><b>{eng(ok.idPerW, "A/µm")}</b></div>
        </div>
      )}

      {!isLive && !busy && (
        <div className="note warn">
          <Icon name="help" size={14} />
          <span className="note-text">{fallbackNote ?? "Analytical estimate. Characterise with ngspice to size with the PDK's own models."}</span>
        </div>
      )}

      {sizing && "error" in sizing && (
        <div className="note bad">
          <Icon name="help" size={14} />
          <span className="note-text">{sizing.error}</span>
        </div>
      )}

      {ok?.warnings.map((w) => (
        <div key={w} className="note warn">
          <Icon name="help" size={14} />
          <span className="note-text">{w}</span>
        </div>
      ))}

      <div className="dialog-foot">
        <button
          type="button"
          className="ghost"
          disabled={busy}
          title={isLive ? "Re-characterise in ngspice at the sized finger width instead of Wref" : "Run ngspice DC sweep with the PDK models"}
          onClick={() => void runCharacterize({ force: true, refine: true })}
        >
          {busy ? "Characterising…" : isVerified ? "Re-verify at sized W" : isLive ? "Verify at sized W" : "Characterise with ngspice"}
        </button>
        <span className="spacer" />
        <button
          type="button"
          className="ghost"
          disabled={!ok || !selected}
          title={selected ? `Set ${selected.name} to this size` : "Select one transistor in the drawing first"}
          onClick={apply}
        >
          {selected ? `Apply to ${selected.name}` : "Apply to selection"}
        </button>
        <button type="button" className="primary" disabled={!ok} onClick={place}>Place transistor</button>
      </div>
    </div>
  );
}
