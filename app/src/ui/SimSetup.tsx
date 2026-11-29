// Simulation settings: one tab per analysis, each with only the inputs that analysis needs.

import { useEffect, useState } from "react";
import { backend, type SimulatorInfo } from "../bridge.ts";
import {
  defaultAc,
  defaultDc,
  defaultMc,
  defaultNoise,
  defaultSp,
  defaultStb,
  defaultSweep,
  dcPoints,
  enabledAnalyses,
  probeChoices,
  setupOpen,
  simEngine,
  simProblems,
  sourceChoices,
  sweepChoices,
  sweepValues,
  type AnalysisId,
  type SimulatorId,
} from "../model/analyses.ts";
import { cellDesignVars } from "../model/circuit.ts";
import type { DcRange, FrequencyRange, SimOptionSettings, SimSettings } from "../model/types.ts";
import { actions, derived, useApp } from "../store.ts";
import { NumberField, SelectField } from "./Fields.tsx";
import { eng, parseEng } from "./format.ts";
import "./analyses.css";

const FALLBACK_SIMULATORS: SimulatorInfo[] = [
  {
    id: "ngspice",
    label: "ngspice",
    description: "Bundled open-source SPICE engine with OSDI Verilog-A models.",
    capabilities: { harmonicBalance: false, multiCore: false, osdi: true, sparam: true, noise: true },
    available: true,
  },
  {
    id: "xyce",
    label: "Xyce",
    description: "Sandia parallel SPICE engine with Harmonic Balance (.hb) support.",
    capabilities: { harmonicBalance: true, multiCore: true, osdi: false, sparam: true, noise: true },
    available: false,
  },
  {
    id: "vacask",
    label: "VACASK",
    description: "Verilog-A-native SPICE engine with OSDI models and multi-threading.",
    capabilities: { harmonicBalance: false, multiCore: true, osdi: true, sparam: false, noise: true },
    available: false,
  },
];

const ENGINE_SHORT_LABEL: Record<SimulatorId, string> = {
  ngspice: "ngspice",
  xyce: "Xyce",
  vacask: "VACASK",
};

type Tab = AnalysisId | "sweep" | "mc" | "vars" | "options";

const TABS: { id: Tab; label: string; about: string; group: string }[] = [
  { id: "tran", label: "Transient", about: "How the circuit behaves over time.", group: "Analyses" },
  { id: "op", label: "Operating point", about: "The resting voltage of every net, written on the drawing.", group: "Analyses" },
  { id: "dc", label: "DC sweep", about: "Steps a source or the temperature and records every resting voltage and current.", group: "Analyses" },
  { id: "ac", label: "AC", about: "Small-signal gain and phase against frequency.", group: "Analyses" },
  { id: "noise", label: "Noise", about: "Noise density at one net against frequency, and its total.", group: "Analyses" },
  { id: "stb", label: "Stability", about: "Loop gain and phase margin around an iprobe (Tian-Middlebrook) without breaking DC bias.", group: "Analyses" },
  { id: "sp", label: "S-parameters", about: "RF scattering parameters (S11, S21, Smith chart, Rollett K) and optional noise figure.", group: "Analyses" },
  { id: "sweep", label: "Parameter sweep", about: "Repeats every analysis above while stepping one quantity.", group: "Repeat" },
  { id: "mc", label: "Monte Carlo", about: "Repeats every analysis above with random manufacturing variation.", group: "Repeat" },
  { id: "vars", label: "Variables (.param)", about: "Design variables and expressions usable in device sizes, passives, and parameterized blocks.", group: "Simulator" },
  { id: "options", label: "Advanced", about: "Temperature, initial conditions (.ic / .nodeset), pin currents and tolerances.", group: "Simulator" },
];

