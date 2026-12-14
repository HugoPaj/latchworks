// The Specs tab of the results panel: saved measurements with their limits, the conditions
// they are run at, and the table of results across those runs with pass / fail.

import { useEffect, useMemo, useState } from "react";
import { histogram } from "../../../core/specmath.ts";
import { backend } from "../bridge.ts";
import type { ResultKind } from "../model/results.ts";
import { RESULT_LABEL, traceVariable } from "../model/results.ts";
import {
  atUnit,
  contextOf,
  describe,
  EXPRESSION_HELP,
  exprName,
  fingerprint,
  formatValue,
  fromCaceYaml,
  hasLimits,
  isExpressionSignal,
  kindOf,
  KINDS,
  limitsText,
  matrixSize,
  MAX_SPEC_RUNS,
  measureAll,
  passes,
  resolveMatrix,
  signalChoices,
  sourcesOf,
  suggestName,
  summarise,
  SUPPLY_LABEL,
  supplyVolts,
  toCaceYaml,
  toCsv,
  toHtml,
  unitOf,
  type KindDef,
  type RunResult,
  type Summary,
} from "../model/specs.ts";
import type { Cell, Measurement, SupplyLevel } from "../../../core/model/types.ts";
import { uid } from "../../../core/model/types.ts";
import { moveMeasurement, openRun, removeMeasurement, runAll, saveMeasurement, setMatrix, stop, useSpecs } from "../specs-run.ts";
import { activeTestbench, addTestbench, freeTestbenchName, listTestbenches, placeMeasurements, removeTestbench, renameTestbench, switchTestbench } from "../model/testbenches.ts";
import { actions, derived, useApp } from "../store.ts";
import { eng, parseEng } from "../../../core/format.ts";
import { MONTE_CARLO_MODE_LABELS, defaultMonteCarloMode, monteCarloMode, monteCarloModes, type MonteCarloMode } from "../../../core/pdk.ts";
import { Dialog } from "./Dialog.tsx";
import { Icon } from "./Icon.tsx";
import "./specs.css";
import { Select as Picker } from "./Select.tsx";
import { SpecCompareMenu, SpecDeltas } from "./RunHistory.tsx";
import { Dropdown } from "./Dropdown.tsx";
import { ContextMenu, menuPointFor, type MenuEntry } from "./ContextMenu.tsx";

const ANALYSES: ResultKind[] = ["tran", "op", "dc", "ac", "noise", "stb", "sp"];
const PLAIN_UNITS = new Set(["", "%", "dB", "°", "bits"]);

/** What the table says, for the tab and the panel alike. */
function useTable() {
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const state = useSpecs();
  const d = derived();
  const cell = d?.cell ?? null;
  const measurements = cell?.specs?.measurements ?? [];
  const mine = !!cell && state.cellId === cell.id;
  const runs = mine ? state.runs : [];
  const summary = useMemo(() => summarise(measurements, runs), [measurements, runs]);
  const stale = useMemo(() => !!d && mine && runs.length > 0 && state.status === "idle" && fingerprint(d.cell, d.env) !== state.print, [project, cellId, mine, runs.length, state.status, state.print]);
  return { d, cell, measurements, runs, summary, stale, state, mine };
}

/** The tab in the results panel's header. */
/** The Specs tab's mark: runs done while running, failing specs, all passing, or how many measurements. */
export function SpecsBadge() {
  const { runs, summary, state, measurements } = useTable();
  const done = runs.filter((r) => r.status !== "pending" && r.status !== "running").length;
  const failing = summary.rows.filter((r) => r.status === "fail").length;
  return state.status !== "idle" && runs.length > 0 ? (
    <span className="count warn">{done}/{runs.length}</span>
  ) : summary.tone === "fail" ? (
    <span className="count error">{failing || "!"}</span>
  ) : summary.tone === "pass" ? (
    <span className="count ok"><Icon name="check" size={11} /></span>
  ) : measurements.length > 0 ? (
    <span className="count">{measurements.length}</span>
  ) : null;
}

export function SpecsTab({ on }: { on: boolean }) {
  const { runs, summary, state, measurements } = useTable();
  const done = runs.filter((r) => r.status !== "pending" && r.status !== "running").length;
  const failing = summary.rows.filter((r) => r.status === "fail").length;
  return (
    <button role="tab" aria-selected={on} className={`btab${on ? " on" : ""}`} data-specs="tab" title="Specs" onClick={() => useApp.setState({ bottomTab: "specs", bottomOpen: true })}>
      <Icon name="table" size={15} /><span className="btab-label">Specs</span>
      {state.status !== "idle" && runs.length > 0 ? (
        <span className="count warn">{done}/{runs.length}</span>
      ) : summary.tone === "fail" ? (
        <span className="count error">{failing || "!"}</span>
      ) : summary.tone === "pass" ? (
        <span className="count ok"><Icon name="check" size={11} /></span>
      ) : measurements.length > 0 ? (
        <span className="count">{measurements.length}</span>
      ) : null}
    </button>
  );
}

type View = "summary" | "runs" | "spread";

/** Which named testbench the panel shows, with new, rename and remove. Switching keeps the others' runs out of the table. */
function applyEdit(fn: (c: Cell) => Cell, done?: string) {
  try {
    actions.edit(fn);
    if (done) actions.toast(done);
    return true;
  } catch (e) {
    actions.toast((e as Error).message);
    return false;
  }
}

/** Shown only when the cell has more than one testbench (or one is being renamed); New, Rename and Remove are in the ⋯ menu. */
function TestbenchPicker(props: { cell: Cell; disabled: boolean; renaming: string | null; setRenaming: (v: string | null) => void }) {
  const { cell, renaming, setRenaming } = props;
  const all = listTestbenches(cell);
  const active = activeTestbench(cell);
  const apply = applyEdit;
  if (renaming !== null) {
    const commit = () => {
      if (renaming.trim() && renaming.trim() !== active && !apply((c) => renameTestbench(c, active, renaming))) return;
      setRenaming(null);
    };
    return (
      <span className="specs-tb" data-specs="testbench-rename">
        <input autoFocus aria-label="Testbench name" value={renaming} onChange={(e) => setRenaming(e.target.value)} onBlur={commit} onKeyDown={(e) => (e.key === "Enter" ? commit() : e.key === "Escape" ? setRenaming(null) : undefined)} style={{ width: 110 }} />
      </span>
    );
  }
  return (
    <Dropdown className="ghost small specs-tb" title="Testbench: each has its own analyses, conditions and measurements" disabled={props.disabled} button={<span data-specs="testbench">{active} <Icon name="down" size={10} /></span>}>
      {(close) => (
        <>
          {all.map((t) => (
            <button key={t.name} role="menuitemradio" aria-checked={t.name === active} onClick={() => (close(), t.name !== active && apply((c) => switchTestbench(c, t.name)))}>{t.name}</button>
          ))}
        </>
      )}
    </Dropdown>
  );
}

