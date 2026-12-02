// The live spec budget strip under the layout toolbar: the tightest specs estimated from the
// cell's calibration as the layout is edited (green ok, amber tight, red at risk; "est." until
// SPICE verifies them), the worst differential-pair / symmetry mismatch, the supply IR / EM
// badge, Calibrate and Auto-verify. Shown only when the cell has a calibration or matched nets,
// or when the PEX drawer turns it on. State and actions: model/pex-budget-store.ts.

import { useEffect, type CSSProperties } from "react";
import { eng } from "../../../core/format.ts";
import { formatSpecValue, type RiskStatus, type SpecRisk } from "../../../core/pex-budget.ts";
import { activeCalibration, budgetRelevant, pexBudget, specDefsOf, startPexBudget, usePexBudget } from "../model/pex-budget-store.ts";
import { currentLayout, useLayout } from "../model/layout-store.ts";
import { actions, currentCell, useApp } from "../store.ts";

const TONE: Record<RiskStatus, { fg: string; bg: string; label: string }> = {
  ok: { fg: "var(--good)", bg: "var(--good-soft)", label: "ok" },
  tight: { fg: "var(--warn)", bg: "var(--warn-soft)", label: "tight" },
  risk: { fg: "var(--error)", bg: "var(--error-soft)", label: "at risk" },
};

const pill = (status: RiskStatus): CSSProperties => ({
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  borderRadius: 6,
  padding: "2px 8px",
  fontSize: 12,
  fontWeight: 600,
  color: TONE[status].fg,
  background: TONE[status].bg,
  border: "none",
  cursor: "pointer",
  whiteSpace: "nowrap",
});

/** How much of the spec's margin is used: a small bar inside the pill. */
function MarginBar({ s }: { s: SpecRisk }) {
  const used = s.marginPct === null ? 0 : Math.min(1, Math.max(0, 1 - s.marginPct / 0.5));
  return (
    <span aria-hidden style={{ display: "inline-block", width: 34, height: 4, borderRadius: 2, background: "color-mix(in srgb, currentColor 22%, transparent)", overflow: "hidden" }}>
      <span style={{ display: "block", width: `${Math.round(used * 100)}%`, height: "100%", background: "currentColor" }} />
    </span>
  );
}

function SpecPill({ s }: { s: SpecRisk }) {
  const driver = s.topDrivers[0];
  const limit = [s.min !== undefined ? `min ${formatSpecValue(s.min, s.unit)}` : "", s.max !== undefined ? `max ${formatSpecValue(s.max, s.unit)}` : ""].filter(Boolean).join(", ");
  const title = `${s.name}: ${s.verified ? "measured" : "estimated"} ${formatSpecValue(s.predicted, s.unit)} (${limit}; ${formatSpecValue(s.base, s.unit)} when ${s.verified ? "verified" : "calibrated"}).${driver ? ` Moved most by ${driver.kind === "Cc" ? `the coupling ${driver.net}–${driver.other}` : `${driver.kind} on ${driver.net}`}: click to probe it.` : ""}${s.status !== "ok" ? " Shorten or widen that net's wiring, or move it away from its neighbours, then verify." : ""}`;
  return (
    <button type="button" style={pill(s.status)} data-spec-risk={s.name} data-status={s.status} title={title} onClick={() => driver && pexBudget.probeDriver(driver.net)}>
      <span>{s.name}</span>
      <span>{s.verified ? "" : "est. "}{formatSpecValue(s.predicted, s.unit)}</span>
      <MarginBar s={s} />
    </button>
  );
}

export function SpecBudgetBar() {
  const layout = useLayout((s) => currentLayout(s));
  const cellId = useApp((s) => s.cellId);
  const project = useApp((s) => s.project);
  const st = usePexBudget();
  useEffect(() => startPexBudget(), []);
  // Reads the store and the open cell; re-evaluated whenever either changes.
  void project;
  void cellId;
  if (!layout || !budgetRelevant()) return null;
  const cal = activeCalibration(st);
  const cell = currentCell();
  const hasSpecs = specDefsOf(cell).length > 0;
  const specs = st.report?.specs.filter((s) => s.min !== undefined || s.max !== undefined).slice(0, 3) ?? [];
  const mm = st.mismatch?.alerts[0] ?? null;
  const pairs = st.mismatch?.pairs.length ?? 0;
  const supply = st.supply;
  const busy = st.calibrating && st.calibrating.cellId === cellId ? st.calibrating : null;
  return (
    <div className="si-routebar" data-layout="spec-budget" role="status" aria-label="Live spec budget" style={{ flexWrap: "wrap", gap: 8 }}>
      <span className="muted small" title="Specs estimated from the layout's parasitics as you edit (core/pex-budget.ts)">Spec budget</span>
      {cal ? (
        specs.length ? specs.map((s) => <SpecPill key={s.name} s={s} />) : <span className="muted small">{st.snapshot ? "No limited spec measured." : "Estimating…"}</span>
      ) : (
        <span className="muted small">{hasSpecs ? "Not calibrated: Calibrate to estimate the specs live." : "Give the specs a min or max to budget them."}</span>
      )}
      {pairs > 0 && (
        mm ? (
          <button type="button" style={pill("risk")} data-layout="mismatch-chip" title={`${mm.message} ${mm.fix ?? ""}`} onClick={() => pexBudget.probeDriver(mm.cA >= mm.cB ? mm.a : mm.b)}>
            {mm.capFlagged ? `ΔC ${eng(mm.dC, "F", 2)}` : `ΔR ${eng(mm.dR, "Ω", 2)}`} {mm.a}/{mm.b}
          </button>
        ) : (
          <span style={{ ...pill("ok"), cursor: "default" }} data-layout="mismatch-chip" title={st.mismatch?.pairs.map((p) => p.message).join("\n")}>
            {pairs} matched pair{pairs === 1 ? "" : "s"} balanced
          </span>
        )
      )}
      {supply ? (
        <span style={{ ...pill(supply.status), cursor: "default" }} data-layout="supply-chip" title={supply.message}>{supply.label}</span>
      ) : cal ? (
        <button type="button" className="ghost small" data-layout="supply-chip" title="Run the operating point once to watch the supply IR drop and EM as you edit the rails" onClick={() => void pexBudget.cacheCurrents().catch((e: unknown) => actions.toast(e instanceof Error ? e.message : String(e)))}>IR/EM</button>
      ) : null}
      {st.previewWarnings.length > 0 && <span className="si-warn small" data-layout="spec-preview">{st.previewWarnings[0]}</span>}
      <span className="spacer" />
      {hasSpecs && (
        <button type="button" className="ghost small" data-layout="spec-calibrate" disabled={!!busy} title="Simulate the post-layout specs once per critical net with its C, R and coupling raised a little, to estimate the specs live as you edit" onClick={() => void pexBudget.calibrate()}>
          {busy ? `Calibrating ${busy.done}/${busy.total}` : cal ? "Recalibrate" : "Calibrate"}
        </button>
      )}
      {cal && (
        <label className="small" title="Re-measure the specs with SPICE when the layout has been still for 1.5 s, replacing the estimates">
          <input type="checkbox" data-layout="spec-autoverify" checked={st.autoVerify} onChange={(e) => pexBudget.setAutoVerify(e.target.checked)} /> Auto-verify{st.verifying ? "…" : ""}
        </label>
      )}
    </div>
  );
}
