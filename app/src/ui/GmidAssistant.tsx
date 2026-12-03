// gm/ID sizing assistant: pick a transistor and a length, set the inversion level (gm/ID)
// and the current or transconductance, and get the width, with live curves. The table
// starts as an instant EKV estimate and can be replaced by a real ngspice characterisation
// with the PDK's own models.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildAnalyticalGmidTable,
  clampParam,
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
import { eng } from "../../../core/format.ts";
import { Select } from "./Select.tsx";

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

/** Parameters for a device with the sized W, L, fingers and multiplier, keeping any others. */
function sizedParams(dev: PdkDevice, base: Record<string, number> | undefined, sizing: GmidSizing): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, def] of Object.entries(dev.params)) out[k] = base?.[k] ?? def.default;
  for (const [k, v] of Object.entries(sizing.params ?? { w: sizing.w, l: sizing.l, m: sizing.m })) if (k in dev.params) out[k] = clampParam(dev.params[k], v);
  return out;
}

/** "W = 20 µm (4 × 5 µm) × 2": the total width, its fingers and the multiplier. */
function shapeText(s: GmidSizing): string {
  const fingers = s.fingers ?? 1;
  return `${s.w} µm${fingers > 1 ? ` (${fingers} × ${s.wFinger} µm)` : ""}${s.m > 1 ? ` × ${s.m}` : ""}`;
}

