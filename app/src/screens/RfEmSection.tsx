// "RF / EM Extraction" in the layout's PEX drawer: the RLCK model of the open layout's coils and
// lines (core/pex-rf.ts) with its branches and couplings, the decks for openEMS, Palace and
// FastHenry (core/em-extract.ts) written into the project's em/ folder, a FastHenry or openEMS
// run on the backend (core/em-job.ts; a job in the Jobs tab, cancellable; openEMS once its add-on
// is installed, offered inline) with its L(f), R(f), Q(f) and self-resonance, and a solver's result (the run's, a Touchstone file, or FastHenry's Zc.mat)
// as a SPICE model of the cell that goes into a schematic as an S-parameter block in one click.

import { useEffect, useRef, useState } from "react";
import { Icon } from "../ui/Icon.tsx";
import { Switch } from "../ui/Switch.tsx";
import { buildEmJob, EM_SOLVERS, emTouchstoneToCellModel, parseFastHenryImpedance, parseFastHenryZ, type EmCellModel, type EmSolver } from "../../../core/em-extract.ts";
import { calibrateRfToFastHenry, EM_TOOL_INFO, readEmRun, type EmReport, type EmToolInfo } from "../../../core/em-job.ts";
import { emModelIntoCell, rfModelIntoProject } from "../../../core/rf-cell.ts";
import { uid } from "../../../core/model/types.ts";
import { finishJob, startJob } from "../jobs-store.ts";
import type { LayoutCell } from "../../../core/layout-types.ts";
import { extractRfParasitics, type RfParasitics } from "../../../core/pex-rf.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { parseTouchstone } from "../../../core/touchstone.ts";
import { backend } from "../bridge.ts";
import { actions, useApp } from "../store.ts";
import { Select } from "../ui/Select.tsx";
import { AddonInstallPrompt, useAddonsRevision } from "../ui/Addons.tsx";

/**
 * Puts an EM model into a cell's schematic as an S-parameter block, or refreshes the block that
 * already holds a model of the same name there (one undo step). Returns the block's name.
 */
export function placeEmModel(cellId: string, model: EmCellModel): string | null {
  let placed: string | null = null;
  actions.editProject((p) => {
    const cell = p.cells.find((c) => c.id === cellId);
    if (!cell) return p;
    const r = emModelIntoCell(cell, model);
    placed = r.name;
    return { ...p, cells: p.cells.map((c) => (c.id === cellId ? r.cell : c)) };
  });
  return placed;
}

/**
 * Puts a physical (R, L, C, K) model of the layout into a cell's schematic as an imported
 * subcircuit block, or refreshes the one there (one undo step). Returns the block's name.
 */
export function placeRfModel(cellId: string, x: RfParasitics, source: string): string | null {
  let placed: string | null = null;
  actions.editProject((p) => {
    if (!p.cells.some((c) => c.id === cellId)) return p;
    const r = rfModelIntoProject(p, cellId, x, source);
    placed = r.name;
    return r.project;
  });
  return placed;
}

const fmt = (v: number, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : "∞");