export function Specs() {
  const { d, cell, measurements, runs, summary, stale, state, mine } = useTable();
  const autoRun = useApp((s) => s.autoRun);
  const [view, setView] = useState<View>("summary");
  const [text, setText] = useState("");
  const [failing, setFailing] = useState(false);
  const [conditions, setConditions] = useState(false);
  const [sort, setSort] = useState<{ by: string; dir: 1 | -1 } | null>(null);
  const [spreadOf, setSpreadOf] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);

  if (!d || !cell) return <div className="wave-empty"><p className="muted">Open a schematic to set up its specs.</p></div>;
  const pdk = d.env.pdk;
  const cornerLabel = (id: string) => pdk.simulator.ngspice.corners[id]?.label ?? id;
  const resolved = resolveMatrix(cell.specs?.matrix, pdk, cell);
  const size = matrixSize(resolved, cell);
  const running = state.status !== "idle" && mine;
  const done = runs.filter((r) => r.status !== "pending" && r.status !== "running").length;
  const finished = runs.filter((r) => r.status === "ok" || r.status === "failed");
  const seconds = runs.reduce((s, r) => s + (r.seconds ?? 0), 0);
  const byId = new Map(summary.rows.map((r) => [r.id, r]));
  const needle = text.trim().toLowerCase();

  const conditionText = [
    `${resolved.corners.length} ${resolved.corners.length === 1 ? "corner" : "corners"}`,
    resolved.temperatures.length > 1 ? `${resolved.temperatures.length} temperatures` : `${resolved.temperatures[0]} °C`,
    ...(resolved.supplies.length > 1 ? [`${resolved.supplies.length} supplies`] : resolved.supplies[0] !== "nom" ? [SUPPLY_LABEL[resolved.supplies[0]].toLowerCase()] : []),
    ...(resolved.mc ? [`${resolved.mc} Monte Carlo`] : resolved.sweep ? ["sweep"] : []),
  ].join(" × ");

  const exportAs = async (kind: "csv" | "html" | "cace") => {
    const app = useApp.getState();
    if (kind === "cace") {
      const yaml = toCaceYaml(cell, pdk, finished.length ? finished : undefined);
      if (await (await backend()).saveFile(`${cell.name}.cace.yaml`, yaml, app.dir ?? undefined)) actions.toast("CACE datasheet exported.");
      return;
    }
    if (!finished.length) return actions.toast("Run the specs first: there are no results to export yet.");
    const when = state.at ? new Date(state.at).toLocaleString() : "";
    const content =
      kind === "csv"
        ? toCsv(measurements, finished, cornerLabel)
        : toHtml(measurements, finished, { project: app.project?.name ?? "", cell: cell.name, pdk: `${pdk.manifest.name} ${pdk.version}`, at: when, stale, cornerLabel });
    if (await (await backend()).saveFile(`${cell.name}-specs.${kind}`, content, app.dir ?? undefined)) actions.toast(kind === "csv" ? "Spec table exported." : "Spec report exported.");
  };

  const importCace = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".yaml,.yml";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const parsed = fromCaceYaml(await file.text());
        if (!parsed.measurements.length) return actions.toast("No CACE parameters found in that file.");
        let created: string[] = [];
        actions.edit((c) => {
          const placed = placeMeasurements(c, parsed.measurements, parsed.testbenches);
          created = placed.created;
          return placed.cell;
        });
        if (parsed.matrix) setMatrix(parsed.matrix);
        actions.toast(`Imported ${parsed.measurements.length} ${parsed.measurements.length === 1 ? "spec" : "specs"} from CACE${created.length ? `, into new testbenches ${created.join(", ")}: set up their analyses in Simulate → Analyses` : ""}.`);
      } catch (e) {
        actions.toast(`Could not import CACE file: ${(e as Error).message}`);
      }
    };
    input.click();
  };

  const views: [View, string][] = [["summary", "Summary"], ["runs", "Runs"], ["spread", "Spread"]];
  const testbenches = listTestbenches(cell);
  const activeTb = activeTestbench(cell);
  const addMeasurement = () => useSpecs.setState({ editing: "new" });
  // Only what is needed now: run, the conditions it runs at, and a menu. The testbench picker appears with a second
  // testbench, the views once there are results, the filter with a long list; Failing and Compare sit by the verdict.
  const bar = (
    <div className="specs-bar">
      {(testbenches.length > 1 || renaming !== null) && <TestbenchPicker cell={cell} disabled={running} renaming={renaming} setRenaming={setRenaming} />}
      {running ? (
        <button className="ghost small danger" data-specs="stop" disabled={state.status === "stopping"} onClick={stop}>{state.status === "stopping" ? "Stopping…" : "Stop"}</button>
      ) : (
        <button className="primary small" data-specs="run" disabled={!measurements.length} title={`Run every measurement at ${size} ${size === 1 ? "condition" : "conditions"}`} onClick={() => void runAll()}>
          <Icon name="play" size={11} /> Run all
        </button>
      )}
      <button className="specs-cond" data-specs="conditions" title="Corners, temperatures, supply voltages, sweep points and Monte Carlo runs" onClick={() => setConditions(true)}>
        <span>{conditionText}</span> <Icon name="down" size={10} />
      </button>
      {running && <span className="specs-progress"><span><i style={{ width: `${(100 * done) / Math.max(1, runs.length)}%` }} /></span>{done} of {runs.length} runs</span>}
      <span className="spacer" />
      {measurements.length > 8 && (
        filterOpen || text ? (
          <input className="specs-filter" placeholder={view === "summary" ? "Filter measurements" : "Filter runs"} value={text} onChange={(e) => setText(e.target.value)} onBlur={() => setFilterOpen(false)} onKeyDown={(e) => e.key === "Escape" && (setText(""), setFilterOpen(false))} autoFocus />
        ) : (
          <button className="icon small" title="Filter" aria-label="Filter" onClick={() => setFilterOpen(true)}><Icon name="search" size={13} /></button>
        )
      )}
      {measurements.length > 0 && runs.length > 0 && (
        <>
          <div className="seg specs-views" role="tablist">
            {views.map(([id, label]) => (
              <button key={id} className={view === id ? "on" : ""} data-specs={`view-${id}`} onClick={() => setView(id)}>{label}</button>
            ))}
          </div>
          <Dropdown className="ghost small specs-views-menu" title="View" button={<>{views.find(([id]) => id === view)![1]} <Icon name="down" size={10} /></>}>
            {(close) => views.map(([id, label]) => <button key={id} role="menuitemradio" aria-checked={view === id} onClick={() => (close(), setView(id))}>{label}</button>)}
          </Dropdown>
        </>
      )}
      <Dropdown className="icon small" title="More" align="right" button={<span data-specs="more"><Icon name="more" size={14} /></span>}>
        {(close) => (
          <>
            <button role="menuitem" data-specs="add" onClick={() => (close(), addMeasurement())}>Add measurement</button>
            <hr />
            <button role="menuitem" data-specs="testbench-add" disabled={running} onClick={() => (close(), applyEdit((c) => addTestbench(c, freeTestbenchName(c)), "New testbench: set up its analyses in Simulate → Analyses and add its measurements."))}>New testbench</button>
            <button role="menuitem" disabled={running} onClick={() => (close(), setRenaming(activeTb))}>Rename testbench…</button>
            {testbenches.length > 1 && <button role="menuitem" data-specs="testbench-remove" disabled={running} onClick={() => (close(), applyEdit((c) => removeTestbench(c, activeTb), `Removed testbench ${activeTb}. Undo brings it back.`))}>Remove testbench {activeTb}</button>}
            <hr />
            <button role="menuitem" onClick={() => (close(), importCace())}>Import CACE datasheet…</button>
            {measurements.length > 0 && (
              <>
                <button role="menuitem" onClick={() => (close(), void exportAs("cace"))}>Export CACE datasheet…</button>
                <button role="menuitem" disabled={!finished.length} onClick={() => (close(), void exportAs("csv"))}>Export table as CSV…</button>
                <button role="menuitem" disabled={!finished.length} onClick={() => (close(), void exportAs("html"))}>Export report…</button>
              </>
            )}
          </>
        )}
      </Dropdown>
    </div>
  );

  let body;
  if (!measurements.length) {
    body = (
      <div className="wave-empty">
        <h3>No measurements yet</h3>
        <p className="muted">Save a gain, delay or current, give it limits, and it is checked at every corner.</p>
        <button className="primary small" onClick={() => useSpecs.setState({ editing: "new" })}><Icon name="plus" size={11} /> Add a measurement</button>
      </div>
    );
  } else if (view === "summary") {
    const rows = measurements.filter((m) => (!needle || m.name.toLowerCase().includes(needle) || describe(m).toLowerCase().includes(needle)) && (!failing || byId.get(m.id)?.status === "fail"));
    const runWith = (m: Measurement, v: number | null) => (v === null ? undefined : runs.find((r) => r.status === "ok" && r.values[m.id] === v)?.key);
    const open = (m: Measurement, key: string | undefined) => key && void openRun(key, m.id);
    body = (
      <div className="specs-scroll">
        <table className="specs-table" data-specs="summary">
          <thead>
            <tr><th /><th>Measurement</th><th>What</th><th>Limits</th><th className="num">Typical</th><th className="num">Lowest</th><th className="num">Highest</th><th>Worst case</th><th className="num">Pass</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((m) => {
              const s = byId.get(m.id) as Summary;
              const u = unitOf(m);
              const nominal = runs.find((r) => r.nominal && r.status === "ok")?.key ?? runs.find((r) => r.status === "ok")?.key;
              const cls = (v: number | null) => (hasLimits(m) && v !== null ? (passes(m, v) ? " pass" : " fail") : "");
              return (
                <tr
                  key={m.id}
                  className={s.status}
                  data-spec-row={m.name}
                  onDoubleClick={() => useSpecs.setState({ editing: m.id })}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    const at = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : menuPointFor(e.currentTarget);
                    const worst = s.worst?.key;
                    setMenu({
                      ...at,
                      items: [
                        { label: running ? "Running…" : "Run all specs", id: "run", commandId: "specs-run", disabled: running, disabledReason: "The specs are running", onClick: () => void runAll() },
                        { label: "Show in waveform", id: "show-wave", disabled: !nominal, disabledReason: "Run the specs first", onClick: () => open(m, nominal) },
                        worst && worst !== nominal && { label: "Show worst case", id: "show-worst", onClick: () => open(m, worst) },
                        { type: "divider" },
                        { label: "Edit measurement…", id: "edit", onClick: () => useSpecs.setState({ editing: m.id }) },
                        { label: hasLimits(m) ? "Edit limits…" : "Set limits…", id: "limits", onClick: () => useSpecs.setState({ editing: m.id }) },
                        { label: "Move up", id: "up", onClick: () => moveMeasurement(m.id, -1) },
                        { label: "Move down", id: "down", onClick: () => moveMeasurement(m.id, 1) },
                        { type: "divider" },
                        { label: "Delete measurement", id: "delete", danger: true, onClick: () => removeMeasurement(m.id) },
                      ],
                    });
                  }}
                >
                  <td><span className={`specs-dot ${s.status}`} title={s.status === "pass" ? "Passes at every run" : s.status === "fail" ? "Fails at one or more runs" : s.status === "none" ? "No limits set" : "Not run yet"} /></td>
                  <td className="name">{m.name}</td>
                  <td className="muted">{describe(m)}</td>
                  <td>{limitsText(m) || <button className="link" onClick={() => useSpecs.setState({ editing: m.id })}>Set limits</button>}</td>
                  <td className={`num click${cls(s.typ)}`} title="Open the typical run" onClick={() => open(m, nominal)}>{formatValue(s.typ, u)}</td>
                  <td className={`num click${cls(s.min)}`} title="Open the run with the lowest value" onClick={() => open(m, runWith(m, s.min))}>{formatValue(s.min, u)}</td>
                  <td className={`num click${cls(s.max)}`} title="Open the run with the highest value" onClick={() => open(m, runWith(m, s.max))}>{formatValue(s.max, u)}</td>
                  <td className={s.worst ? `click${s.status === "fail" ? " fail" : ""}` : ""} title={s.worst ? `Open the worst-case run${s.note ? `\n${s.note.label}: ${s.note.text}` : ""}` : undefined} onClick={() => open(m, s.worst?.key)}>
                    {s.worst ? <>{s.worst.value === null ? "No value" : formatValue(s.worst.value, u)} <span className="muted">at {s.worst.label}</span></> : s.n > 0 && !hasLimits(m) ? <span className="muted">no limits</span> : ""}
                  </td>
                  <td className="num">{hasLimits(m) && s.passed + s.failed > 0 ? `${s.passed}/${s.passed + s.failed}` : ""}</td>
                  <td className="tools">
                    <button className="icon small" title="Move up" onClick={() => moveMeasurement(m.id, -1)}><Icon name="up" size={11} /></button>
                    <button className="icon small" title="Move down" onClick={() => moveMeasurement(m.id, 1)}><Icon name="down" size={11} /></button>
                    <button className="icon small" title="Edit" data-specs={`edit-${m.name}`} onClick={() => useSpecs.setState({ editing: m.id })}><Icon name="setup" size={12} /></button>
                    <button className="icon small" title="Delete" onClick={() => removeMeasurement(m.id)}><Icon name="trash" size={12} /></button>
                  </td>
                </tr>
              );
            })}
            {!rows.length && <tr><td colSpan={10} className="muted">Nothing matches the filter.</td></tr>}
            {!needle && !failing && <tr className="specs-addrow"><td /><td colSpan={9}><button className="link" data-specs="add-row" onClick={addMeasurement}><Icon name="plus" size={11} /> Add measurement</button></td></tr>}
          </tbody>
        </table>
        {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} label="Measurement" data={{ "data-specs": "ctx-menu" }} onClose={() => setMenu(null)} />}
      </div>
    );
  } else if (view === "runs") {
    const bad = (r: RunResult) => r.status === "failed" || (r.status === "ok" && measurements.some((m) => m.id in r.values && !passes(m, r.values[m.id])));
    let rows = runs.filter((r) => (!needle || r.label.toLowerCase().includes(needle)) && (!failing || bad(r)));
    if (sort) {
      const key = (r: RunResult) => (sort.by === "run" ? null : r.values[sort.by] ?? null);
      rows = [...rows].sort((a, b) => {
        if (sort.by === "run") return sort.dir * a.label.localeCompare(b.label, undefined, { numeric: true });
        const x = key(a);
        const y = key(b);
        if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
        return sort.dir * (x - y);
      });
    }
    const head = (by: string, label: string, unit?: string) => (
      <th key={by} className={by === "run" ? "" : "num"} aria-sort={sort?.by === by ? (sort.dir > 0 ? "ascending" : "descending") : undefined}>
        <button title="Sort" onClick={() => setSort(sort?.by === by ? (sort.dir > 0 ? { by, dir: -1 } : null) : { by, dir: 1 })}>
          {label}{unit ? <small> {unit}</small> : null}{sort?.by === by ? (sort.dir > 0 ? " ▲" : " ▼") : ""}
        </button>
      </th>
    );
    body = !runs.length ? (
      <div className="wave-empty"><p className="muted">Not run yet. Press <b>Run all</b> to run {measurements.length === 1 ? "the measurement" : `the ${measurements.length} measurements`} at {size} {size === 1 ? "condition" : "conditions"}.</p></div>
    ) : (
      <div className="specs-scroll">
        <table className="specs-table runs" data-specs="runs">
          <thead><tr>{head("run", "Run")}{measurements.map((m) => head(m.id, m.name))}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className={r.nominal ? "nominal" : ""}>
                <td className="name click" title="Open this run's waveforms" onClick={() => r.status === "ok" && void openRun(r.key)}>
                  {r.label}{r.nominal && <span className="specs-tag">typical</span>}
                </td>
                {r.status === "ok" ? (
                  measurements.map((m) => {
                    const known = m.id in r.values;
                    const v = known ? r.values[m.id] : null;
                    const ok = known && hasLimits(m) ? passes(m, v) : null;
                    return (
                      <td key={m.id} className={`num click${ok === null ? "" : ok ? " pass" : " fail"}`} title={v === null ? (known ? r.why?.[m.id] ?? "No value" : "Added since this run: run again") : (r.notes?.[m.id] ?? "Open this run with the measured points marked")} onClick={() => void openRun(r.key, m.id)}>
                        {known ? (v === null ? "no value" : formatValue(v, unitOf(m))) : "…"}
                      </td>
                    );
                  })
                ) : (
                  <td colSpan={measurements.length} className={r.status === "failed" ? "fail" : "muted"}>
                    {r.status === "failed" ? `Did not simulate: ${r.message ?? "the simulator stopped."}` : r.status === "running" ? "Simulating…" : r.status === "stopped" ? "Stopped before it ran" : "Waiting"}
                  </td>
                )}
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={measurements.length + 1} className="muted">Nothing matches the filter.</td></tr>}
          </tbody>
        </table>
      </div>
    );
  } else {
    const m = measurements.find((x) => x.id === spreadOf) ?? measurements[0];
    body = (
      <div className="specs-spread">
        <div className="specs-chips">
          {measurements.map((x) => <button key={x.id} className={x.id === m.id ? "on" : ""} onClick={() => setSpreadOf(x.id)}>{x.name}</button>)}
        </div>
        <Spread m={m} runs={runs} summary={byId.get(m.id) as Summary} />
      </div>
    );
  }

  return (
    <div className="specs">
      {bar}
      {mine && state.error && <div className="specs-note error">{state.error}</div>}
      {!running && measurements.length > 0 && runs.length > 0 && (
        // One line: the verdict, with when and how it was run beside it rather than beneath.
        <div className="specs-result">
          <span className={`specs-verdict ${summary.tone}`} data-specs="verdict">{summary.verdict}</span>
          {(summary.tone === "fail" || failing) && <button className={`ghost small${failing ? " on" : ""}`} aria-pressed={failing} data-specs="failing" onClick={() => setFailing(!failing)}>{failing ? "Showing failing only" : "Show only failing"}</button>}
          <SpecCompareMenu cellId={cell.id} />
          {runs.length > 0 && (
            <span className={`specs-note${stale ? " stale" : ""}`} data-specs="note">
              {stale && <b>The drawing, the settings or the measurements have changed since these results. {autoRun ? "Re-running…" : "Run again to update them."} </b>}
              <span className="specs-when">
                Run {state.at ? new Date(state.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : ""} · {finished.length} {finished.length === 1 ? "run" : "runs"}
                {seconds > 0 ? ` · ${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s of simulation` : ""}
                {runs.some((r) => r.status === "stopped") ? ` · stopped early: ${runs.filter((r) => r.status === "stopped").length} not run` : ""}
              </span>
            </span>
          )}
        </div>
      )}
      {!running && measurements.length > 0 && runs.length > 0 && <SpecDeltas cellId={cell.id} measurements={measurements} runs={runs} />}
      {body}
      {state.editing && <MeasurementForm key={state.editing} cell={cell} id={state.editing} />}
      {conditions && <Conditions cell={cell} onClose={() => setConditions(false)} />}
    </div>
  );
}

