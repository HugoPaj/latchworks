// The layout panel's Verify tab: every check on one list (the built-in DRC, LVS and density, then
// each of the package's foundry decks), with a summary above and "Run all checks" in the footer.
// A row opens in place to show its findings, each of which zooms to its place on the canvas.
// The ribbon still opens "drc", "lvs" or "finish" (layoutActions.openDrawer): that opens the rows
// of that kind.

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { LAYER, layerTitle, lvsVerdictText, type Box, type LayoutCell, type LvsReport } from "../../../core/layout.ts";
import { SIGNOFF_TOOL_INFO, signoffChecks, signoffCoverageNote, type SignoffCheckInfo, type SignoffFinding } from "../../../core/signoff.ts";
import { densityReport, dieAround } from "../../../core/density.ts";
import { layoutActions, useLayout, type LayoutDrawer } from "../model/layout-store.ts";
import { useApp } from "../store.ts";
import { Icon } from "../ui/Icon.tsx";
import { Switch } from "../ui/Switch.tsx";
import { freshFindings } from "./layout-view.ts";
import { usePdk } from "./LayoutPanels.tsx";

export type Tone = "good" | "bad" | "warn" | "none" | "run";

const STATUS_PATH: Partial<Record<Tone, string>> = {
  good: "m3.5 8.5 3 3 6-7",
  bad: "M8 4.5v4M8 11.2h.01",
  warn: "M8 4.5v4M8 11.2h.01",
};

/** The round status mark at the start of a check row. */
export function StatusMark({ tone }: { tone: Tone }) {
  const d = STATUS_PATH[tone];
  return <span className={`si-st ${tone}`} aria-hidden="true">{d && <svg viewBox="0 0 16 16"><path d={d} /></svg>}</span>;
}

/** One check: a row with its status and result that opens to show what it found. */
function CheckRow(props: {
  title: string;
  tone: Tone;
  result: ReactNode;
  open: boolean;
  onToggle: () => void;
  children?: ReactNode;
  className?: string;
  attrs?: Record<string, string>;
}) {
  const expandable = !!props.children;
  return (
    <div className={`si-crow${props.open && expandable ? " open" : ""}${props.className ? ` ${props.className}` : ""}`} {...props.attrs}>
      <button className="si-crow-head" aria-expanded={expandable ? props.open : undefined} disabled={!expandable} onClick={props.onToggle}>
        <StatusMark tone={props.tone} />
        <b>{props.title}</b>
        <span className={`si-res ${props.tone === "run" || props.tone === "none" ? "" : props.tone}`}>{props.result}</span>
        {expandable && <Icon name="right" size={14} />}
      </button>
      {props.open && expandable && <div className="si-crow-body">{props.children}</div>}
    </div>
  );
}

type Finding = { id: string; message: string; fix: string; bbox?: Box };

/** Findings grouped by rule; each row zooms to its place and lights up on the canvas. */
function FindingGroups({ groups }: { groups: [string, Finding[]][] }) {
  const hover = useLayout((s) => s.hoverViolation);
  return (
    <>
      {groups.map(([rule, list]) => (
        <div key={rule} className="si-group">
          <div className="si-group-head">{rule} <span className="si-n">{list.length}</span></div>
          {list.slice(0, 200).map((v) => (
            <button key={v.id} className={`si-row${hover === v.id ? " hot" : ""}`} onMouseEnter={() => layoutActions.hoverViolation(v.id)} onMouseLeave={() => layoutActions.hoverViolation(null)} onClick={() => v.bbox && layoutActions.zoomTo(v.bbox)}>
              <span>{v.message}</span>
              <span className="muted small">{v.fix}</span>
            </button>
          ))}
          {list.length > 200 && <div className="muted small">The first 200 of {list.length}. Fix these and run the check again to see the rest.</div>}
        </div>
      ))}
    </>
  );
}

