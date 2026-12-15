// Tapeout and ecosystem hand-off: a one-click shuttle bundle (GDSII, LEF, Liberty, SPICE,
// CACE, Touchstone, datasheet, manifest) with its precheck, the LEF / Liberty abstracts of
// the open cell, and Touchstone .sNp export / import with an ngspice S-parameter model.

import { useMemo, useState } from "react";
import { defaultShuttle, SHUTTLE_TEMPLATES, type ShuttleTemplate } from "../../../core/digital-flow.ts";
import { runLvs, type LayoutCell } from "../../../core/layout.ts";
import { characterizeLibertyAnalytical, generateLef, generateLiberty, guessPin, type LefDirection } from "../../../core/macro-char.ts";
import type { Circuit, SourceInstance } from "../../../core/netlist.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { padNetlistFiles } from "../../../core/pad-ring.ts";
import { buildTapeoutBundle, type Deliverable, type SpecSummaryRow, type TapeoutBundleResult } from "../../../core/tapeout.ts";
import {
  parseTouchstone,
  portsFromFileName,
  rfResultFromPlot,
  rfResultToTouchstone,
  summarizeRf,
  touchstoneToRfResult,
  touchstoneToSpiceSubckt,
  type RfResult,
  type TouchstoneData,
} from "../../../core/touchstone.ts";
import { backend } from "../bridge.ts";
import { benchSources, toCircuit } from "../../../core/model/circuit.ts";
import { currentLayout, layoutActions, loadFoundryCells, placedMacroPrechecksOf, useLayout } from "../model/layout-store.ts";
import { summarise, toCaceYaml } from "../model/specs.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import type { Cell } from "../../../core/model/types.ts";
import { useSpecs } from "../specs-run.ts";
import { actions, currentCell, derived, pdkOf, simResults, useApp } from "../store.ts";
import { Select } from "./Select.tsx";
import { Icon } from "./Icon.tsx";

type Tab = "bundle" | "macro" | "touchstone";

const SHUTTLES: { id: string; label: string }[] = [
  { id: "tinytapeout", label: "Tiny Tapeout" },
  { id: "ihp-mpw", label: "IHP SG13G2 MPW" },
  { id: "caravel", label: "ChipFoundry / Caravel" },
];

const DELIVERABLES: { id: Deliverable; label: string }[] = [
  { id: "gds", label: "GDSII" },
  { id: "lef", label: "LEF abstract" },
  { id: "lib", label: "Liberty .lib" },
  { id: "spice", label: "SPICE netlist" },
  { id: "pex", label: "PEX netlist" },
  { id: "cace", label: "CACE YAML" },
  { id: "rf", label: "Touchstone" },
  { id: "docs", label: "HTML / MD datasheet" },
];

const STATUS_TONE: Record<string, { tone: "good" | "bad" | "warn" | "none"; label: string }> = {
  pass: { tone: "good", label: "Pass" },
  fail: { tone: "bad", label: "Fail" },
  warn: { tone: "warn", label: "Warning" },
  skip: { tone: "none", label: "Skipped" },
};

/** A failed check opens to say why; a warning stays shut until asked. */
const isOpenByDefault = (status: string | undefined) => status === "fail";

const MARK_PATH: Record<string, string> = { good: "m3.5 8.5 3 3 6-7", bad: "M8 4.5v4M8 11.2h.01", warn: "M8 4.5v4M8 11.2h.01" };

/** The round status mark at the start of a check row (as the layout's Verify list draws it). */
function Mark({ tone }: { tone: string }) {
  const d = MARK_PATH[tone];
  return <span className={`tb-st ${tone}`} aria-hidden="true">{d && <svg viewBox="0 0 16 16"><path d={d} /></svg>}</span>;
}

