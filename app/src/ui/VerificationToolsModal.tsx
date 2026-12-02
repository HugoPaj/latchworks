// Analog verification tools: automated sizing optimizer, sensitivity tornado with per-device
// noise breakdown, and the SOA / analog tapeout linter. Every simulation goes through the
// same backend as the editor's runs; clicking a device or net cross-probes the schematic.

import { useMemo, useRef, useState } from "react";
import { lintInputFromPlots, runAnalogLint, type AnalogLintFinding, type AnalogLintReport, type LintSeverity } from "../../../core/analog-lint.ts";
import { optimizeCircuit, type OptHistoryPoint, type OptObjectiveKind, type OptParam, type OptResult, type OptSpecConstraint } from "../../../core/optimizer.ts";
import { findDevice, type Pdk } from "../../../core/pdk.ts";
import { analyzeDeviceNoise, avtSources, buildTornadoRows, mismatchDevices, runMismatchContribution, runSensitivity, type DeviceNoiseReport, type MismatchResult, type SensitivityResult } from "../../../core/sensitivity.ts";
import type { Circuit } from "../../../core/netlist.ts";
import { backend } from "../bridge.ts";
import { cellDesignVars, toCircuit } from "../../../core/model/circuit.ts";
import { highlightDevice, highlightNet } from "../model/crossprobe.ts";
import { currentLayout } from "../model/layout-store.ts";
import { runAnalyses, runControl, type RunControl } from "../model/run.ts";
import { contextOf, measureAll, resolveMatrix, signalChoices, sourcesOf, specSim } from "../model/specs.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell, Project } from "../../../core/model/types.ts";
import { actions, derived, useApp } from "../store.ts";
import { eng } from "../../../core/format.ts";
import { Select } from "./Select.tsx";
import { Switch } from "./Switch.tsx";
import { Icon } from "./Icon.tsx";

export type VerificationTab = "optimizer" | "sensitivity" | "soa";

/** A tunable quantity of the open cell, with the bounds the user picked. */
interface TunableRow extends OptParam {
  use: boolean;
  label: string;
}

// ---------- discovering and applying parameters ----------

function discoverParams(cell: Cell, env: Env): TunableRow[] {
  const rows: TunableRow[] = [];
  const { values } = cellDesignVars(cell, env);
  const addVar = (name: string, source: string) => {
    const v = values[name];
    if (rows.some((r) => r.name === name) || v === undefined || !Number.isFinite(v)) return;
    const positive = v > 0;
    rows.push({ name, label: `${name} (${source} variable)`, kind: "var", use: false, initial: v, min: positive ? v / 4 : v - 1, max: positive ? v * 4 : v + 1, scale: positive ? "log" : "linear" });
  };
  for (const k of Object.keys(cell.params ?? {})) addVar(k, "cell");
  for (const k of Object.keys(env.project.params ?? {})) addVar(k, "project");
  for (const part of cell.parts) {
    if (part.kind !== "device" || !part.device) continue;
    let dev;
    try {
      dev = findDevice(env.pdk, part.device);
    } catch {
      continue;
    }
    if (dev.kind !== "nmos" && dev.kind !== "pmos") continue;
    for (const key of ["w", "l"]) {
      const def = dev.params[key];
      if (!def || def.choices?.length) continue;
      const v = part.params?.[key] ?? def.default;
      const min = def.min ?? v / 4;
      const max = def.max ?? Math.max(v * 10, min * 20);
      rows.push({ name: `${part.name}.${key}`, label: `${part.name} ${key.toUpperCase()} (µm)`, kind: "deviceParam", partRef: part.name, paramKey: key, use: false, initial: v, min, max: Math.max(max, min * 1.01), scale: "log", step: def.step });
    }
  }
  return rows;
}

/** The cell and project with these values written in (without touching the document). */
function withValues(cell: Cell, project: Project, params: OptParam[], values: Record<string, number>): { cell: Cell; project: Project } {
  let c = cell;
  let p = project;
  for (const prm of params) {
    const v = values[prm.name];
    if (v === undefined) continue;
    if (prm.kind === "deviceParam" && prm.partRef && prm.paramKey) {
      const key = prm.paramKey;
      c = {
        ...c,
        parts: c.parts.map((part) => {
          if (part.name !== prm.partRef) return part;
          const exprs = part.paramExprs ? { ...part.paramExprs } : undefined;
          if (exprs) delete exprs[key];
          return { ...part, params: { ...(part.params ?? {}), [key]: v }, ...(exprs ? { paramExprs: exprs } : {}) };
        }),
      };
    } else if (c.params && prm.name in c.params) c = { ...c, params: { ...c.params, [prm.name]: String(v) } };
    else p = { ...p, params: { ...(p.params ?? {}), [prm.name]: String(v) } };
  }
  return { cell: c, project: p };
}

/** Runs the cell with these values and measures every saved measurement. */
async function measureCell(cell: Cell, env: Env, params: OptParam[], values: Record<string, number>, control: RunControl, transform?: (c: Circuit) => Circuit): Promise<{ metrics: Record<string, number | null>; ok: boolean; error?: string }> {
  const next = withValues(cell, env.project, params, values);
  const nextEnv: Env = { ...env, project: { ...next.project, cells: next.project.cells.map((c) => (c.id === cell.id ? next.cell : c)) } };
  const matrix = resolveMatrix(cell.specs?.matrix, env.pdk, next.cell);
  const sim = { ...specSim(next.cell, { ...matrix, sweep: false, mc: 0 }), sweep: undefined, mc: undefined };
  const out = await runAnalyses(next.cell, nextEnv, { corner: env.project.corner, sim, control, ...(transform ? { transform } : {}) });
  if (!out.ok) return { metrics: {}, ok: false, error: out.message };
  const measured = measureAll(cell.specs?.measurements ?? [], contextOf(out.plots, sim, sourcesOf(next.cell, nextEnv)));
  const metrics: Record<string, number | null> = {};
  for (const m of cell.specs?.measurements ?? []) metrics[m.name] = measured[m.id]?.value ?? null;
  return { metrics, ok: true };
}

