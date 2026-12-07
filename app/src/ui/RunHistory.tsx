// Earlier runs: the overlay menu in the waveform toolbar and the comparison of the spec table
// with an earlier one. The Run history dialog is RunHistoryDialog.tsx (loaded when it opens).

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