// ---------- spread of one measurement across the runs ----------

function Spread({ m, runs, summary }: { m: Measurement; runs: RunResult[]; summary: Summary }) {
  const values = runs.filter((r) => r.status === "ok" && typeof r.values[m.id] === "number").map((r) => r.values[m.id] as number);
  const u = unitOf(m);
  if (values.length < 2) return <p className="muted">{values.length ? `One run: ${formatValue(values[0], u)}. Add corners, temperatures or Monte Carlo runs to see a spread.` : "Not run yet."}</p>;
  const bins = Math.min(24, Math.max(5, Math.ceil(Math.sqrt(values.length) * 1.5)));
  const h = histogram(values, bins)!;
  // Widen the axis so the limits are in view.
  const lo = Math.min(h.lo, m.min ?? Infinity);
  const hi = Math.max(h.hi, m.max ?? -Infinity);
  const pad = (hi - lo) * 0.04;
  const W = 520;
  const H = 150;
  const x = (v: number) => 8 + ((v - (lo - pad)) / (hi - lo + 2 * pad)) * (W - 16);
  const top = Math.max(...h.counts);
  const bw = (h.hi - h.lo) / bins;
  const total = summary.passed + summary.failed;
  return (
    <div className="specs-hist" data-specs="spread">
      <svg viewBox={`0 0 ${W} ${H + 22}`} width={W} role="img" aria-label={`Histogram of ${m.name}`}>
        {h.counts.map((c, i) => {
          const a = h.lo + i * bw;
          // A bin is red as soon as one run in it is outside the limits.
          const last = i === bins - 1;
          const ok = values.every((v) => v < a || (last ? v > a + bw : v >= a + bw) || passes(m, v));
          const height = top ? (c / top) * (H - 10) : 0;
          return <rect key={i} x={x(a) + 0.5} y={H - height} width={Math.max(1, x(a + bw) - x(a) - 1)} height={height} className={hasLimits(m) ? (ok ? "pass" : "fail") : ""}><title>{`${formatValue(a, u)} to ${formatValue(a + bw, u)}: ${c} ${c === 1 ? "run" : "runs"}`}</title></rect>;
        })}
        <line x1={0} x2={W} y1={H} y2={H} className="axis" />
        {[m.min, m.max].map((l, i) => l !== undefined && <g key={i}><line x1={x(l)} x2={x(l)} y1={0} y2={H} className="limit" /><text x={x(l) + (i ? -4 : 4)} y={10} textAnchor={i ? "end" : "start"} className="limit">{i ? "max" : "min"}</text></g>)}
        {summary.mean !== null && <line x1={x(summary.mean)} x2={x(summary.mean)} y1={H - 6} y2={H + 4} className="mean" />}
        <text x={x(h.lo)} y={H + 16}>{formatValue(h.lo, u)}</text>
        <text x={x(h.hi)} y={H + 16} textAnchor="end">{formatValue(h.hi, u)}</text>
      </svg>
      <dl>
        <dt>Runs</dt><dd>{values.length}</dd>
        <dt>Mean</dt><dd>{formatValue(summary.mean, u)}</dd>
        <dt>Std. deviation σ</dt><dd>{formatValue(summary.sigma, u, 3)}</dd>
        <dt>Lowest</dt><dd>{formatValue(summary.min, u)}</dd>
        <dt>Highest</dt><dd>{formatValue(summary.max, u)}</dd>
        {hasLimits(m) && total > 0 && <><dt>Yield</dt><dd className={summary.failed ? "fail" : "pass"}>{Number(((100 * summary.passed) / total).toFixed(1))} % ({summary.passed} of {total})</dd></>}
        {summary.cpk !== null && <><dt>Cpk</dt><dd className={summary.cpk < 1 ? "fail" : "pass"}>{summary.cpk.toFixed(2)}</dd></>}
        {hasLimits(m) && <><dt>Limits</dt><dd>{limitsText(m)}</dd></>}
      </dl>
    </div>
  );
}