function applyValues(cell: Cell, params: OptParam[], values: Record<string, number>) {
  const projectVars: Record<string, string> = {};
  actions.edit((c) => {
    if (c.id !== cell.id) return c;
    let next = c;
    for (const p of params) {
      const v = values[p.name];
      if (v === undefined) continue;
      const text = String(Number(v.toPrecision(6)));
      if (p.kind === "deviceParam" && p.partRef && p.paramKey) {
        const key = p.paramKey;
        next = {
          ...next,
          parts: next.parts.map((part) => {
            if (part.name !== p.partRef) return part;
            const exprs = part.paramExprs ? { ...part.paramExprs } : undefined;
            if (exprs) delete exprs[key];
            return { ...part, params: { ...(part.params ?? {}), [key]: Number(text) }, ...(exprs ? { paramExprs: exprs } : {}) };
          }),
        };
      } else if (next.params && p.name in next.params) next = { ...next, params: { ...next.params, [p.name]: text } };
      else projectVars[p.name] = text;
    }
    return next;
  });
  if (Object.keys(projectVars).length) {
    const project = useApp.getState().project;
    actions.setProjectParams({ ...(project?.params ?? {}), ...projectVars });
  }
  actions.toast(`Applied ${params.map((p) => `${p.name} = ${eng(values[p.name], "", 4)}`).join(", ")}`);
}

const probe = (device?: string, net?: string) => {
  if (device) highlightDevice(device.split("/")[0]);
  else if (net) highlightNet(net);
};

// ---------- small charts ----------

function ConvergencePlot(props: { history: OptHistoryPoint[] }) {
  const W = 420;
  const H = 150;
  const pad = { l: 46, r: 10, t: 14, b: 24 };
  const pts = props.history;
  if (pts.length < 2) return null;
  // Symmetric log scale so large penalties and small feasible costs both read.
  const sl = (v: number) => Math.sign(v) * Math.log10(1 + Math.abs(v) * 100);
  const ys = pts.flatMap((p) => [sl(p.cost), sl(p.bestCost)]).filter(Number.isFinite);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  const sx = (i: number) => pad.l + ((i - 1) / Math.max(pts.length - 1, 1)) * (W - pad.l - pad.r);
  const sy = (v: number) => H - pad.b - ((sl(v) - y0) / (y1 - y0 || 1)) * (H - pad.t - pad.b);
  const best = pts.map((p, i) => `${i ? "L" : "M"}${sx(p.eval).toFixed(1)},${sy(p.bestCost).toFixed(1)}`).join(" ");
  const firstFeasible = pts.find((p) => p.feasible);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: W, display: "block" }} role="img" aria-label="Optimizer convergence">
      <text x={pad.l} y={10} fontSize={10} fontWeight={600} fill="var(--ink)">Cost per simulation (best so far)</text>
      <line x1={pad.l} y1={H - pad.b} x2={W - pad.r} y2={H - pad.b} stroke="var(--line)" />
      <line x1={pad.l} y1={pad.t} x2={pad.l} y2={H - pad.b} stroke="var(--line)" />
      {firstFeasible && <line x1={sx(firstFeasible.eval)} y1={pad.t} x2={sx(firstFeasible.eval)} y2={H - pad.b} stroke="var(--good)" strokeDasharray="3 3" />}
      {pts.map((p) => (
        <circle key={p.eval} cx={sx(p.eval)} cy={sy(p.cost)} r={2.2} fill={p.feasible ? "var(--good)" : "var(--error)"} opacity={0.7}>
          <title>{`#${p.eval}: cost ${p.cost.toPrecision(4)}${p.feasible ? " (all specs met)" : ""}`}</title>
        </circle>
      ))}
      <path d={best} fill="none" stroke="var(--accent)" strokeWidth={1.8} />
      <text x={(pad.l + W - pad.r) / 2} y={H - 4} fontSize={9} textAnchor="middle" fill="var(--ink-dim)">simulation #</text>
      <text x={pad.l - 4} y={pad.t + 8} fontSize={8} textAnchor="end" fill="var(--ink-dim)">high</text>
      <text x={pad.l - 4} y={H - pad.b} fontSize={8} textAnchor="end" fill="var(--ink-dim)">low</text>
      {[1, pts.length].map((n) => (
        <text key={n} x={sx(n)} y={H - pad.b + 11} fontSize={8} textAnchor="middle" fill="var(--ink-dim)">{n}</text>
      ))}
    </svg>
  );
}