/** A number that may be left empty, meaning "use the default". */
function OptionalNumber(props: { label: string; value: number | undefined; unit?: string; placeholder: string; note?: string; onChange: (v: number | undefined) => void }) {
  const show = (v: number | undefined) => (v === undefined ? "" : props.unit && props.unit !== "°C" ? eng(v, props.unit, 6) : String(v));
  const [text, setText] = useState(show(props.value));
  const [bad, setBad] = useState(false);
  useEffect(() => {
    setText(show(props.value));
    setBad(false);
  }, [props.value]);
  const commit = () => {
    if (!text.trim()) {
      setBad(false);
      if (props.value !== undefined) props.onChange(undefined);
      return;
    }
    const v = parseEng(text);
    if (v === null) return setBad(true);
    setBad(false);
    if (v !== props.value) props.onChange(v);
    else setText(show(v));
  };
  return (
    <label className={`field${bad ? " bad" : ""}`}>
      <span className="field-label">{props.label}</span>
      <span className="field-input">
        <input value={text} placeholder={props.placeholder} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} inputMode="decimal" />
        {props.unit === "°C" && <span className="unit">°C</span>}
      </span>
      <span className={`field-note${bad ? " bad" : ""}`}>{bad ? "Not a number" : props.note}</span>
    </label>
  );
}

function Frequency(props: { value: FrequencyRange; onChange: (patch: Partial<FrequencyRange>) => void }) {
  const f = props.value;
  return (
    <div className="sim-grid">
      <NumberField label="From" mode="eng" unit="Hz" value={f.start} onChange={(start) => props.onChange({ start })} />
      <NumberField label="To" mode="eng" unit="Hz" value={f.stop} onChange={(stop) => props.onChange({ stop })} />
      <SelectField label="Spacing" value={f.scale} options={[{ value: "dec", label: "Logarithmic, per decade" }, { value: "oct", label: "Logarithmic, per octave" }, { value: "lin", label: "Linear" }]} onChange={(scale) => props.onChange({ scale })} />
      <NumberField label={f.scale === "lin" ? "Points in total" : f.scale === "dec" ? "Points per decade" : "Points per octave"} value={f.points} integer min={1} onChange={(points) => props.onChange({ points })} />
    </div>
  );
}

function Range(props: { value: DcRange; choices: { value: string; label: string; unit?: string }[]; label: string; onChange: (patch: Partial<DcRange>) => void }) {
  const r = props.value;
  const unit = r.source === "temp" ? "°C" : (props.choices.find((c) => c.value === r.source)?.unit ?? "V");
  const mode = unit === "A" ? ("eng" as const) : undefined;
  const n = dcPoints(r);
  return (
    <>
      <div className="sim-grid">
        <SelectField label={props.label} value={r.source} options={[...(props.choices.some((c) => c.value === r.source) ? [] : [{ value: r.source, label: r.source ? `${r.source} (missing)` : "Choose…" }]), ...props.choices]} onChange={(source) => props.onChange({ source })} />
        <NumberField label="Step" value={r.step} unit={unit} mode={mode} onChange={(step) => props.onChange({ step })} />
        <NumberField label="From" value={r.start} unit={unit} mode={mode} onChange={(start) => props.onChange({ start })} />
        <NumberField label="To" value={r.stop} unit={unit} mode={mode} onChange={(stop) => props.onChange({ stop })} />
      </div>
      {n > 0 && r.start !== r.stop && <p className="muted small">{n.toLocaleString("en")} points.</p>}
    </>
  );
}

function NetHintList(props: { label: string; items: { net: string; value: number }[]; nets: { value: string; label: string }[]; onChange: (items: { net: string; value: number }[]) => void }) {
  return (
    <div style={{ marginTop: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
        <b style={{ fontSize: 12 }}>{props.label}</b>
        <button className="link small" disabled={!props.nets.length} onClick={() => props.onChange([...props.items, { net: props.nets[0].value, value: 0 }])}>+ Add net</button>
      </div>
      {props.items.map((item, idx) => (
        <div key={idx} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 4 }}>
          <select value={item.net} onChange={(e) => props.onChange(props.items.map((x, k) => (k === idx ? { ...x, net: e.target.value } : x)))}>
            {props.nets.map((n) => <option key={n.value} value={n.value}>{n.label}</option>)}
          </select>
          <input
            style={{ width: 90 }}
            defaultValue={item.value}
            inputMode="decimal"
            onBlur={(e) => {
              const v = parseEng(e.target.value);
              if (v !== null) props.onChange(props.items.map((x, k) => (k === idx ? { ...x, value: v } : x)));
            }}
          />
          <span className="muted small">V</span>
          <button className="x" title="Remove" onClick={() => props.onChange(props.items.filter((_, k) => k !== idx))}>×</button>
        </div>
      ))}
    </div>
  );
}