/** A small log-x / linear-y line chart with a marker. */
export function MiniPlot(props: { title: string; xs: number[]; ys: number[]; xLabel: string; yLabel: string; logX?: boolean; marker?: { x: number; y: number } | null }) {
  const W = 260;
  const H = 150;
  const pad = { l: 38, r: 8, t: 18, b: 26 };
  const fx = (v: number) => (props.logX ? Math.log10(Math.max(v, 1e-30)) : v);
  const pts = props.xs.map((x, i) => [fx(x), props.ys[i]] as const).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  if (pts.length < 2) return <div className="muted small">No data</div>;
  const x0 = Math.min(...pts.map((p) => p[0]));
  const x1 = Math.max(...pts.map((p) => p[0]));
  const y0 = Math.min(0, ...pts.map((p) => p[1]));
  const y1 = Math.max(...pts.map((p) => p[1])) * 1.05 || 1;
  const sx = (x: number) => pad.l + ((x - x0) / (x1 - x0 || 1)) * (W - pad.l - pad.r);
  const sy = (y: number) => H - pad.b - ((y - y0) / (y1 - y0 || 1)) * (H - pad.t - pad.b);
  const d = pts.map(([x, y], i) => `${i ? "L" : "M"}${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(" ");
  const ticksX = props.logX ? Array.from({ length: Math.floor(x1) - Math.ceil(x0) + 1 }, (_, i) => Math.ceil(x0) + i) : [x0, (x0 + x1) / 2, x1];
  const m = props.marker && Number.isFinite(fx(props.marker.x)) ? { x: sx(fx(props.marker.x)), y: sy(props.marker.y) } : null;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: W, display: "block" }} role="img" aria-label={props.title}>
      <text x={pad.l} y={11} fontSize={10} fontWeight={600} fill="var(--ink)">{props.title}</text>
      <line x1={pad.l} y1={H - pad.b} x2={W - pad.r} y2={H - pad.b} stroke="var(--line)" />
      <line x1={pad.l} y1={pad.t} x2={pad.l} y2={H - pad.b} stroke="var(--line)" />
      {ticksX.map((t) => (
        <text key={t} x={sx(t)} y={H - pad.b + 11} fontSize={8} textAnchor="middle" fill="var(--ink-dim)">
          {props.logX ? eng(10 ** t, "", 1) : Number(t.toPrecision(2))}
        </text>
      ))}
      {[y0, (y0 + y1) / 2, y1].map((t) => (
        <text key={t} x={pad.l - 4} y={sy(t) + 3} fontSize={8} textAnchor="end" fill="var(--ink-dim)">
          {Number(t.toPrecision(2))}
        </text>
      ))}
      <text x={(pad.l + W - pad.r) / 2} y={H - 3} fontSize={9} textAnchor="middle" fill="var(--ink-dim)">{props.xLabel}</text>
      <text x={9} y={(pad.t + H - pad.b) / 2} fontSize={9} textAnchor="middle" fill="var(--ink-dim)" transform={`rotate(-90 9 ${(pad.t + H - pad.b) / 2})`}>{props.yLabel}</text>
      <path d={d} fill="none" stroke="var(--accent)" strokeWidth={1.6} />
      {m && <circle cx={m.x} cy={m.y} r={4} fill="var(--accent)" stroke="var(--panel)" strokeWidth={1.5} />}
    </svg>
  );
}

export function GmidAssistantBody(props: { onClose?: () => void } = {}) {
  useApp((s) => s.project);
  const selection = useApp((s) => s.selection);
  const d = derived();
  const pdk: Pdk | null = d?.env.pdk ?? null;
  const devices = useMemo(() => (pdk ? mosDevices(pdk) : []), [pdk]);
  const selected = d && selection.parts.length === 1 ? d.cell.parts.find((p) => p.id === selection.parts[0] && p.kind === "device" && devices.some((x) => x.id === p.device)) : undefined;

  const [deviceId, setDeviceId] = useState<string>(() => selected?.device ?? pdk?.defaultDevices.nmos ?? devices[0]?.id ?? "");
  const dev = devices.find((x) => x.id === deviceId) ?? devices[0];
  const limits = dev ? lengthLimits(dev) : { min: 0.15, max: 10 };
  const devVdd = pdk && dev ? (pdk.supplies[dev.supply]?.nominal ?? pdk.supplies[pdk.defaultSupply].nominal) : 1.8;
  const defaultVds = Number((devVdd / 2).toPrecision(3));
  const [l, setL] = useState<number>(() => selected?.params?.l ?? Math.max(limits.min, Math.min(limits.max, 2 * limits.min)));
  const [vds, setVds] = useState<number>(defaultVds);
  const [gmId, setGmId] = useState(15);
  const [mode, setMode] = useState<"id" | "gm">("id");
  const [value, setValue] = useState(10); // µA or µS
  const [table, setTable] = useState<GmidTable | null>(null);
  const [verifiedSizing, setVerifiedSizing] = useState<GmidSizing | null>(null);
  const [busy, setBusy] = useState(false);
  const [fallbackNote, setFallbackNote] = useState<string | null>(null);
  const reqSeq = useRef(0);

  useEffect(() => {
    setVds(defaultVds);
  }, [dev?.id, defaultVds]);

  const lUsed = dev ? clampParam(dev.params.l, l) : l;
  const vdsUsed = Math.min(devVdd, Math.max(0.05, Number.isFinite(vds) ? vds : defaultVds));
  const corner = d?.env.project.corner ?? pdk?.simulator.ngspice.defaultCorner ?? "tt";
  const cacheKey = pdk && dev ? gmidCacheKey(pdk.id, dev.id, lUsed, vdsUsed, corner) : "";

  // Analytical EKV estimate is always ready immediately and acts as an automatic graceful fallback.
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
          ...(opts.refine ? { targetGmid: gmId, ...(mode === "id" ? { targetId: value * 1e-6 } : { targetGm: value * 1e-6 }) } : {}),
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
    [pdk, dev, lUsed, vdsUsed, corner, gmId, mode, value],
  );

  // Load cached live ngspice table immediately when device/L/VDS/corner changes, or auto-characterize cleanly.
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

  const sizing = useMemo(() => {
    if (verifiedSizing && isLive && Math.abs(verifiedSizing.gmId - gmId) < 0.05) {
      const targetVal = value * 1e-6;
      const matchesTarget = mode === "id" ? Math.abs(verifiedSizing.id - targetVal) / Math.max(targetVal, 1e-12) < 0.05 : Math.abs(verifiedSizing.gm - targetVal) / Math.max(targetVal, 1e-12) < 0.05;
      if (matchesTarget) return verifiedSizing;
    }
    if (!active || !pdk) return null;
    try {
      const target = mode === "id" ? { gmId, id: value * 1e-6 } : { gmId, gm: value * 1e-6 };
      return sizeFromGmid(active, target, pdk);
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [active, pdk, gmId, mode, value, verifiedSizing, isLive]);

  if (!d || !pdk) return <p className="muted">Open a project first.</p>;
  if (!dev) return <p className="muted">{pdk.manifest.name} has no MOS transistors to size.</p>;

  const branch = active ? usableBranch(active) : [];
  const ok = sizing && !("error" in sizing) ? sizing : null;
  const region = inversionRegion(gmId);
  const close = () => (props.onClose ? props.onClose() : useApp.setState({ modal: null }));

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

  return (
    <div className="gmid-assistant">
      <div className="tool-cols">
        <div className="set-rows">
          <div className="set-row">
            <span className="set-label">Transistor</span>
            <span className="set-value">
              <Select value={dev.id} aria-label="Transistor" onChange={(e) => setDeviceId(e.target.value)}>
                {devices.map((x) => (
                  <option key={x.id} value={x.id}>{x.label} ({x.kind.toUpperCase()})</option>
                ))}
              </Select>
            </span>
          </div>
          <label className="set-row" title={`${limits.min} to ${limits.max} µm${lUsed !== l ? `; ${lUsed} µm is used` : ""}`}>
            <span className="set-label">Length L</span>
            <span className="set-value">
              <input type="number" min={limits.min} max={limits.max} step={dev.params.l?.step ?? 0.01} value={l} aria-label="Channel length" onChange={(e) => setL(Number(e.target.value) || limits.min)} />
              <span className="unit">µm</span>
            </span>
          </label>
          <label className="set-row" title={`0.05 to ${devVdd} V`}>
            <span className="set-label">Drain bias V<sub>DS</sub></span>
            <span className="set-value">
              <input type="number" min={0.05} max={devVdd} step={0.05} value={vds} aria-label="Drain bias" onChange={(e) => setVds(Number(e.target.value) || defaultVds)} />
              <span className="unit">V</span>
            </span>
          </label>
          <div className="set-row">
            <span className="set-label">Target</span>
            <span className="set-value">
              <span className="seg small" role="group" aria-label="Target quantity">
                <button className={mode === "id" ? "on" : ""} onClick={() => setMode("id")}>I<sub>D</sub></button>
                <button className={mode === "gm" ? "on" : ""} onClick={() => setMode("gm")}>g<sub>m</sub></button>
              </span>
              <input type="number" min={0.001} step={1} value={value} onChange={(e) => setValue(Math.max(0.001, Number(e.target.value) || 0.001))} aria-label={mode === "id" ? "Target drain current" : "Target transconductance"} />
              <span className="unit">{mode === "id" ? "µA" : "µS"}</span>
            </span>
          </div>
          <label className="set-slider" title="5 is strong inversion (fast), 25 weak inversion (efficient)">
            <span className="set-row">
              <span className="set-label">g<sub>m</sub>/I<sub>D</sub></span>
              <span className="set-value"><b>{gmId.toFixed(1)} V⁻¹</b><span className="unit">{REGION_LABEL[region]}</span></span>
            </span>
            <input type="range" min={5} max={25} step={0.5} value={gmId} onChange={(e) => setGmId(Number(e.target.value))} aria-label="Target gm/ID" />
          </label>
        </div>
        <div className="tool-plots">
          <MiniPlot title="gm/ID vs ID/W" xs={branch.map((p) => p.idPerW)} ys={branch.map((p) => p.gmId)} xLabel="ID/W (A/µm)" yLabel="gm/ID (1/V)" logX marker={ok ? { x: ok.idPerW, y: ok.gmId } : null} />
          <MiniPlot title="Intrinsic gain gm·ro vs gm/ID" xs={branch.map((p) => p.gmId)} ys={branch.map((p) => p.gmRo)} xLabel="gm/ID (1/V)" yLabel="gm·ro" marker={ok ? { x: ok.gmId, y: ok.gmRo } : null} />
        </div>
      </div>

      {!isLive && !busy && (
        <div className="note warn">
          <Icon name="help" size={14} />
          <span className="note-text">{fallbackNote ?? "Analytical estimate. Characterise with ngspice to size with the PDK's own models."}</span>
        </div>
      )}

      {sizing && "error" in sizing && <div className="note bad"><Icon name="help" size={14} /><span className="note-text">{sizing.error}</span></div>}
      {ok && (
        <>
          <div className="sec-h">
            <span>Size</span>
            <span className="spacer" />
            <span className="muted small" title={isLive ? `Corner ${active.corner}, VDS = ${active.vds} V, Wref = ${active.wRef} µm` : "EKV analytical estimate"}>{isLive ? `ngspice, corner ${active.corner}` : "Estimate"}</span>
          </div>
          <div className="figures">
            <div className="figure"><span>Width W</span><b>{shapeText(ok)}</b></div>
            <div className="figure"><span>Length L</span><b>{ok.l} µm</b></div>
            <div className="figure"><span>Drain current I<sub>D</sub></span><b>{eng(ok.id, "A")}</b></div>
            <div className="figure"><span>g<sub>m</sub></span><b>{eng(ok.gm, "S")}</b></div>
            <div className="figure"><span>Output resistance r<sub>o</sub></span><b>{Number.isFinite(ok.ro) ? eng(ok.ro, "Ω") : "∞"}</b></div>
            <div className="figure"><span>Intrinsic gain g<sub>m</sub>r<sub>o</sub></span><b>{ok.gmRo.toFixed(1)} ({(20 * Math.log10(Math.max(ok.gmRo, 1e-9))).toFixed(1)} dB)</b></div>
            <div className="figure"><span>V<sub>GS</sub></span><b>{eng(ok.vgs, "V")}</b></div>
            <div className="figure"><span>V<sub>ov</sub></span><b>{eng(ok.vov, "V")}</b></div>
            <div className="figure" title={ok.ftEstimated ? "Estimated from the oxide the supply implies, not from the models' gate capacitance" : "gm / (2π Cgg) from the models"}><span>f<sub>T</sub>{ok.ftEstimated ? " (est.)" : ""}</span><b>{eng(ok.ft, "Hz")}</b></div>
            <div className="figure"><span>I<sub>D</sub>/W</span><b>{eng(ok.idPerW, "A/µm")}</b></div>
          </div>
          {ok.warnings.map((w) => (
            <div key={w} className="note warn"><Icon name="help" size={14} /><span className="note-text">{w}</span></div>
          ))}
        </>
      )}

      <div className="dialog-foot">
        <button className="ghost" disabled={busy} onClick={() => void runCharacterize({ force: true, refine: true })}>
          {busy ? "Characterising…" : isLive ? "Refine with ngspice" : "Characterise with ngspice"}
        </button>
        <span className="spacer" />
        <button className="ghost" disabled={!ok || !selected} title={selected ? `Set ${selected.name} to this size` : "Select one transistor in the drawing first"} onClick={apply}>
          {selected ? `Apply to ${selected.name}` : "Apply to selection"}
        </button>
        <button className="primary" disabled={!ok} onClick={place}>Place transistor</button>
      </div>
    </div>
  );
}
