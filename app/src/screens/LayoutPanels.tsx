// The layout workspace's side panels: the layer palette (left) and the check drawers (right):
// DRC with the foundry decks, LVS with sign-off LVS, PEX (with RF / EM extraction), density and
// chip finishing, and export.

import { useMemo, useState } from "react";
import { LAYER, LAYERS, layerTitle, lvsVerdictText, maskLayer, type Box, type LayerName, type LayoutCell } from "../../../core/layout.ts";
import { formatParasitic } from "../../../core/pex.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { SIGNOFF_TOOL_INFO, signoffChecks, signoffCoverageNote, type SignoffCheckInfo } from "../../../core/signoff.ts";
import { densityReport, dieAround } from "../../../core/density.ts";
import { currentLayout, layoutActions, useLayout, type LayerPreset } from "../model/layout-store.ts";
import { derived, useApp } from "../store.ts";
import { Icon } from "../ui/Icon.tsx";
import { freshFindings } from "./layout-view.ts";
import { pexTools, usePexTools, type PexTab } from "../model/pex-tools.ts";
import { RfEmSection } from "./RfEmSection.tsx";
import { CornersSection, HeatSection, PexDetails, PexModeSelect, SignoffPexSection, SpecBudgetSection, ViewConfigSection } from "./PexTools.tsx";

/** The PDK of the open project (stable while the project and PDK list do not change). */
export function usePdk(): Pdk | null {
  return useApp((s) => derived(s)?.env.pdk ?? null);
}

/** One line per sign-off check: its state, what to do next, and the tool's own output. */
export function SignoffChecks({ layout, checks }: { layout: LayoutCell; checks: SignoffCheckInfo[] }) {
  const signoff = useLayout((s) => s.signoff);
  const busy = useLayout((s) => s.signoffBusy);
  const cellId = useApp((s) => s.cellId);
  return (
    <div className="si-signoff" data-layout="signoff">
      {checks.map((c) => {
        const r = signoff[c.check]?.cellId === cellId ? signoff[c.check] : undefined;
        const running = busy.includes(c.check);
        const stale = !!r && r.layout !== layout;
        const rep = r?.report;
        const theirs = rep?.findings.filter((f) => f.foundryCell).length ?? 0;
        const count = (n: number) => `${n} ${c.kind === "lvs" ? "difference" : "violation"}${n === 1 ? "" : "s"}`;
        const found = !rep ? "" : theirs ? `${rep.findings.length - theirs ? count(rep.findings.length - theirs) : "None"} in your layout, ${theirs} inside the foundry's cells` : count(rep.findings.length);
        // Clean with the findings the package records inside the foundry's cells: a pass, and it says how many are the foundry's.
        const state = running ? "Running…" : !rep ? "Not run" : stale ? "Out of date" : rep.status === "ran" ? (rep.clean ? (theirs ? `Clean · ${theirs} the foundry's own` : "Clean") : found) : rep.status === "missing" ? "Not found" : "Stopped";
        const tone = running || !rep || stale ? "" : rep.status === "ran" && rep.clean ? "good" : "bad";
        return (
          <div key={c.check} className="si-signoff-row" data-check={c.check}>
            <div className="si-signoff-head">
              <span className="si-signoff-title" title={`Tools: ${c.tools.map((t) => SIGNOFF_TOOL_INFO[t].label).join(", ")}`}>{c.title}</span>
              <span className={`si-badge ${tone}`}>{state}</span>
              <span className="spacer" />
              <button className="ghost small" disabled={running} onClick={() => void layoutActions.runSignoff(c.check)}>{rep ? "Run again" : "Run"}</button>
            </div>
            {stale && !running && <div className="muted small">Out of date — layout changed.</div>}
            {rep?.fix && !stale && <div className="small si-signoff-fix">{rep.fix}</div>}
            {rep?.note && !stale && <div className="small muted" data-signoff-note={c.check}>{rep.note}</div>}
            {rep && rep.log && (rep.status !== "ran" || !rep.clean) && <details className="si-details"><summary>Tool output</summary><pre className="si-pre">{rep.log.slice(-20000)}</pre></details>}
          </div>
        );
      })}
    </div>
  );
}

const PRESETS: [LayerPreset, string, string][] = [
  ["all", "All", "Show every layer"],
  ["devices", "Devices", "Wells, diffusion, poly, implants, contacts and metal 1"],
  ["routing", "M1–M3", "The lower routing metals and their vias"],
  ["top", "Top / Power", "The upper metals, their vias and MIM"],
];

