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
import { drcWaiverActions, drcWaiverKey, splitWaived, useDrcWaivers } from "../model/drc-waivers-store.ts";
import type { DrcWaiver } from "../../../core/drc-waivers.ts";
import { ContextMenu, menuPointFor, type MenuEntry } from "../ui/ContextMenu.tsx";
import { copyText, showInSchematic } from "../ui/show-in.ts";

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

/** The built-in DRC's rule names (core/layout-drc.ts), to tell its waivers from a foundry deck's. */
const BUILT_IN_RULES = new Set(["width", "spacing", "notch", "enclosure", "area", "tap-distance", "off-grid", "cut-size", "keepout", "layer-spacing", "wide-spacing", "antenna", "pin"]);

type Finding = { id: string; rule: string; layer?: string; message: string; fix: string; bbox?: Box; shapes?: string[] };

/** The devices a finding's shapes belong to, for "Show in schematic". */
function findingDevice(v: Finding, layout: LayoutCell | null): string | null {
  if (!layout || !v.shapes?.length) return null;
  for (const id of v.shapes) {
    const dev = layout.shapes.find((x) => x.id === id)?.device;
    if (dev) return dev;
  }
  return null;
}

/** A finding's right-click menu: zoom, show, copy, and waive or unwaive (`waived`). */
export function findingMenu(v: Finding, layout: LayoutCell | null, waived: boolean): MenuEntry[] {
  const device = findingDevice(v, layout);
  const placed = !!drcWaiverKey(v);
  return [
    { label: "Zoom to", id: "zoom", disabled: !v.bbox, disabledReason: "This finding has no place in the layout", onClick: () => v.bbox && layoutActions.zoomTo(v.bbox) },
    device && { label: `Show ${device} in schematic`, id: "show-in-schematic", onClick: () => showInSchematic({ device }) },
    { label: "Copy message", id: "copy", onClick: () => void copyText(`${v.rule}${v.layer ? ` (${v.layer})` : ""}: ${v.message} ${v.fix}`.trim(), "Finding copied") },
    { type: "divider" },
    waived
      ? { label: "Unwaive", id: "unwaive", onClick: () => drcWaiverActions.unwaiveFinding(v) }
      : { label: "Waive", id: "waive", disabled: !placed, disabledReason: "Only findings with a place in the layout can be waived", onClick: () => drcWaiverActions.waive([v]) },
  ];
}

/** Findings grouped by rule; each row zooms to its place and lights up on the canvas, and has a menu. */
function FindingGroups({ groups, layout, waived = false }: { groups: [string, Finding[]][]; layout: LayoutCell | null; waived?: boolean }) {
  const hover = useLayout((s) => s.hoverViolation);
  const [menu, setMenu] = useState<{ x: number; y: number; v: Finding } | null>(null);
  return (
    <>
      {groups.map(([rule, list]) => (
        <div key={rule} className="si-group">
          <div className="si-group-head">{rule} <span className="si-n">{list.length}</span></div>
          {list.slice(0, 200).map((v) => (
            <button
              key={v.id}
              className={`si-row${hover === v.id ? " hot" : ""}${waived ? " waived" : ""}`}
              data-finding={v.id}
              onMouseEnter={() => layoutActions.hoverViolation(v.id)}
              onMouseLeave={() => layoutActions.hoverViolation(null)}
              onClick={() => v.bbox && layoutActions.zoomTo(v.bbox)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ ...(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : menuPointFor(e.currentTarget)), v });
              }}
            >
              <span>{v.message}</span>
              <span className="muted small">{v.fix}</span>
            </button>
          ))}
          {list.length > 200 && <div className="muted small">The first 200 of {list.length}. Fix these and run the check again to see the rest.</div>}
        </div>
      ))}
      {menu && <ContextMenu x={menu.x} y={menu.y} label="Finding" data={{ "data-layout": "finding-menu" }} items={findingMenu(menu.v, layout, waived)} onClose={() => setMenu(null)} />}
    </>
  );
}