const kib = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`);
const fmt = (v: number | undefined, d = 4) => (v === undefined || !Number.isFinite(v) ? "—" : Number(v.toPrecision(d)).toString());

async function save(name: string, content: string | Uint8Array) {
  const api = await backend();
  if (await api.saveFile(name, content, useApp.getState().dir ?? undefined)) actions.toast(`Saved ${name}.`);
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    actions.toast("Copied.");
  } catch {
    actions.toast("Could not reach the clipboard.");
  }
}

/** The open cell as a core circuit, or null when it does not netlist. */
function cellCircuit(): { circuit: Circuit; cell: Cell; pdk: Pdk; bench: SourceInstance[] } | null {
  const d = derived();
  if (!d) return null;
  try {
    return { circuit: toCircuit(d.cell, d.env).circuit, cell: d.cell, pdk: d.env.pdk, bench: benchSources(d.cell, d.env) };
  } catch {
    return null;
  }
}

/** The layout of the open cell, generating it from the schematic if there is none yet. */
function ensureLayout(): LayoutCell | null {
  const have = currentLayout();
  if (have) return have;
  layoutActions.generateFromSchematic();
  return currentLayout();
}

const DIR: Record<string, LefDirection> = { in: "INPUT", out: "OUTPUT", inout: "INOUT", power: "INOUT", ground: "INOUT" };

function pinHints(cell: Cell | null) {
  const ports = cell ? cellPorts(cell) : [];
  return {
    pinDirections: Object.fromEntries(ports.map((p) => [p.name, DIR[p.dir] ?? "INOUT"])) as Record<string, LefDirection>,
    power: ports.filter((p) => p.dir === "power").map((p) => p.name),
    ground: ports.filter((p) => p.dir === "ground").map((p) => p.name),
  };
}

/** Power / ground nets of a layout: declared ports first, then names that look like rails. */
function railsOf(layout: LayoutCell | null, cell: Cell | null, template: ShuttleTemplate): [string, string] {
  const h = pinHints(cell);
  const nets = layout ? [...new Set([...layout.pins.map((p) => p.net), ...layout.shapes.map((s) => s.net).filter((n): n is string => !!n)])] : [];
  const has = (n: string) => nets.includes(n);
  const pwr = h.power.find(has) ?? (has(template.powerNets[0]) ? template.powerNets[0] : nets.find((n) => guessPin(n).use === "POWER")) ?? template.powerNets[0];
  const gnd = h.ground.find(has) ?? (has(template.powerNets[1]) ? template.powerNets[1] : nets.find((n) => guessPin(n).use === "GROUND")) ?? template.powerNets[1];
  return [pwr, gnd];
}

/** The S-parameter results of the last run of the open cell, if any. */
function currentRf(): RfResult | null {
  const set = simResults(useApp.getState()).find((s) => s.kind === "sp");
  const fam = set?.families[0];
  if (!fam) return null;
  const names = [...fam.columns.keys()];
  if (!names.some((n) => /^s_\d+_\d+$/.test(n))) return null;
  try {
    return rfResultFromPlot({
      variables: [{ name: "frequency" }, ...names.map((name) => ({ name }))],
      data: [fam.x, ...names.map((n) => fam.columns.get(n)!.re)],
      imag: [undefined, ...names.map((n) => fam.columns.get(n)!.im)],
    });
  } catch {
    return null;
  }
}

function specRows(cell: Cell | null): SpecSummaryRow[] {
  const sp = useSpecs.getState();
  const ms = cell?.specs?.measurements ?? [];
  if (!cell || sp.cellId !== cell.id || !sp.runs.length || !ms.length) return [];
  const { rows } = summarise(ms, sp.runs);
  return rows.map((r) => {
    const m = ms.find((x) => x.id === r.id)!;
    return { name: m.name, min: m.min ?? null, max: m.max ?? null, typ: r.typ, worst: r.worst?.value ?? null, cpk: r.cpk, status: r.status };
  });
}

// ---------- Tapeout bundle ----------

function BundleTab() {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const pdk = pdkOf(project, pdks);
  const layout = useLayout(currentLayout);
  const cell = useApp((s) => currentCell(s));
  // A core in a shuttle's user area starts on that shuttle (as the CLI and MCP export do), else the package's first.
  const startShuttle = () => {
    const id = pdk ? defaultShuttle(pdk, layout ?? undefined) : undefined;
    return SHUTTLES.some((s) => s.id === id) ? id! : "tinytapeout";
  };
  const [shuttle, setShuttle] = useState(startShuttle);
  const harnessId = layout?.harness?.id;
  const [shownFor, setShownFor] = useState(harnessId);
  if (shownFor !== harnessId) {
    setShownFor(harnessId);
    setShuttle(startShuttle());
  }
  const template = SHUTTLE_TEMPLATES.find((t) => t.id === shuttle)!;
  const rails = railsOf(layout, cell, template);
  const [power, setPower] = useState<string | null>(null);
  const [ground, setGround] = useState<string | null>(null);
  const [include, setInclude] = useState<Record<Deliverable, boolean>>({ gds: true, lef: true, lib: true, spice: true, pex: true, cace: true, rf: true, docs: true });
  const [result, setResult] = useState<TapeoutBundleResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  if (!project || !pdk) return <p className="muted">Open a project first.</p>;

  const generate = async () => {
    setError(null);
    try {
      const lay = ensureLayout();
      if (!lay) throw new Error(useLayout.getState().error ?? "Generate a layout of this cell first (Layout workspace).");
      await loadFoundryCells(lay, pdk.id, padNetlistFiles(pdk, lay));
      const cc = cellCircuit();
      const macroChecks = await placedMacroPrechecksOf(lay, pdk, cc?.circuit.ground ?? "0");
      const hints = pinHints(cc?.cell ?? cell);
      let lvs;
      if (cc) {
        try {
          lvs = runLvs(cc.circuit, lay, { pdk });
        } catch {
          lvs = undefined;
        }
      }
      const pex = useLayout.getState().pex;
      const rf = currentRf();
      const sp = useSpecs.getState();
      const runs = cc && sp.cellId === cc.cell.id ? sp.runs : undefined;
      const r = railsOf(lay, cc?.cell ?? cell, template);
      const res = buildTapeoutBundle({
        shuttle,
        pdk,
        layout: lay,
        ...(cc ? { circuit: cc.circuit, benchSources: cc.bench } : {}),
        ...(lvs ? { lvs } : {}),
        ...(pex?.spice ? { pexSpice: pex.spice } : {}),
        ...(cc ? { caceYaml: toCaceYaml(cc.cell, pdk, runs) } : {}),
        ...(rf ? { rf } : {}),
        specs: specRows(cc?.cell ?? cell),
        powerNets: [power ?? r[0], ground ?? r[1]],
        lefOptions: { pinDirections: hints.pinDirections },
        project: project.name,
        include,
        ...(macroChecks.length ? { macroChecks } : {}),
      });
      setResult(res);
    } catch (e) {
      setResult(null);
      setError((e as Error).message);
    }
  };

  const included = DELIVERABLES.filter((d) => include[d.id]).length;
  const items = result?.precheck.items ?? [];
  const RANK: Record<string, number> = { fail: 0, warn: 1, skip: 2 };
  const attention = items.filter((i) => i.status !== "pass").sort((a, b) => (RANK[a.status] ?? 3) - (RANK[b.status] ?? 3));
  const passes = items.filter((i) => i.status === "pass");
  const toggle = (id: string) => setOpen((o) => ({ ...o, [id]: !(o[id] ?? isOpenByDefault(items.find((i) => i.id === id)?.status)) }));

  return (
    <div className="tb">
      <div className="set-grid">
        <div className="set-row" title={template.notes}>
          <span className="set-label">Shuttle</span>
          <span className="set-value">
            <Select value={shuttle} aria-label="Shuttle" onChange={(e) => (setShuttle(e.target.value), setResult(null))}>
              {SHUTTLES.map((s) => (
                <option key={s.id} value={s.id}>{s.label}</option>
              ))}
            </Select>
          </span>
        </div>
        <label className="set-row">
          <span className="set-label">Power net</span>
          <span className="set-value"><input value={power ?? rails[0]} aria-label="Power net" onChange={(e) => setPower(e.target.value)} /></span>
        </label>
        <div className="set-row" title="A layout is generated from the schematic first if there is none.">
          <span className="set-label">Contents</span>
          <span className="set-value">
            <button className="select" aria-expanded={pick} onClick={() => setPick(!pick)}>
              {included === DELIVERABLES.length ? "Everything" : `${included} of ${DELIVERABLES.length}`}
            </button>
          </span>
        </div>
        <label className="set-row">
          <span className="set-label">Ground net</span>
          <span className="set-value"><input value={ground ?? rails[1]} aria-label="Ground net" onChange={(e) => setGround(e.target.value)} /></span>
        </label>
      </div>
      {pick && (
        <div className="tb-pick">
          {DELIVERABLES.map((d) => (
            <label key={d.id} className="tb-opt">
              <input type="checkbox" checked={include[d.id]} onChange={(e) => (setInclude({ ...include, [d.id]: e.target.checked }), setResult(null))} />
              {d.label}
            </label>
          ))}
        </div>
      )}
      {error && <div className="note bad"><Icon name="help" size={14} /><span className="note-text">{error}</span></div>}
      {result && (
        <>
          <div className="tb-sum">
            <b>{passes.length === items.length ? "Ready to submit" : `${passes.length} of ${items.length} pass`}</b>
            <div className="tb-pips">{[...attention, ...passes].map((i) => <i key={i.id} className={(STATUS_TONE[i.status] ?? STATUS_TONE.skip).tone} />)}</div>
          </div>
          <div className="tb-checks">
            {attention.map((i) => {
              const st = STATUS_TONE[i.status] ?? STATUS_TONE.skip;
              const opens = i.status !== "pass" && !!i.detail;
              const isOpen = opens && (open[i.id] ?? isOpenByDefault(i.status));
              return (
                <div key={i.id} className={`tb-row${isOpen ? " open" : ""}`}>
                  <button className="tb-head" disabled={!opens} aria-expanded={opens ? isOpen : undefined} title={opens ? undefined : i.detail} onClick={() => toggle(i.id)}>
                    <Mark tone={st.tone} />
                    <b>{i.label}</b>
                    {st.tone !== "good" && <span className={`tb-res ${st.tone}`}>{st.label}</span>}
                    {opens && <Icon name="right" size={14} />}
                  </button>
                  {isOpen && <div className="tb-body">{i.detail}</div>}
                </div>
              );
            })}
            {passes.length > 0 && (
              <div className={`tb-row${open.passes ? " open" : ""}`}>
                <button className="tb-head" aria-expanded={!!open.passes} onClick={() => setOpen((o) => ({ ...o, passes: !o.passes }))}>
                  <Mark tone="good" />
                  <b>{attention.length ? `${passes.length} more pass` : `${passes.length} checks pass`}</b>
                  <Icon name="right" size={14} />
                </button>
                {open.passes && (
                  <div className="tb-body tb-passes">
                    {passes.map((i) => <div key={i.id} title={i.detail}>{i.label}</div>)}
                  </div>
                )}
              </div>
            )}
          </div>
          <details className="tb-files">
            <summary>
              <Icon name="right" size={12} />
              Files<span className="n">{result.manifest.files.length + 1}</span>
              <span className="spacer" />
              <span className="tb-size">{kib(result.zipBytes.length)}</span>
            </summary>
            <div className="tb-list">
              {result.manifest.files.map((f) => (
                <div key={f.path} title={`SHA-256 ${f.sha256}`}><span>{f.path}</span><span className="tb-size">{kib(f.bytes)}</span></div>
              ))}
            </div>
          </details>
        </>
      )}
      <div className="dialog-foot">
        {result && include.docs && <button className="ghost" onClick={() => void save(`${result.manifest.cell}_datasheet.html`, result.htmlDatasheet)}>Datasheet</button>}
        <span className="spacer" />
        {result ? (
          <>
            <button className="ghost" onClick={() => void generate()}>Regenerate</button>
            <button className="primary" onClick={() => void save(result.zipName, result.zipBytes)}>Download .zip</button>
          </>
        ) : (
          <button className="primary" onClick={() => void generate()}>Generate bundle</button>
        )}
      </div>
    </div>
  );
}

// ---------- Macro (LEF / Liberty) ----------

function MacroTab() {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const pdk = pdkOf(project, pdks);
  const layout = useLayout(currentLayout);
  const cell = useApp((s) => currentCell(s));
  const [view, setView] = useState<"lef" | "lib">("lef");
  const [error, setError] = useState<string | null>(null);

  const out = useMemo(() => {
    if (!layout || !pdk) return null;
    try {
      const h = pinHints(cell);
      const lef = generateLef(layout, { pinDirections: h.pinDirections, ...(h.power.length ? { powerNets: h.power } : {}), ...(h.ground.length ? { groundNets: h.ground } : {}) });
      const outputs = Object.entries(h.pinDirections).filter(([, d]) => d === "OUTPUT").map(([n]) => n);
      const ins = Object.entries(h.pinDirections).filter(([, d]) => d === "INPUT").map(([n]) => n);
      const lib = characterizeLibertyAnalytical({ pdk, layout, cellName: layout.name, ...(outputs[0] ? { output: outputs[0] } : {}), ...(ins.length ? { inputs: ins } : {}) });
      return { lef, lib: generateLiberty(lib), timing: lib.cells[0].pins.find((p) => p.direction === "output")?.timing[0] ?? null };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [layout, pdk, cell]);

  if (!project || !pdk) return <p className="muted">Open a project first.</p>;
  if (!layout)
    return (
      <div>
        <p className="muted">This cell has no layout yet. The LEF abstract and Liberty model are made from it.</p>
        {error && <div className="note bad"><Icon name="help" size={14} /><span className="note-text">{error}</span></div>}
        <div className="dialog-foot">
          <button className="primary" onClick={() => (ensureLayout() ? setError(null) : setError(useLayout.getState().error ?? "Could not generate a layout."))}>Generate layout</button>
        </div>
      </div>
    );
  if (!out || "error" in out) return <div className="note bad"><Icon name="help" size={14} /><span className="note-text">{out?.error}</span></div>;
  const text = view === "lef" ? out.lef : out.lib;
  const t = out.timing;
  return (
    <div>
      <div className="note warn">
        <Icon name="help" size={14} />
        <span className="note-text" title={`LEF 5.8 abstract (size, pins on ${layout.pins[0]?.layer ?? "metal"}, metal obstructions) and an NLDM Liberty model from the ${pdk.manifest.name} supply, minimum length and the layout's device sizes.`}>
          The Liberty timing is an analytical estimate. Characterise with ngspice from the CLI for sign-off numbers.
        </span>
      </div>
      {t && (
        <>
          <div className="sec-h" style={{ marginTop: 14 }}><span>Cell rise / fall</span><span className="spacer" /><span className="muted small">ns, input slew by load</span></div>
          <table className="data-table">
            <thead>
              <tr><th>Slew</th>{t.cellRise.index2.map((c) => <th key={c} className="num">{c} pF</th>)}</tr>
            </thead>
            <tbody>
              {t.cellRise.index1.map((s, i) => (
                <tr key={s}><td>{s} ns</td>{t.cellRise.values[i].map((v, j) => <td key={j} className="num">{fmt(v)} / {fmt(t.cellFall.values[i][j])}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <div className="sec-h" style={{ marginTop: 14 }}>
        <span>File</span>
        <span className="spacer" />
        <div className="seg small" role="tablist" aria-label="File">
          <button className={view === "lef" ? "on" : ""} onClick={() => setView("lef")}>.lef</button>
          <button className={view === "lib" ? "on" : ""} onClick={() => setView("lib")}>.lib</button>
        </div>
      </div>
      <pre className="log tall" style={{ marginTop: 0 }}>{text}</pre>
      <div className="dialog-foot">
        <button className="ghost" onClick={() => void copy(text)}>Copy</button>
        <span className="spacer" />
        <button className="ghost" onClick={() => void save(`${layout.name}.lef`, out.lef)}>Download .lef</button>
        <button className="primary" onClick={() => void save(`${layout.name}.lib`, out.lib)}>Download .lib</button>
      </div>
    </div>
  );
}

// ---------- Touchstone ----------

function TouchstoneTab() {
  const cellName = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.name ?? "network");
  useApp((s) => s.sim.plots);
  const simRf = currentRf();
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);

  const parsed = useMemo((): { ts: TouchstoneData; rf: RfResult } | { error: string } | null => {
    if (!text.trim()) return null;
    try {
      const ts = parseTouchstone(text, fileName ? portsFromFileName(fileName) ?? undefined : undefined);
      return { ts, rf: touchstoneToRfResult(ts) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [text, fileName]);

  const ok = parsed && !("error" in parsed) ? parsed : null;
  const summary = ok ? summarizeRf(ok.rf) : null;
  const base = (fileName ?? `${cellName}.s2p`).replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9_]/g, "_") || "network";
  const subckt = useMemo(() => {
    if (!ok) return "";
    try {
      return touchstoneToSpiceSubckt(ok.ts, `${base}_sp`);
    } catch (e) {
      return `* ${(e as Error).message}`;
    }
  }, [ok, base]);

  const upload = (f: File | undefined) => {
    if (!f) return;
    void f.text().then((t) => {
      setFileName(f.name);
      setText(t);
    });
  };

  return (
    <div>
      <div className="set-row">
        <span className="set-label">Last S-parameter run</span>
        <span className="set-value">
          <span className="muted">{simRf ? `${simRf.ports}-port, ${simRf.freq.length} points` : "None for this cell"}</span>
          <button className="ghost small" disabled={!simRf} onClick={() => simRf && (setFileName(`${cellName}.s${simRf.ports}p`), setText(rfResultToTouchstone(simRf)))}>Inspect</button>
          <button className="ghost small" disabled={!simRf} onClick={() => simRf && void save(`${cellName}.s${simRf.ports}p`, rfResultToTouchstone(simRf))}>Export .s{simRf?.ports ?? 2}p</button>
        </span>
      </div>
      <div className="sec-h" style={{ marginTop: 12 }}>
        <span>Touchstone file</span>
        <span className="spacer" />
        <label className="ghost small file-btn">Open file…<input type="file" accept=".s1p,.s2p,.s3p,.s4p,.snp,.ts,.txt" onChange={(e) => upload(e.target.files?.[0])} /></label>
      </div>
      <textarea className="points" rows={7} spellCheck={false} value={text} aria-label="Touchstone text" placeholder={"# GHZ S MA R 50\n1.0 0.5 -30 2.0 120 0.05 60 0.6 -45"} onChange={(e) => (setText(e.target.value), setFileName(null))} style={{ width: "100%" }} />
      {parsed && "error" in parsed && <div className="note bad"><Icon name="help" size={14} /><span className="note-text">{parsed.error}</span></div>}
      {summary && (
        <div className="figures" style={{ margin: "8px 0" }}>
          <div className="figure"><span>Ports, points</span><b>{summary.ports}, {summary.points}</b></div>
          <div className="figure"><span>Z<sub>0</sub></span><b>{summary.z0} Ω</b></div>
          <div className="figure"><span>Frequency</span><b>{fmt(summary.fmin / 1e9)} – {fmt(summary.fmax / 1e9)} GHz</b></div>
          <div className="figure"><span>Min return loss</span><b>{fmt(summary.minReturnLossDb, 3)} dB</b></div>
          <div className="figure"><span>Max VSWR</span><b>{fmt(summary.maxVswr, 3)}</b></div>
          <div className="figure"><span>Min Rollett K, μ</span><b>{summary.minK === undefined ? "—" : `${fmt(summary.minK, 3)}, ${fmt(summary.minMu, 3)}`}</b></div>
        </div>
      )}
      {ok && <pre className="log">{subckt}</pre>}
      <div className="dialog-foot">
        <button className="ghost" disabled={!ok} onClick={() => void copy(subckt)}>Copy .subckt</button>
        <span className="spacer" />
        <button className="primary" disabled={!ok} onClick={() => void save(`${base}_sp.spice`, subckt)}>Download .subckt</button>
      </div>
    </div>
  );
}

export function TapeoutModalBody(props: { initialTab?: Tab; onClose?: () => void } = {}) {
  const [tab, setTab] = useState<Tab>(props.initialTab ?? "bundle");
  return (
    <div className="tapeout-tools">
      <div className="seg" role="tablist" aria-label="Tapeout">
        <button role="tab" aria-selected={tab === "bundle"} className={tab === "bundle" ? "on" : ""} onClick={() => setTab("bundle")}>Tapeout bundle</button>
        <button role="tab" aria-selected={tab === "macro"} className={tab === "macro" ? "on" : ""} onClick={() => setTab("macro")}>Macro</button>
        <button role="tab" aria-selected={tab === "touchstone"} className={tab === "touchstone" ? "on" : ""} onClick={() => setTab("touchstone")}>Touchstone</button>
      </div>
      {tab === "bundle" ? <BundleTab /> : tab === "macro" ? <MacroTab /> : <TouchstoneTab />}
    </div>
  );
}