export function LayerPalette() {
  const visible = useLayout((s) => s.visible);
  const selectable = useLayout((s) => s.selectable);
  const usedOnly = useLayout((s) => s.usedOnly);
  const active = useLayout((s) => s.activeLayer);
  const layout = useLayout((s) => currentLayout(s));
  const pdk = usePdk();
  // The layers the package draws (a mask of its own), and those the layout uses.
  const present = useMemo(() => (pdk?.layout ? LAYERS.map((l) => l.name).filter((n) => maskLayer(pdk, n)) : undefined), [pdk]);
  const used = useMemo(() => new Set<LayerName>(layout ? [...layout.shapes.map((r) => r.layer), ...Object.values(layout.library ?? {}).flatMap((c) => c.shapes.map((r) => r.layer))] : []), [layout]);
  const rows = LAYERS.filter((l) => (!usedOnly || used.has(l.name)) && (!present || present.includes(l.name) || used.has(l.name) || l.name === "BOUNDARY"));
  // With a PDK layer map: the PDK's own layer name and mask numbers; a layer it has no mask for says so.
  const tip = (name: LayerName, label: string) => {
    if (!pdk?.layout) return `Draw on ${label} (generic GDS ${LAYER[name].gds.layer}/${LAYER[name].gds.datatype}; this PDK package has no layer map)`;
    const m = maskLayer(pdk, name);
    return m ? `Draw on ${label}: ${m.name}, GDS ${m.gds[0]}/${m.gds[1]}` : `${label} has no mask of its own in this PDK; it is not written to the GDS file`;
  };
  return (
    <div className="si-section">
      <div className="si-head">
        <span>Layers</span>
        <span className="spacer" />
        <button className="link small" onClick={() => layoutActions.setAllLayersVisible(true)}>All</button>
        <button className="link small" onClick={() => layoutActions.setAllLayersVisible(false)}>None</button>
      </div>
      <div className="si-presets" role="group" aria-label="Layer presets" data-layout="layer-presets">
        {PRESETS.map(([id, label, title]) => (
          <button key={id} className="ghost small" data-preset={id} title={title} onClick={() => layoutActions.applyLayerPreset(id, present)}>{label}</button>
        ))}
      </div>
      <label className="si-check inline small"><input type="checkbox" data-layout="used-only" checked={usedOnly} onChange={(e) => layoutActions.setUsedOnly(e.target.checked)} /> Used layers only</label>
      <div className="si-layers" role="list">
        {rows.map((l) => (
          <div key={l.name} className={`si-layer${active === l.name ? " on" : ""}${visible[l.name] ? "" : " hidden"}`} role="listitem">
            <button className="si-layer-pick" onClick={() => layoutActions.setActiveLayer(l.name)} title={tip(l.name, l.label)}>
              <i style={{ background: l.color }} />
              <span>{pdk ? layerTitle(pdk, l.name) : l.label}</span>
            </button>
            <button
              className={`si-layer-sel${selectable[l.name] ? "" : " locked"}`}
              data-selectable={l.name}
              aria-pressed={!selectable[l.name]}
              title={selectable[l.name] ? `Lock ${l.label}` : `Unlock ${l.label}`}
              onClick={() => layoutActions.setLayerSelectable(l.name, !selectable[l.name])}
            >
              <Icon name={selectable[l.name] ? "unlock" : "lock"} size={13} />
            </button>
            <button className="si-eye" aria-pressed={visible[l.name]} title={visible[l.name] ? `Hide ${l.label}` : `Show ${l.label}`} onClick={() => layoutActions.setLayerVisible(l.name, !visible[l.name])}>
              <Icon name={visible[l.name] ? "eye" : "eyeOff"} size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

export function DrcPanel({ layout }: { layout: LayoutCell }) {
  const drc = useLayout((s) => s.drc);
  const live = useLayout((s) => s.liveDrc);
  const hover = useLayout((s) => s.hoverViolation);
  const signoff = useLayout((s) => s.signoff);
  const busy = useLayout((s) => s.signoffBusy);
  const pdk = usePdk();
  const checks = useMemo(() => (pdk ? signoffChecks(pdk).filter((c) => c.kind === "drc") : []), [pdk]);
  const foundry = useMemo(() => freshFindings(signoff, layout).filter((v) => v.check.startsWith("drc-")), [signoff, layout]);
  const coverage = useMemo(() => (pdk ? signoffCoverageNote(pdk, layout) : null), [pdk, layout]);
  const drcGroups = useMemo(() => {
    const m = new Map<string, { id: string; message: string; fix: string; bbox?: Box }[]>();
    for (const v of drc) {
      const k = `${v.rule} · ${pdk ? layerTitle(pdk, v.layer) : LAYER[v.layer].label} · built-in`;
      m.set(k, [...(m.get(k) ?? []), v]);
    }
    return [...m.entries()];
  }, [drc, pdk]);
  const foundryGroups = useMemo(() => {
    const m = new Map<string, { id: string; message: string; fix: string; bbox?: Box }[]>();
    // Findings inside the foundry's own cells (pads, corners) are grouped apart from the user's layout.
    // Those the package records there (the check passed) are listed apart and are not violations.
    for (const v of foundry) {
      const k = `${v.rule} · ${SIGNOFF_TOOL_INFO[v.tool].label}${v.foundryRecorded ? " · inside the foundry's cells, as the package records" : v.foundryCell ? " · inside the foundry's cells" : ""}`;
      m.set(k, [...(m.get(k) ?? []), v]);
    }
    return [...m.entries()];
  }, [foundry]);
  const total = drc.length + foundry.filter((v) => !v.foundryRecorded).length;
  const fromPackage = layout.rules.source === "pdk";
  const renderGroups = (groups: [string, { id: string; message: string; fix: string; bbox?: Box }[]][]) =>
    groups.map(([rule, list]) => (
      <div key={rule} className="si-group">
        <div className="si-group-head">{rule} <span className="muted">({list.length})</span></div>
        {list.slice(0, 200).map((v) => (
          <button key={v.id} className={`si-row${hover === v.id ? " hot" : ""}`} onMouseEnter={() => layoutActions.hoverViolation(v.id)} onMouseLeave={() => layoutActions.hoverViolation(null)} onClick={() => v.bbox && layoutActions.zoomTo(v.bbox)}>
            <span>{v.message}</span>
            <span className="muted small">{v.fix}</span>
          </button>
        ))}
        {list.length > 200 && <div className="muted small">Showing the first 200 of {list.length}. Fix these and run the check again to see the rest.</div>}
      </div>
    ));
  return (
    <div className="si-panel" data-layout="drc">
      <div className="si-card">
        <div className="si-card-head">
          <span>Built-in DRC</span>
          <span className={`si-badge ${total ? "bad" : "good"}`}>{total ? `${total} violation${total > 1 ? "s" : ""}` : "DRC clean"}</span>
        </div>
        <div className="si-bar">
          <label className="si-check inline"><input type="checkbox" checked={live} onChange={(e) => layoutActions.setLiveDrc(e.target.checked)} /> Live</label>
          <span className="muted small">{fromPackage ? `Grid ${layout.rules.grid ?? 5} nm` : `Scalable λ=${layout.lambda} nm`}</span>
          <span className="spacer" />
          <button className="primary small" onClick={() => layoutActions.runDrcNow()}>Run DRC</button>
        </div>
        {!total && <p className="si-ok">DRC clean{checks.some((c) => signoff[c.check]?.layout === layout && signoff[c.check]?.report.clean) ? " · foundry decks passed" : ""}.</p>}
        {renderGroups(drcGroups)}
      </div>
      {checks.length > 0 && (
        <div className="si-card">
          <div className="si-card-head">
            <span>Foundry DRC</span>
            <span className="spacer" />
            <button className="primary small" data-layout="run-signoff-drc" disabled={busy.length > 0} onClick={() => void layoutActions.runSignoff("drc")}>{busy.length ? "Running…" : "Run foundry DRC"}</button>
          </div>
          {coverage && <p className="small si-signoff-fix">{coverage}</p>}
          <SignoffChecks layout={layout} checks={checks} />
          {renderGroups(foundryGroups)}
        </div>
      )}
    </div>
  );
}

/**
 * Chip finishing: each layer's density against the package's limits (the built-in window estimate,
 * live), dummy fill, and the foundry's antenna and density decks.
 */
export function FinishPanel({ layout }: { layout: LayoutCell }) {
  const pdk = usePdk();
  const dieUm = useLayout((s) => s.dieUm);
  const signoff = useLayout((s) => s.signoff);
  const busy = useLayout((s) => s.signoffBusy);
  const hover = useLayout((s) => s.hoverViolation);
  const [die, setDie] = useState(dieUm ? String(dieUm) : "");
  const report = useMemo(() => (pdk ? densityReport(layout, pdk, dieUm ? { area: dieAround(layout, Math.round(dieUm * 1000)) } : {}) : null), [layout, pdk, dieUm]);
  const checks = useMemo(() => (pdk ? signoffChecks(pdk).filter((c) => c.kind === "antenna" || c.kind === "density") : []), [pdk]);
  const foundry = useMemo(() => freshFindings(signoff, layout).filter((v) => v.check.startsWith("antenna-") || v.check.startsWith("density-")), [signoff, layout]);
  const fills = useMemo(() => layout.shapes.filter((x) => x.role === "fill").length, [layout]);
  if (!pdk || !report) return null;
  const canFill = report.layers.some((l) => l.canFill);
  const um = (v: number) => (v / 1000).toFixed(1);
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const commitDie = () => {
    const v = Number(die);
    layoutActions.setDieUm(die.trim() && Number.isFinite(v) && v > 0 ? v : 0);
  };
  return (
    <div className="si-panel" data-layout="finish">
      <div className="si-card">
        <div className="si-card-head">
          <span>Layer density</span>
          <span className={`si-badge ${report.layers.length ? (report.findings.length ? "bad" : "good") : ""}`} data-layout="density-state">
            {!report.layers.length ? "No limits" : report.findings.length ? `${report.findings.length} density finding${report.findings.length === 1 ? "" : "s"}` : "Density within limits"}
          </span>
        </div>
        <div className="si-kv">
          <span>Die side</span>
          <div className="si-bar">
            <span className="si-unit">
              <input data-layout="die" inputMode="decimal" placeholder="cell" value={die} onChange={(e) => setDie(e.target.value)} onBlur={commitDie} onKeyDown={(e) => e.key === "Enter" && commitDie()} />
              <i>µm</i>
            </span>
            <span className="muted small">
              {um(report.area.x2 - report.area.x1)} × {um(report.area.y2 - report.area.y1)} µm{fills ? ` · ${fills} fill` : ""}
            </span>
          </div>
        </div>
        <div className="si-bar">
          <button className="primary small" data-layout="fill" disabled={!canFill} title={canFill ? "Add dummy fill until every layer meets its limits" : `The ${pdk.manifest.name} package describes no dummy fill`} onClick={() => layoutActions.addFill(dieUm || undefined)}>Fill</button>
          <button className="ghost small" data-layout="unfill" disabled={!fills} onClick={() => layoutActions.removeFill()}>Remove</button>
        </div>
        {report.layers.length > 0 ? (
          <table className="si-table small" data-layout="density-table">
            <thead><tr><th>Layer</th><th>Chip</th><th>Windows</th><th>Limits</th><th>Fill</th></tr></thead>
            <tbody>
              {report.layers.map((l) => {
                const bad = report.findings.some((f) => f.layer === l.layer);
                return (
                  <tr key={l.layer} className={bad ? "si-bad" : ""} data-layer={l.layer}>
                    <td title={l.rule}>{l.title}</td>
                    <td>{pct(l.global)}</td>
                    <td>{l.windows > 1 ? `${pct(l.low)}–${pct(l.high)} (${l.windows})` : "—"}</td>
                    <td>{[l.min !== undefined ? `≥ ${(l.min * 100).toFixed(0)}%` : "", l.max !== undefined ? `≤ ${(l.max * 100).toFixed(0)}%` : ""].filter(Boolean).join(", ")}</td>
                    <td>{l.canFill ? pct(l.fill) : "no fill"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <p className="small si-signoff-fix">{report.summary}</p>
        )}
        {report.findings.slice(0, 100).map((f) => (
          <button key={f.id} className={`si-row${hover === f.id ? " hot" : ""}`} onMouseEnter={() => layoutActions.hoverViolation(f.id)} onMouseLeave={() => layoutActions.hoverViolation(null)} onClick={() => layoutActions.zoomTo(f.bbox)}>
            <span>{f.message}</span>
            <span className="muted small">{f.fix}</span>
          </button>
        ))}
      </div>
      <div className="si-card">
        <div className="si-card-head">
          <span>Foundry antenna &amp; density</span>
          {checks.length > 0 && (
            <>
              <span className="spacer" />
              <button className="ghost small" data-layout="run-finish" title="Run the foundry's antenna and density decks" disabled={busy.length > 0} onClick={() => void layoutActions.runSignoff("finish")}>{busy.length ? "Running…" : "Run"}</button>
            </>
          )}
        </div>
        {checks.length > 0 ? (
          <>
            <SignoffChecks layout={layout} checks={checks} />
            {foundry.slice(0, 200).map((v) => (
              <button key={v.id} className={`si-row${hover === v.id ? " hot" : ""}`} onClick={() => v.bbox && layoutActions.zoomTo(v.bbox)}>
                <span>{v.rule}: {v.message}</span>
                <span className="muted small">{v.fix}</span>
              </button>
            ))}
          </>
        ) : (
          <p className="muted small">No antenna or density deck for this PDK.</p>
        )}
      </div>
    </div>
  );
}

/** Sign-off LVS (Magic extraction compared by Netgen, or the PDK's KLayout LVS deck), under the built-in LVS result. */
export function SignoffLvs({ layout }: { layout: LayoutCell }) {
  const signoff = useLayout((s) => s.signoff);
  const pdk = usePdk();
  const checks = useMemo(() => (pdk ? signoffChecks(pdk).filter((c) => c.kind === "lvs") : []), [pdk]);
  if (!checks.length)
    return pdk?.layout ? (
      <div className="si-card" data-layout="signoff-lvs">
        <div className="si-card-head"><span>Foundry LVS</span></div>
        <p className="muted small">No foundry LVS deck for this PDK.</p>
      </div>
    ) : null;
  const findings = freshFindings(signoff, layout).filter((v) => v.check.startsWith("lvs-"));
  return (
    <div className="si-card" data-layout="signoff-lvs">
      <div className="si-card-head"><span>Foundry LVS</span></div>
      <SignoffChecks layout={layout} checks={checks} />
      {findings.map((v) => (
        <div key={v.id} className="si-row">
          <span>{v.message}</span>
          <span className="muted small">{v.fix}</span>
        </div>
      ))}
    </div>
  );
}

export function LvsPanel() {
  const lvs = useLayout((s) => s.lvs);
  const layout = useLayout(currentLayout);
  if (!lvs)
    return (
      <div className="si-panel" data-layout="lvs">
        <div className="si-card">
          <div className="si-card-head"><span>Built-in LVS</span></div>
          <p className="muted small">Compare layout devices and nets against the schematic.</p>
          <div className="si-bar">
            <button className="primary small" onClick={() => layoutActions.runLvsNow()}>Run LVS</button>
          </div>
        </div>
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
      <div className="si-card">
        <div className="si-card-head">
          <span>Built-in LVS</span>
          <span className={`si-badge ${lvsVerdictText(lvs).tone}`} data-lvs-verdict={lvs.verdict}>{lvsVerdictText(lvs).badge}</span>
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
            {lvs.unlaid.chip.map((p) => <tr key={`u${p.id}`} className="warn" data-lvs-unlaid={p.id}><td>{p.id}</td><td>—</td><td>{p.what}</td><td><span className="si-warn">no layout</span></td></tr>)}
          </tbody>
        </table>
        {lvs.unlaid.chip.length > 0 && (
          <div className="si-group" data-layout="lvs-unlaid">
            <div className="si-group-head">Inside the cell, with no layout</div>
            {lvs.unlaid.chip.map((p) => <div key={p.id} className="si-line"><b>{p.id}</b> ({p.what}): {p.fix}</div>)}
          </div>
        )}
        {lvs.unlaid.testbench.length > 0 && <p className="muted small">Testbench, not on the chip: {lvs.unlaid.testbench.map((p) => p.id).join(", ")}.</p>}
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
    </div>
  );
}

const PEX_TABS: [PexTab, string][] = [
  ["extract", "Extract"],
  ["impact", "Impact"],
  ["power", "Power"],
  ["rf", "RF / EM"],
];

export function PexPanel() {
  const pex = useLayout((s) => s.pex);
  const imported = useLayout((s) => s.pexImported);
  const cmp = useLayout((s) => s.prePost);
  const pre = useLayout((s) => s.preMetrics);
  const post = useLayout((s) => s.postMetrics);
  const nets = useMemo(() => (pex ? [...pex.nets].sort((a, b) => b.c - a.c) : []), [pex]);
  const rank = useLayout((s) => s.pexRank);
  const busy = useLayout((s) => s.postLayoutBusy);
  const cellId = useApp((s) => s.cellId);
  const ranked = rank && rank.cellId === cellId ? rank : null;
  const layout = useLayout((s) => currentLayout(s));
  const pdk = usePdk();
  const pexTab = usePexTools((s) => s.pexTab);
  return (
    <div data-layout="pex">
      <div className="si-subtabs" role="tablist" aria-label="PEX sections">
        {PEX_TABS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={pexTab === id} className={pexTab === id ? "on" : ""} data-pex-tab={id} onClick={() => pexTools.setPexTab(id)}>{label}</button>
        ))}
      </div>
      <div className="si-panel">
        {pexTab === "extract" && (
          <>
            <div className="si-card">
              <div className="si-card-head"><span>Built-in RC</span></div>
              <PexModeSelect />
              <div className="si-bar">
                <button className="primary small" data-layout="extract" onClick={() => pexTools.extract()}>Extract RC</button>
                <button className="ghost small" onClick={() => void layoutActions.importPexSpice()}>Import SPICE…</button>
              </div>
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
                  <PexDetails pex={pex} />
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
            </div>
            <SignoffPexSection />
            <ViewConfigSection />
          </>
        )}
        {pexTab === "impact" && (
          <>
            <div className="si-card">
              <div className="si-card-head"><span>Post-layout specs</span></div>
              <CornersSection>
                <div className="si-bar">
                  <button className="primary small" data-layout="post-specs" disabled={busy || !!ranked?.running} onClick={() => void pexTools.runSpecsPostLayoutCorners()}>{busy ? "Running…" : "Run specs"}</button>
                  {ranked?.running ? (
                    <button className="ghost small" onClick={() => layoutActions.stopPexRank()}>Stop ranking ({ranked.done}/{ranked.total})</button>
                  ) : (
                    <button className="ghost small" data-layout="rank-nets" disabled={busy} onClick={() => void layoutActions.rankPexNets()}>Rank nets</button>
                  )}
                </div>
              </CornersSection>
              {ranked && ranked.rows.length > 0 && (
                <div className="si-group" data-layout="net-impact">
                  <div className="si-group-head">Nets that move the specs most (each net's parasitics alone)</div>
                  <table className="si-table">
                    <thead><tr><th>Net</th><th className="num">C</th><th className="num">R</th><th>Spec</th><th className="num">Change</th></tr></thead>
                    <tbody>
                      {ranked.rows.map((r) => (
                        <tr key={r.net} data-net-impact={r.net} onClick={() => layoutActions.probe(r.net, null)}>
                          <td>{r.net}</td>
                          <td className="num">{formatParasitic(r.c + r.cc, "F")}</td>
                          <td className="num">{formatParasitic(r.r, "Ω")}</td>
                          <td>{r.worstSpec ?? "—"}</td>
                          <td className="num">{r.worstSpec ? `${(r.worstPct * 100).toFixed(r.worstPct < 0.01 ? 2 : 1)} %` : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <SpecBudgetSection />
            <details className="si-details" open={!!(cmp || pre || post)}>
              <summary>Pre- vs post-layout capture</summary>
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
            </details>
          </>
        )}
        {pexTab === "power" && <HeatSection />}
        {pexTab === "rf" && (layout && pdk ? <RfEmSection layout={layout} pdk={pdk} /> : null)}
      </div>
    </div>
  );
}

export function ExportPanel({ layout }: { layout: LayoutCell; onBack?: () => void }) {
  const pdk = usePdk();
  const signoff = useLayout((s) => s.signoff);
  const busy = useLayout((s) => s.signoffBusy);
  const cellId = useApp((s) => s.cellId);
  const checks = useMemo(() => (pdk ? signoffChecks(pdk) : []), [pdk]);
  const coverage = useMemo(() => (pdk ? signoffCoverageNote(pdk, layout) : null), [pdk, layout]);
  // What is written: each layout layer's mask in this PDK (by role: ties can have their own layer).
  const rows = useMemo(() => {
    const m = new Map<string, { layer: LayerName; name: string; gds: string; n: number; written: boolean }>();
    for (const s of layout.shapes) {
      const mask = pdk?.layout ? maskLayer(pdk, s.layer, s.role) : null;
      const row = pdk?.layout
        ? mask
          ? { name: mask.name, gds: `${mask.gds[0]}/${mask.gds[1]}`, written: true }
          : { name: "not a mask in this PDK", gds: "—", written: false }
        : { name: "generic", gds: `${LAYER[s.layer].gds.layer}/${LAYER[s.layer].gds.datatype}`, written: true };
      const k = `${s.layer}|${row.name}`;
      const cur = m.get(k);
      if (cur) cur.n++;
      else m.set(k, { layer: s.layer, ...row, n: 1 });
    }
    return [...m.values()];
  }, [layout, pdk]);
  const derivedLayers = pdk?.layout?.derived ?? [];
  const passed = checks.filter((c) => signoff[c.check]?.cellId === cellId && signoff[c.check]?.layout === layout && signoff[c.check]?.report.clean).length;
  const w = (layout.bbox.x2 - layout.bbox.x1) / 1000, h = (layout.bbox.y2 - layout.bbox.y1) / 1000;
  const drawerFor = (kind: SignoffCheckInfo["kind"]) => (kind === "lvs" ? "lvs" : kind === "antenna" || kind === "density" ? "finish" : "drc");
  return (
    <div className="si-panel" data-layout="export">
      <div className="si-card">
        <div className="si-card-head"><span>Export files</span></div>
        <div className="si-bar">
          <button className="primary small" data-layout="export-gds" onClick={() => void layoutActions.downloadGds()}>Export GDSII (.gds)</button>
          <button className="ghost small" data-layout="export-oasis" onClick={() => void layoutActions.downloadOasis()}>Export OASIS (.oas)</button>
        </div>
        <p className="muted small">{layout.name} · {w.toFixed(2)} × {h.toFixed(2)} µm · {layout.shapes.length} shapes · {layout.pins.length} pins</p>
      </div>
      {checks.length > 0 && (
        <div className="si-card" data-layout="signoff-summary">
          <div className="si-card-head">
            <span>Sign-off</span>
            <span className="si-badge">{passed}/{checks.length} clean</span>
            <span className="spacer" />
            <button className="primary small" disabled={busy.length > 0} onClick={() => void layoutActions.runSignoff("all")}>{busy.length ? "Running…" : "Run all"}</button>
          </div>
          {coverage && <p className="small si-signoff-fix">{coverage}</p>}
          <div className="si-signoff" data-layout="signoff">
            {checks.map((c) => {
              const r = signoff[c.check]?.cellId === cellId ? signoff[c.check] : undefined;
              const running = busy.includes(c.check);
              const stale = !!r && r.layout !== layout;
              const rep = r?.report;
              const theirs = rep?.findings.filter((f) => f.foundryCell).length ?? 0;
              const count = (n: number) => `${n} ${c.kind === "lvs" ? "difference" : "violation"}${n === 1 ? "" : "s"}`;
              const found = !rep ? "" : theirs ? `${rep.findings.length - theirs ? count(rep.findings.length - theirs) : "None"} in layout, ${theirs} foundry` : count(rep.findings.length);
              const state = running ? "Running…" : !rep ? "Not run" : stale ? "Out of date" : rep.status === "ran" ? (rep.clean ? "Clean" : found) : rep.status === "missing" ? "Not found" : "Stopped";
              const tone = running || !rep || stale ? "" : rep.status === "ran" && rep.clean ? "good" : "bad";
              return (
                <button key={c.check} className="si-row" data-check={c.check} onClick={() => layoutActions.openDrawer(drawerFor(c.kind))}>
                  <span className="si-signoff-head">
                    <span className="si-signoff-title">{c.title}</span>
                    <span className="spacer" />
                    <span className={`si-badge ${tone}`}>{state}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      <details className="si-details">
        <summary>Layer map ({rows.length} layers)</summary>
        <table className="si-table" data-layout="layer-map">
          <thead><tr><th>Layer</th><th>Mask layer</th><th className="num">GDS</th><th className="num">Shapes</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.layer}|${r.name}`} className={r.written ? "" : "warn"}><td><i className="si-swatch" style={{ background: LAYER[r.layer].color }} /> {LAYER[r.layer].label}</td><td>{r.name}</td><td className="num">{r.gds}</td><td className="num">{r.n}</td></tr>
            ))}
            {derivedLayers.map((d) => <tr key={d.name}><td className="muted">derived</td><td>{d.name}</td><td className="num">{d.gds[0]}/{d.gds[1]}</td><td className="num">—</td></tr>)}
          </tbody>
        </table>
        {!pdk?.layout && <p className="muted small">Generic layer numbers (PDK has no layer map).</p>}
      </details>
    </div>
  );
}
