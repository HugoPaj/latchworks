// Tapeout and ecosystem hand-off: a one-click shuttle bundle (GDSII, LEF, Liberty, SPICE,
// CACE, Touchstone, datasheet, manifest) with its precheck, the LEF / Liberty abstracts of
// the open cell, and Touchstone .sNp export / import with an ngspice S-parameter model.

import { useMemo, useState } from "react";
import { SHUTTLE_TEMPLATES, type ShuttleTemplate } from "../../../core/digital-flow.ts";
import { runLvs, type LayoutCell } from "../../../core/layout.ts";
import { characterizeLibertyAnalytical, generateLef, generateLiberty, guessPin, type LefDirection } from "../../../core/macro-char.ts";
import type { Circuit } from "../../../core/netlist.ts";
import type { Pdk } from "../../../core/pdk.ts";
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
import { toCircuit } from "../../../core/model/circuit.ts";
import { currentLayout, layoutActions, loadFoundryCells, useLayout } from "../model/layout-store.ts";
import { summarise, toCaceYaml } from "../model/specs.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import type { Cell } from "../../../core/model/types.ts";
import { useSpecs } from "../specs-run.ts";
import { actions, currentCell, derived, pdkOf, simResults, useApp } from "../store.ts";
import { Select } from "./Select.tsx";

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

