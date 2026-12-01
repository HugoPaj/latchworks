// Earlier runs: the Run history dialog (Simulate → Results → Runs), the overlay menu in the
// waveform toolbar and the comparison of the spec table with an earlier one.

import { useState } from "react";
import { deltaVerdict, HISTORY_LIMITS, specDeltas, type SpecDeltaRow, type SpecRun, type WaveRun } from "../model/run-history.ts";
import { plotKind, RESULT_LABEL, type ResultKind } from "../model/results.ts";
import { formatValue, summarise, type RunResult } from "../model/specs.ts";
import type { Measurement } from "../../../core/model/types.ts";
import { changedSince, pin, remove, rename, setCompareSpecs, setOverlay, specsOf, useRuns, wavesOf } from "../run-history-store.ts";
import { useApp, type SimState } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Icon } from "./Icon.tsx";

/** True when the run is the one on screen (fetching more columns copies the plots, so compare what identifies them). */
export function isOnScreen(run: WaveRun, sim: SimState): boolean {
  if (sim.status !== "done" || sim.cellId !== run.cellId || sim.seconds !== run.seconds || sim.plots.length !== run.plots.length) return false;
  return run.plots.every((p, i) => {
    const q = sim.plots[i];
    return p.name === q.name && p.points === q.points && p.pending?.result === q.pending?.result && (p.pending ? true : p.data[0] === q.data[0]);
  });
}

/** The time, with the date for a run from another day (runs are kept in the project folder). */
const when = (at: number | string) => {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" })} ${time}`;
};
const kinds = (run: WaveRun) => {
  if (!run.plots.length) return "Summary only (values not kept)";
  return [...new Set(run.plots.map(plotKind).filter((k): k is ResultKind => !!k && k in RESULT_LABEL))].map((k) => RESULT_LABEL[k]).join(", ");
};

function Name(props: { name: string; onRename: (name: string) => void; data: string }) {
  const [text, setText] = useState<string | null>(null);
  if (text === null) return <button className="link run-name" data-runs={props.data} title="Rename this run" onClick={() => setText(props.name)}>{props.name}</button>;
  const commit = () => (text.trim() && props.onRename(text), setText(null));
  return <input autoFocus aria-label="Run name" value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => (e.key === "Enter" ? commit() : e.key === "Escape" ? setText(null) : undefined)} />;
}