function groupBy<T extends Finding>(list: T[], key: (v: T) => string): [string, T[]][] {
  const m = new Map<string, T[]>();
  for (const v of list) m.set(key(v), [...(m.get(key(v)) ?? []), v]);
  return [...m.entries()];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The built-in LVS: what it matched, and every difference, each one probing the schematic. */
function LvsBody({ lvs, layout }: { lvs: LvsReport; layout: LayoutCell | null }) {
  const status = (sch: string) => (lvs.paramMismatches.some((p) => p.schematic === sch) ? "param" : lvs.netMismatches.some((n) => n.device === sch) ? "net" : "ok");
  const devBox = (id: string) => lvs.extraction.devices.find((d) => d.id === id)?.bbox ?? layout?.devices.find((d) => d.id === id)?.bbox;
  return (
    <>
      <p>{lvs.summary}</p>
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
      {lvs.unlaid.testbench.length > 0 && <p className="muted">Testbench, not on the chip: {lvs.unlaid.testbench.map((p) => p.id).join(", ")}.</p>}
      {lvs.paramMismatches.length > 0 && (
        <div className="si-group">
          <div className="si-group-head">Parameter mismatches</div>
          {lvs.paramMismatches.map((p, i) => <div key={i} className="si-line">{p.schematic}.{p.param}: schematic {p.schematicValue}, layout {p.layoutValue}</div>)}
        </div>
      )}
      {lvs.netMismatches.length > 0 && (
        <div className="si-group">
          <div className="si-group-head">Nets</div>
          {lvs.netMismatches.map((n, i) => <button key={i} className="si-row" onClick={() => layoutActions.probe(n.nets[0] ?? null, n.device ?? null)}><span><span className={n.kind === "short" ? "si-bad" : "si-warn"}>{n.kind}</span> {n.message}</span></button>)}
        </div>
      )}
      <div className="si-actions"><button className="ghost small" onClick={() => layoutActions.runLvsNow()}>Run again</button></div>
    </>
  );
}

/** Built-in density: the die, fill, each layer against its limits, and the findings. */
function DensityBody({ layout, report, decks }: { layout: LayoutCell; report: NonNullable<ReturnType<typeof densityReport>>; decks: SignoffCheckInfo[] }) {
  const pdk = usePdk();
  const dieUm = useLayout((s) => s.dieUm);
  const busy = useLayout((s) => s.signoffBusy);
  const hover = useLayout((s) => s.hoverViolation);
  const [die, setDie] = useState(dieUm ? String(dieUm) : "");
  useEffect(() => setDie(dieUm ? String(dieUm) : ""), [dieUm]);
  const fills = useMemo(() => layout.shapes.filter((x) => x.role === "fill").length, [layout]);
  const canFill = report.layers.some((l) => l.canFill);
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const commitDie = () => {
    const v = Number(die);
    layoutActions.setDieUm(die.trim() && Number.isFinite(v) && v > 0 ? v : 0);
  };
  return (
    <>
      <div className="si-prow">
        <span>Die side</span>
        <span className="si-unit">
          <input data-layout="die" inputMode="decimal" placeholder="cell" aria-label="Die side (µm)" value={die} onChange={(e) => setDie(e.target.value)} onBlur={commitDie} onKeyDown={(e) => e.key === "Enter" && commitDie()} />
          <i>µm</i>
        </span>
      </div>
      {report.layers.length > 0 ? (
        <table className="si-table" data-layout="density-table">
          <thead><tr><th>Layer</th><th className="num">Chip</th><th className="num">Windows</th><th className="num">Limits</th><th className="num">Fill</th></tr></thead>
          <tbody>
            {report.layers.map((l) => (
              <tr key={l.layer} className={report.findings.some((f) => f.layer === l.layer) ? "bad" : ""} data-layer={l.layer}>
                <td title={l.rule}>{l.title}</td>
                <td className="num">{pct(l.global)}</td>
                <td className="num">{l.windows > 1 ? `${pct(l.low)}–${pct(l.high)}` : "—"}</td>
                <td className="num">{[l.min !== undefined ? `≥ ${(l.min * 100).toFixed(0)}%` : "", l.max !== undefined ? `≤ ${(l.max * 100).toFixed(0)}%` : ""].filter(Boolean).join(", ")}</td>
                <td className="num">{l.canFill ? pct(l.fill) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>{report.summary}</p>
      )}
      {report.findings.slice(0, 100).map((f) => (
        <button key={f.id} className={`si-row${hover === f.id ? " hot" : ""}`} onMouseEnter={() => layoutActions.hoverViolation(f.id)} onMouseLeave={() => layoutActions.hoverViolation(null)} onClick={() => layoutActions.zoomTo(f.bbox)}>
          <span>{f.message}</span>
          <span className="muted small">{f.fix}</span>
        </button>
      ))}
      <div className="si-actions">
        <button className="ghost small" data-layout="fill" disabled={!canFill} title={canFill ? "Add dummy fill until every layer meets its limits" : `The ${pdk?.manifest.name ?? ""} package describes no dummy fill`} onClick={() => layoutActions.addFill(dieUm || undefined)}>Fill</button>
        <button className="ghost small" data-layout="unfill" disabled={!fills} onClick={() => layoutActions.removeFill()}>{fills ? `Remove ${plural(fills, "fill shape")}` : "Remove fill"}</button>
        {decks.length > 0 && (
          <button className="ghost small" data-layout="run-finish" title="Run the foundry's antenna and density decks" disabled={busy.length > 0} onClick={() => void layoutActions.runSignoff("finish")}>{busy.length ? "Running…" : "Run foundry decks"}</button>
        )}
      </div>
    </>
  );
}

/** The state of one foundry deck, in words, and its tone. */
function deckState(c: SignoffCheckInfo, r: { report: { status: string; clean: boolean; findings: SignoffFinding[] }; layout: LayoutCell } | undefined, layout: LayoutCell, running: boolean): { tone: Tone; text: string } {
  if (running) return { tone: "run", text: "Running…" };
  if (!r) return { tone: "none", text: "Not run" };
  if (r.layout !== layout) return { tone: "none", text: "Out of date" };
  const rep = r.report;
  if (rep.status === "missing") return { tone: "warn", text: "Not found" };
  if (rep.status === "cancelled") return { tone: "none", text: "Cancelled" };
  if (rep.status !== "ran") return { tone: "warn", text: "Stopped" };
  const theirs = rep.findings.filter((f) => f.foundryCell).length;
  if (rep.clean) return { tone: "good", text: theirs ? `Clean · ${theirs} the foundry's own` : "Clean" };
  const count = (n: number) => plural(n, c.kind === "lvs" ? "difference" : "violation");
  return { tone: "bad", text: theirs ? `${rep.findings.length - theirs ? count(rep.findings.length - theirs) : "None"} in layout, ${theirs} foundry` : count(rep.findings.length) };
}

/** One foundry deck: what it reported, its fix, its findings and the tool's output. */
function DeckBody({ c, layout }: { c: SignoffCheckInfo; layout: LayoutCell }) {
  const r = useLayout((s) => s.signoff[c.check]);
  const cellId = useApp((s) => s.cellId);
  const busy = useLayout((s) => s.signoffBusy);
  const mine = r && r.cellId === cellId ? r : undefined;
  const rep = mine?.report;
  const stale = !!mine && mine.layout !== layout;
  const findings = !stale && rep ? rep.findings : [];
  const groups = groupBy(findings, (v) => `${v.rule} · ${SIGNOFF_TOOL_INFO[v.tool].label}${v.foundryRecorded ? " · inside the foundry's cells, as the package records" : v.foundryCell ? " · inside the foundry's cells" : ""}`);
  return (
    <>
      {stale && <p className="muted">The layout has changed since this ran.</p>}
      {rep?.fix && !stale && <div className="si-note warn"><Icon name="help" size={14} /><span className="si-note-text">{rep.fix}</span></div>}
      {rep?.note && !stale && <p className="muted" data-signoff-note={c.check}>{rep.note}</p>}
      <FindingGroups groups={groups} />
      {rep?.log && (rep.status !== "ran" || !rep.clean) && <details className="si-details"><summary>Tool output</summary><pre className="si-pre">{rep.log.slice(-20000)}</pre></details>}
      <div className="si-actions">
        {busy.includes(c.check) && <button className="ghost small" data-cancel-check={c.check} onClick={() => layoutActions.cancelSignoff(c.check)}>Cancel</button>}
        <button className="ghost small" data-run-check={c.check} disabled={busy.includes(c.check)} onClick={() => void layoutActions.runSignoff(c.check)}>{rep ? "Run again" : "Run"}</button>
      </div>
    </>
  );
}

const FOCUS: Record<"drc" | "lvs" | "finish", (c: SignoffCheckInfo) => boolean> = {
  drc: (c) => c.kind === "drc",
  lvs: (c) => c.kind === "lvs",
  finish: (c) => c.kind === "antenna" || c.kind === "density",
};
const BUILT_IN: Record<"drc" | "lvs" | "finish", string> = { drc: "builtin-drc", lvs: "builtin-lvs", finish: "density" };

/** The number shown on the Verify tab: violations found by the built-in DRC and the foundry decks. */
export function useVerifyIssues(layout: LayoutCell | null): number {
  const drc = useLayout((s) => s.drc.length);
  const signoff = useLayout((s) => s.signoff);
  return drc + freshFindings(signoff, layout).filter((v) => !v.foundryRecorded).length;
}

export function VerifyPanel({ layout, drawer }: { layout: LayoutCell; drawer: LayoutDrawer }) {
  const pdk = usePdk();
  const drc = useLayout((s) => s.drc);
  const drcBusy = useLayout((s) => s.drcBusy);
  const lvsBusy = useLayout((s) => s.lvsBusy);
  const live = useLayout((s) => s.liveDrc);
  const lvs = useLayout((s) => s.lvs);
  const signoff = useLayout((s) => s.signoff);
  const busy = useLayout((s) => s.signoffBusy);
  const dieUm = useLayout((s) => s.dieUm);
  const cellId = useApp((s) => s.cellId);
  const checks = useMemo(() => (pdk ? signoffChecks(pdk) : []), [pdk]);
  const coverage = useMemo(() => (pdk ? signoffCoverageNote(pdk, layout) : null), [pdk, layout]);
  const density = useMemo(() => (pdk ? densityReport(layout, pdk, dieUm ? { area: dieAround(layout, Math.round(dieUm * 1000)) } : {}) : null), [layout, pdk, dieUm]);
  const drcGroups = useMemo(() => groupBy(drc, (v) => `${v.rule} · ${pdk ? layerTitle(pdk, v.layer) : LAYER[v.layer].label} · built-in`), [drc, pdk]);

  // The ribbon's "DRC", "LVS" and "Density" open the rows of that kind immediately on the same commit.
  const focusOf = (d: LayoutDrawer) => (d === "drc" || d === "lvs" || d === "finish" ? [BUILT_IN[d], ...checks.filter(FOCUS[d]).map((c) => c.check)] : []);
  const [open, setOpen] = useState<Set<string>>(() => new Set(focusOf(drawer)));
  const [focused, setFocused] = useState(() => ({ drawer, checks }));
  if (focused.drawer !== drawer || focused.checks !== checks) {
    setFocused({ drawer, checks });
    const next = new Set([...open, ...focusOf(drawer)]);
    if (next.size !== open.size) setOpen(next);
  }
  const toggle = (id: string) => setOpen((o) => { const n = new Set(o); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const drcState: { tone: Tone; text: string } = drcBusy ? { tone: "run", text: "Checking…" } : drc.length ? { tone: "bad", text: plural(drc.length, "violation") } : { tone: "good", text: "Clean" };
  const lvsText = lvs ? lvsVerdictText(lvs) : null;
  const lvsState: { tone: Tone; text: ReactNode } = lvsBusy ? { tone: "run", text: "Checking…" } : lvsText ? { tone: lvsText.tone, text: <span data-lvs-verdict={lvs!.verdict}>{lvsText.badge}</span> } : { tone: "none", text: "Not run" };
  const densityLimits = !!density && density.layers.length > 0;
  const densityState: { tone: Tone; text: string } = !density || !densityLimits ? { tone: "none", text: "No limits" } : density.findings.length ? { tone: "bad", text: plural(density.findings.length, "density finding") } : { tone: "good", text: "Density within limits" };
  const decks = checks.map((c) => {
    const r = signoff[c.check]?.cellId === cellId ? signoff[c.check] : undefined;
    return { c, ...deckState(c, r, layout, busy.includes(c.check)) };
  });

  const tones: Tone[] = [drcState.tone, lvsState.tone, ...(densityLimits ? [densityState.tone] : []), ...decks.map((d) => d.tone)];
  const clean = tones.filter((t) => t === "good").length;
  const runAll = () => {
    void layoutActions.runDrcNow();
    void layoutActions.runLvsNow();
    if (checks.length) void layoutActions.runSignoff("all");
  };

  return (
    <div className="si-pane" data-layout="verify">
      <div className="si-scroll">
        <div className="si-sec">
          <div className="si-sum">
            <b>{clean} of {tones.length} clean</b>
            <div className="si-pips" aria-hidden="true">{tones.map((t, i) => <i key={i} className={t === "good" || t === "bad" || t === "warn" ? t : ""} />)}</div>
          </div>
        </div>
        {coverage && (
          <div className="si-sec">
            <div className="si-note warn"><Icon name="help" size={14} /><span className="si-note-text">{coverage}</span></div>
          </div>
        )}
        <div className="si-sec">
          <div className="si-checks">
            <CheckRow title="Built-in DRC" tone={drcState.tone} result={drcState.text} open={open.has("builtin-drc")} onToggle={() => toggle("builtin-drc")} attrs={{ "data-layout": "drc" }}>
              {drc.length > 0 || !live ? (
                <>
                  <FindingGroups groups={drcGroups} />
                  {!live && <div className="si-actions"><button className="ghost small" onClick={() => void layoutActions.runDrcNow()}>Run</button></div>}
                </>
              ) : undefined}
            </CheckRow>
            <CheckRow title="Built-in LVS" tone={lvsState.tone} result={lvsState.text} open={open.has("builtin-lvs")} onToggle={() => toggle("builtin-lvs")} attrs={{ "data-layout": "lvs" }}>
              {lvs ? <LvsBody lvs={lvs} layout={layout} /> : <div className="si-actions"><button className="ghost small" onClick={() => layoutActions.runLvsNow()}>Run</button></div>}
            </CheckRow>
            {density && (
              <CheckRow title="Density" tone={densityState.tone} result={<span data-layout="density-state">{densityState.text}</span>} open={open.has("density")} onToggle={() => toggle("density")} attrs={{ "data-layout": "finish" }}>
                <DensityBody layout={layout} report={density} decks={checks.filter(FOCUS.finish)} />
              </CheckRow>
            )}
            {decks.map(({ c, tone, text }) => (
              <CheckRow key={c.check} className="si-signoff-row" title={c.title} tone={tone} result={text} open={open.has(c.check)} onToggle={() => toggle(c.check)} attrs={{ "data-check": c.check }}>
                <DeckBody c={c} layout={layout} />
              </CheckRow>
            ))}
          </div>
          <Switch label="Live DRC" checked={live} onChange={(on) => layoutActions.setLiveDrc(on)} title="Check the rules after every edit" />
        </div>
      </div>
      <div className="si-foot">
        <span className="spacer" />
        <button className="primary small" data-layout="run-all-checks" disabled={busy.length > 0} onClick={runAll}>
          <Icon name="play" size={11} />{busy.length ? "Running…" : "Run all checks"}
        </button>
      </div>
    </div>
  );
}

/** Whether the layout's sign-off is clean: the built-in DRC and LVS, and every foundry deck run on this layout. */
export function useSignoffClean(layout: LayoutCell): boolean {
  const pdk = usePdk();
  const drc = useLayout((s) => s.drc.length);
  const lvs = useLayout((s) => s.lvs);
  const signoff = useLayout((s) => s.signoff);
  const cellId = useApp((s) => s.cellId);
  const checks = useMemo(() => (pdk ? signoffChecks(pdk).filter((c) => c.kind !== "density") : []), [pdk]);
  const decksClean = checks.every((c) => signoff[c.check]?.cellId === cellId && signoff[c.check]?.layout === layout && signoff[c.check]?.report.clean);
  return !drc && !!lvs?.clean && decksClean;
}