export function RfEmSection({ layout, pdk }: { layout: LayoutCell; pdk: Pdk }) {
  const dir = useApp((s) => s.dir);
  const cells = useApp((s) => s.project?.cells ?? []);
  const cellId = useApp((s) => s.cellId);
  const [tools, setTools] = useState<Record<string, EmToolInfo> | null>(null);
  const [running, setRunning] = useState<{ name: string; jobId: string } | null>(null);
  const [report, setReport] = useState<EmReport | null>(null);
  const [withC, setWithC] = useState(true);
  const [target, setTarget] = useState<string>("");
  const alive = useRef(true);
  const [fGhz, setFGhz] = useState("5");
  const [rlck, setRlck] = useState<RfParasitics | null>(null);
  const [solver, setSolver] = useState<EmSolver>("openems");
  const [fStart, setFStart] = useState("0.1");
  const [fStop, setFStop] = useState("20");
  const [points, setPoints] = useState("101");
  const [problem, setProblem] = useState<string | null>(null);
  const [model, setModel] = useState<EmCellModel | null>(null);
  const [written, setWritten] = useState<string | null>(null);
  /** The RLCK model fitted to the last FastHenry run: noisy, passive, exact at DC. */
  const [physical, setPhysical] = useState<RfParasitics | null>(null);
  const stale = rlck && rlck.cell !== layout.name;
  const reportStale = report && report.cell !== layout.name;
  const into = cells.find((c) => c.id === target) ?? cells.find((c) => c.id !== cellId) ?? cells.find((c) => c.id === cellId);

  const addonsRev = useAddonsRevision();
  useEffect(() => {
    alive.current = true;
    void backend()
      .then((b) => b.detectEmTools())
      .then((t) => alive.current && setTools(t))
      .catch(() => {});
    return () => {
      alive.current = false;
    };
  }, [addonsRev]);
  const runnable = solver === "fasthenry" || solver === "openems";

  /** Runs FastHenry or openEMS on the backend as a job of its own: the panel stays usable, and Cancel (here or in the Jobs tab) stops it. */
  const runSolver = async () => {
    let job;
    const which = solver === "openems" ? "openems" : "fasthenry";
    try {
      job = buildEmJob(layout, pdk, { solver: which, fStartGhz: Number(fStart), fStopGhz: Number(fStop), points: Number(points) || 101, job: uid("em") });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      return;
    }
    const b = await backend();
    const name = job.job!;
    const jobId = startJob({ kind: "em", label: `${EM_TOOL_INFO[which].label} ${layout.name}`, cancel: () => void b.cancel([name]) });
    setRunning({ name, jobId });
    setProblem(null);
    try {
      const run = await b.runEmJob(job);
      const r = readEmRun(job, run, { substrateC: withC });
      finishJob(jobId, r.status === "ok" ? "done" : r.status === "cancelled" ? "cancelled" : "failed", { log: r.log, message: r.fix ? `${r.summary} ${r.fix}` : r.summary });
      if (alive.current) {
        setReport(r);
        if (r.model) setModel(r.model);
        let fitted: RfParasitics | null = null;
        if (which === "fasthenry" && r.ok && r.raw) {
          try {
            fitted = calibrateRfToFastHenry(layout, pdk, parseFastHenryImpedance(r.raw), job, { subcktName: `${layout.name}_rlck` });
          } catch {
            fitted = null;
          }
        }
        setPhysical(fitted);
      }
      actions.toast(r.fix && r.status !== "cancelled" ? `${r.summary} ${r.fix}` : r.summary);
    } catch (e) {
      finishJob(jobId, "failed", { message: e instanceof Error ? e.message : String(e) });
      if (alive.current) setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      if (alive.current) setRunning(null);
    }
  };
  const cancelRun = async () => {
    if (running) await (await backend()).cancel([running.name]);
  };
  const insert = (m: EmCellModel) => {
    if (!into) return;
    const name = placeEmModel(into.id, m);
    const pins = report && !reportStale && report.model === m ? report.terminals.map((t, i) => `p${i + 1} to ${t}`).join(", ") : `p1..p${m.ports}`;
    if (name) actions.toast(`${name} in ${into.name} holds ${m.touchstoneName}. Wire ${pins}; each port is referred to ground.`);
  };

  const insertPhysical = (x: RfParasitics, source: string) => {
    if (!into) return;
    const name = placeRfModel(into.id, x, source);
    if (name) actions.toast(`${name} in ${into.name} is the R, L, C, K model of ${layout.name} (pins ${x.ports.join(", ")}): passive, exact at DC, and its resistors make the coil's thermal noise.`);
  };

  const extract = () => {
    try {
      const x = extractRfParasitics(layout, pdk, { fGhz: Number(fGhz) || 5 });
      setRlck(x);
      setProblem(x.branches.length ? null : x.notes[x.notes.length - 1] ?? null);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    }
  };
  const writeDeck = async () => {
    try {
      const job = buildEmJob(layout, pdk, { solver, fStartGhz: Number(fStart), fStopGhz: Number(fStop), points: Number(points) || 101 });
      const b = await backend();
      const folder = `em/${layout.name.replace(/[^A-Za-z0-9_-]+/g, "_")}_${solver}`;
      if (dir) {
        await b.writeProject(dir, Object.fromEntries(job.files.map((f) => [`${folder}/${f.name}`, f.content])));
        setWritten(`${job.summary} Written to ${folder}/ in the project.`);
      } else {
        // An unsaved project: save each file where the user chooses.
        for (const f of job.files) if (!(await b.saveFile(f.name, f.content))) return;
        setWritten(job.summary);
      }
      setProblem(null);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    }
  };
  const loadResult = async () => {
    try {
      const picked = await (await backend()).pickTextFile("Open an EM result (.sNp Touchstone, or FastHenry's Zc.mat)");
      if (!picked) return;
      const ts = /Impedance matrix for frequency/i.test(picked.text) ? parseFastHenryZ(picked.text) : parseTouchstone(picked.text);
      setModel(emTouchstoneToCellModel(ts, layout.name));
      setProblem(null);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    }
  };
  const save = async (name: string, text: string) => {
    if (await (await backend()).saveFile(name, text, dir ?? undefined)) actions.toast(`Saved ${name}.`);
  };

  return (
    <div data-layout="rf-em" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="si-card">
        <div className="si-card-head">
          <span>RLCK extraction</span>
        </div>
        <div className="si-kv">
          <span>Frequency</span>
          <span className="si-unit">
            <input inputMode="decimal" value={fGhz} data-field="rf-fghz" onChange={(e) => setFGhz(e.target.value)} />
            <i>GHz</i>
          </span>
        </div>
        <div className="si-bar">
          <button className="primary small" data-layout="rf-rlck" onClick={extract}>Extract RLCK</button>
          {rlck && !stale ? <button className="ghost small" onClick={() => void save(`${rlck.subcktName}_rlck.sp`, rlck.subckt)}>Save subcircuit…</button> : null}
          {rlck && !stale && rlck.branches.length > 0 ? <button className="ghost small" data-layout="rf-rlck-insert" disabled={!into} title="R, L, C and K elements: noisy like the coil, passive, exact at DC" onClick={() => insertPhysical(rlck, "Latchworks RLCK extraction")}>Insert model{into ? ` in ${into.name}` : ""}</button> : null}
        </div>
        {rlck && !stale && rlck.branches.length > 0 && (
          <>
            <table className="si-table" data-rf="branches">
              <thead><tr><th>Branch</th><th className="num">L</th><th className="num">R</th><th className="num">C</th><th className="num">Q</th></tr></thead>
              <tbody>
                {rlck.branches.map((b) => (
                  <tr key={b.name}><td>{b.from}→{b.to}</td><td className="num">{b.lNh.toFixed(3)} nH</td><td className="num">{b.rOhm.toFixed(3)} Ω</td><td className="num">{b.cFf.toFixed(1)} fF</td><td className="num">{b.q.toFixed(1)}</td></tr>
                ))}
              </tbody>
            </table>
            {rlck.couplings.map((c) => <div key={`${c.a}${c.b}`} className="si-line small">k({c.a}, {c.b}) = {c.k.toFixed(3)} · M {c.mNh.toFixed(3)} nH</div>)}
            {rlck.notes.map((n, i) => <div key={i} className="muted small">{n}</div>)}
            <details className="si-details"><summary>RLCK subcircuit</summary><pre className="si-pre">{rlck.subckt}</pre></details>
          </>
        )}
      </div>
      <div className="si-card">
        <div className="si-card-head">
          <span>EM solver</span>
        </div>
        <div className="si-kv">
          <span>Solver</span>
          <Select value={solver} data-field="em-solver" onChange={(e) => setSolver(e.target.value as EmSolver)} title={EM_SOLVERS.find((s) => s.id === solver)?.note}>
            {EM_SOLVERS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </Select>
        </div>
        <div className="si-kv">
          <span>Range</span>
          <div className="si-bar" style={{ flexWrap: "nowrap", gap: 4 }}>
            <span className="si-unit compact">
              <input inputMode="decimal" aria-label="Start frequency (GHz)" value={fStart} onChange={(e) => setFStart(e.target.value)} />
              <i>GHz</i>
            </span>
            <span className="muted">–</span>
            <span className="si-unit compact">
              <input inputMode="decimal" aria-label="Stop frequency (GHz)" value={fStop} onChange={(e) => setFStop(e.target.value)} />
              <i>GHz</i>
            </span>
          </div>
        </div>
        <div className="si-kv">
          <span>Points</span>
          <span className="si-unit compact">
            <input inputMode="numeric" aria-label="Sweep points" value={points} onChange={(e) => setPoints(e.target.value)} />
            <i>pts</i>
          </span>
        </div>
        <div className="si-bar">
          {runnable ? (
            running ? (
              <button className="small" data-layout="em-cancel" onClick={() => void cancelRun()}>Cancel</button>
            ) : (
              <button
                className="primary small"
                data-layout="em-run"
                disabled={solver === "openems" && !!tools && !tools.openems?.available}
                onClick={() => void runSolver()}
                title={tools?.[solver]?.available ? `${EM_TOOL_INFO[solver].label} at ${tools[solver].path}` : solver === "openems" ? "openEMS is not installed: install its add-on below, put openEMS on PATH or set LATCHWORKS_OPENEMS" : `${EM_TOOL_INFO.fasthenry.label} is not installed: run npm run setup, put fasthenry on PATH or set ${EM_TOOL_INFO.fasthenry.env}`}
              >
                Run {EM_TOOL_INFO[solver].label}
              </button>
            )
          ) : null}
          <button className={`${runnable ? "ghost" : "primary"} small`} data-layout="em-deck" onClick={() => void writeDeck()}>Write deck</button>
          <button className="ghost small" data-layout="em-load" onClick={() => void loadResult()}>Load result…</button>
        </div>
        {solver === "fasthenry" ? (
          <>
            <Switch label="Substrate C" title="Put the substrate capacitance of the RLCK extraction at each pin, so the model resonates; off: FastHenry's series R and L only" checked={withC} onChange={setWithC} />
            {tools && !tools.fasthenry?.available ? <div className="note warn"><Icon name="help" size={14} /><span className="note-text">FastHenry is not installed. Run npm run setup, put fasthenry on PATH or set {EM_TOOL_INFO.fasthenry.env}. Write deck works without it.</span></div> : null}
            {running ? <span className="muted small" data-rf="em-running">Solving {layout.name}…</span> : null}
          </>
        ) : null}
        {solver === "openems" && tools && !tools.openems?.available ? <AddonInstallPrompt id="openems" why="to solve this layout full-wave here (Write deck works without it)" /> : null}
        {solver === "openems" && running ? <span className="muted small" data-rf="em-running">Solving {layout.name} with openEMS: one FDTD run per port, minutes to hours…</span> : null}
        {written ? <p className="small" data-rf="deck-written">{written}</p> : null}
        {report && !reportStale && (
          <div className="si-line small" data-rf="em-report" data-status={report.status}>
            <span className={`si-badge ${report.ok ? "good" : report.status === "cancelled" || report.status === "manual" ? "warn" : "bad"}`}>{report.status === "ok" ? "solved" : report.status}</span> {report.summary}
            {report.fix ? <div className="muted">{report.fix}</div> : null}
            {report.ports.length > 0 && (
              <table className="si-table" data-rf="em-ports">
                <thead><tr><th>Port</th><th className="num">L</th><th className="num">R</th><th className="num">Q peak</th><th className="num">SRF</th></tr></thead>
                <tbody>
                  {report.ports.map((p) => {
                    const se = p.singleEnded;
                    return (
                      <tr key={p.name}>
                        <td>{p.plus}→{p.minus}</td>
                        <td className="num">{fmt(p.lNh)} nH</td>
                        <td className="num">{fmt(p.rOhm)} Ω</td>
                        <td className="num">{fmt(se?.peakQ ?? p.peakQ, 1)} @ {fmt(se?.peakQGhz ?? p.peakQGhz, 2)} GHz</td>
                        <td className="num">{se?.srfGhz ? `${fmt(se.srfGhz, 2)} GHz${se.srfFrom === "estimate" ? " (est.)" : ""}` : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {report.ports.map((p) => (
              <details key={p.name} className="si-details">
                <summary>{p.plus}→{p.minus}: L(f), R(f), Q(f)</summary>
                <table className="si-table">
                  <thead><tr><th className="num">f</th><th className="num">L</th><th className="num">R</th><th className="num">Q series</th>{p.singleEnded ? <th className="num">Q single-ended</th> : null}</tr></thead>
                  <tbody>
                    {p.points.filter((_, i, a) => a.length <= 25 || i % Math.ceil(a.length / 25) === 0 || i === a.length - 1).map((q) => (
                      <tr key={q.fGhz}><td className="num">{fmt(q.fGhz, 3)} GHz</td><td className="num">{fmt(q.lNh)} nH</td><td className="num">{fmt(q.rOhm)} Ω</td><td className="num">{fmt(q.q, 1)}</td>{p.singleEnded ? <td className="num">{fmt(p.singleEnded.points.find((x) => x.fGhz === q.fGhz)?.q ?? NaN, 1)}</td> : null}</tr>
                    ))}
                  </tbody>
                </table>
              </details>
            ))}
            {report.log && !report.ok ? <details className="si-details"><summary>Log</summary><pre className="si-pre">{report.log}</pre></details> : null}
            {report.touchstoneText && report.touchstoneName ? (
              <div className="si-bar">
                <button className="ghost small" onClick={() => void save(report.touchstoneName!, report.touchstoneText!)}>Save Touchstone…</button>
                {report.raw ? <button className="ghost small" onClick={() => void save(`${layout.name.replace(/[^A-Za-z0-9_-]+/g, "_")}_Zc.mat`, report.raw!)}>Save Zc.mat…</button> : null}
              </div>
            ) : null}
          </div>
        )}
        {model && (
          <div className="si-line small" data-rf="em-model">
            {model.touchstoneName}: {model.ports}-port model {model.subcktName}, fit error {(model.maxError * 100).toFixed(2)} %{model.passive ? ", passive" : ", NOT passive"}.
            {model.warnings.map((w, i) => <div key={i} className="muted">{w}</div>)}
            <div className="si-bar">
              {cells.length > 1 ? (
                <Select value={into?.id ?? ""} data-field="em-into" onChange={(e) => setTarget(e.target.value)} title="The cell whose schematic gets the S-parameter block">
                  {cells.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </Select>
              ) : null}
              {physical && !reportStale ? (
                <button className="primary small" data-layout="em-insert-physical" disabled={!into} title={physical.notes[0]} onClick={() => insertPhysical(physical, "Latchworks RLCK extraction fitted to FastHenry")}>Insert physical model{into ? ` in ${into.name}` : ""}</button>
              ) : null}
              <button className={`${physical && !reportStale ? "ghost" : "primary"} small`} data-layout="em-insert" disabled={!into} title="The S-parameter fit: noiseless, so a noise figure through it leaves out its loss" onClick={() => insert(model)}>Insert S-parameter block{into ? ` in ${into.name}` : ""}</button>
              <button className="ghost small" onClick={() => void save(`${model.subcktName}.sp`, model.subckt)}>Save SPICE model…</button>
              <button className="ghost small" onClick={() => void save(model.touchstoneName, model.touchstone)}>Save Touchstone…</button>
            </div>
            <div className="muted">The block holds {model.touchstoneName}; inserting again refreshes the block that holds it. Each port is referred to ground.</div>
          </div>
        )}
        {problem ? <p className="si-bad small" data-rf="em-error">{problem}</p> : null}
      </div>
    </div>
  );
}