/** The Run history dialog. */
export function RunHistoryBody() {
  const cellId = useApp((s) => s.cellId);
  const sim = useApp((s) => s.sim);
  useApp((s) => s.project);
  const runs = useRuns();
  const waves = wavesOf(runs, cellId);
  const specs = specsOf(runs, cellId);
  const overlay = runs.overlay[cellId];
  const comparing = runs.compareSpecs[cellId];
  return (
    <div className="run-history" data-runs="dialog">
      <p className="muted">
        The last {HISTORY_LIMITS.waves} simulations and {HISTORY_LIMITS.specs} spec tables of each schematic are kept in the project folder (.latchworks/runs), so they are
        here when you open the project again; pin a run to keep it longer. Overlay an earlier run on the waveforms, or compare a spec table with the current one, to see what a
        change did.
      </p>
      <h4>Simulations</h4>
      {!waves.length ? (
        <p className="muted">None yet. Press Simulate (F5); each run is kept here.</p>
      ) : (
        <table className="specs-table" data-runs="waves">
          <thead><tr><th /><th>Run</th><th>When</th><th>Analyses</th><th>Changed since</th><th /></tr></thead>
          <tbody>
            {waves.map((w) => {
              const shown = isOnScreen(w, sim);
              return (
                <tr key={w.id} data-run={w.id}>
                  <td>{w.pinned ? <Icon name="check" size={11} /> : null}</td>
                  <td><Name name={w.name} data="rename" onRename={(n) => rename("waves", w.id, n)} />{shown && <span className="specs-tag">on screen</span>}</td>
                  <td className="muted">{when(w.at)}</td>
                  <td className="muted">{kinds(w)}</td>
                  <td className="muted">{changedSince(w.project, cellId)}</td>
                  <td className="tools">
                    {!shown && w.plots.length > 0 && <button className={`ghost small${overlay === w.id ? " on" : ""}`} data-runs="overlay" aria-pressed={overlay === w.id} title="Draw this run under the current one in the waveforms" onClick={() => (setOverlay(cellId, overlay === w.id ? null : w.id), useApp.setState({ bottomTab: "waves", bottomOpen: true }))}>{overlay === w.id ? "Overlaid" : "Overlay"}</button>}
                    <button className={`ghost small${w.pinned ? " on" : ""}`} data-runs="pin" aria-pressed={w.pinned} title={w.pinned ? "Unpin: drop it with the oldest runs" : "Pin: keep it until you unpin or remove it"} onClick={() => pin("waves", w.id, !w.pinned)}>{w.pinned ? "Pinned" : "Pin"}</button>
                    <button className="icon small" title="Remove this run" data-runs="remove" onClick={() => remove("waves", w.id)}><Icon name="trash" size={11} /></button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <h4>Spec tables</h4>
      {!specs.length ? (
        <p className="muted">None yet. Run the specs (Simulate → Run Specs); each finished table is kept here.</p>
      ) : (
        <table className="specs-table" data-runs="specs">
          <thead><tr><th /><th>Table</th><th>When</th><th>Result</th><th>Changed since</th><th /></tr></thead>
          <tbody>
            {specs.map((r, i) => (
              <tr key={r.id} data-run={r.id}>
                <td>{r.pinned ? <Icon name="check" size={11} /> : null}</td>
                <td><Name name={r.name} data="rename-specs" onRename={(n) => rename("specs", r.id, n)} />{i === 0 && <span className="specs-tag">latest</span>}</td>
                <td className="muted">{when(r.at)}</td>
                <td>{summarise(r.measurements, r.runs).verdict}</td>
                <td className="muted">{changedSince(r.project, cellId)}</td>
                <td className="tools">
                  {i > 0 && <button className={`ghost small${comparing === r.id ? " on" : ""}`} data-runs="compare" aria-pressed={comparing === r.id} title="Show the current spec table's changes against this one" onClick={() => (setCompareSpecs(cellId, comparing === r.id ? null : r.id), useApp.setState({ bottomTab: "specs", bottomOpen: true }))}>{comparing === r.id ? "Comparing" : "Compare"}</button>}
                  <button className={`ghost small${r.pinned ? " on" : ""}`} aria-pressed={r.pinned} onClick={() => pin("specs", r.id, !r.pinned)}>{r.pinned ? "Pinned" : "Pin"}</button>
                  <button className="icon small" title="Remove this table" onClick={() => remove("specs", r.id)}><Icon name="trash" size={11} /></button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** Waveform toolbar: pick an earlier run to draw under the current one. */
export function OverlayMenu() {
  const cellId = useApp((s) => s.cellId);
  const sim = useApp((s) => s.sim);
  const runs = useRuns();
  const earlier = wavesOf(runs, cellId).filter((w) => w.plots.length > 0 && !isOnScreen(w, sim));
  const overlay = earlier.find((w) => w.id === runs.overlay[cellId]);
  if (!earlier.length) return null;
  return (
    <Dropdown className={`ghost${overlay ? " on" : ""}`} title="Draw an earlier run under this one" align="right" button={<span data-runs="overlay-menu">{overlay ? `vs ${overlay.name}` : "Earlier run"}</span>}>
      {(close) => (
        <>
          {earlier.map((w) => (
            <button key={w.id} role="menuitemradio" aria-checked={overlay?.id === w.id} className={overlay?.id === w.id ? "on" : ""} onClick={() => (close(), setOverlay(cellId, overlay?.id === w.id ? null : w.id))}>
              {w.pinned ? "★ " : ""}{w.name}
            </button>
          ))}
          {overlay && <button role="menuitem" onClick={() => (close(), setOverlay(cellId, null))}>No overlay</button>}
          <button role="menuitem" onClick={() => (close(), useApp.setState({ modal: "runs" }))}>Run history…</button>
        </>
      )}
    </Dropdown>
  );
}

const CHANGE_TEXT: Record<SpecDeltaRow["change"], string> = { fixed: "now passes", broke: "now fails", better: "more margin", worse: "less margin", same: "no change", new: "new", gone: "removed", unknown: "" };

/** Specs tab: the current table against an earlier one. */
export function SpecDeltas(props: { cellId: string; measurements: Measurement[]; runs: RunResult[] }) {
  const runs = useRuns();
  const list = specsOf(runs, props.cellId);
  const before: SpecRun | undefined = list.find((r) => r.id === runs.compareSpecs[props.cellId]);
  if (!before) return null;
  const rows = specDeltas(props.measurements, props.runs, before.measurements, before.runs);
  const fmt = (v: number | null | undefined, unit: string) => (v === null || v === undefined ? "–" : formatValue(v, unit));
  const signed = (v: number | null, unit: string) => (v === null ? "–" : `${v > 0 ? "+" : ""}${formatValue(v, unit)}`);
  return (
    <div className="specs-delta" data-runs="spec-deltas">
      <div className="specs-result">
        <span className="specs-verdict none">Against {before.name}: {deltaVerdict(rows)}</span>
        <span className="specs-note">{changedSince(before.project, props.cellId)}</span>
        <button className="ghost small" onClick={() => setCompareSpecs(props.cellId, null)}>Stop comparing</button>
      </div>
      <table className="specs-table">
        <thead><tr><th>Measurement</th><th className="num">Typical then</th><th className="num">Typical now</th><th className="num">Change</th><th className="num">Worst then</th><th className="num">Worst now</th><th>Verdict</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className={r.change === "broke" || r.change === "worse" ? "fail" : r.change === "fixed" || r.change === "better" ? "pass" : ""} data-delta={r.change}>
              <td className="name">{r.name}</td>
              <td className="num">{fmt(r.before?.typ, r.unit)}</td>
              <td className="num">{fmt(r.now?.typ, r.unit)}</td>
              <td className="num">{signed(r.dTyp, r.unit)}{r.dTypPercent !== null && Math.abs(r.dTypPercent) < 1e6 ? <span className="muted"> ({r.dTypPercent > 0 ? "+" : ""}{r.dTypPercent.toFixed(1)} %)</span> : null}</td>
              <td className="num">{fmt(r.before?.worst?.value, r.unit)}</td>
              <td className="num">{fmt(r.now?.worst?.value, r.unit)}</td>
              <td>{CHANGE_TEXT[r.change]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Specs bar: choose an earlier table to compare with. */
export function SpecCompareMenu(props: { cellId: string }) {
  const runs = useRuns();
  const list = specsOf(runs, props.cellId).slice(1);
  const on = list.find((r) => r.id === runs.compareSpecs[props.cellId]);
  if (!list.length) return null;
  return (
    <Dropdown className={`ghost small${on ? " on" : ""}`} title="Compare this table with an earlier one: what did the change do?" button={<span data-runs="spec-compare-menu">{on ? `vs ${on.name}` : "Compare"}</span>}>
      {(close) => (
        <>
          {list.map((r) => (
            <button key={r.id} role="menuitemradio" aria-checked={on?.id === r.id} onClick={() => (close(), setCompareSpecs(props.cellId, on?.id === r.id ? null : r.id))}>{r.pinned ? "★ " : ""}{r.name}</button>
          ))}
          {on && <button role="menuitem" onClick={() => (close(), setCompareSpecs(props.cellId, null))}>Stop comparing</button>}
          <button role="menuitem" onClick={() => (close(), useApp.setState({ modal: "runs" }))}>Run history…</button>
        </>
      )}
    </Dropdown>
  );
}