function Tornado(props: { result: SensitivityResult; metric: string; onPick: (param: string) => void }) {
  const rows = buildTornadoRows(props.result, props.metric).filter((r) => r.span !== null);
  if (!rows.length) return <p className="muted">No measurable change in {props.metric}.</p>;
  const W = 460;
  const rowH = 22;
  const pad = { l: 120, r: 70, t: 24, b: 8 };
  const H = pad.t + rows.length * rowH + pad.b;
  const big = Math.max(...rows.flatMap((r) => [Math.abs(r.lowDelta ?? 0), Math.abs(r.highDelta ?? 0)]), 1e-300);
  const cx = pad.l + (W - pad.l - pad.r) / 2;
  const half = (W - pad.l - pad.r) / 2;
  const sx = (d: number) => cx + (d / big) * half;
  const nominal = rows[0].nominalMetric;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: W, display: "block" }} role="img" aria-label={`Tornado chart of ${props.metric}`}>
      <text x={pad.l} y={12} fontSize={10} fontWeight={600} fill="var(--ink)">{props.metric}{nominal !== null ? ` — nominal ${eng(nominal, "", 4)}` : ""}</text>
      <text x={W - pad.r + 4} y={12} fontSize={9} fill="var(--ink-dim)">S = %/%</text>
      <line x1={cx} y1={pad.t - 4} x2={cx} y2={H - pad.b} stroke="var(--ink-dim)" />
      {rows.map((r, i) => {
        const y = pad.t + i * rowH;
        const lo = r.lowDelta ?? 0;
        const hi = r.highDelta ?? 0;
        return (
          <g key={r.param} style={{ cursor: "pointer" }} onClick={() => props.onPick(r.param)}>
            <title>{`${r.param}: ${eng(r.lowParam, "", 4)} → ${r.lowMetric !== null ? eng(r.lowMetric, "", 4) : "—"}, ${eng(r.highParam, "", 4)} → ${r.highMetric !== null ? eng(r.highMetric, "", 4) : "—"}`}</title>
            <text x={pad.l - 6} y={y + 14} fontSize={10} textAnchor="end" fill="var(--ink)">{r.param}</text>
            <rect x={Math.min(cx, sx(lo))} y={y + 3} width={Math.max(1, Math.abs(sx(lo) - cx))} height={rowH - 7} fill="var(--warn)" opacity={0.85} rx={2} />
            <rect x={Math.min(cx, sx(hi))} y={y + 3} width={Math.max(1, Math.abs(sx(hi) - cx))} height={rowH - 7} fill="var(--accent)" opacity={0.85} rx={2} />
            <text x={W - pad.r + 4} y={y + 14} fontSize={10} fill="var(--ink-dim)">{r.normalizedSensitivity !== null ? r.normalizedSensitivity.toFixed(2) : "—"}</text>
          </g>
        );
      })}
    </svg>
  );
}

function NoiseBars(props: { report: DeviceNoiseReport }) {
  const devs = props.report.devices.filter((d) => d.sharePct > 0.05).slice(0, 16);
  const W = 460;
  const rowH = 20;
  const pad = { l: 80, r: 56, t: 22, b: 6 };
  const H = pad.t + devs.length * rowH + pad.b;
  const max = Math.max(...devs.map((d) => d.sharePct), 1e-9);
  const sw = (pct: number) => (pct / max) * (W - pad.l - pad.r);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: W, display: "block" }} role="img" aria-label="Per-device noise breakdown">
      <text x={pad.l} y={11} fontSize={10} fontWeight={600} fill="var(--ink)">Share of output noise</text>
      <rect x={W - 150} y={3} width={9} height={9} fill="var(--accent)" />
      <text x={W - 138} y={11} fontSize={9} fill="var(--ink-dim)">thermal</text>
      <rect x={W - 95} y={3} width={9} height={9} fill="var(--warn)" />
      <text x={W - 83} y={11} fontSize={9} fill="var(--ink-dim)">flicker (1/f)</text>
      {devs.map((d, i) => {
        const y = pad.t + i * rowH;
        const th = d.totalV2 > 0 ? (d.sharePct * d.thermalV2) / d.totalV2 : 0;
        const fl = d.sharePct - th;
        return (
          <g key={d.device} style={{ cursor: "pointer" }} onClick={() => probe(d.device)}>
            <title>{`${d.device}: ${d.sharePct.toFixed(1)} % — thermal ${eng(Math.sqrt(d.thermalV2), "V")} rms, flicker ${eng(Math.sqrt(d.flickerV2), "V")} rms`}</title>
            <text x={pad.l - 6} y={y + 13} fontSize={10} textAnchor="end" fill="var(--ink)">{d.device}</text>
            <rect x={pad.l} y={y + 3} width={Math.max(0.5, sw(th))} height={rowH - 6} fill="var(--accent)" rx={2} />
            <rect x={pad.l + sw(th)} y={y + 3} width={Math.max(0, sw(fl))} height={rowH - 6} fill="var(--warn)" rx={2} />
            <text x={pad.l + sw(d.sharePct) + 4} y={y + 13} fontSize={9} fill="var(--ink-dim)">{d.sharePct.toFixed(1)} %</text>
          </g>
        );
      })}
    </svg>
  );
}

function MismatchBars(props: { result: MismatchResult; metric: string }) {
  const rows = (props.result.contributions[props.metric] ?? []).filter((r) => r.sigma !== null);
  if (!rows.length) return <p className="muted">No measurable change in {props.metric} from threshold mismatch.</p>;
  const W = 460;
  const rowH = 20;
  const pad = { l: 80, r: 110, t: 22, b: 6 };
  const H = pad.t + rows.length * rowH + pad.b;
  const max = Math.max(...rows.map((r) => r.share), 1e-9);
  const sw = (share: number) => (share / max) * (W - pad.l - pad.r);
  const total = props.result.total[props.metric];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: W, display: "block" }} role="img" aria-label={`Mismatch contributions to ${props.metric}`}>
      <text x={pad.l} y={11} fontSize={10} fontWeight={600} fill="var(--ink)">{props.metric}: σ {total !== null ? eng(total, "", 3) : "—"} from Vth mismatch</text>
      {rows.map((r, i) => {
        const y = pad.t + i * rowH;
        return (
          <g key={r.id} style={{ cursor: "pointer" }} onClick={() => probe(r.id)}>
            <title>{`${r.id}: σVth ${eng(r.sigmaVth, "V", 3)}, ∂/∂Vth ${r.derivative !== null ? eng(r.derivative, "", 3) : "—"} per V, σ ${eng(r.sigma ?? 0, "", 3)}`}</title>
            <text x={pad.l - 6} y={y + 13} fontSize={10} textAnchor="end" fill="var(--ink)">{r.id}</text>
            <rect x={pad.l} y={y + 3} width={Math.max(0.5, sw(r.share))} height={rowH - 6} fill="var(--accent)" rx={2} />
            <text x={pad.l + sw(r.share) + 4} y={y + 13} fontSize={9} fill="var(--ink-dim)">{(r.share * 100).toFixed(1)} % · σ {eng(r.sigma ?? 0, "", 3)}</text>
          </g>
        );
      })}
    </svg>
  );
}

