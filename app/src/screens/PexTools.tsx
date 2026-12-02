// The parasitic-aware sections of the PEX drawer (LayoutPanels.tsx, PexPanel): the extraction
// mode, the transistors' layout-dependent effects, the foundry extraction with Magic, IR drop
// and electromigration with their hotspots, the hierarchy's view configuration, and pre vs
// post-layout across corners with the waveform overlay. State and actions: model/pex-tools.ts.

import { useMemo, type ReactNode } from "react";
import { formatVolts } from "../../../core/ir-drop.ts";
import { magicPexAvailable } from "../../../core/signoff.ts";
import { blockViewRows, describeViewConfig, VIEW_CHOICE_LABEL, type ViewChoice } from "../../../core/model/view-config.ts";
import type { PexResult } from "../../../core/pex.ts";
import { currentHeat, pexTools, usePexTools, type PexMode } from "../model/pex-tools.ts";
import { currentLayout, useLayout } from "../model/layout-store.ts";
import { currentCell, derived, useApp } from "../store.ts";
import { usePdk } from "./LayoutPanels.tsx";
import { eng } from "../../../core/format.ts";
import { netBudgets } from "../../../core/pex-budget.ts";
import { activeCalibration, pexBudget, specDefsOf, usePexBudget } from "../model/pex-budget-store.ts";
import { Select } from "../ui/Select.tsx";

const num = (x: number, p = 3) => Number(x.toPrecision(p)).toString();

/** Lumped or distributed extraction. */
export function PexModeSelect() {
  const mode = usePexTools((s) => s.mode);
  return (
    <div className="si-kv" title="Lumped: one node per net. Distributed: an RC network along the wires and vias, reduced to the nodes that matter.">
      <span>Model</span>
      <Select value={mode} data-layout="pex-mode" onChange={(e) => pexTools.setMode(e.target.value as PexMode)}>
        <option value="lumped">Lumped per net</option>
        <option value="distributed">Distributed RC</option>
      </Select>
    </div>
  );
}