/** The waived findings of a check, and the waivers whose finding is gone, each with Unwaive. */
function WaivedList({ findings, stale, layout, label }: { findings: Finding[]; stale: DrcWaiver[]; layout: LayoutCell | null; label: (v: Finding) => string }) {
  const [open, setOpen] = useState(false);
  if (!findings.length && !stale.length) return null;
  return (
    <div className="si-waived" data-layout="waived">
      <button className="link small" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide" : "Show"} {plural(findings.length, "waived finding")}{stale.length ? ` and ${plural(stale.length, "lapsed waiver")}` : ""}
      </button>
      {open && (
        <>
          <FindingGroups groups={groupBy(findings, label)} layout={layout} waived />
          {stale.length > 0 && (
            <div className="si-group">
              <div className="si-group-head">No longer reported <span className="si-n">{stale.length}</span></div>
              {stale.map((w) => (
                <div key={w.key} className="si-line">
                  {w.rule}: {w.message} <button className="link small" onClick={() => drcWaiverActions.unwaive([w.key])}>Remove</button>
                </div>
              ))}
            </div>
          )}
          <div className="si-actions">
            <button className="ghost small" data-layout="unwaive-all" onClick={() => drcWaiverActions.unwaive([...findings.map((f) => drcWaiverKey(f)!).filter(Boolean), ...stale.map((w) => w.key)])}>Unwaive all</button>
          </div>
        </>
      )}
    </div>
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
/** A layer's density limits, short enough for a narrow panel: "35–55%", "≥ 35%", "≤ 60%". */
function limitsText(min: number | undefined, max: number | undefined): string {
  const p = (v: number) => (v * 100).toFixed(0);
  if (min !== undefined && max !== undefined) return `${p(min)}–${p(max)}%`;
  if (min !== undefined) return `≥ ${p(min)}%`;
  if (max !== undefined) return `≤ ${p(max)}%`;
  return "—";
}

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
        <div className="si-table-scroll">
        <table className="si-table" data-layout="density-table">
          <thead><tr><th>Layer</th><th className="num">Chip</th><th className="num">Windows</th><th className="num">Limits</th><th className="num">Fill</th></tr></thead>
          <tbody>
            {report.layers.map((l) => (
              <tr key={l.layer} className={report.findings.some((f) => f.layer === l.layer) ? "bad" : ""} data-layer={l.layer}>
                <td title={l.rule}>{l.title}</td>
                <td className="num">{pct(l.global)}</td>
                <td className="num">{l.windows > 1 ? `${pct(l.low)}–${pct(l.high)}` : "—"}</td>
                <td className="num">{limitsText(l.min, l.max)}</td>
                <td className="num">{l.canFill ? pct(l.fill) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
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
function deckState(c: SignoffCheckInfo, r: { report: { status: string; clean: boolean; findings: SignoffFinding[] }; layout: LayoutCell } | undefined, layout: LayoutCell, running: boolean, waivers: DrcWaiver[] = []): { tone: Tone; text: string } {
  if (running) return { tone: "run", text: "Running…" };
  if (!r) return { tone: "none", text: "Not run" };
  if (r.layout !== layout) return { tone: "none", text: "Out of date" };
  const rep = r.report;
  if (rep.status === "missing") return { tone: "warn", text: "Not found" };
  if (rep.status === "cancelled") return { tone: "none", text: "Cancelled" };
  if (rep.status !== "ran") return { tone: "warn", text: "Stopped" };
  const { active: findings, waived } = splitWaived(rep.findings, waivers);
  const theirs = findings.filter((f) => f.foundryCell).length;
  const note = waived.length ? ` · ${waived.length} waived` : "";
  if (rep.clean || (waived.length > 0 && !findings.filter((f) => !f.foundryRecorded).length)) return { tone: "good", text: (theirs ? `Clean · ${theirs} the foundry's own` : "Clean") + note };
  const count = (n: number) => plural(n, c.kind === "lvs" ? "difference" : "violation");
  return { tone: "bad", text: (theirs ? `${findings.length - theirs ? count(findings.length - theirs) : "None"} in layout, ${theirs} foundry` : count(findings.length)) + note };
}

/** One foundry deck: what it reported, its fix, its findings and the tool's output. */
function DeckBody({ c, layout }: { c: SignoffCheckInfo; layout: LayoutCell }) {
  const r = useLayout((s) => s.signoff[c.check]);
  const cellId = useApp((s) => s.cellId);
  const busy = useLayout((s) => s.signoffBusy);
  const mine = r && r.cellId === cellId ? r : undefined;
  const rep = mine?.report;
  const stale = !!mine && mine.layout !== layout;
  const waivers = useDrcWaivers();
  const all = !stale && rep ? rep.findings : [];
  const { active: findings, waived } = splitWaived(all, waivers);
  const deckLabel = (v: SignoffFinding) => `${v.rule} · ${SIGNOFF_TOOL_INFO[v.tool].label}`;
  const groups = groupBy(findings, (v) => `${v.rule} · ${SIGNOFF_TOOL_INFO[v.tool].label}${v.foundryRecorded ? " · inside the foundry's cells, as the package records" : v.foundryCell ? " · inside the foundry's cells" : ""}`);
  return (
    <>
      {stale && <p className="muted">The layout has changed since this ran.</p>}
      {rep?.fix && !stale && <div className="si-note warn"><Icon name="help" size={14} /><span className="si-note-text">{rep.fix}</span></div>}
      {rep?.note && !stale && <p className="muted" data-signoff-note={c.check}>{rep.note}</p>}
      <FindingGroups groups={groups} layout={layout} />
      <WaivedList findings={waived} stale={[]} layout={layout} label={(v) => deckLabel(v as SignoffFinding)} />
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
  const drc = useLayout((s) => s.drc);
  const signoff = useLayout((s) => s.signoff);
  const waivers = useDrcWaivers();
  return splitWaived(drc, waivers).active.length + splitWaived(freshFindings(signoff, layout).filter((v) => !v.foundryRecorded), waivers).active.length;
}

export function VerifyPanel({ layout, drawer }: { layout: LayoutCell; drawer: LayoutDrawer }) {
  const pdk = usePdk();
  const allDrc = useLayout((s) => s.drc);
  const waivers = useDrcWaivers();
  const { active: drc, waived: drcWaived } = useMemo(() => splitWaived(allDrc, waivers), [allDrc, waivers]);
  const drcBusy = useLayout((s) => s.drcBusy);
  // Waivers of built-in rules whose finding the DRC no longer reports (fixed, or moved).
  const lapsed = useMemo(() => {
    const keys = new Set(allDrc.map((v) => drcWaiverKey(v)));
    return drcBusy ? [] : waivers.filter((w) => BUILT_IN_RULES.has(w.rule) && !keys.has(w.key));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allDrc, waivers]);

  const lvsBusy = useLayout((s) => s.lvsBusy);
  const live = useLayout((s) => s.liveDrc);
  const lvs = useLayout((s) => s.lvs);
  const signoff = useLayout((s) => s.signoff);
  const busy = useLayout((s) => s.signoffBusy);
  const dieUm = useLayout((s) => s.dieUm);
  const cellId = useApp((s) => s.cellId);
  const checks = useMemo(() => (pdk ? signoffChecks(pdk) : []), [pdk]);
  const coverage = useMemo(() => (pdk ? signoffCoverageNote(pdk, layout) : null), [pdk, layout]);
  // A layout larger than any die (an oversized boundary) has no density to estimate: the row says why instead.
  const density = useMemo(() => {
    if (!pdk) return null;
    try {
      return densityReport(layout, pdk, dieUm ? { area: dieAround(layout, Math.round(dieUm * 1000)) } : {});
    } catch {
      return null;
    }
  }, [layout, pdk, dieUm]);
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

  const waivedNote = drcWaived.length ? ` · ${drcWaived.length} waived` : "";
  const drcState: { tone: Tone; text: string } = drcBusy ? { tone: "run", text: "Checking…" } : drc.length ? { tone: "bad", text: plural(drc.length, "violation") + waivedNote } : { tone: "good", text: `Clean${waivedNote}` };
  const lvsText = lvs ? lvsVerdictText(lvs) : null;
  const lvsState: { tone: Tone; text: ReactNode } = lvsBusy ? { tone: "run", text: "Checking…" } : lvsText ? { tone: lvsText.tone, text: <span data-lvs-verdict={lvs!.verdict}>{lvsText.badge}</span> } : { tone: "none", text: "Not run" };
  const densityLimits = !!density && density.layers.length > 0;
  const densityState: { tone: Tone; text: string } = !density || !densityLimits ? { tone: "none", text: "No limits" } : density.findings.length ? { tone: "bad", text: plural(density.findings.length, "density finding") } : density.unread.length ? { tone: "warn", text: "Estimated without foundry GDS" } : { tone: "good", text: "Density within limits" };
  const decks = checks.map((c) => {
    const r = signoff[c.check]?.cellId === cellId ? signoff[c.check] : undefined;
    return { c, ...deckState(c, r, layout, busy.includes(c.check), waivers) };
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
              {drc.length > 0 || drcWaived.length > 0 || lapsed.length > 0 || !live ? (
                <>
                  <FindingGroups groups={drcGroups} layout={layout} />
                  <WaivedList findings={drcWaived} stale={lapsed} layout={layout} label={(v) => `${v.rule} · ${pdk && v.layer ? layerTitle(pdk, v.layer as never) : v.layer ?? ""}`} />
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
  const waivers = useDrcWaivers();
  const drc = useLayout((s) => s.drc);
  const lvs = useLayout((s) => s.lvs);
  const signoff = useLayout((s) => s.signoff);
  const cellId = useApp((s) => s.cellId);
  const checks = useMemo(() => (pdk ? signoffChecks(pdk).filter((c) => c.kind !== "density") : []), [pdk]);
  const decksClean = checks.every((c) => {
    const r = signoff[c.check];
    if (r?.cellId !== cellId || r.layout !== layout) return false;
    // A deck whose every finding in the layout is waived counts as clean.
    if (r.report.clean) return true;
    const { active, waived } = splitWaived(r.report.findings.filter((f) => !f.foundryRecorded), waivers);
    return r.report.status === "ran" && c.kind !== "lvs" && waived.length > 0 && !active.length;
  });
  return !splitWaived(drc, waivers).active.length && !!lvs?.clean && decksClean;
}