// ---------- form fields ----------

/** A number that may be left empty. Accepts "5n", "2.5", "1e-9". */
function OptNumber(props: { label: string; value: number | undefined; unit: string; onChange: (v: number | undefined) => void; note?: string; name?: string }) {
  const plain = PLAIN_UNITS.has(props.unit);
  const show = (v: number | undefined) => (v === undefined ? "" : plain ? String(v) : eng(v, props.unit, 6));
  const [text, setText] = useState(show(props.value));
  const [bad, setBad] = useState(false);
  useEffect(() => setText(show(props.value)), [props.value, props.unit]);
  const commit = () => {
    if (!text.trim()) return setBad(false), props.onChange(undefined);
    const v = parseEng(text);
    if (v === null) return setBad(true);
    setBad(false);
    props.onChange(v);
    setText(show(v));
  };
  return (
    <label className={`field${bad ? " bad" : ""}`} title={props.note}>
      <span className="field-label">{props.label}</span>
      <span className="field-input">
        <input value={text} data-specs={props.name} placeholder="none" inputMode="decimal" onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
        {plain && props.unit && <span className="unit">{props.unit}</span>}
      </span>
      {bad && <span className="field-note bad">Not a number</span>}
    </label>
  );
}

function Select<T extends string>(props: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; name?: string }) {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      <span className="field-input">
        <Picker value={props.value} data-specs={props.name} onChange={(e) => props.onChange(e.target.value as T)}>
          {props.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Picker>
      </span>
    </label>
  );
}