export function SimSetupBody() {
  useApp((s) => s.project);
  const [tab, setTab] = useState<Tab>(() => {
    const first = setupOpen.tab ?? "tran";
    setupOpen.tab = null;
    return first;
  });
  const [simulators, setSimulators] = useState<SimulatorInfo[]>(FALLBACK_SIMULATORS);
  useEffect(() => {
    let alive = true;
    void backend()
      .then((api) => api.listSimulators())
      .then((list) => {
        if (alive && Array.isArray(list) && list.length) setSimulators(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  const d = derived();
  if (!d) return null;
  const { cell } = d;
  const pdk = d.env.pdk;
  const sim = cell.sim;
  const currentEngine = simEngine(sim);
  const activeSimInfo = simulators.find((s) => s.id === currentEngine);
  const setSim = (patch: Partial<SimSettings>) => actions.edit((c) => ({ ...c, sim: { ...c.sim, ...patch } }), "sim");

  const sources = sourceChoices(cell, pdk);
  const probes = probeChoices(cell);
  const sweepable = [...sources, { value: "temp", label: "Temperature", unit: "°C" }];
  const unitOfSource = (name: string) => sources.find((s) => s.value === name)?.unit ?? "V";
  /** A fresh range for a source or the temperature, in that quantity's usual span. */
  const spanFor = (source: string) => (source === "temp" ? { start: temp.min, stop: temp.max, step: (temp.max - temp.min) / 20 } : unitOfSource(source) === "A" ? { start: 0, stop: 100e-6, step: 1e-6 } : { start: 0, stop: vdd, step: Number((vdd / 100).toPrecision(2)) });
  /** Choosing a variable of another kind (volts, amperes, °C) resets the range, which would otherwise be meaningless. */
  const rangePatch = (current: DcRange, patch: Partial<DcRange>): Partial<DcRange> => {
    if (patch.source === undefined || patch.source === current.source) return patch;
    const was = current.source === "temp" ? "°C" : unitOfSource(current.source);
    const now = patch.source === "temp" ? "°C" : unitOfSource(patch.source);
    return was === now ? patch : { ...patch, ...spanFor(patch.source) };
  };
  const nets = d.conn.nets.filter((n) => !n.isGround).map((n) => ({ value: n.name, label: n.name.toUpperCase() }));
  const firstSource = cell.parts.find((p) => p.kind === "vsource")?.name || sources[0]?.value || "";
  const firstOutput = cell.parts.find((p) => p.kind === "pin" && p.dir === "out")?.name ?? nets[0]?.value ?? "";
  const firstProbe = probes[0]?.value ?? "";
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const temp = pdk.simulator.ngspice.temperature;

  const on: Record<Tab, boolean> = {
    tran: sim.tran,
    op: sim.op,
    dc: !!sim.dc?.on,
    ac: !!sim.ac?.on,
    noise: !!sim.noise?.on,
    stb: !!sim.stb?.on,
    sp: !!sim.sp?.on,
    sweep: !!sim.sweep?.on,
    mc: !!sim.mc?.on,
    vars: Object.keys({ ...(d.env.project.params ?? {}), ...(cell.params ?? {}) }).length > 0,
    options: false,
  };
  const toggle = (id: Tab, value: boolean) => {
    if (id === "tran") setSim({ tran: value });
    else if (id === "op") setSim({ op: value });
    else if (id === "dc") setSim({ dc: { ...(sim.dc ?? defaultDc(firstSource, vdd)), on: value } });
    else if (id === "ac") setSim({ ac: { ...(sim.ac ?? defaultAc(firstSource)), on: value } });
    else if (id === "noise") setSim({ noise: { ...(sim.noise ?? defaultNoise(firstOutput, sim.ac?.input || firstSource)), on: value } });
    else if (id === "stb") setSim({ stb: { ...(sim.stb ?? defaultStb(firstProbe)), on: value } });
    else if (id === "sp") setSim({ sp: { ...(sim.sp ?? defaultSp()), on: value } });
    else if (id === "sweep") setSim({ sweep: { ...(sim.sweep ?? defaultSweep(pdk)), on: value } });
    else if (id === "mc") setSim({ mc: { ...(sim.mc ?? defaultMc()), on: value } });
  };
  const problems = simProblems(cell, pdk, d.env.project.params);
  const here = problems.filter((p) => p.tab === tab || (p.tab === "tran" && enabledAnalyses(sim).length === 0));
  const info = TABS.find((t) => t.id === tab)!;
  const options = sim.options ?? {};
  const setOption = (patch: Partial<SimOptionSettings>) => {
    const next = Object.fromEntries(Object.entries({ ...options, ...patch }).filter(([, v]) => v !== undefined)) as SimOptionSettings;
    setSim({ options: Object.keys(next).length ? next : undefined });
  };
  const runs = sim.mc?.on ? sim.mc.runs : sim.sweep?.on ? sim.sweep.count : 1;
  const canMc = !!pdk.simulator.ngspice.monteCarlo;

  let group = "";
  return (
    <>
      <div
        style={{
          marginBottom: 12,
          padding: "8px 10px",
          borderRadius: "var(--radius)",
          border: "1px solid var(--line)",
          background: "var(--sheet)",
        }}
      >
        <div className="row-between" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span className="small" style={{ fontWeight: 600 }}>Simulator engine</span>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }} role="radiogroup" aria-label="Simulator engine">
            {simulators.map((engInfo) => {
              const selected = currentEngine === engInfo.id;
              return (
                <button
                  key={engInfo.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  title={engInfo.description}
                  onClick={() => setSim({ engine: engInfo.id === "ngspice" ? undefined : engInfo.id })}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 9px",
                    borderRadius: 6,
                    fontSize: 12,
                    fontWeight: selected ? 650 : 500,
                    border: `1px solid ${selected ? "var(--accent)" : "var(--line)"}`,
                    background: selected ? "var(--accent-soft)" : "var(--panel)",
                    color: selected ? "var(--accent)" : "var(--ink)",
                    cursor: "pointer",
                  }}
                >
                  <span>{ENGINE_SHORT_LABEL[engInfo.id] ?? engInfo.label}</span>
                  <span
                    style={{
                      fontSize: 10,
                      padding: "1px 5px",
                      borderRadius: 999,
                      fontWeight: 600,
                      background: engInfo.available ? "rgba(16, 185, 129, 0.16)" : "rgba(148, 163, 184, 0.18)",
                      color: engInfo.available ? "#10b981" : "var(--ink-dim)",
                    }}
                  >
                    {engInfo.available ? "Installed" : "Not installed"}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        {currentEngine === "xyce" && (
          <p className="muted small" style={{ margin: "6px 0 0" }}>
            Xyce adapts the netlist automatically and supports massively parallel MPI runs and Harmonic Balance (<code>.hb</code>) steady-state RF analysis.
          </p>
        )}
        {currentEngine === "vacask" && (
          <p className="muted small" style={{ margin: "6px 0 0" }}>
            VACASK adapts the netlist to Spectre-like syntax with multi-threaded execution and compiled OSDI Verilog-A device models.
          </p>
        )}
        {activeSimInfo && !activeSimInfo.available && (
          <p className="field-note bad" style={{ margin: "6px 0 0" }}>
            {activeSimInfo.install ?? `${activeSimInfo.label} is not installed on this machine.`}
          </p>
        )}
      </div>
      <div className="sim-setup">
        <nav className="sim-tabs" aria-label="Analyses">
          {TABS.map((t) => {
            const head = t.group !== group ? ((group = t.group), <p className="menu-title" key={`g-${t.group}`}>{t.group}</p>) : null;
            const bad = problems.some((p) => p.tab === t.id);
            return (
              <div key={t.id}>
                {head}
                <button className={`sim-tab${tab === t.id ? " on" : ""}`} onClick={() => setTab(t.id)} aria-current={tab === t.id}>
                  <span className={`sim-dot${on[t.id] ? " on" : ""}${bad ? " bad" : ""}`} />
                  {t.label}
                </button>
              </div>
            );
          })}
        </nav>
        <div className="sim-pane">
          {tab !== "options" && tab !== "vars" ? (
            <label className="check sim-enable">
              <input type="checkbox" checked={on[tab]} disabled={tab === "mc" && !canMc} onChange={(e) => toggle(tab, e.target.checked)} />
              <b>{info.label}</b>
            </label>
          ) : (
            <b className="sim-enable">{info.label}</b>
          )}
          <p className="muted small">{info.about}</p>

          {tab === "tran" && sim.tran && (
            <>
              <div className="sim-grid">
                <NumberField label="Simulate for" mode="eng" unit="s" value={sim.stop} min={1e-15} onChange={(stop) => setSim({ stop, step: Math.min(sim.step, stop / 50) })} />
                <NumberField label="Time step" mode="eng" unit="s" value={sim.step} min={1e-18} max={sim.stop} onChange={(step) => setSim({ step })} />
              </div>
              <label className="check">
                <input type="checkbox" checked={!!sim.uic} onChange={(e) => setSim({ uic: e.target.checked || undefined })} />
                Use initial conditions (skip DC operating point; helpful for oscillators)
              </label>
              <p className="muted small">Type times like <b>40n</b> or <b>10p</b>. The time step is the longest step the simulator may take; it takes shorter ones where the circuit changes quickly.</p>
            </>
          )}

          {tab === "op" && sim.op && <p className="muted small">With a parameter sweep or Monte Carlo, the operating point of every run is plotted against the stepped value.</p>}

          {tab === "dc" && sim.dc?.on && (
            <>
              <Range label="Sweep" value={sim.dc} choices={sweepable} onChange={(patch) => setSim({ dc: { ...sim.dc!, ...rangePatch(sim.dc!, patch) } })} />
              <label className="check">
                <input
                  type="checkbox"
                  checked={!!sim.dc.second?.on}
                  onChange={(e) => {
                    const other = sim.dc!.source === "temp" ? firstSource : "temp";
                    const fresh = other === "temp" ? { source: "temp", start: temp.min, stop: temp.max, step: (temp.max - temp.min) / 2 } : { source: other, start: 0, stop: vdd, step: vdd / 4 };
                    setSim({ dc: { ...sim.dc!, second: { ...(sim.dc!.second ?? fresh), on: e.target.checked } } });
                  }}
                />
                Repeat for each value of a second variable
              </label>
              {sim.dc.second?.on && (
                <div className="indent">
                  <Range label="Second variable" value={sim.dc.second} choices={sweepable} onChange={(patch) => setSim({ dc: { ...sim.dc!, second: { ...sim.dc!.second!, ...rangePatch(sim.dc!.second!, patch) } } })} />
                </div>
              )}
            </>
          )}

          {tab === "ac" && sim.ac?.on && (
            <>
              <SelectField label="Input source" value={sim.ac.input} options={[...(sources.some((s) => s.value === sim.ac!.input) ? [] : [{ value: sim.ac.input, label: sim.ac.input ? `${sim.ac.input} (missing)` : "Choose…" }]), ...sources]} onChange={(input) => setSim({ ac: { ...sim.ac!, input } })} />
              <p className="muted small">{unitOfSource(sim.ac.input) === "A" ? "This source gets a 1 A small-signal stimulus, so every plotted voltage reads as the transimpedance from it, in dB relative to 1 Ω." : "This source gets a 1 V small-signal stimulus, so every plotted voltage reads directly as gain from it."} Its DC value sets the operating point.</p>
              <Frequency value={sim.ac} onChange={(patch) => setSim({ ac: { ...sim.ac!, ...patch } })} />
            </>
          )}

          {tab === "noise" && sim.noise?.on && (
            <>
              <div className="sim-grid">
                <SelectField label="Output net" value={sim.noise.output} options={[...(nets.some((n) => n.value === sim.noise!.output) ? [] : [{ value: sim.noise.output, label: sim.noise.output ? `${sim.noise.output.toUpperCase()} (missing)` : "Choose…" }]), ...nets]} onChange={(output) => setSim({ noise: { ...sim.noise!, output } })} />
                <SelectField label="Input source" value={sim.noise.input} options={[...(sources.some((s) => s.value === sim.noise!.input) ? [] : [{ value: sim.noise.input, label: sim.noise.input ? `${sim.noise.input} (missing)` : "Choose…" }]), ...sources]} onChange={(input) => setSim({ noise: { ...sim.noise!, input } })} />
              </div>
              <p className="muted small">Output noise is what appears at the net. Input-referred noise is the same noise divided by the gain from the input source.</p>
              <Frequency value={sim.noise} onChange={(patch) => setSim({ noise: { ...sim.noise!, ...patch } })} />
            </>
          )}

          {tab === "stb" && sim.stb?.on && (
            <>
              <SelectField
                label="Stability probe"
                value={sim.stb.probe}
                options={[...(probes.some((p) => p.value === sim.stb!.probe) ? [] : [{ value: sim.stb.probe, label: sim.stb.probe ? `${sim.stb.probe} (missing)` : "Place an iprobe first…" }]), ...probes]}
                onChange={(probe) => setSim({ stb: { ...sim.stb!, probe } })}
              />
              <p className="muted small">Automatically runs two AC passes (voltage + current injection) at the exact closed-loop DC operating point to compute Tian-Middlebrook loop gain, phase margin and gain margin.</p>
              <Frequency value={sim.stb} onChange={(patch) => setSim({ stb: { ...sim.stb!, ...patch } })} />
            </>
          )}

          {tab === "sp" && sim.sp?.on && (
            <>
              <label className="check">
                <input type="checkbox" checked={!!sim.sp.doNoise} onChange={(e) => setSim({ sp: { ...sim.sp!, doNoise: e.target.checked } })} />
                Also compute RF noise figure (NF, NFmin, Rn)
              </label>
              <p className="muted small">Computes S-parameters between all RF ports (Draw → Analog / RF → RF Port) with Bode magnitude/phase, interactive Smith chart and Rollett stability K.</p>
              <Frequency value={sim.sp} onChange={(patch) => setSim({ sp: { ...sim.sp!, ...patch } })} />
            </>
          )}

          {tab === "sweep" && sim.sweep?.on && (() => {
            const s = sim.sweep!;
            const choices = sweepChoices(cell, pdk, d.env.project.params);
            const choice = choices.find((c) => c.value === s.target);
            const unit = choice ? (choice.unit === "um" ? "µm" : choice.unit) : "";
            const values = s.count >= 2 && s.count <= 500 && s.start !== s.stop && (s.scale === "lin" || (s.start > 0 && s.stop > 0)) ? sweepValues(s) : [];
            return (
              <>
                <SelectField
                  label="Step this"
                  value={s.target}
                  options={[...(choice ? [] : [{ value: s.target, label: s.target ? `${s.target} (missing)` : "Choose…" }]), ...choices.map((c) => ({ value: c.value, label: c.label }))]}
                  onChange={(target) => {
                    const c = choices.find((x) => x.value === target);
                    const base = c && target.includes(".") ? cell.parts.find((p) => p.name === target.split(".")[0])?.params?.[target.split(".")[1]] ?? pdk.devices.find((dv) => dv.id === cell.parts.find((p) => p.name === target.split(".")[0])?.device)?.params[target.split(".")[1]]?.default : undefined;
                    if (target === "temp") setSim({ sweep: { ...s, target, start: temp.min, stop: temp.max } });
                    else if (base !== undefined) setSim({ sweep: { ...s, target, start: base, stop: Math.min(base * 4, c?.max ?? base * 4) } });
                    else if (c?.unit === "A") setSim({ sweep: { ...s, target, start: 10e-6, stop: 100e-6 } });
                    else setSim({ sweep: { ...s, target, start: 0, stop: vdd } });
                  }}
                />
                <div className="sim-grid">
                  <NumberField label="From" value={s.start} unit={unit} mode={unit === "A" ? "eng" : undefined} onChange={(start) => setSim({ sweep: { ...s, start } })} />
                  <NumberField label="To" value={s.stop} unit={unit} mode={unit === "A" ? "eng" : undefined} onChange={(stop) => setSim({ sweep: { ...s, stop } })} />
                  <NumberField label="Number of values" value={s.count} integer min={2} max={500} onChange={(count) => setSim({ sweep: { ...s, count } })} />
                  <SelectField label="Spacing" value={s.scale} options={[{ value: "lin", label: "Linear" }, { value: "log", label: "Logarithmic" }]} onChange={(scale) => setSim({ sweep: { ...s, scale } })} />
                </div>
                {values.length > 0 && <p className="muted small">Values: {values.slice(0, 8).map((v) => Number(v.toPrecision(4))).join(", ")}{values.length > 8 ? `, … (${values.length} in all)` : ""}{unit ? ` ${unit}` : ""}.</p>}
                <p className="muted small">Sweeps reach the parts drawn on this sheet; parts inside a block keep their own values.</p>
              </>
            );
          })()}

          {tab === "mc" && (
            canMc ? (
              <>
                <p className="small"><b>{pdk.manifest.name}</b> varies: {pdk.simulator.ngspice.monteCarlo!.varies}.</p>
                {sim.mc?.on && (
                  <div className="sim-grid">
                    <NumberField label="Runs" value={sim.mc.runs} integer min={2} max={500} onChange={(n) => setSim({ mc: { ...sim.mc!, runs: n } })} />
                    <NumberField label="Seed" value={sim.mc.seed} integer min={1} onChange={(seed) => setSim({ mc: { ...sim.mc!, seed } })} />
                  </div>
                )}
                {sim.mc?.on && <p className="muted small">The same seed always gives the same runs, so a result can be reproduced. Change it for a different sample.</p>}
              </>
            ) : (
              <p className="notice">The models that come with {pdk.manifest.name} do not describe manufacturing variation, so Monte Carlo is not available for this process. Corners are: use the corner list in the ribbon.</p>
            )
          )}

          {tab === "vars" && (() => {
            const { values: evalVals, errors: evalErrs } = cellDesignVars(cell, d.env);
            const renderTable = (
              title: string,
              note: string,
              map: Record<string, string>,
              onSave: (next: Record<string, string>) => void,
            ) => {
              const rows = Object.entries(map);
              return (
                <div style={{ marginTop: 10 }}>
                  <div className="row-between" style={{ marginBottom: 4 }}>
                    <b style={{ fontSize: 12 }}>{title}</b>
                    <button
                      className="link small"
                      onClick={() => {
                        let k = "p1";
                        for (let i = 1; k in map; i++) k = `p${i}`;
                        onSave({ ...map, [k]: "1" });
                      }}
                    >
                      + Add variable
                    </button>
                  </div>
                  <p className="muted small" style={{ marginBottom: 6 }}>{note}</p>
                  {rows.map(([k, v], idx) => (
                    <div key={`${k}-${idx}`} style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 4 }}>
                      <input
                        style={{ width: 96 }}
                        defaultValue={k}
                        placeholder="name"
                        onBlur={(e) => {
                          const nk = e.target.value.trim().replace(/[^A-Za-z0-9_]/g, "");
                          if (!nk || nk === k) return;
                          const next: Record<string, string> = {};
                          for (const [ek, ev] of Object.entries(map)) next[ek === k ? nk : ek] = ev;
                          onSave(next);
                        }}
                      />
                      <span className="muted">=</span>
                      <input
                        style={{ flex: 1 }}
                        value={v}
                        placeholder="e.g. 2*wn or 100f"
                        onChange={(e) => onSave({ ...map, [k]: e.target.value })}
                      />
                      <span className={`small ${evalErrs[k] ? "form-error" : "muted"}`} style={{ minWidth: 68, textAlign: "right" }}>
                        {evalErrs[k] ? "error" : k in evalVals ? Number(evalVals[k].toPrecision(4)) : ""}
                      </span>
                      <button
                        className="x"
                        title="Remove"
                        onClick={() => {
                          const next = { ...map };
                          delete next[k];
                          onSave(next);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  {rows.length === 0 && <p className="muted small">None defined yet.</p>}
                </div>
              );
            };
            return (
              <>
                {renderTable("Project variables (shared across all schematics)", "Inherited by every cell. Example: wn = 0.5, wp = 2 * wn, cload = 100f.", d.env.project.params ?? {}, actions.setProjectParams)}
                {renderTable(`Sheet / block parameters (${cell.name})`, "Default parameters for this schematic. Instances of this cell as a block can override them.", cell.params ?? {}, actions.setCellParams)}
              </>
            );
          })()}

          {tab === "options" && (
            <>
              <OptionalNumber label="Temperature" unit="°C" value={sim.temperature} placeholder={`${temp.default}`} note={`${temp.min} to ${temp.max} °C. Empty uses ${temp.default} °C.`} onChange={(temperature) => setSim({ temperature })} />
              <label className="check">
                <input type="checkbox" checked={!!sim.pinCurrents} onChange={(e) => setSim({ pinCurrents: e.target.checked || undefined })} />
                Save device pin currents (plot drain, source, gate and passive currents)
              </label>
              <p className="muted small">Leave a field empty to keep the simulator's default, shown in grey.</p>
              <div className="sim-grid">
                <OptionalNumber label="Relative tolerance (reltol)" value={options.reltol} placeholder="0.001" note="Smaller is more accurate and slower." onChange={(reltol) => setOption({ reltol })} />
                <OptionalNumber label="Voltage tolerance (vntol)" unit="V" value={options.vntol} placeholder="1 µV" onChange={(vntol) => setOption({ vntol })} />
                <OptionalNumber label="Current tolerance (abstol)" unit="A" value={options.abstol} placeholder="1 pA" onChange={(abstol) => setOption({ abstol })} />
                <OptionalNumber label="Minimum conductance (gmin)" unit="S" value={options.gmin} placeholder="1 pS" onChange={(gmin) => setOption({ gmin })} />
                <SelectField label="Integration method" value={options.method ?? ""} options={[{ value: "", label: "Default (trapezoidal)" }, { value: "trap", label: "Trapezoidal" }, { value: "gear", label: "Gear" }]} onChange={(method) => setOption({ method: method === "" ? undefined : method })} />
                <OptionalNumber label="Largest transient time step" unit="s" value={options.maxStep} placeholder="the time step" onChange={(maxStep) => setOption({ maxStep })} />
              </div>
              <NetHintList label="Initial conditions (.ic)" items={sim.ic ?? []} nets={nets} onChange={(ic) => setSim({ ic: ic.length ? ic : undefined })} />
              <NetHintList label="Node bias hints (.nodeset)" items={sim.nodeset ?? []} nets={nets} onChange={(nodeset) => setSim({ nodeset: nodeset.length ? nodeset : undefined })} />
            </>
          )}

          {here.length > 0 && (
            <ul className="sim-problems">
              {here.map((p) => <li key={p.message}>{p.message}</li>)}
            </ul>
          )}
        </div>
      </div>
      <div className="dialog-foot">
        <span className="sim-summary muted small">
          {enabledAnalyses(sim).length === 0 ? "Nothing to run" : `${enabledAnalyses(sim).length} ${enabledAnalyses(sim).length === 1 ? "analysis" : "analyses"}${runs > 1 ? ` × ${runs} runs` : ""}`}
          {currentEngine !== "ngspice" && ` · ${ENGINE_SHORT_LABEL[currentEngine]}`}
          {problems.length > 0 && here.length === 0 && <span className="form-error"> · {problems[0].message}</span>}
        </span>
        <button className="ghost" onClick={() => useApp.setState({ modal: null })}>Close</button>
        <button className="primary" disabled={problems.length > 0} onClick={() => (useApp.setState({ modal: null }), void actions.simulate())}>Simulate</button>
      </div>
    </>
  );
}