const STATUS_STYLE: Record<string, React.CSSProperties> = {
  pass: { color: "var(--ok, #1f7a3d)", fontWeight: 600 },
  fail: { color: "var(--error)", fontWeight: 600 },
  warn: { color: "var(--warn)", fontWeight: 600 },
  skip: { color: "var(--ink-dim)" },
};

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
function cellCircuit(): { circuit: Circuit; cell: Cell; pdk: Pdk } | null {
  const d = derived();
  if (!d) return null;
  try {
    return { circuit: toCircuit(d.cell, d.env).circuit, cell: d.cell, pdk: d.env.pdk };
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
  const [shuttle, setShuttle] = useState(() => {
    const offered = pdk ? SHUTTLES.find((s) => pdk.manifest.tapeout.shuttles.some((x) => SHUTTLE_TEMPLATES.find((t) => t.id === s.id)!.match.test(x.name))) : undefined;
    return offered?.id ?? "tinytapeout";
  });
  const template = SHUTTLE_TEMPLATES.find((t) => t.id === shuttle)!;
  const rails = railsOf(layout, cell, template);
  const [power, setPower] = useState<string | null>(null);
  const [ground, setGround] = useState<string | null>(null);
  const [include, setInclude] = useState<Record<Deliverable, boolean>>({ gds: true, lef: true, lib: true, spice: true, pex: true, cace: true, rf: true, docs: true });
  const [result, setResult] = useState<TapeoutBundleResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!project || !pdk) return <p className="muted">Open a project first.</p>;

  const generate = async () => {
    setError(null);
    try {
      const lay = ensureLayout();
      if (!lay) throw new Error(useLayout.getState().error ?? "Generate a layout of this cell first (Layout workspace).");
      await loadFoundryCells(lay, pdk.id);
      const cc = cellCircuit();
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
        ...(cc ? { circuit: cc.circuit } : {}),
        ...(lvs ? { lvs } : {}),
        ...(pex?.spice ? { pexSpice: pex.spice } : {}),
        ...(cc ? { caceYaml: toCaceYaml(cc.cell, pdk, runs) } : {}),
        ...(rf ? { rf } : {}),
        specs: specRows(cc?.cell ?? cell),
        powerNets: [power ?? r[0], ground ?? r[1]],
        lefOptions: { pinDirections: hints.pinDirections },
        project: project.name,
        include,
      });
      setResult(res);
    } catch (e) {
      setResult(null);
      setError((e as Error).message);
    }
  };

  return (
    <div>
      <p className="muted small" style={{ marginTop: 0 }}>
        Packs everything a shuttle needs for the open cell into one ZIP, with a precheck and a manifest of SHA-256 hashes. A layout is generated from the
        schematic first if there is none.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0 12px" }}>
        <label className="field">
          <span className="field-label">Shuttle</span>
          <span className="field-input">
            <Select value={shuttle} onChange={(e) => (setShuttle(e.target.value), setResult(null))}>
              {SHUTTLES.map((s) => (
                <option key={s.id} value={s.id}>{s.label}</option>
              ))}
            </Select>
          </span>
        </label>
        <label className="field">
          <span className="field-label">Power net</span>
          <span className="field-input"><input value={power ?? rails[0]} onChange={(e) => setPower(e.target.value)} /></span>
        </label>
        <label className="field">
          <span className="field-label">Ground net</span>
          <span className="field-input"><input value={ground ?? rails[1]} onChange={(e) => setGround(e.target.value)} /></span>
        </label>
      </div>
      <p className="field-note">{template.notes}</p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", margin: "8px 0" }}>
        {DELIVERABLES.map((d) => (
          <label key={d.id} className="small" style={{ display: "flex", gap: 5, alignItems: "center" }}>
            <input type="checkbox" checked={include[d.id]} onChange={(e) => setInclude({ ...include, [d.id]: e.target.checked })} />
            {d.label}
          </label>
        ))}
      </div>
      {error && <p className="form-error">{error}</p>}
      {result && (
        <>
          <h4 style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
            Precheck <span style={STATUS_STYLE[result.precheck.pass ? "pass" : "fail"]}>{result.precheck.pass ? "PASS" : "FAIL"}</span>
            <span className="muted small" style={{ fontWeight: 400 }}>{result.precheck.summary}</span>
          </h4>
          <table className="trace-table">
            <tbody>
              {result.precheck.items.map((i) => (
                <tr key={i.id}>
                  <td style={{ width: 60, ...STATUS_STYLE[i.status] }}>{i.status.toUpperCase()}</td>
                  <td>{i.label}</td>
                  <td className="small" style={{ whiteSpace: "normal" }}>{i.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h4>Artifacts ({result.manifest.files.length + 1} files, {kib(result.zipBytes.length)} zipped)</h4>
          <div style={{ maxHeight: 200, overflowY: "auto" }}>
            <table className="trace-table">
              <thead>
                <tr><th>File</th><th>Size</th><th>SHA-256</th></tr>
              </thead>
              <tbody>
                {result.manifest.files.map((f) => (
                  <tr key={f.path}>
                    <td>{f.path}</td>
                    <td>{kib(f.bytes)}</td>
                    <td className="small" title={f.sha256} style={{ fontFamily: "ui-monospace, Menlo, monospace" }}>{f.sha256.slice(0, 16)}…</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="dialog-foot">
        {result && include.docs && <button className="ghost" onClick={() => void save(`${result.manifest.cell}_datasheet.html`, result.htmlDatasheet)}>Download datasheet</button>}
        <button className={result ? "ghost" : "primary"} onClick={() => void generate()}>{result ? "Regenerate" : "Generate bundle"}</button>
        <button className="primary" disabled={!result} onClick={() => result && void save(result.zipName, result.zipBytes)}>Download Tapeout .zip</button>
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
        {error && <p className="form-error">{error}</p>}
        <div className="dialog-foot">
          <button className="primary" onClick={() => (ensureLayout() ? setError(null) : setError(useLayout.getState().error ?? "Could not generate a layout."))}>Generate layout</button>
        </div>
      </div>
    );
  if (!out || "error" in out) return <p className="form-error">{out?.error}</p>;
  const text = view === "lef" ? out.lef : out.lib;
  const t = out.timing;
  return (
    <div>
      <p className="muted small" style={{ marginTop: 0 }}>
        LEF 5.8 abstract (size, pins on {layout.pins[0]?.layer ?? "metal"}, metal obstructions) and an analytical NLDM Liberty model of <b>{layout.name}</b> from
        the {pdk.manifest.name} supply, minimum length and the layout&apos;s device sizes. Characterize with ngspice from the CLI for sign-off numbers.
      </p>
      {t && (
        <table className="trace-table" style={{ marginBottom: 8 }}>
          <thead>
            <tr><th>cell_rise (ns) slew \ load</th>{t.cellRise.index2.map((c) => <th key={c}>{c} pF</th>)}</tr>
          </thead>
          <tbody>
            {t.cellRise.index1.map((s, i) => (
              <tr key={s}><td>{s} ns</td>{t.cellRise.values[i].map((v, j) => <td key={j}>{fmt(v)} / {fmt(t.cellFall.values[i][j])}</td>)}</tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="seg" role="tablist" style={{ width: "fit-content", marginBottom: 6 }}>
        <button className={view === "lef" ? "on" : ""} onClick={() => setView("lef")}>{layout.name}.lef</button>
        <button className={view === "lib" ? "on" : ""} onClick={() => setView("lib")}>{layout.name}.lib</button>
      </div>
      <pre className="log tall">{text}</pre>
      <div className="dialog-foot">
        <button className="ghost" onClick={() => void copy(text)}>Copy</button>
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
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <span className="small">Last S-parameter run: {simRf ? `${simRf.ports}-port, ${simRf.freq.length} points` : "none for this cell"}</span>
        <button className="ghost" disabled={!simRf} onClick={() => simRf && void save(`${cellName}.s${simRf.ports}p`, rfResultToTouchstone(simRf))}>Export .s{simRf?.ports ?? 2}p</button>
        <button className="ghost" disabled={!simRf} onClick={() => simRf && (setFileName(`${cellName}.s${simRf.ports}p`), setText(rfResultToTouchstone(simRf)))}>Inspect</button>
      </div>
      <h4>Import a Touchstone file</h4>
      <input type="file" accept=".s1p,.s2p,.s3p,.s4p,.snp,.ts,.txt" onChange={(e) => upload(e.target.files?.[0])} />
      <textarea className="points" rows={7} spellCheck={false} value={text} placeholder={"# GHZ S MA R 50\n1.0 0.5 -30 2.0 120 0.05 60 0.6 -45"} onChange={(e) => (setText(e.target.value), setFileName(null))} style={{ width: "100%", marginTop: 6 }} />
      {parsed && "error" in parsed && <p className="form-error">{parsed.error}</p>}
      {summary && (
        <table className="trace-table" style={{ margin: "8px 0" }}>
          <tbody>
            <tr><td>Ports / points</td><td>{summary.ports} / {summary.points}</td><td>Z0</td><td>{summary.z0} Ω</td></tr>
            <tr><td>Frequency</td><td>{fmt(summary.fmin / 1e9)} – {fmt(summary.fmax / 1e9)} GHz</td><td>Min return loss</td><td>{fmt(summary.minReturnLossDb, 3)} dB</td></tr>
            <tr><td>Max VSWR</td><td>{fmt(summary.maxVswr, 3)}</td><td>Min Rollett K / μ</td><td>{summary.minK === undefined ? "—" : `${fmt(summary.minK, 3)} / ${fmt(summary.minMu, 3)}`}</td></tr>
          </tbody>
        </table>
      )}
      {ok && <pre className="log">{subckt}</pre>}
      <div className="dialog-foot">
        <button className="ghost" disabled={!ok} onClick={() => void copy(subckt)}>Copy .subckt</button>
        <button className="primary" disabled={!ok} onClick={() => void save(`${base}_sp.spice`, subckt)}>Download .subckt</button>
      </div>
    </div>
  );
}

export function TapeoutModalBody(props: { initialTab?: Tab; onClose?: () => void } = {}) {
  const [tab, setTab] = useState<Tab>(props.initialTab ?? "bundle");
  return (
    <div className="tapeout-tools">
      <div className="seg" role="tablist" style={{ marginBottom: 12, width: "fit-content" }}>
        <button role="tab" aria-selected={tab === "bundle"} className={tab === "bundle" ? "on" : ""} onClick={() => setTab("bundle")}>Tapeout bundle</button>
        <button role="tab" aria-selected={tab === "macro"} className={tab === "macro" ? "on" : ""} onClick={() => setTab("macro")}>Macro (.lib / LEF)</button>
        <button role="tab" aria-selected={tab === "touchstone"} className={tab === "touchstone" ? "on" : ""} onClick={() => setTab("touchstone")}>Touchstone (.s2p)</button>
      </div>
      {tab === "bundle" ? <BundleTab /> : tab === "macro" ? <MacroTab /> : <TouchstoneTab />}
    </div>
  );
}