const EDGES: { value: "rise" | "fall" | "either"; label: string }[] = [{ value: "rise", label: "Rising" }, { value: "fall", label: "Falling" }, { value: "either", label: "Either" }];

// ---------- the measurement form ----------

function MeasurementForm({ cell, id }: { cell: Cell; id: string }) {
  const d = derived()!;
  const sim = useApp((s) => s.sim);
  const existing = cell.specs?.measurements.find((m) => m.id === id);
  const choices = useMemo(() => signalChoices(cell, d.env), [cell, d.env]);
  const others = (cell.specs?.measurements ?? []).filter((m) => m.id !== id);
  const taken = others.map((m) => m.name);
  const fresh = (): Measurement => {
    const [a, b] = choices.nets;
    const base: Measurement = b ? { id: uid("m"), name: "", analysis: "tran", kind: "delay", reference: a, signal: b, refEdge: "either", edge: "either" } : { id: uid("m"), name: "", analysis: "tran", kind: "max", signal: a };
    return base;
  };
  const [m, setM] = useState<Measurement>(existing ?? fresh);
  const [named, setNamed] = useState(!!existing);
  const k = kindOf(m.kind);
  const unit = unitOf(m);
  const close = () => useSpecs.setState({ editing: null });
  const patch = (p: Partial<Measurement>) => setM((x) => ({ ...x, ...p }));

  const netOptions = [
    ...choices.nets.map((n) => ({ value: n, label: n.toUpperCase() })),
    ...choices.sources.map((s) => ({ value: `i(v${s.toLowerCase()})`, label: `Current through ${sourceName(s)}` })),
  ];
  const sourceOptions = choices.sources.map((s) => ({ value: s.toLowerCase(), label: sourceName(s) }));
  const noiseOptions = [{ value: "onoise_spectrum", label: "Output noise" }, { value: "inoise_spectrum", label: "Input-referred noise" }];
  const stbOptions = [{ value: "loop_gain", label: "Loop gain" }];
  const portNums = cell.parts.filter((p) => p.kind === "port").map((p) => p.portNum ?? 1).sort((a, b) => a - b);
  const spNums = portNums.length ? [...new Set(portNums)] : [1, 2];
  const spOptions = spNums.flatMap((i) => spNums.map((j) => ({ value: `s_${i}_${j}`, label: `S${i}${j}` })));
  const optionsFor = (analysis: ResultKind, signal: KindDef["signal"] | undefined) =>
    signal === "source" ? sourceOptions : signal === "noise" ? noiseOptions : analysis === "stb" ? stbOptions : analysis === "sp" ? spOptions : netOptions;
  // A net-like signal may also be an expression over signals, e.g. v(outp) - v(outn) or v(out)/v(in).
  const exprOk = k?.signal === "net" && (m.analysis === "tran" || m.analysis === "dc" || m.analysis === "ac" || m.analysis === "hb");
  const exprSignal = isExpressionSignal(m.signal);
  const signalOptions = [...optionsFor(m.analysis, k?.signal), ...(exprOk ? [{ value: EXPR_SIGNAL, label: "Expression…" }] : [])];
  const pickSignal = (signal: string) => {
    if (signal !== EXPR_SIGNAL) return patch({ signal, unit: undefined });
    const was = m.signal && !exprSignal ? traceVariable(m.signal) : "";
    patch({ signal: `=${was}` });
  };

  /** Changing what is measured keeps what still applies and fills in what is newly needed. */
  const retarget = (analysis: ResultKind, kind: string) => {
    const nk = kindOf(kind)!;
    const options = optionsFor(analysis, nk.signal);
    const keep = nk.signal === "net" && isExpressionSignal(m.signal) ? m.signal : nk.signal && options.some((o) => o.value === m.signal) ? m.signal : nk.signal ? options[nk.signal === "net" && nk.reference && options.length > 1 ? 1 : 0]?.value : undefined;
    setM((x) => ({
      id: x.id,
      name: x.name,
      analysis,
      kind,
      ...(keep ? { signal: keep } : {}),
      ...(nk.reference && nk.refSource ? { reference: sourceOptions.some((o) => o.value === x.reference) ? x.reference : sourceOptions[0]?.value } : nk.reference ? { reference: x.reference ?? netOptions.find((o) => o.value !== keep)?.value ?? netOptions[0]?.value, refEdge: x.refEdge ?? "either" } : {}),
      ...(nk.edge ? { edge: x.edge ?? "either" } : {}),
      ...(nk.nth && x.nth ? { nth: x.nth } : {}),
      ...(nk.at ? { at: nk.at.fallback ?? (kindOf(x.kind)?.at?.unit === nk.at.unit ? x.at : undefined) } : {}),
      ...(nk.window && x.from !== undefined ? { from: x.from } : {}),
      ...(nk.window && x.to !== undefined ? { to: x.to } : {}),
      ...(kind === "expr" ? { expr: x.expr ?? "", unit: x.unit ?? "" } : isExpressionSignal(keep) && x.unit ? { unit: x.unit } : {}),
      ...(x.target !== undefined ? { target: x.target } : {}),
    }));
  };
  const kinds = KINDS.filter((x) => x.analyses.includes(m.analysis));

  const name = named && m.name.trim() ? m.name.trim() : suggestName(m, taken);
  const clash = taken.includes(name);
  const problem = !k ? "Choose what to measure." : clash ? "Another measurement already has that name." : k.signal && !m.signal ? "Choose a signal." : isExpressionSignal(m.signal) && !(m.signal ?? "").replace(/^=/, "").trim() ? "Enter the signal expression." : k.reference && !m.reference ? (k.refSource ? "Choose the supply source." : "Choose the signal the delay starts from.") : m.kind === "expr" && !(m.expr ?? "").trim() ? "Enter an expression." : k.at && k.at.fallback === undefined && !k.at.optional && m.at === undefined ? `Enter ${k.at.label.toLowerCase()}.` : m.min !== undefined && m.max !== undefined && m.min > m.max ? "The minimum is above the maximum." : null;

  // The figure in the simulation that is on screen, as a check that the form says what is meant.
  const preview = useMemo(() => {
    if (problem || sim.status !== "done" || sim.cellId !== cell.id || !sim.plots.length) return null;
    try {
      const made = { ...m, name };
      const got = measureAll([...others, made], contextOf(sim.plots, sim.ran ?? cell.sim, sourcesOf(cell, d.env)))[m.id];
      return got.value === null ? { text: got.why ?? "No value", ok: false } : { text: formatValue(got.value, unit), ok: true };
    } catch {
      return null;
    }
  }, [m, name, sim.plots, problem]);

  const save = () => {
    if (problem) return;
    saveMeasurement({ ...m, name });
    close();
  };

  return (
    <Dialog ariaLabel="Measurement" className="specs-form" onClose={close}>
      <div className="dialog-head">
        <h3>{existing ? "Edit measurement" : "Add a measurement"}</h3>
        <button className="icon" title="Close" aria-label="Close" onClick={close}><Icon name="close" /></button>
      </div>
        <div className="sim-grid">
          <Select label="Read from" name="analysis" value={m.analysis} options={ANALYSES.map((a) => ({ value: a, label: RESULT_LABEL[a] }))} onChange={(a) => retarget(a, KINDS.find((x) => x.id === m.kind && x.analyses.includes(a))?.id ?? KINDS.find((x) => x.analyses.includes(a))!.id)} />
          <Select label="Measure" name="kind" value={m.kind} options={kinds.map((x) => ({ value: x.id, label: x.label }))} onChange={(kind) => retarget(m.analysis, kind)} />
        </div>
        <p className="muted specs-about">{k?.about}</p>
        <div className="sim-grid">
          {k?.reference && <Select label={k.refSource ? "Supply source" : m.analysis === "hb" ? "Input signal" : "From signal"} name="reference" value={m.reference ?? ""} options={k.refSource ? sourceOptions : netOptions} onChange={(reference) => patch({ reference })} />}
          {k?.refEdge && <Select label="From edge" name="refEdge" value={m.refEdge ?? "either"} options={EDGES} onChange={(refEdge) => patch({ refEdge })} />}
          {k?.signal && <Select label={k.reference ? (m.analysis === "hb" ? "Output signal" : "To signal") : k.signal === "source" ? "Source" : k.signal === "noise" ? "Noise" : m.analysis === "sp" ? "Reflection" : "Signal"} name="signal" value={exprSignal ? EXPR_SIGNAL : m.signal ?? ""} options={signalOptions} onChange={pickSignal} />}
          {k?.edge && <Select label={k.reference ? "To edge" : "Edge"} name="edge" value={m.edge ?? "either"} options={EDGES} onChange={(edge) => patch({ edge })} />}
          {k?.at && <OptNumber label={k.at.label} name="at" value={m.at ?? k.at.fallback} unit={atUnit(m)} onChange={(at) => patch({ at })} {...(k.at.optional ? { note: k.at.optional } : {})} />}
          {k?.nth && <OptNumber label="Which occurrence" name="nth" value={m.nth ?? 1} unit="" onChange={(nth) => patch({ nth: nth && nth > 1 ? Math.round(nth) : undefined })} note="1 is the first" />}
          {k?.window && <OptNumber label={m.analysis === "noise" || m.analysis === "sp" ? "From frequency" : "Window from"} name="from" value={m.from} unit={m.analysis === "noise" || m.analysis === "sp" ? "Hz" : m.analysis === "dc" ? "V" : "s"} onChange={(from) => patch({ from })} note="Empty: the start" />}
          {k?.window && <OptNumber label={m.analysis === "noise" || m.analysis === "sp" ? "To frequency" : "Window to"} name="to" value={m.to} unit={m.analysis === "noise" || m.analysis === "sp" ? "Hz" : m.analysis === "dc" ? "V" : "s"} onChange={(to) => patch({ to })} note="Empty: the end" />}
        </div>
        {exprOk && exprSignal && (
          <div className="sim-grid">
            <label className="field" title={m.analysis === "ac" ? "Over the signals of the run, point by point. In AC give the complex ratio, e.g. v(out)/v(in) or (v(outp)-v(outn))/(v(inp)-v(inn)): gain and phase are taken from it." : "Over the signals of the run, point by point: + − * / ( ), abs, sqrt, db20, deriv, integ, smooth. Example: v(outp) - v(outn)"}>
              <span className="field-label">Signal expression</span>
              <span className="field-input"><input value={(m.signal ?? "").replace(/^=/, "")} data-specs="signal-expr" spellCheck={false} placeholder={m.analysis === "ac" ? "v(out)/v(in)" : "v(outp) - v(outn)"} onChange={(e) => patch({ signal: `=${e.target.value}` })} /></span>
            </label>
            <label className="field specs-unit">
              <span className="field-label">Unit</span>
              <span className="field-input"><input value={m.unit ?? ""} placeholder="V, A, …" onChange={(e) => patch({ unit: e.target.value.trim() || undefined })} /></span>
            </label>
          </div>
        )}
        {m.kind === "expr" && (
          <>
            <label className="field" title={`${EXPRESSION_HELP}${others.length ? ` Measurements: ${others.map((o) => exprName(o.name)).join(", ")}.` : ""}`}>
              <span className="field-label">Expression</span>
              <span className="field-input"><input value={m.expr ?? ""} data-specs="expr" spellCheck={false} placeholder="(t_phl + t_plh) / 2" onChange={(e) => patch({ expr: e.target.value })} /></span>
            </label>
            <label className="field specs-unit">
              <span className="field-label">Unit of the result</span>
              <span className="field-input"><input value={m.unit ?? ""} placeholder="s, V, A, Hz, …" onChange={(e) => patch({ unit: e.target.value.trim() })} /></span>
            </label>
          </>
        )}
        <h4>Limits</h4>
        <div className="sim-grid three">
          <OptNumber label="Minimum" name="min" value={m.min} unit={unit} onChange={(min) => patch({ min })} />
          <OptNumber label="Maximum" name="max" value={m.max} unit={unit} onChange={(max) => patch({ max })} />
          <OptNumber label="Target" name="target" value={m.target} unit={unit} onChange={(target) => patch({ target })} note="For reference only" />
        </div>
        <label className="field">
          <span className="field-label">Name</span>
          <span className="field-input"><input value={named ? m.name : ""} data-specs="name" placeholder={suggestName(m, taken)} onChange={(e) => (setNamed(true), patch({ name: e.target.value }))} /></span>
        </label>
        <div className="dialog-foot">
          <span className="sim-summary">
            {problem ? <span className="form-error">{problem}</span> : preview ? <span className={preview.ok ? "muted" : "form-error"}>In the simulation on screen: <b>{preview.text}</b></span> : null}
          </span>
          <button className="ghost" onClick={close}>Cancel</button>
          <button className="primary" data-specs="save" disabled={!!problem} onClick={save}>{existing ? "Save" : "Add"}</button>
        </div>
    </Dialog>
  );
}

