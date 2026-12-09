// The Run history dialog (Simulate → Results → Runs): every kept run of the open cell, with its
// specs, to rename, pin, remove or overlay. Loaded when the dialog opens (ui/Modals.tsx).

import { useState } from "react";
import { HISTORY_LIMITS, type WaveRun } from "../model/run-history.ts";
import { plotKind, RESULT_LABEL, type ResultKind } from "../model/results.ts";
import { summarise } from "../model/specs.ts";
import { changedSince, pin, remove, rename, setCompareSpecs, setOverlay, specsOf, useRuns, wavesOf } from "../run-history-store.ts";
import { useApp } from "../store.ts";
import { Icon } from "./Icon.tsx";
import { isOnScreen } from "./RunHistory.tsx";
import { ContextMenu, menuPointFor, type MenuEntry } from "./ContextMenu.tsx";
import { NamePrompt } from "./NamePrompt.tsx";
import { copyText } from "./show-in.ts";
import { command } from "../shortcuts.ts";
import { runAll as runSpecs } from "../specs-run.ts";
import type { MouseEvent } from "react";

const pointOf = (e: MouseEvent) => {
  e.preventDefault();
  return e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : menuPointFor(e.currentTarget as Element);
};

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
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const [renaming, setRenaming] = useState<{ kind: "waves" | "specs"; id: string; name: string } | null>(null);
  const waveMenu = (w: WaveRun, shown: boolean): MenuEntry[] => [
    { label: "Show waveforms", id: "open", disabled: !shown, disabledReason: "Only the latest run is on screen; overlay this one instead", onClick: () => useApp.setState({ bottomTab: "waves", bottomOpen: true, modal: null }) },
    !shown && w.plots.length > 0 && { label: overlay === w.id ? "Stop comparing" : "Compare with current", id: "compare", onClick: () => (setOverlay(cellId, overlay === w.id ? null : w.id), useApp.setState({ bottomTab: "waves", bottomOpen: true })) },
    { label: "Rerun", id: "rerun", commandId: "simulate", title: "Simulate the schematic as it is now", onClick: () => (useApp.setState({ modal: null }), command("simulate").run()) },
    { type: "divider" },
    { label: "Rename…", id: "rename", onClick: () => setRenaming({ kind: "waves", id: w.id, name: w.name }) },
    { label: w.pinned ? "Unpin" : "Pin", id: "pin", onClick: () => pin("waves", w.id, !w.pinned) },
    { label: "Copy summary", id: "copy", onClick: () => void copyText(`${w.name} · ${when(w.at)} · ${kinds(w)} · ${changedSince(w.project, cellId)}`, "Run summary copied") },
    { type: "divider" },
    { label: "Delete run", id: "delete", danger: true, onClick: () => remove("waves", w.id) },
  ];
  const specMenu = (r: (typeof specs)[number], i: number): MenuEntry[] => [
    i > 0 && { label: comparing === r.id ? "Stop comparing" : "Compare with current", id: "compare", onClick: () => (setCompareSpecs(cellId, comparing === r.id ? null : r.id), useApp.setState({ bottomTab: "specs", bottomOpen: true })) },
    { label: "Rerun specs", id: "rerun", onClick: () => (useApp.setState({ modal: null, bottomTab: "specs", bottomOpen: true }), void runSpecs()) },
    { type: "divider" },
    { label: "Rename…", id: "rename", onClick: () => setRenaming({ kind: "specs", id: r.id, name: r.name }) },
    { label: r.pinned ? "Unpin" : "Pin", id: "pin", onClick: () => pin("specs", r.id, !r.pinned) },
    { label: "Copy summary", id: "copy", onClick: () => void copyText(`${r.name} · ${when(r.at)} · ${summarise(r.measurements, r.runs).verdict}`, "Spec table summary copied") },
    { type: "divider" },
    { label: "Delete table", id: "delete", danger: true, onClick: () => remove("specs", r.id) },
  ];
  return (
    <div className="run-history" data-runs="dialog">
      <h4 title={`The last ${HISTORY_LIMITS.waves} simulations and ${HISTORY_LIMITS.specs} spec tables of each schematic are kept in the project folder (.latchworks/runs); pin a run to keep it longer. Overlay an earlier run on the waveforms, or compare a spec table with the current one, to see what a change did.`}>Simulations</h4>
      {!waves.length ? (
        <p className="muted">None yet. Press Simulate (F5); each run is kept here.</p>
      ) : (
        <table className="specs-table" data-runs="waves">
          <thead><tr><th /><th>Run</th><th>When</th><th>Analyses</th><th>Changed since</th><th /></tr></thead>
          <tbody>
            {waves.map((w) => {
              const shown = isOnScreen(w, sim);
              return (
                <tr key={w.id} data-run={w.id} onContextMenu={(e) => setMenu({ ...pointOf(e), items: waveMenu(w, shown) })}>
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
        <p className="muted">None yet. Run the specs (Simulate → Run specs); each finished table is kept here.</p>
      ) : (
        <table className="specs-table" data-runs="specs">
          <thead><tr><th /><th>Table</th><th>When</th><th>Result</th><th>Changed since</th><th /></tr></thead>
          <tbody>
            {specs.map((r, i) => (
              <tr key={r.id} data-run={r.id} onContextMenu={(e) => setMenu({ ...pointOf(e), items: specMenu(r, i) })}>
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
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} label="Run" data={{ "data-runs": "ctx-menu" }} onClose={() => setMenu(null)} />}
      {renaming && <NamePrompt title="Rename run" label="Name" action="Rename" initial={renaming.name} onSubmit={(n) => rename(renaming.kind, renaming.id, n)} onClose={() => setRenaming(null)} />}
    </div>
  );
}