/** Network size of a distributed extraction, and its layout-dependent effects. */
export function PexDetails({ pex }: { pex: PexResult }) {
  const lde = pex.lde ?? [];
  return (
    <>
      {pex.network && (
        <p className="muted small" data-layout="pex-network">
          Distributed RC: {pex.network.reduce((a, n) => a + n.nodes, 0)} nodes and {pex.network.reduce((a, n) => a + n.resistors, 0)} resistors after reduction, from a {pex.network.reduce((a, n) => a + n.meshNodes, 0)}-node mesh.
        </p>
      )}
      {(pex.overlap?.length ?? 0) > 0 && <p className="muted small">Overlap between layers: {pex.overlap!.length} net pair{pex.overlap!.length === 1 ? "" : "s"} (in the coupled nets below).</p>}
      {lde.length > 0 && (
        <details className="si-details" data-layout="lde">
          <summary title="Values are written only where the device's model template accepts sa/sb/sd; others are measured for review.">Layout-dependent effects ({lde.length} transistor{lde.length === 1 ? "" : "s"})</summary>
          <table className="si-table">
            <thead><tr><th>Device</th><th className="num">SA</th><th className="num">SB</th><th className="num">SD</th><th className="num">Well edge</th><th>Written</th></tr></thead>
            <tbody>
              {lde.map((l) => (
                <tr key={l.device} title={`${l.fingers} finger${l.fingers === 1 ? "" : "s"}${l.sharedDiffusion ? "" : " in separate diffusions (effective SA/SB written)"}; SCA ${num(l.sca)}, SCB ${num(l.scb)}, SCC ${num(l.scc)}`}>
                  <td>{l.schematic ?? l.device}</td>
                  <td className="num">{num(l.sa)} µm</td>
                  <td className="num">{num(l.sb)} µm</td>
                  <td className="num">{l.sd ? `${num(l.sd)} µm` : "—"}</td>
                  <td className="num">{l.wellEdge !== undefined ? `${num(l.wellEdge)} µm ${l.inWell ? "in" : "out"}` : "—"}</td>
                  <td>{Object.keys(l.written).length ? Object.keys(l.written).join(", ") : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </>
  );
}

/** The foundry extraction (Magic) and adopting its netlist as a view. */
export function SignoffPexSection() {
  const pdk = usePdk();
  const s = usePexTools((x) => x.signoffPex);
  const busy = usePexTools((x) => x.signoffPexBusy);
  const cellId = useApp((x) => x.cellId);
  const layout = useLayout((st) => currentLayout(st));
  if (!pdk) return null;
  const mine = s && s.cellId === cellId ? s : null;
  const available = magicPexAvailable(pdk);
  return (
    <div className="si-card" data-layout="signoff-pex">
      <div className="si-card-head">
        <span>Foundry PEX</span>
        <span className="spacer" />
        {available && (
          <button className="ghost small" data-layout="run-signoff-pex" disabled={busy} onClick={() => void pexTools.runSignoffPex()}>
            {busy ? "Extracting…" : "Run"}
          </button>
        )}
      </div>
      {!available && <p className="muted small">No Magic PEX setup for this PDK.</p>}
      {mine?.pex && (
        <div className="si-bar">
          <button className="ghost small" data-layout="adopt-signoff-pex" onClick={() => pexTools.adoptSignoffPex()}>Adopt view</button>
        </div>
      )}
      {mine && (
        <>
          <p className={`small ${mine.report.status === "ran" ? "" : "warn"}`}>{mine.report.summary}{mine.layout !== layout ? " (the layout has changed since)" : ""}</p>
          {mine.report.fix && <p className="muted small">{mine.report.fix}</p>}
          {mine.pex && <details className="si-details"><summary>Magic's netlist ({mine.pex.ports.join(", ")})</summary><pre className="si-pre">{mine.pex.spice}</pre></details>}
          {mine.report.log && mine.report.status !== "ran" && <details className="si-details"><summary>Tool output</summary><pre className="si-pre">{mine.report.log}</pre></details>}
        </>
      )}
    </div>
  );
}

/** IR drop and electromigration of the supply nets, with hotspots to jump to. */
export function HeatSection() {
  const state = usePexTools((s) => s);
  const layout = useLayout((st) => currentLayout(st));
  const cellId = useApp((x) => x.cellId);
  const heat = currentHeat(state, layout, cellId);
  return (
    <div className="si-card" data-layout="heat">
      <div className="si-card-head">
        <span>IR drop &amp; EM</span>
        <span className="spacer" />
        <button className="primary small" data-layout="compute-heat" disabled={state.heatBusy} onClick={() => void pexTools.computeHeatmaps()}>
          {state.heatBusy ? "Solving…" : heat ? "Refresh" : "Solve"}
        </button>
      </div>
      <div className="si-kv" data-layout="heat-overlay">
        <span>Overlay</span>
        <div className="seg">
          <button className={state.overlay === "none" ? "on" : ""} data-layout="overlay-off" onClick={() => pexTools.setOverlay("none")}>Off</button>
          <button className={state.overlay === "ir" ? "on" : ""} data-layout="overlay-ir" onClick={() => pexTools.setOverlay("ir")}>IR</button>
          <button className={state.overlay === "em" ? "on" : ""} data-layout="overlay-em" onClick={() => pexTools.setOverlay("em")}>EM</button>
        </div>
      </div>
      {heat && (
        <>
          <div className="si-bar">
            <button className="link small" onClick={() => pexTools.zoomWorst("ir")}>Worst IR drop</button>
            {heat.em.worst && <button className="link small" onClick={() => pexTools.zoomWorst("em")}>Worst EM</button>}
          </div>
          {heat.stale && <p className="small warn">The layout has changed since; refresh to solve it again.</p>}
          <table className="si-table">
            <thead><tr><th>Net</th><th className="num">Current</th><th className="num">Worst drop</th><th className="num">Limit</th></tr></thead>
            <tbody>
              {heat.ir.nets.map((n) => (
                <tr key={n.net} className={n.ok ? "" : "warn"} onClick={() => pexTools.zoomTo(n.worstAt.x, n.worstAt.y)} title={n.message}>
                  <td>{n.net}</td>
                  <td className="num">{num(n.current * 1e3)} mA</td>
                  <td className="num">{formatVolts(n.worstDrop)}</td>
                  <td className="num">{formatVolts(n.limit)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {heat.ir.skipped.map((k) => <p key={k.net} className="muted small">{k.reason}</p>)}
          <p className={`small ${heat.em.ok ? "" : "warn"}`}>{heat.em.summary}</p>
          {heat.em.fix && <p className="muted small">Fix: {heat.em.fix}</p>}
          {[...heat.em.violations, ...heat.em.warnings].slice(0, 8).map((h) => (
            <div key={`${h.kind}${h.id}`} className="si-line" style={{ cursor: "pointer" }} onClick={() => pexTools.zoomTo(h.x, h.y)}>
              {h.utilization > 1 ? "✖" : "⚠"} {h.layer} {h.kind === "via" ? "cluster" : h.id} on {h.net}: {num(h.value)} {h.kind === "wire" ? "mA/µm" : "mA/cut"} ({Math.round(h.utilization * 100)} %)
            </div>
          ))}
          <p className="muted small">Limits: {heat.em.source}.</p>
        </>
      )}
    </div>
  );
}

/** Which view each block is simulated with, from one table. */
export function ViewConfigSection() {
  const config = usePexTools((s) => s.viewConfig);
  const cellId = useApp((s) => s.cellId);
  const project = useApp((s) => s.project);
  const rows = useMemo(() => {
    const d = derived();
    return d && project ? blockViewRows(d.cell, project, config[d.cell.id] ?? {}) : [];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, cellId, project]);
  if (!rows.length) return null;
  const mine = cellId ? config[cellId] ?? {} : {};
  return (
    <div className="si-card" data-layout="view-config">
      <div className="si-card-head"><span>Block views</span></div>
      <table className="si-table">
        <thead><tr><th>Instance</th><th>Cell</th><th>View</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.part}>
              <td>{r.instance}</td>
              <td>{r.cellName}</td>
              <td>
                <Select value={r.choice} data-view-instance={r.instance} onChange={(e) => pexTools.setViewChoice(`inst:${r.instance}`, e.target.value === r.drawn ? null : (e.target.value as ViewChoice))}>
                  {r.available.map((c) => <option key={c} value={c}>{VIEW_CHOICE_LABEL[c]}{c === r.drawn ? " (schematic's)" : ""}</option>)}
                </Select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">{describeViewConfig(rows)}</p>
      {Object.keys(mine).length > 0 && (
        <div className="si-bar">
          <button className="ghost small" onClick={() => pexTools.applyViewConfigToSchematic()}>Apply to the schematic</button>
          <button className="link small" onClick={() => pexTools.clearViewConfig()}>Reset</button>
        </div>
      )}
    </div>
  );
}

/** Pre vs post per corner, worst corner per measurement, and the waveform overlay. */
export function CornersSection({ children }: { children?: ReactNode }) {
  const corners = usePexTools((s) => s.corners);
  const busy = usePexTools((s) => s.cornersBusy);
  const all = usePexTools((s) => s.allCorners);
  const waves = usePexTools((s) => s.waves);
  const cellId = useApp((s) => s.cellId);
  const mine = corners && corners.cellId === cellId ? corners.result : null;
  return (
    <div data-layout="pre-post-corners">
      <label className="si-kv">
        <span>All corners</span>
        <input type="checkbox" checked={all} onChange={(e) => pexTools.setAllCorners(e.target.checked)} />
      </label>
      {children}
      {(busy || (waves && waves.cellId === cellId)) && (
        <div className="si-bar">
          {busy && <span className="muted small">{busy.done}/{busy.total} runs</span>}
          {waves && waves.cellId === cellId && <button className="ghost small" data-layout="overlay-waves" onClick={() => void pexTools.overlayPrePostWaves()}>Overlay pre/post waveforms</button>}
        </div>
      )}
      {mine && mine.corners.length > 0 && (
        <>
          <p className="small">{mine.summary}</p>
          <table className="si-table" data-layout="corner-table">
            <thead>
              <tr>
                <th>Measurement</th>
                {mine.corners.map((c) => <th key={c.corner} className="num">{c.label}</th>)}
                <th className="num">Worst</th>
              </tr>
            </thead>
            <tbody>
              {mine.measurements.map((m) => (
                <tr key={m.name} className={m.worseIn.length ? "warn" : ""}>
                  <td>{m.name}</td>
                  {mine.corners.map((c) => {
                    const v = m.byCorner[c.corner];
                    return <td key={c.corner} className="num" title={v ? `pre ${v.pre.toPrecision(4)} → post ${v.post.toPrecision(4)}` : ""}>{v && Number.isFinite(v.pct) ? `${v.pct >= 0 ? "+" : ""}${v.pct.toFixed(1)} %` : "—"}</td>;
                  })}
                  <td className="num">{m.worseIn.length ? `${Number.isFinite(m.worstPct) ? m.worstPct.toFixed(1) : "∞"} % @ ${mine.corners.find((c) => c.corner === m.worstCorner)?.label ?? m.worstCorner}` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

/** The Live Spec Budget block of the PEX drawer: per-net remaining budget, Calibrate, Clear, Auto-verify. */
export function SpecBudgetSection() {
  const st = usePexBudget();
  const project = useApp((s) => s.project);
  void project;
  const cell = currentCell();
  const cal = activeCalibration(st);
  const rows = cal ? netBudgets(cal, st.report, st.snapshot?.snap) : [];
  const busy = st.calibrating;
  const fmtBudget = (v: number | null, unit: string) => (v === null ? "—" : eng(v, unit, 3));
  return (
    <div className="si-card" data-layout="spec-budget-section">
      <div className="si-card-head">
        <span>Live spec budget</span>
        <span className="spacer" />
        <button className="primary small" data-layout="budget-calibrate" disabled={!!busy || !specDefsOf(cell).length} onClick={() => void pexBudget.calibrate()} title={specDefsOf(cell).length ? "Measure each spec's sensitivity to the critical nets' parasitics" : "Give the cell's specs a min or max first (Specs panel)"}>
          {busy ? `Calibrating ${busy.done}/${busy.total}` : cal ? "Recalibrate" : "Calibrate"}
        </button>
      </div>
      <div className="si-bar">
        <button className="ghost small" disabled={!cal} onClick={() => pexBudget.clear()}>Clear</button>
        <button className="ghost small" disabled={!cal || st.verifying} onClick={() => void pexBudget.verifyNow()}>{st.verifying ? "Verifying…" : "Verify now"}</button>
        <label className="si-check inline small"><input type="checkbox" checked={st.autoVerify} disabled={!cal} onChange={(e) => pexBudget.setAutoVerify(e.target.checked)} /> Auto-verify</label>
        <label className="si-check inline small"><input type="checkbox" data-layout="budget-strip-toggle" checked={st.stripForced} onChange={(e) => pexBudget.setStripForced(e.target.checked)} /> Show strip</label>
      </div>
      {rows.length > 0 && (
        <table className="si-table" data-layout="budget-table">
          <thead><tr><th>Net</th><th className="num">C left</th><th>Limited by</th><th className="num">R left</th><th>Limited by</th><th className="num">ΔC since</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.net} onClick={() => pexBudget.probeDriver(r.net)} style={{ cursor: "pointer" }} title="Click to probe the net">
                <td>{r.net}</td>
                <td className={`num${r.capBudgetF !== null && r.capBudgetF <= 0 ? " si-bad" : ""}`}>{fmtBudget(r.capBudgetF, "F")}</td>
                <td>{r.limitingSpec ?? "—"}</td>
                <td className={`num${r.resBudgetOhm !== null && r.resBudgetOhm <= 0 ? " si-bad" : ""}`}>{fmtBudget(r.resBudgetOhm, "Ω")}</td>
                <td>{r.limitingSpecR ?? "—"}</td>
                <td className="num">{r.deltaC ? eng(r.deltaC, "F", 2) : "0"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {cal && <p className="muted small">Calibrated with {cal.simulations} simulations on {cal.nets.length} nets{cal.couplings.length ? ` and ${cal.couplings.length} couplings` : ""}; holds until the schematic or the specs change.</p>}
      {st.error && <p className="si-bad small">{st.error}</p>}
    </div>
  );
}