/** The signal menu's entry that turns the signal into an expression. */
const EXPR_SIGNAL = "__expression";

const sourceName = (id: string) => (/^supply_/i.test(id) ? `${id.replace(/^supply_/i, "").toUpperCase()} supply` : id.toUpperCase());

// ---------- the conditions ----------

function Conditions({ cell, onClose }: { cell: Cell; onClose: () => void }) {
  const d = derived()!;
  const pdk = d.env.pdk;
  const ng = pdk.simulator.ngspice;
  const r = resolveMatrix(cell.specs?.matrix, pdk, cell);
  const all = Object.keys(ng.corners);
  const [custom, setCustom] = useState("");
  const size = matrixSize(r, cell);
  const standard = [...new Set([ng.temperature.min, ng.temperature.default, ng.temperature.max])];
  const temps = [...new Set([...standard, ...r.temperatures])].sort((a, b) => a - b);

  const toggleCorner = (c: string) => {
    const next = r.corners.includes(c) ? r.corners.filter((x) => x !== c) : all.filter((x) => x === c || r.corners.includes(x));
    if (!next.length) return;
    setMatrix({ corners: next.length === all.length ? undefined : next });
  };
  const toggleTemp = (t: number) => {
    const next = r.temperatures.includes(t) ? r.temperatures.filter((x) => x !== t) : [...r.temperatures, t].sort((a, b) => a - b);
    if (next.length) setMatrix({ temperatures: next });
  };
  const toggleSupply = (l: SupplyLevel) => {
    const next = r.supplies.includes(l) ? r.supplies.filter((x) => x !== l) : [...r.supplies, l];
    if (next.length) setMatrix({ supplies: next.length === 1 && next[0] === "nom" ? undefined : next });
  };
  const addTemp = () => {
    const t = Number(custom);
    if (!custom.trim() || !Number.isFinite(t)) return;
    if (t < ng.temperature.min || t > ng.temperature.max) return actions.toast(`The models of this PDK are valid from ${ng.temperature.min} °C to ${ng.temperature.max} °C.`);
    if (!r.temperatures.includes(t)) setMatrix({ temperatures: [...r.temperatures, t].sort((a, b) => a - b) });
    setCustom("");
  };
  const chip = (on: boolean, label: string, click: () => void, key: string, note?: string) => (
    <button key={key} className={on ? "on" : ""} aria-pressed={on} data-specs={`cond-${key}`} onClick={click}>{label}{note && <small> {note}</small>}</button>
  );
  const sweep = cell.sim.sweep;

  return (
    <Dialog ariaLabel="Conditions" className="specs-form" onClose={onClose}>
      <div className="dialog-head">
        <h3 title="Every measurement is run at every combination of what is chosen here.">Conditions to run at</h3>
        <button className="icon" title="Close" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
      </div>
        <h4>Process corners</h4>
        <div className="specs-chips">
          {all.map((c) => chip(r.corners.includes(c), ng.corners[c].label, () => toggleCorner(c), `corner-${c}`))}
          <button className="link" onClick={() => setMatrix({ corners: undefined })}>All</button>
          <button className="link" onClick={() => setMatrix({ corners: [d.env.project.corner] })}>Only {ng.corners[d.env.project.corner]?.label ?? d.env.project.corner}</button>
        </div>
        <h4>Temperatures</h4>
        <div className="specs-chips">
          {temps.map((t) => chip(r.temperatures.includes(t), `${t} °C`, () => toggleTemp(t), `temp-${t}`))}
          <input className="specs-filter narrow" placeholder="Add °C" value={custom} inputMode="decimal" onChange={(e) => setCustom(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addTemp()} onBlur={addTemp} />
          <button className="link" data-specs="cond-temp-all" onClick={() => setMatrix({ temperatures: standard })}>Coldest, typical, hottest</button>
        </div>
        <h4 title={`Voltages are those the PDK states for its ${pdk.supplies[pdk.defaultSupply].label} supply; other supplies move the same way.${(pdk.supplies[pdk.defaultSupply] as { min?: number }).min === undefined ? " The PDK states no minimum, so low is 10 % under nominal." : ""}`}>Supply voltage</h4>
        <div className="specs-chips">
          {(["min", "nom", "max"] as SupplyLevel[]).map((l) => chip(r.supplies.includes(l), SUPPLY_LABEL[l], () => toggleSupply(l), `supply-${l}`, `${Number(supplyVolts(pdk, pdk.defaultSupply, l).toPrecision(4))} V`))}
        </div>
        <h4>Within each condition</h4>
        <div className="specs-chips">
          {chip(!r.sweep && !r.mc, "One run", () => setMatrix({ sweep: undefined, mc: undefined }), "one")}
          {chip(r.sweep && !r.mc, sweep ? `Parameter sweep, ${Math.round(sweep.count)} points` : "Parameter sweep", () => (sweep ? setMatrix({ sweep: true, mc: undefined }) : actions.toast("Set up a parameter sweep in the simulation settings first.")), "sweep")}
          {!ng.monteCarlo && <span className="muted small" title="This PDK has no statistical models.">No Monte Carlo</span>}
          {ng.monteCarlo && chip(r.mc > 0, "Monte Carlo", () => setMatrix({ mc: r.mc > 0 ? undefined : 50, sweep: undefined }), "mc")}
          {r.mc > 0 && (
            <label className="specs-inline">
              runs
              <input className="specs-filter narrow" defaultValue={r.mc} key={r.mc} inputMode="numeric" onBlur={(e) => { const n = Math.round(Number(e.target.value)); if (Number.isFinite(n) && n >= 2) setMatrix({ mc: Math.min(n, MAX_SPEC_RUNS) }); }} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
            </label>
          )}
          {r.mc > 0 && monteCarloModes(pdk).length > 1 && (() => {
            const mode: MonteCarloMode = r.mcMode ?? cell.sim.mc?.mode ?? defaultMonteCarloMode(pdk);
            return (
              <label className="specs-inline" title={monteCarloMode(pdk, mode)?.varies}>
                varies
                <Picker value={mode} aria-label="What the Monte Carlo runs vary" data-specs="cond-mc-mode" onChange={(e) => setMatrix({ mcMode: e.target.value as MonteCarloMode })}>
                  {monteCarloModes(pdk).map((m) => <option key={m} value={m}>{MONTE_CARLO_MODE_LABELS[m]}</option>)}
                </Picker>
              </label>
            );
          })()}
        </div>
        <div className="dialog-foot">
          <span className="sim-summary">
            <span className={size > MAX_SPEC_RUNS ? "form-error" : "muted"} data-specs="cond-size">
              {size.toLocaleString("en")} {size === 1 ? "run" : "runs"}{size > MAX_SPEC_RUNS ? `: at most ${MAX_SPEC_RUNS.toLocaleString("en")} at a time` : ""}
            </span>
          </span>
          <button className="primary" data-specs="cond-done" onClick={onClose}>Done</button>
        </div>
    </Dialog>
  );
}