// ---------- shared pieces ----------

/** A notice: what went wrong, or what to know before trusting a result. */
function Note(props: { tone: "warn" | "bad" | "good"; children: React.ReactNode }) {
  return <div className={`note ${props.tone}`}><Icon name={props.tone === "good" ? "check" : "help"} size={14} /><span className="note-text">{props.children}</span></div>;
}

function ParamTable(props: { rows: TunableRow[]; setRows: (r: TunableRow[]) => void; bounds: boolean }) {
  const upd = (i: number, patch: Partial<TunableRow>) => props.setRows(props.rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  if (!props.rows.length) return <p className="muted">No design variables or transistor sizes to tune. Add cell variables or MOS devices first.</p>;
  const on = props.rows.filter((r) => r.use).length;
  return (
    <>
      <div className="sec-h">
        <span>Parameters</span><span className="n">{on} of {props.rows.length}</span>
        <span className="spacer" />
        <button className="link small" onClick={() => props.setRows(props.rows.map((r) => ({ ...r, use: on < props.rows.length })))}>{on < props.rows.length ? "Use all" : "Use none"}</button>
      </div>
      <div className="vt-params">
        <table className="data-table">
          <thead>
            <tr>
              <th>Parameter</th>
              <th className="num">Now</th>
              {props.bounds && (
                <>
                  <th className="num">Min</th>
                  <th className="num">Max</th>
                  <th>Scale</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {props.rows.map((r, i) => (
              <tr key={r.name} className={r.use ? "" : "off"}>
                <td>
                  <Switch className="lead" label={<span onClick={(e) => { if (r.partRef) { e.preventDefault(); highlightDevice(r.partRef); } }} title={r.partRef ? "Find it in the schematic" : undefined}>{r.label}</span>} checked={r.use} onChange={(use) => upd(i, { use })} aria-label={`Use ${r.name}`} />
                </td>
                <td className="num">{eng(r.initial, "", 4)}</td>
                {props.bounds && (
                  <>
                    <td className="num"><input type="number" className="vt-num" value={r.min} step="any" disabled={!r.use} onChange={(e) => upd(i, { min: Number(e.target.value) })} aria-label={`${r.name} minimum`} /></td>
                    <td className="num"><input type="number" className="vt-num" value={r.max} step="any" disabled={!r.use} onChange={(e) => upd(i, { max: Number(e.target.value) })} aria-label={`${r.name} maximum`} /></td>
                    <td>
                      <Select value={r.scale ?? "linear"} disabled={!r.use} onChange={(e) => upd(i, { scale: e.target.value as "linear" | "log" })} aria-label={`${r.name} scale`}>
                        <option value="linear">Linear</option>
                        <option value="log">Log</option>
                      </Select>
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ---------- tabs ----------

function OptimizerTab(props: { cell: Cell; env: Env; rows: TunableRow[]; setRows: (r: TunableRow[]) => void }) {
  const { cell, env } = props;
  const measurements = cell.specs?.measurements ?? [];
  const specRows = measurements.filter((m) => m.min !== undefined || m.max !== undefined);
  const [objective, setObjective] = useState<OptObjectiveKind>(specRows.length ? "max-margin" : "min-value");
  const [metric, setMetric] = useState<string>(measurements[0]?.name ?? "");
  const [method, setMethod] = useState<"hybrid" | "nelder-mead" | "powell">("hybrid");
  const [maxEvals, setMaxEvals] = useState(60);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<OptHistoryPoint[]>([]);
  const [result, setResult] = useState<OptResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const control = useRef<{ stop: boolean; run: RunControl | null }>({ stop: false, run: null });

  const chosen = props.rows.filter((r) => r.use);
  const constraints: OptSpecConstraint[] = specRows.map((m) => ({ name: m.name, ...(m.min !== undefined ? { min: m.min } : {}), ...(m.max !== undefined ? { max: m.max } : {}) }));

  const run = async () => {
    setError(null);
    setResult(null);
    setHistory([]);
    if (!chosen.length) return setError("Turn on at least one parameter to optimize.");
    if (!measurements.length) return setError("This cell has no saved measurements. Add specs in the Specs panel first.");
    control.current = { stop: false, run: runControl() };
    setBusy(true);
    try {
      const params: OptParam[] = chosen.map(({ use: _u, label: _l, ...p }) => p);
      const res = await optimizeCircuit(params, constraints, { kind: objective, targetMetric: metric }, (values) => measureCell(cell, env, params, values, control.current.run!), {
        method,
        maxEvals,
        onProgress: (_p, _b) => setHistory((h) => [...h, _p]),
        shouldStop: () => control.current.stop,
      });
      setResult(res);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const stop = () => {
    control.current.stop = true;
    control.current.run?.cancel();
  };
  const best = result?.best ?? history.reduce<OptHistoryPoint | null>((b, p) => (!b || (p.feasible && !b.feasible) || (p.feasible === b.feasible && p.cost < b.cost) ? p : b), null);
  const initial = result?.initial ?? history[0] ?? null;
  const specText = (c: OptSpecConstraint) => `${c.name}${c.min !== undefined ? ` ≥ ${eng(c.min)}` : ""}${c.max !== undefined ? ` ≤ ${eng(c.max)}` : ""}`;

  return (
    <div>
      <ParamTable rows={props.rows} setRows={props.setRows} bounds />
      <div className="sec-h"><span>Goal</span></div>
      <div className="set-grid">
        <div className="set-row">
          <span className="set-label">Objective</span>
          <span className="set-value">
            <Select value={objective} aria-label="Objective" onChange={(e) => setObjective(e.target.value as OptObjectiveKind)}>
              <option value="max-margin">Widest worst-case spec margin</option>
              <option value="feasibility">Just meet every spec</option>
              <option value="min-value">Minimize a measurement</option>
              <option value="max-value">Maximize a measurement</option>
            </Select>
          </span>
        </div>
        {(objective === "min-value" || objective === "max-value") && (
          <div className="set-row">
            <span className="set-label">Measurement</span>
            <span className="set-value">
              <Select value={metric} aria-label="Measurement" onChange={(e) => setMetric(e.target.value)}>
                {measurements.map((m) => <option key={m.id} value={m.name}>{m.name}</option>)}
              </Select>
            </span>
          </div>
        )}
        <div className="set-row" title="Hybrid: a Latin hypercube, then a simplex, then Powell">
          <span className="set-label">Method</span>
          <span className="set-value">
            <Select value={method} aria-label="Method" onChange={(e) => setMethod(e.target.value as typeof method)}>
              <option value="hybrid">Hybrid</option>
              <option value="nelder-mead">Nelder–Mead simplex</option>
              <option value="powell">Powell</option>
            </Select>
          </span>
        </div>
        <label className="set-row">
          <span className="set-label">Budget</span>
          <span className="set-value">
            <input type="number" min={5} max={2000} value={maxEvals} aria-label="Simulation budget" onChange={(e) => setMaxEvals(Math.max(5, Math.round(Number(e.target.value) || 60)))} />
            <span className="unit">runs</span>
          </span>
        </label>
      </div>
      {constraints.length > 0 ? (
        <div className="set-row vt-specs">
          <span className="set-label">Specs</span>
          <span className="vt-spec-list">{constraints.map((c) => <span key={c.name} className="tag">{specText(c)}</span>)}</span>
        </div>
      ) : (
        <Note tone="warn">No spec has limits, so only the objective is optimized. Add limits in the Specs panel to hold them.</Note>
      )}
      {error && <Note tone="bad">{error}</Note>}
      {history.length > 1 && (
        <>
          <div className="sec-h"><span>Convergence</span><span className="spacer" /><span className="muted small">{history.length} of {maxEvals} runs</span></div>
          <ConvergencePlot history={history} />
        </>
      )}
      {best && initial && (
        <>
          <div className="sec-h"><span>Best found</span>{result && <><span className="spacer" /><span className="muted small">{result.message}</span></>}</div>
          <table className="data-table">
            <thead>
              <tr><th>Quantity</th><th className="num">Start</th><th className="num">Best</th><th className="num">Spec</th></tr>
            </thead>
            <tbody>
              {Object.keys(best.values).map((k) => (
                <tr key={k}><td>{k}</td><td className="num">{eng(initial.values[k], "", 4)}</td><td className="num"><b>{eng(best.values[k], "", 4)}</b></td><td /></tr>
              ))}
              {Object.keys(best.metrics).map((k) => {
                const m = best.margins.find((x) => x.name === k);
                return (
                  <tr key={k}>
                    <td>{k}</td>
                    <td className="num">{initial.metrics[k] !== null && initial.metrics[k] !== undefined ? eng(initial.metrics[k]!, "", 4) : "—"}</td>
                    <td className="num"><b>{best.metrics[k] !== null ? eng(best.metrics[k]!, "", 4) : "—"}</b></td>
                    <td className={`num ${m ? (m.pass ? "si-good" : "si-bad") : ""}`}>{m ? (m.pass ? `pass, +${(m.margin * 100).toFixed(1)} %` : `fail, ${(m.margin * 100).toFixed(1)} %`) : ""}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      <div className="dialog-foot">
        {busy && <span className="muted small">Running {history.length} of {maxEvals}…</span>}
        <span className="spacer" />
        <button className="ghost" disabled={!best || busy} onClick={() => best && applyValues(cell, chosen, best.values)}>Apply to schematic</button>
        {busy ? <button className="ghost" onClick={stop}>Stop</button> : <button className="primary" onClick={() => void run()} disabled={!chosen.length}><Icon name="play" size={11} />Optimize</button>}
      </div>
    </div>
  );
}

function SensitivityTab(props: { cell: Cell; env: Env; rows: TunableRow[]; setRows: (r: TunableRow[]) => void }) {
  const { cell, env } = props;
  const measurements = cell.specs?.measurements ?? [];
  const [deltaPct, setDeltaPct] = useState(5);
  const [busy, setBusy] = useState<"sens" | "noise" | "mismatch" | null>(null);
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [sens, setSens] = useState<SensitivityResult | null>(null);
  const [metric, setMetric] = useState(measurements[0]?.name ?? "");
  const [error, setError] = useState<string | null>(null);
  const choices = useMemo(() => signalChoices(cell, env), [cell, env]);
  const [out, setOut] = useState(cell.sim.noise?.output ?? choices.nets[0] ?? "");
  const [inp, setInp] = useState(cell.sim.noise?.input ?? choices.sources.find((s) => !s.startsWith("supply_")) ?? choices.sources[0] ?? "");
  const [f1, setF1] = useState(cell.sim.noise?.start ?? 10);
  const [f2, setF2] = useState(cell.sim.noise?.stop ?? 1e7);
  const [noise, setNoise] = useState<DeviceNoiseReport | null>(null);
  const [mm, setMm] = useState<MismatchResult | null>(null);
  const [mmMetric, setMmMetric] = useState(measurements[0]?.name ?? "");
  const control = useRef<{ stop: boolean; run: RunControl | null }>({ stop: false, run: null });
  const mmCount = useMemo(() => {
    try {
      return mismatchDevices(toCircuit(cell, env).circuit, env.pdk).devices.length;
    } catch {
      return 0;
    }
  }, [cell, env]);

  const chosen = props.rows.filter((r) => r.use);
  const runSens = async () => {
    setError(null);
    if (!chosen.length) return setError("Turn on the parameters to perturb.");
    if (!measurements.length) return setError("This cell has no saved measurements. Add specs in the Specs panel first.");
    control.current = { stop: false, run: runControl() };
    setBusy("sens");
    try {
      const params: OptParam[] = chosen.map(({ use: _u, label: _l, ...p }) => p);
      const res = await runSensitivity(
        params.map((p) => ({ name: p.name, nominal: p.initial, min: p.min, max: p.max })),
        async (values) => (await measureCell(cell, env, params, values, control.current.run!)).metrics,
        { deltaPct, onProgress: (d, t) => setProgress([d, t]), shouldStop: () => control.current.stop },
      );
      setSens(res);
      if (!res.metrics.includes(metric)) setMetric(res.metrics[0] ?? "");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };
  const runMismatch = async () => {
    setError(null);
    if (!measurements.length) return setError("This cell has no saved measurements. Add specs in the Specs panel first.");
    if (!mmCount) return setError("This cell has no transistors at its top level to analyze. Open the cell that holds them.");
    control.current = { stop: false, run: runControl() };
    setBusy("mismatch");
    try {
      const { circuit } = toCircuit(cell, env);
      const res = await runMismatchContribution(
        circuit,
        env.pdk,
        async (shifted) => (await measureCell(cell, env, [], {}, control.current.run!, () => shifted)).metrics,
        { onProgress: (d, t) => setProgress([d, t]), shouldStop: () => control.current.stop },
      );
      setMm(res);
      if (!res.metrics.includes(mmMetric)) setMmMetric(res.metrics[0] ?? "");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };
  const runNoise = async () => {
    setError(null);
    setBusy("noise");
    try {
      const { circuit } = toCircuit(cell, env);
      const api = await backend();
      const report = await analyzeDeviceNoise({
        circuit,
        pdk: env.pdk,
        output: out,
        input: inp,
        band: [f1, f2],
        points: 20,
        corner: env.project.corner,
        ...(cell.sim.temperature !== undefined ? { temperature: cell.sim.temperature } : {}),
        run: async (netlist) => {
          const res = await api.simulate(env.pdk.id, netlist, `noise-breakdown-${Date.now()}`);
          if (!res.ok) throw new Error(res.message);
          return res.plots;
        },
      });
      setNoise(report);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const pickParam = (name: string) => {
    const r = props.rows.find((x) => x.name === name);
    if (r?.partRef) highlightDevice(r.partRef);
  };
  const stop = () => { control.current.stop = true; control.current.run?.cancel(); };
  const runButton = (which: "sens" | "mismatch" | "noise", label: string, go: () => void, disabled: boolean) =>
    busy === which && which !== "noise" ? (
      <button className="ghost small" onClick={stop}>Stop{progress ? ` (${progress[0]} of ${progress[1]})` : ""}</button>
    ) : (
      <button className="ghost small" disabled={!!busy || disabled} onClick={go}>{busy === which ? "Simulating…" : label}</button>
    );

  return (
    <div>
      {error && <Note tone="bad">{error}</Note>}
      <ParamTable rows={props.rows} setRows={props.setRows} bounds={false} />

      <div className="sec-h">
        <span>Sensitivity</span>
        <span className="spacer" />
        {runButton("sens", `Run, ${1 + 2 * chosen.length} runs`, () => void runSens(), !chosen.length)}
      </div>
      <div className="set-grid">
        <label className="set-row" title="Each parameter is moved down and up by this much">
          <span className="set-label">Perturbation</span>
          <span className="set-value">
            <input type="number" min={0.1} max={50} step={0.5} value={deltaPct} aria-label="Perturbation" onChange={(e) => setDeltaPct(Math.max(0.1, Number(e.target.value) || 5))} />
            <span className="unit">± %</span>
          </span>
        </label>
        {sens && (
          <div className="set-row">
            <span className="set-label">Metric</span>
            <span className="set-value">
              <Select value={metric} aria-label="Sensitivity metric" onChange={(e) => setMetric(e.target.value)}>
                {sens.metrics.map((m) => <option key={m} value={m}>{m}</option>)}
              </Select>
            </span>
          </div>
        )}
      </div>
      {sens && metric && (
        <div className="vt-chart" title="S is the % change of the metric per % change of the parameter. Click a bar to find the device.">
          <Tornado result={sens} metric={metric} onPick={pickParam} />
          <div className="vt-legend"><span><i style={{ background: "var(--warn)" }} />−{deltaPct} %</span><span><i style={{ background: "var(--accent)" }} />+{deltaPct} %</span></div>
        </div>
      )}

      <div className="sec-h">
        <span>Mismatch</span>
        <span className="spacer" />
        {runButton("mismatch", `Run, ${1 + 2 * mmCount} runs`, () => void runMismatch(), !mmCount)}
      </div>
      {mm ? (
        <>
          <div className="set-grid">
            <div className="set-row">
              <span className="set-label">Metric</span>
              <span className="set-value">
                <Select value={mmMetric} aria-label="Mismatch metric" onChange={(e) => setMmMetric(e.target.value)}>
                  {mm.metrics.map((m) => <option key={m} value={m}>{m}</option>)}
                </Select>
              </span>
            </div>
            <div className="set-row" title="±σ(Vth) = AVt / √(W·L·m)">
              <span className="set-label">AVt</span>
              <span className="set-value vt-avt">{avtSources(mm.devices).map((a, i) => <span key={a.device} data-avt={a.device} title={a.detail}>{i ? ", " : ""}{a.text}</span>)}</span>
            </div>
          </div>
          {mmMetric && <div className="vt-chart" title="Share of the metric's mismatch variance per transistor. Click a bar to find the device."><MismatchBars result={mm} metric={mmMetric} /></div>}
          <Note tone="warn">
            Linear and threshold-only. Confirm the total with Monte Carlo runs (Specs → Conditions) before signing off.
            {mm.skipped.length ? ` Transistors inside blocks are left out (${mm.skipped.slice(0, 6).join(", ")}${mm.skipped.length > 6 ? ", …" : ""}); open the block to analyze them.` : ""}
          </Note>
        </>
      ) : null}

      <div className="sec-h">
        <span>Noise by device</span>
        <span className="spacer" />
        {runButton("noise", "Analyze", () => void runNoise(), !out || !inp || !(f2 > f1))}
      </div>
      <div className="set-grid">
        <div className="set-row">
          <span className="set-label">Output net</span>
          <span className="set-value">
            <Select value={out} aria-label="Output net" onChange={(e) => setOut(e.target.value)}>
              {choices.nets.map((n) => <option key={n} value={n}>{n}</option>)}
            </Select>
          </span>
        </div>
        <div className="set-row">
          <span className="set-label">Input source</span>
          <span className="set-value">
            <Select value={inp} aria-label="Input source" onChange={(e) => setInp(e.target.value)}>
              {choices.sources.map((n) => <option key={n} value={n}>{n}</option>)}
            </Select>
          </span>
        </div>
        <label className="set-row">
          <span className="set-label">From</span>
          <span className="set-value"><input type="number" min={1e-3} step="any" value={f1} aria-label="Band start" onChange={(e) => setF1(Number(e.target.value) || 10)} /><span className="unit">Hz</span></span>
        </label>
        <label className="set-row">
          <span className="set-label">To</span>
          <span className="set-value"><input type="number" min={1} step="any" value={f2} aria-label="Band end" onChange={(e) => setF2(Number(e.target.value) || 1e7)} /><span className="unit">Hz</span></span>
        </label>
      </div>
      {noise && (
        <>
          <div className="figures">
            <div className="figure"><span>Output noise</span><b>{eng(noise.totalRms, "V")} rms</b></div>
            {noise.inputReferredRms !== undefined && <div className="figure"><span>Input-referred</span><b>{eng(noise.inputReferredRms, "V")} rms</b></div>}
            <div className="figure"><span>Band</span><b>{eng(noise.band[0], "Hz")} – {eng(noise.band[1], "Hz")}</b></div>
            <div className="figure"><span>From</span><b>{noise.source === "ngspice" ? "ngspice" : "Physical estimate"}</b></div>
          </div>
          <div className="vt-chart"><NoiseBars report={noise} /></div>
        </>
      )}
    </div>
  );
}

const SEVERITY_LABEL: Record<LintSeverity, string> = { error: "Errors", warning: "Warnings", info: "Notes" };
const SEVERITY_TONE: Record<LintSeverity, string> = { error: "si-bad", warning: "si-warn", info: "" };

function SoaTab(props: { cell: Cell; env: Env }) {
  const { cell, env } = props;
  const sim = useApp((s) => s.sim);
  const [report, setReport] = useState<AnalogLintReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState("");

  const lint = (plots: Parameters<typeof lintInputFromPlots>[2], from: string) => {
    const { circuit } = toCircuit(cell, env);
    const input = plots.length ? lintInputFromPlots(circuit, env.pdk, plots) : {};
    const layout = currentLayout();
    const ports = cell.parts.filter((p) => p.kind === "pin" && p.name).map((p) => p.name.toLowerCase());
    setReport(runAnalogLint({ circuit, pdk: env.pdk, ...input, layout, options: { ports } }));
    setSource(`${from}${layout ? " + layout" : ""}`);
  };
  const useLatest = () => {
    setError(null);
    try {
      const plots = sim.cellId === cell.id ? sim.plots : [];
      lint(plots, plots.length ? `latest results${sim.stale ? " (out of date)" : ""}` : "schematic only (no results yet)");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const simulateAndLint = async () => {
    setError(null);
    setBusy(true);
    try {
      const out = await runAnalyses(cell, env, { corner: env.project.corner, sim: { ...cell.sim, op: true, sweep: undefined, mc: undefined } });
      if (!out.ok) throw new Error(out.message);
      // With a transient in the same run the netlist leaves out the devices' operating points
      // (to keep the waveforms small), so the currents the SOA, EM and IR-drop checks need come
      // from an operating point of its own.
      let plots = out.plots;
      if (cell.sim.tran) {
        const op = await runAnalyses(cell, env, { corner: env.project.corner, sim: { ...cell.sim, op: true, tran: false, dc: undefined, ac: undefined, noise: undefined, stb: undefined, sp: undefined, hb: undefined, pz: undefined, tranNoise: undefined, sweep: undefined, mc: undefined } });
        if (op.ok) plots = [...op.plots, ...out.plots.filter((p) => !/operating point/i.test(p.name))];
      }
      lint(plots, "fresh operating point" + (cell.sim.tran ? " + transient" : ""));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const groups: LintSeverity[] = ["error", "warning", "info"];
  const row = (f: AnalogLintFinding) => (
    <li key={f.id} className={`vt-finding${f.device || f.net ? " clickable" : ""}`} onClick={() => probe(f.device, f.net)}>
      <div className="vt-finding-head">
        <span className="tag">{f.category.toUpperCase()}</span>
        <b>{f.device ?? f.net}</b>
        <span className="spacer" />
        {f.value !== undefined && f.limit !== undefined && <span className="vt-finding-val">{eng(f.value, f.unit ?? "", 3)} of {eng(f.limit, f.unit ?? "", 3)}</span>}
      </div>
      <div>{f.message}</div>
      <div className="muted small">{f.fix}</div>
    </li>
  );
  return (
    <div>
      {error && <Note tone="bad">{error}</Note>}
      {!report && (
        <p className="muted" title={`Gate-oxide and junction stress against each device's ${env.pdk.manifest.name} rating (DC point and transient peaks), current-mirror and differential-pair matching, bulk ties, floating gates, self-biased loops without startup, and, with a layout, metal electromigration and the supply nets' static IR drop.`}>
          Check the devices' safe operating area, matching and bias against the {env.pdk.manifest.name} ratings.
        </p>
      )}
      {report && (
        <>
          <div className="vt-sum">
            <b className={report.summary.errors ? "si-bad" : "si-good"}>{report.summary.errors ? `${report.summary.errors} ${report.summary.errors === 1 ? "error" : "errors"}` : "No errors"}</b>
            <span>{report.summary.warnings} warnings · {report.summary.infos} notes</span>
            <span className="spacer" />
            <span className="muted small">{report.checked.devices} devices, {source}</span>
          </div>
          {!report.checked.dc && <Note tone="warn">No operating point, so voltage stress was not checked. Use Simulate and lint.</Note>}
          {report.findings.length === 0 && <Note tone="good">No analog issues found.</Note>}
          {groups.map((g) => {
            const items = report.findings.filter((f) => f.severity === g);
            if (!items.length) return null;
            return (
              <div key={g}>
                <div className={`sec-h ${SEVERITY_TONE[g]}`}><span>{SEVERITY_LABEL[g]}</span><span className="n">{items.length}</span></div>
                <ul className="vt-findings">{items.map(row)}</ul>
              </div>
            );
          })}
          {report.irDrop && <IrDropTable report={report.irDrop} />}
        </>
      )}
      <div className="dialog-foot">
        <button className="ghost" disabled={busy} onClick={useLatest}>Lint latest results</button>
        <button className="primary" disabled={busy} onClick={() => void simulateAndLint()}><Icon name="play" size={11} />{busy ? "Simulating…" : "Simulate and lint"}</button>
      </div>
    </div>
  );
}

/** Static IR drop per supply net: current drawn, worst drop and where, against the limit. */
function IrDropTable(props: { report: NonNullable<AnalogLintReport["irDrop"]> }) {
  const { report } = props;
  return (
    <div data-lint="ir-drop">
      <div className="sec-h"><span>Static IR drop</span><span className="spacer" /><span className="muted small">{report.summary}</span></div>
      {report.nets.length > 0 && (
        <table className="data-table">
          <thead>
            <tr><th>Net</th><th className="num">Current</th><th className="num">Worst drop</th><th>At</th><th className="num">Limit</th><th className="num">R from pins</th></tr>
          </thead>
          <tbody>
            {report.nets.map((n) => (
              <tr key={n.net} data-ir-net={n.net} className={`clickable${n.ok ? "" : " bad"}`} onClick={() => probe(n.worstAt.device, n.net)}>
                <td>{n.net}</td>
                <td className="num">{eng(n.current, "A", 3)}</td>
                <td className="num">{eng(n.worstDrop, "V", 3)}</td>
                <td>{n.worstAt.device ?? n.worstAt.shape}</td>
                <td className="num">{eng(n.limit, "V", 3)}</td>
                <td className="num">{eng(n.resistance, "Ω", 3)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {report.skipped.map((s) => <Note key={s.net} tone="warn">{s.reason}</Note>)}
    </div>
  );
}

// ---------- the modal body ----------

export function VerificationToolsBody(props: { initialTab?: VerificationTab; onClose?: () => void } = {}) {
  useApp((s) => s.project);
  useApp((s) => s.cellId);
  const d = derived();
  const [tab, setTab] = useState<VerificationTab>(props.initialTab ?? "optimizer");
  const discovered = useMemo(() => (d ? discoverParams(d.cell, d.env) : []), [d?.cell, d?.env]);
  const [rows, setRows] = useState<TunableRow[] | null>(null);
  if (!d) return <p className="muted">Open a project first.</p>;
  const pdk: Pdk = d.env.pdk;
  // Keep the user's choices and bounds while the discovered set is the same.
  const current = rows && rows.length === discovered.length && rows.every((r, i) => r.name === discovered[i].name) ? rows : discovered;

  return (
    <div className="verification-tools">
      <div className="vt-tabs">
        <div className="seg" role="tablist" aria-label="Verification tool">
          <button role="tab" className={tab === "optimizer" ? "on" : ""} onClick={() => setTab("optimizer")}>Optimizer</button>
          <button role="tab" className={tab === "sensitivity" ? "on" : ""} onClick={() => setTab("sensitivity")}>Sensitivity &amp; noise</button>
          <button role="tab" className={tab === "soa" ? "on" : ""} onClick={() => setTab("soa")}>SOA &amp; analog lint</button>
        </div>
        <span className="tag" title={`${pdk.manifest.name}, corner ${d.env.project.corner}`}>{d.cell.name} · {d.env.project.corner}</span>
      </div>
      {tab === "optimizer" && <OptimizerTab cell={d.cell} env={d.env} rows={current} setRows={setRows} />}
      {tab === "sensitivity" && <SensitivityTab cell={d.cell} env={d.env} rows={current} setRows={setRows} />}
      {tab === "soa" && <SoaTab cell={d.cell} env={d.env} />}
    </div>
  );
}
