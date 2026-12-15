// Simulation settings: one tab per analysis, each with only the inputs that analysis needs.

import { useEffect, useRef, useState } from "react";
import {
  defaultAc,
  defaultAcInput,
  defaultDc,
  defaultHb,
  defaultMc,
  defaultNoise,
  defaultPz,
  defaultSp,
  defaultStb,
  defaultSweep,
  defaultTranNoise,
  defaultPnoise,
  defaultLoadPull,
  enabledAnalyses,
  engineHasHb,
  engineHasHbOscillator,
  engineHasPz,
  engineHasTranNoise,
  probeChoices,
  setupOpen,
  simEngine,
  simProblems,
  sourceChoices,
  inputChoices,
  sweepChoices,
  sweepRunCount,
  MAX_RUNS,
  type AnalysisId,
} from "../../../core/model/analyses.ts";
import { cellDesignVars } from "../../../core/model/circuit.ts";
import type { DcRange, FrequencyRange, SimOptionSettings, SimSettings, SweepAxis } from "../../../core/model/types.ts";
import { backend } from "../bridge.ts";
import type { SimulatorInfo } from "../../../core/simulators.ts";
import { actions, derived, useApp } from "../store.ts";
import { NumberField, SelectField } from "./Fields.tsx";
import { Switch } from "./Switch.tsx";
import { Icon } from "./Icon.tsx";
import { eng, parseEng } from "../../../core/format.ts";
import { CONVERGENCE_OPTIONS } from "../../../core/netlist.ts";
import { MONTE_CARLO_MODE_LABELS, defaultMonteCarloMode, monteCarloMode, monteCarloModes, type MonteCarloMode } from "../../../core/pdk.ts";
import "./analyses.css";
import { Select } from "./Select.tsx";
import { AddonInstallPrompt, useAddonsRevision } from "./Addons.tsx";
import { tuneActions } from "../tuning-store.ts";

type Tab = AnalysisId | "sweep" | "mc" | "vars" | "options";

const TABS: { id: Tab; label: string; about: string; group: string }[] = [
  { id: "tran", label: "Transient", about: "How the circuit behaves over time.", group: "Analyses" },
  { id: "op", label: "Operating point", about: "The resting voltage of every net, written on the drawing.", group: "Analyses" },
  { id: "dc", label: "DC sweep", about: "Steps a source or the temperature and records every resting voltage and current.", group: "Analyses" },
  { id: "ac", label: "AC", about: "Small-signal gain and phase against frequency.", group: "Analyses" },
  { id: "noise", label: "Noise", about: "Noise density at one net against frequency, and its total.", group: "Analyses" },
  { id: "stb", label: "Stability", about: "Loop gain and phase margin around an iprobe (Tian-Middlebrook) without breaking DC bias.", group: "Analyses" },
  { id: "sp", label: "S-parameters", about: "RF scattering parameters (S11, S21, Smith chart, Rollett K) and optional noise figure.", group: "Analyses" },
  { id: "hb", label: "Harmonic balance", about: "Periodic steady state in the frequency domain (Xyce): spectrum, fundamental, THD and conversion gain.", group: "Analyses" },
  { id: "pz", label: "Pole-zero", about: "Poles and zeros of the transfer from one net to another: stability, damping and Q at a glance.", group: "Analyses" },
  { id: "sweep", label: "Parameter sweep", about: "Repeats every analysis above while stepping one quantity.", group: "Repeat" },
  { id: "mc", label: "Monte Carlo", about: "Repeats every analysis above with random manufacturing variation.", group: "Repeat" },
  { id: "vars", label: "Variables (.param)", about: "Design variables and expressions usable in device sizes, passives, and parameterized blocks.", group: "Settings" },
  { id: "options", label: "Advanced", about: "Temperature, initial conditions (.ic / .nodeset), pin currents and tolerances.", group: "Settings" },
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
    <label className={`field${bad ? " bad" : ""}`} title={props.note}>
      <span className="field-label">{props.label}</span>
      <span className="field-input">
        <input value={text} placeholder={props.placeholder} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} inputMode="decimal" />
        {props.unit === "°C" && <span className="unit">°C</span>}
      </span>
      {bad && <span className="field-note bad">Not a number</span>}
    </label>
  );
}

/** Two fields on one row under one label: [from] to [to]. The inner labels stay for screen readers. */
function Pair(props: { label: string; children: [React.ReactNode, React.ReactNode] }) {
  return (
    <div className="sim-pair">
      <span className="field-label">{props.label}</span>
      <div className="sim-pair-inputs">
        {props.children[0]}
        <span className="sim-to">to</span>
        {props.children[1]}
      </div>
    </div>
  );
}

/** A switch in the same label column as the fields; `about` explains it in the tooltip. */
/** A whole number of at least `min`, or nothing for an empty or invalid field. */
const intOrUndefined = (v: number | undefined, min = 1) => (v === undefined || !Number.isFinite(v) ? undefined : Math.max(min, Math.round(v)));

function CheckRow(props: { label: string; text: string; about?: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="sim-row" title={props.about}>
      <span className="field-label">{props.label}</span>
      <Switch label={props.text} checked={props.checked} onChange={props.onChange} />
    </div>
  );
}

function Frequency(props: { value: FrequencyRange; onChange: (patch: Partial<FrequencyRange>) => void }) {
  const f = props.value;
  return (
    <div className="sim-grid">
      <Pair label="Frequency">
        <NumberField label="From" mode="eng" unit="Hz" value={f.start} onChange={(start) => props.onChange({ start })} />
        <NumberField label="To" mode="eng" unit="Hz" value={f.stop} onChange={(stop) => props.onChange({ stop })} />
      </Pair>
      <SelectField label="Spacing" value={f.scale} options={[{ value: "dec", label: "Logarithmic, per decade" }, { value: "oct", label: "Logarithmic, per octave" }, { value: "lin", label: "Linear" }]} onChange={(scale) => props.onChange({ scale })} />
      <NumberField label={f.scale === "lin" ? "Points in total" : f.scale === "dec" ? "Points per decade" : "Points per octave"} value={f.points} integer min={1} onChange={(points) => props.onChange({ points })} />
    </div>
  );
}

function Range(props: { value: DcRange; choices: { value: string; label: string; unit?: string }[]; label: string; onChange: (patch: Partial<DcRange>) => void }) {
  const r = props.value;
  const unit = r.source === "temp" ? "°C" : (props.choices.find((c) => c.value === r.source)?.unit ?? "V");
  const mode = unit === "A" ? ("eng" as const) : undefined;
  return (
    <div className="sim-grid">
      <SelectField label={props.label} value={r.source} options={[...(props.choices.some((c) => c.value === r.source) ? [] : [{ value: r.source, label: r.source ? `${r.source} (missing)` : "Choose…", missing: true }]), ...props.choices]} onChange={(source) => props.onChange({ source })} />
      <Pair label="Range">
        <NumberField label="From" value={r.start} unit={unit} mode={mode} onChange={(start) => props.onChange({ start })} />
        <NumberField label="To" value={r.stop} unit={unit} mode={mode} onChange={(stop) => props.onChange({ stop })} />
      </Pair>
      <NumberField label="Step" value={r.step} unit={unit} mode={mode} onChange={(step) => props.onChange({ step })} />
    </div>
  );
}

function NetHintList(props: { label: string; items: { net: string; value: number }[]; nets: { value: string; label: string }[]; onChange: (items: { net: string; value: number }[]) => void }) {
  return (
    <div className="sim-vars">
      <div className="sim-vars-head">
        <span className="field-label">{props.label}</span>
        <button className="link small" disabled={!props.nets.length} onClick={() => props.onChange([...props.items, { net: props.nets[0].value, value: 0 }])}>+ Add net</button>
      </div>
      {props.items.map((item, idx) => (
        <div key={idx} className="sim-var">
          <Select value={item.net} onChange={(e) => props.onChange(props.items.map((x, k) => (k === idx ? { ...x, net: e.target.value } : x)))}>
            {props.nets.map((n) => <option key={n.value} value={n.value}>{n.label}</option>)}
          </Select>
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
  // The ribbon opens the dialog on one analysis: it is switched on, scrolled to and focused.
  const [start] = useState<Tab | null>(() => {
    const first = setupOpen.tab;
    setupOpen.tab = null;
    return first;
  });
  const [expanded, setExpanded] = useState({ vars: start === "vars", options: start === "options" });
  const onMount = useRef<(() => void) | null>(null);
  useEffect(() => onMount.current?.(), []);
  // The engines this backend can run (the desktop app: the bundled ngspice; Xyce once its add-on is in).
  const [engines, setEngines] = useState<SimulatorInfo[] | null>(null);
  const addonsRev = useAddonsRevision();
  useEffect(() => {
    let live = true;
    void backend()
      .then((b) => b.listSimulators())
      .then((list) => live && setEngines(list))
      .catch(() => live && setEngines([]));
    return () => {
      live = false;
    };
  }, [addonsRev]);
  const d = derived();
  if (!d) return null;
  const { cell } = d;
  const pdk = d.env.pdk;
  const sim = cell.sim;
  const setSim = (patch: Partial<SimSettings>) => actions.edit((c) => ({ ...c, sim: { ...c.sim, ...patch } }), "sim");

  const sources = sourceChoices(cell, pdk);
  const probes = probeChoices(cell);
  const inputs = inputChoices(cell, pdk);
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
  const acSource = defaultAcInput(cell) || firstSource;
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
    hb: !!sim.hb?.on,
    pz: !!sim.pz?.on,
    sweep: !!sim.sweep?.on,
    mc: !!sim.mc?.on,
    vars: Object.keys({ ...(d.env.project.params ?? {}), ...(cell.params ?? {}) }).length > 0,
    options: false,
  };
  // What each pane shows; an analysis that is switched off shows its defaults, greyed out.
  const dcV = sim.dc ?? defaultDc(firstSource, vdd);
  const acV = sim.ac ?? defaultAc(acSource);
  const noiseV = sim.noise ?? defaultNoise(firstOutput, sim.ac?.input || acSource);
  const stbV = sim.stb ?? defaultStb(firstProbe);
  const spV = sim.sp ?? defaultSp();
  const hbV = sim.hb ?? defaultHb();
  const firstInput = cell.parts.find((p) => p.kind === "pin" && p.dir === "in")?.name ?? nets[0]?.value ?? "";
  const pzV = sim.pz ?? defaultPz(firstInput, firstOutput);
  const dcSources = cell.parts.filter((p) => (p.kind === "vsource" || p.kind === "isource") && p.name && (!p.wave || p.wave.type === "dc")).map((p) => ({ value: p.name, label: p.kind === "isource" ? `${p.name} (current)` : p.name, unit: p.kind === "isource" ? "A" : "V" }));
  const tnV = sim.tranNoise ?? defaultTranNoise(dcSources[0]?.value ?? "");
  const tnUnit = dcSources.find((x) => x.value === tnV.source)?.unit ?? "V";
  const pnV = sim.pnoise ?? defaultPnoise(sim.hb?.oscNode ?? firstOutput);
  const ports = cell.parts.filter((p) => p.kind === "port" && p.name).map((p) => ({ value: p.name, label: `${p.name}${p.powerDbm !== undefined ? ` (${p.powerDbm} dBm)` : ""}` }));
  const lpPort = cell.parts.filter((p) => p.kind === "port" && p.name).sort((a, b) => (b.portNum ?? 0) - (a.portNum ?? 0))[0];
  const lpDrive = cell.parts.find((p) => p.kind === "port" && p.powerDbm !== undefined);
  const lpV = sim.loadPull ?? defaultLoadPull(lpPort?.name ?? "", lpDrive?.freq ?? sim.hb?.f1 ?? 1e9);
  const engine = simEngine(sim);
  const engineChoices = [
    ...(engines ?? []).filter((e) => e.available || e.id === engine).map((e) => ({ value: e.id, label: `${e.label}${e.available ? "" : " (not installed)"}${e.capabilities.harmonicBalance ? " · harmonic balance" : ""}` })),
    ...((engines ?? []).some((e) => e.id === engine) ? [] : [{ value: engine, label: engine === "ngspice" ? "ngspice (bundled)" : `${engine} (not available here)` }]),
  ];
  const sweepV = sim.sweep ?? defaultSweep(pdk);
  const mcV = sim.mc ?? defaultMc();
  const toggle = (id: Tab, value: boolean) => {
    if (id === "tran") setSim({ tran: value });
    else if (id === "op") setSim({ op: value });
    else if (id === "dc") setSim({ dc: { ...(sim.dc ?? defaultDc(firstSource, vdd)), on: value } });
    else if (id === "ac") setSim({ ac: { ...(sim.ac ?? defaultAc(acSource)), on: value } });
    else if (id === "noise") setSim({ noise: { ...(sim.noise ?? defaultNoise(firstOutput, sim.ac?.input || acSource)), on: value } });
    else if (id === "stb") setSim({ stb: { ...(sim.stb ?? defaultStb(firstProbe)), on: value } });
    else if (id === "sp") setSim({ sp: { ...(sim.sp ?? defaultSp()), on: value } });
    else if (id === "hb") setSim({ hb: { ...(sim.hb ?? defaultHb()), on: value } });
    else if (id === "pz") setSim({ pz: { ...(sim.pz ?? defaultPz(firstInput, firstOutput)), on: value } });
    else if (id === "sweep") setSim({ sweep: { ...(sim.sweep ?? defaultSweep(pdk)), on: value } });
    else if (id === "mc") setSim({ mc: { ...(sim.mc ?? defaultMc()), on: value } });
  };
  const problems = simProblems(cell, pdk, d.env.project.params);
  const enabled = enabledAnalyses(sim);
  const options = sim.options ?? {};
  const setOption = (patch: Partial<SimOptionSettings>) => {
    const next = Object.fromEntries(Object.entries({ ...options, ...patch }).filter(([, v]) => v !== undefined)) as SimOptionSettings;
    setSim({ options: Object.keys(next).length ? next : undefined });
  };
  const runs = sim.mc?.on ? sim.mc.runs : sim.sweep?.on ? sweepRunCount(sim.sweep) : 1;
  const canMc = !!pdk.simulator.ngspice.monteCarlo;

  /** The fields of one section. */
  const fields = (tab: Tab) => (
    <>
          {tab === "tran" && (
            <>
              <div className="sim-grid">
                <NumberField label="Simulate for" mode="eng" unit="s" value={sim.stop} min={1e-15} onChange={(stop) => setSim({ stop, step: Math.min(sim.step, stop / 50) })} />
                <NumberField label="Time step" mode="eng" unit="s" value={sim.step} min={1e-18} max={sim.stop} onChange={(step) => setSim({ step })} />
              </div>
              <CheckRow label="Start" text="Skip the DC operating point" checked={!!sim.uic} onChange={(v) => setSim({ uic: v || undefined })} />
              <div className="sim-grid" data-sim="ramp">
                <OptionalNumber label="Supply ramp" unit="s" value={sim.rampSupplies} placeholder="none" onChange={(rampSupplies) => setSim({ rampSupplies: rampSupplies && rampSupplies > 0 ? rampSupplies : undefined })} />
              </div>
              <CheckRow label="Noise" text="Add transient noise to a DC source" about="White noise up to the bandwidth rides on the source's DC value (ngspice trnoise), so jitter and noise show in the waveforms. The devices' own noise is not included: use the Noise analysis for that." checked={!!sim.tranNoise?.on} onChange={(v) => setSim({ tranNoise: { ...tnV, on: v } })} />
              {sim.tranNoise?.on && (
                <>
                  {!engineHasTranNoise(engine) && <p className="notice" data-sim="trnoise-engine">{engine} cannot add noise to a source. Choose ngspice under Advanced → Engine.</p>}
                  <div className="sim-grid" data-sim="trnoise">
                    <SelectField label="Noise source" value={tnV.source} options={[...(dcSources.some((x) => x.value === tnV.source) ? [] : [{ value: tnV.source, label: tnV.source ? `${tnV.source} (missing or not DC)` : "Place a DC source first…", missing: true }]), ...dcSources]} onChange={(source) => setSim({ tranNoise: { ...tnV, source } })} />
                    <NumberField label="Density" mode="eng" unit={`${tnUnit}/√Hz`} value={tnV.density} min={0} onChange={(density) => setSim({ tranNoise: { ...tnV, density } })} />
                    <NumberField label="Bandwidth" mode="eng" unit="Hz" value={tnV.fmax} min={1} onChange={(fmax) => setSim({ tranNoise: { ...tnV, fmax } })} />
                  </div>
                </>
              )}
              <CheckRow label="Phase noise" text="Oscillator phase noise from transient noise" about="Every resistor gets its thermal noise (4kT/R) and every transistor its own thermal or shot and 1/f noise, measured from the package's models and following the device's current through the cycle, in every block. The phase of the output after the settling time, filtered around f₀, gives the frequency, the jitter and L(Δf) in dBc/Hz. Simulate a few thousand cycles: the lowest offset is about 2 × f₀ / 1000 per 4000 cycles. A noise scale above 1 lifts the noise over the simulator's numerical noise and is taken off again." checked={!!sim.pnoise?.on} onChange={(v) => setSim({ pnoise: { ...pnV, on: v }, ...(v ? { tran: true } : {}) })} />
              {sim.pnoise?.on && (
                <>
                  {!engineHasTranNoise(engine) && <p className="notice" data-sim="pnoise-engine">{engine} cannot add noise to a transient. Choose ngspice under Advanced → Engine: no simulator has a phase-noise analysis of its own.</p>}
                  <div className="sim-grid" data-sim="pnoise">
                    <SelectField label="Output" value={pnV.output} options={[...(nets.some((n) => n.value === pnV.output) ? [] : [{ value: pnV.output, label: pnV.output ? `${pnV.output} (missing)` : "Choose…", missing: true }]), ...nets]} onChange={(output) => setSim({ pnoise: { ...pnV, output } })} />
                    <SelectField label="Reference" value={pnV.ref ?? ""} options={[{ value: "", label: "Ground (single-ended)" }, ...nets.filter((n) => n.value !== pnV.output)]} onChange={(ref) => setSim({ pnoise: { ...pnV, ref: ref || undefined } })} />
                    <OptionalNumber label="Settling time" unit="s" value={pnV.settle} placeholder="a fifth of the run" onChange={(settle) => setSim({ pnoise: { ...pnV, settle } })} />
                    <NumberField label="Noise scale" value={pnV.scale ?? 1} min={1e-3} onChange={(scale) => setSim({ pnoise: { ...pnV, scale } })} />
                    <OptionalNumber label="Extra noise" unit="A/√Hz" value={pnV.extraDensity} placeholder="none" note="Across the output" onChange={(extraDensity) => setSim({ pnoise: { ...pnV, extraDensity } })} />
                    <OptionalNumber label="Noise bandwidth" unit="Hz" value={pnV.fmax} placeholder="1 / (4 × time step)" onChange={(fmax) => setSim({ pnoise: { ...pnV, fmax } })} />
                  </div>
                  <CheckRow label="Transistor noise" text="Thermal or shot noise of every transistor" about="Each MOSFET's drain noise and each bipolar's collector and base shot noise, from its current at each instant (none while it is off). Off, only the resistors and the extra noise remain." checked={pnV.devices ?? true} onChange={(devices) => setSim({ pnoise: { ...pnV, devices } })} />
                  <CheckRow label="1/f noise" text="Flicker noise of every transistor" about="Up-converted by the oscillator into the 1/Δf³ region close to the carrier. Turn it off to see how much of the phase noise it makes." checked={pnV.flicker ?? true} onChange={(flicker) => setSim({ pnoise: { ...pnV, flicker } })} />
                  <CheckRow label="Band-pass" text="Read the phase around f₀ only" about="The output is filtered to f₀ ± f₀/2 before its phase is read, as a spectrum analyser sees it. Off, the raw zero crossings fold all additive noise on the output into a flat floor." checked={pnV.filter ?? true} onChange={(filter) => setSim({ pnoise: { ...pnV, filter } })} />
                </>
              )}
              <CheckRow label="Load-pull" text="Step the load impedance over the Smith chart" about="One transient per load: the load port becomes ZL = Z0 (1 + Γ) / (1 − Γ) at the fundamental. The steady-state tone gives Pout, the gain from the drive's available power, and with the supplies' power the drain efficiency and PAE; the results show the optimum loads and the contours on a Smith chart." checked={!!sim.loadPull?.on} onChange={(v) => setSim({ loadPull: { ...lpV, on: v }, ...(v ? { tran: true } : {}) })} />
              {sim.loadPull?.on && (
                <>
                  <div className="sim-grid" data-sim="loadpull">
                    <SelectField label="Load port" value={lpV.port} options={[...(ports.some((p) => p.value === lpV.port) ? [] : [{ value: lpV.port, label: lpV.port ? `${lpV.port} (missing)` : "Place an RF port first…", missing: true }]), ...ports]} onChange={(port) => setSim({ loadPull: { ...lpV, port } })} />
                    <SelectField label="Driven by" value={lpV.input ?? ""} options={[{ value: "", label: "The other port with a power" }, ...ports.filter((p) => p.value !== lpV.port)]} onChange={(input) => setSim({ loadPull: { ...lpV, input: input || undefined } })} />
                    <NumberField label="Fundamental" mode="eng" unit="Hz" value={lpV.f0} min={1} onChange={(f0) => setSim({ loadPull: { ...lpV, f0 } })} />
                    <NumberField label="Largest |Γ|" value={lpV.magMax ?? 0.7} min={0.05} max={0.95} step={0.05} onChange={(magMax) => setSim({ loadPull: { ...lpV, magMax } })} />
                    <NumberField label="Rings" value={lpV.rings ?? 4} integer min={1} max={12} onChange={(rings) => setSim({ loadPull: { ...lpV, rings } })} />
                    <NumberField label="Points per ring" value={lpV.spokes ?? 8} integer min={3} max={36} onChange={(spokes) => setSim({ loadPull: { ...lpV, spokes } })} />
                    <NumberField label="Centre |Γ|" value={lpV.center?.mag ?? 0} min={0} max={0.95} step={0.05} onChange={(mag) => setSim({ loadPull: { ...lpV, center: { mag, angleDeg: lpV.center?.angleDeg ?? 0 } } })} />
                    <NumberField label="Centre ∠Γ" unit="°" value={lpV.center?.angleDeg ?? 0} step={5} onChange={(angleDeg) => setSim({ loadPull: { ...lpV, center: { mag: lpV.center?.mag ?? 0, angleDeg } } })} />
                  </div>
                </>
              )}
            </>
          )}

          {tab === "dc" && (
            <>
              <Range label="Sweep" value={dcV} choices={sweepable} onChange={(patch) => setSim({ dc: { ...dcV, ...rangePatch(dcV, patch) } })} />
              <CheckRow
                label="Nested"
                text="Repeat for a second variable"
                checked={!!dcV.second?.on}
                onChange={(v) => {
                  const other = dcV.source === "temp" ? firstSource : "temp";
                  const fresh = other === "temp" ? { source: "temp", start: temp.min, stop: temp.max, step: (temp.max - temp.min) / 2 } : { source: other, start: 0, stop: vdd, step: vdd / 4 };
                  setSim({ dc: { ...dcV, second: { ...(dcV.second ?? fresh), on: v } } });
                }}
              />
              {dcV.second?.on && (
                <div>
                  <Range label="Second variable" value={dcV.second} choices={sweepable} onChange={(patch) => setSim({ dc: { ...dcV, second: { ...dcV.second!, ...rangePatch(dcV.second!, patch) } } })} />
                </div>
              )}
            </>
          )}

          {tab === "ac" && (
            <>
              <SelectField label="Input source" value={acV.input} options={[...(inputs.some((s) => s.value === acV.input) ? [] : [{ value: acV.input, label: acV.input ? `${acV.input} (missing)` : "Choose…", missing: true }]), ...inputs]} onChange={(input) => setSim({ ac: { ...acV, input } })} />
              <Frequency value={acV} onChange={(patch) => setSim({ ac: { ...acV, ...patch } })} />
            </>
          )}

          {tab === "noise" && (
            <>
              <div className="sim-grid">
                <SelectField label="Output net" value={noiseV.output} options={[...(nets.some((n) => n.value === noiseV.output) ? [] : [{ value: noiseV.output, label: noiseV.output ? `${noiseV.output.toUpperCase()} (missing)` : "Choose…", missing: true }]), ...nets]} onChange={(output) => setSim({ noise: { ...noiseV, output } })} />
                <SelectField label="Against" title="The output is v(output) − v(this net): ground for a single-ended output, the other side of a differential one." value={noiseV.reference ?? "0"} options={[{ value: "0", label: "Ground" }, ...nets.filter((n) => n.value !== noiseV.output && n.value !== "0")]} onChange={(reference) => setSim({ noise: { ...noiseV, reference: reference === "0" ? undefined : reference } })} />
                <SelectField label="Input source" value={noiseV.input} options={[...(inputs.some((s) => s.value === noiseV.input) ? [] : [{ value: noiseV.input, label: noiseV.input ? `${noiseV.input} (missing)` : "Choose…", missing: true }]), ...inputs]} onChange={(input) => setSim({ noise: { ...noiseV, input } })} />
              </div>
              <Frequency value={noiseV} onChange={(patch) => setSim({ noise: { ...noiseV, ...patch } })} />
            </>
          )}

          {tab === "stb" && (
            <>
              <SelectField
                label="Stability probe"
                value={stbV.probe}
                options={[...(probes.some((p) => p.value === stbV.probe) ? [] : [{ value: stbV.probe, label: stbV.probe ? `${stbV.probe} (missing)` : "Place an iprobe first…", missing: true }]), ...probes]}
                onChange={(probe) => setSim({ stb: { ...stbV, probe } })}
              />
              <Frequency value={stbV} onChange={(patch) => setSim({ stb: { ...stbV, ...patch } })} />
            </>
          )}

          {tab === "sp" && (
            <>
              <CheckRow label="Noise" text="Compute the noise figure" checked={!!spV.doNoise} onChange={(v) => setSim({ sp: { ...spV, doNoise: v } })} />
              <Frequency value={spV} onChange={(patch) => setSim({ sp: { ...spV, ...patch } })} />
            </>
          )}

          {tab === "hb" && (
            <>
              {!engineHasHb(engine) && (
                <p className="notice" data-sim="hb-engine">
                  {engine === "ngspice" ? "The bundled ngspice has no harmonic balance (and no .pss)." : `${engine} has no harmonic balance.`}{" "}
                  {(engines ?? []).some((e) => e.available && e.capabilities.harmonicBalance)
                    ? "Choose Xyce under Advanced → Engine."
                    : "Install the Xyce add-on below (or Xyce from xyce.sandia.gov on PATH, or LATCHWORKS_XYCE set to the program), then choose it under Advanced → Engine. Until then, take an FFT of a long transient."}
                </p>
              )}
              {!engineHasHb(engine) && !(engines ?? []).some((e) => e.available && e.capabilities.harmonicBalance) && <AddonInstallPrompt id="xyce" why="for harmonic balance" />}
              <div className="sim-grid">
                <NumberField label="Fundamental" title="Sine sources and RF ports at these frequencies drive the circuit; the spectrum, THD, IP3 and conversion gain appear under Waveforms. For phase noise use Transient → Phase noise." mode="eng" unit="Hz" value={hbV.f1} min={1e-3} onChange={(f1) => setSim({ hb: { ...hbV, f1 } })} />
                <OptionalNumber label="Second tone" unit="Hz" value={hbV.f2} placeholder="none (one tone)" note="For a mixer: the LO or RF tone" onChange={(f2) => setSim({ hb: { ...hbV, f2 } })} />
                <NumberField label="Harmonics" value={hbV.harmonics} integer min={1} max={64} onChange={(harmonics) => setSim({ hb: { ...hbV, harmonics } })} />
              </div>
              <CheckRow label="Oscillator" text="Autonomous (experimental)" about="The fundamental is only a guess; the oscillation frequency is solved for. Xyce's HBOSC option (in its source and nightly tests, not yet in its Reference Guide) starts the oscillator with an initial condition so the start-up transient leaves the DC point." checked={!!hbV.oscillator} onChange={(oscillator) => setSim({ hb: { ...hbV, oscillator, ...(oscillator ? { f2: undefined, oscNode: hbV.oscNode || firstOutput || undefined } : {}) } })} />
              {hbV.oscillator && (
                <>
                  {engineHasHb(engine) && !engineHasHbOscillator(engine) && <p className="notice" data-sim="hbosc-engine">{engine} has no oscillator harmonic balance. Choose Xyce under Advanced → Engine.</p>}
                  <div className="sim-grid">
                    <SelectField label="Phase reference net" value={hbV.oscNode ?? ""} options={[...(hbV.oscNode ? [] : [{ value: "", label: "Choose a net of the oscillator…", missing: true }]), ...nets]} onChange={(oscNode) => setSim({ hb: { ...hbV, oscNode: oscNode || undefined } })} />
                  </div>
                </>
              )}
              {hbV.noise?.on ? (
                <p className="notice" data-sim="hb-noise">
                  Harmonic balance phase noise is not available: Xyce has no HB noise. Use Transient → Phase noise (ngspice), which measures the oscillator's phase noise from a transient with noise.{" "}
                  <button className="link" onClick={() => setSim({ hb: { ...hbV, noise: undefined }, pnoise: { ...pnV, on: true, output: hbV.noise?.output || pnV.output }, tran: true })}>Turn it off and use the transient</button>
                </p>
              ) : null}
            </>
          )}

          {tab === "pz" && (
            <>
              {!engineHasPz(engine) && <p className="notice" data-sim="pz-engine">{engine} has no pole-zero analysis. Choose ngspice under Advanced → Engine.</p>}
              <div className="sim-grid">
                <SelectField label="Input net" value={pzV.input} options={[...(nets.some((n) => n.value === pzV.input) ? [] : [{ value: pzV.input, label: pzV.input ? `${pzV.input.toUpperCase()} (missing)` : "Choose…", missing: true }]), ...nets]} onChange={(input) => setSim({ pz: { ...pzV, input } })} />
                <SelectField label="Output net" value={pzV.output} options={[...(nets.some((n) => n.value === pzV.output) ? [] : [{ value: pzV.output, label: pzV.output ? `${pzV.output.toUpperCase()} (missing)` : "Choose…", missing: true }]), ...nets]} onChange={(output) => setSim({ pz: { ...pzV, output } })} />
                <SelectField label="Transfer" value={pzV.transfer} options={[{ value: "vol", label: "Voltage gain (output / input voltage)" }, { value: "cur", label: "Transimpedance (output voltage / input current)" }]} onChange={(transfer) => setSim({ pz: { ...pzV, transfer } })} />
                <SelectField label="Input against" value={pzV.inputRef ?? "0"} options={[{ value: "0", label: "Ground" }, ...nets.filter((n) => n.value !== pzV.input && n.value !== "0")]} onChange={(inputRef) => setSim({ pz: { ...pzV, inputRef: inputRef === "0" ? undefined : inputRef } })} />
                <SelectField label="Output against" value={pzV.outputRef ?? "0"} options={[{ value: "0", label: "Ground" }, ...nets.filter((n) => n.value !== pzV.output && n.value !== "0")]} onChange={(outputRef) => setSim({ pz: { ...pzV, outputRef: outputRef === "0" ? undefined : outputRef } })} />
                <SelectField label="Find" value={pzV.find ?? "pz"} options={[{ value: "pz", label: "Poles and zeros" }, { value: "pol", label: "Poles only" }, { value: "zer", label: "Zeros only" }]} onChange={(find) => setSim({ pz: { ...pzV, find: find === "pz" ? undefined : (find as "pol" | "zer") } })} />
              </div>
            </>
          )}

          {tab === "sweep" && (() => {
            const s = sweepV;
            const choices = sweepChoices(cell, pdk, d.env.project.params);
            /** What one sweep steps and its values: the sweep itself, or the outer sweep. */
            const axisFields = (a: SweepAxis, set: (next: SweepAxis) => void, label: string) => {
              const choice = choices.find((c) => c.value === a.target);
              const unit = choice ? (choice.unit === "um" ? "µm" : choice.unit) : "";
              return (
                <>
                  <SelectField
                    label={label}
                    value={a.target}
                    options={[...(choice ? [] : [{ value: a.target, label: a.target ? `${a.target} (missing)` : "Choose…", missing: true }]), ...choices.map((c) => ({ value: c.value, label: c.label }))]}
                    onChange={(target) => set({ ...a, target, ...sweepStartStop(target) })}
                  />
                  <div className="sim-grid">
                    <Pair label="Range">
                      <NumberField label="From" value={a.start} unit={unit} mode={unit === "A" ? "eng" : undefined} onChange={(start) => set({ ...a, start })} />
                      <NumberField label="To" value={a.stop} unit={unit} mode={unit === "A" ? "eng" : undefined} onChange={(stop) => set({ ...a, stop })} />
                    </Pair>
                    <NumberField label="Number of values" value={a.count} integer min={2} max={MAX_RUNS} onChange={(count) => set({ ...a, count })} />
                    <SelectField label="Spacing" value={a.scale} options={[{ value: "lin", label: "Linear" }, { value: "log", label: "Logarithmic" }]} onChange={(scale) => set({ ...a, scale })} />
                  </div>
                </>
              );
            };
            /** A fresh range for a newly chosen quantity: the temperature range, around a device's value, or the supply. */
            const sweepStartStop = (target: string) => {
              const c = choices.find((x) => x.value === target);
              const base = c && target.includes(".") ? cell.parts.find((p) => p.name === target.split(".")[0])?.params?.[target.split(".")[1]] ?? pdk.devices.find((dv) => dv.id === cell.parts.find((p) => p.name === target.split(".")[0])?.device)?.params[target.split(".")[1]]?.default : undefined;
              if (target === "temp") return { start: temp.min, stop: temp.max };
              if (base !== undefined) return { start: base, stop: Math.min(base * 4, c?.max ?? base * 4) };
              if (c?.unit === "A") return { start: 10e-6, stop: 100e-6 };
              return { start: 0, stop: vdd };
            };
            const second = s.second;
            return (
              <>
                {axisFields(s, (next) => setSim({ sweep: { ...s, ...next } }), "Step this")}
                <CheckRow
                  label="Nested"
                  text="Repeat for a second quantity"
                  checked={!!second?.on}
                  onChange={(on) => {
                    const other = choices.find((c) => c.value !== s.target)?.value ?? "temp";
                    const fresh: SweepAxis = { target: other, count: 3, scale: "lin", ...sweepStartStop(other) };
                    setSim({ sweep: { ...s, second: { ...(second ?? fresh), on } } });
                  }}
                />
                {second?.on && (
                  <div>
                    {axisFields(second, (next) => setSim({ sweep: { ...s, second: { ...second, ...next } } }), "Outer")}
                  </div>
                )}
              </>
            );
          })()}

          {tab === "mc" && (
            canMc ? (
              <>
                {(
                  <div className="sim-grid">
                    <NumberField label="Runs" value={mcV.runs} integer min={2} max={500} onChange={(n) => setSim({ mc: { ...mcV, runs: n } })} />
                    <NumberField label="Seed" value={mcV.seed} integer min={1} onChange={(seed) => setSim({ mc: { ...mcV, seed } })} />
                    {(() => {
                      const mode: MonteCarloMode = mcV.mode ?? defaultMonteCarloMode(pdk);
                      const offered = monteCarloModes(pdk);
                      const options = [
                        ...(offered.includes(mode) ? [] : [{ value: mode, label: `${MONTE_CARLO_MODE_LABELS[mode]} (not offered)`, missing: true }]),
                        ...offered.map((m) => ({ value: m, label: MONTE_CARLO_MODE_LABELS[m] })),
                      ];
                      return <SelectField label="Varies" value={mode} options={options} title={monteCarloMode(pdk, mode)?.varies} onChange={(m) => setSim({ mc: { ...mcV, mode: m } })} />;
                    })()}
                  </div>
                )}
                {(() => {
                  const note = monteCarloMode(pdk, mcV.mode ?? defaultMonteCarloMode(pdk))?.note;
                  return note ? <p className="notice" data-sim="mc-note">{note}</p> : null;
                })()}
              </>
            ) : (
              <p className="notice">The models that come with {pdk.manifest.name} do not describe manufacturing variation. Use the corner list in the ribbon instead.</p>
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
                <div className="sim-vars">
                  <div className="sim-vars-head">
                    <span className="field-label">{title}</span>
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
                  {rows.map(([k, v], idx) => (
                    <div key={`${k}-${idx}`} className="sim-var" title={note}>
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
                        className="icon small"
                        title={k in evalVals ? "Tune this variable with a slider" : "Fix the expression first, then tune it"}
                        aria-label={`Tune ${k}`}
                        disabled={!(k in evalVals)}
                        onClick={() => (useApp.setState({ modal: null }), tuneActions.addVar(k))}
                      >
                        <Icon name="tune" size={14} />
                      </button>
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
                  {rows.length === 0 && <p className="sim-var-empty">None yet</p>}
                </div>
              );
            };
            return (
              <>
                {renderTable("Project", "Shared by every cell. Example: wn = 0.5, wp = 2 * wn.", d.env.project.params ?? {}, actions.setProjectParams)}
                {renderTable(cell.name, "Defaults for this cell. A block instance can override them.", cell.params ?? {}, actions.setCellParams)}
              </>
            );
          })()}

          {tab === "options" && (
            <>
              <SelectField label="Engine" value={engine} options={engineChoices} onChange={(id) => setSim({ engine: id === "ngspice" ? undefined : (id as SimSettings["engine"]) })} />
              <OptionalNumber label="Temperature" unit="°C" value={sim.temperature} placeholder={`${temp.default}`} onChange={(temperature) => setSim({ temperature })} />
              <CheckRow label="Pin currents" text="Save them" checked={!!sim.pinCurrents} onChange={(v) => setSim({ pinCurrents: v || undefined })} />
              <div className="sim-grid">
                <OptionalNumber label="reltol" value={options.reltol} placeholder="0.001" onChange={(reltol) => setOption({ reltol })} />
                <OptionalNumber label="vntol" unit="V" value={options.vntol} placeholder="1 µV" onChange={(vntol) => setOption({ vntol })} />
                <OptionalNumber label="abstol" unit="A" value={options.abstol} placeholder="1 pA" onChange={(abstol) => setOption({ abstol })} />
                <OptionalNumber label="gmin" unit="S" value={options.gmin} placeholder="1 pS" onChange={(gmin) => setOption({ gmin })} />
                <SelectField label="Method" value={options.method ?? ""} options={[{ value: "", label: "Default (trapezoidal)" }, { value: "trap", label: "Trapezoidal" }, { value: "gear", label: "Gear" }]} onChange={(method) => setOption({ method: method === "" ? undefined : method })} />
                <OptionalNumber label="Max time step" unit="s" value={options.maxStep} placeholder="the time step" onChange={(maxStep) => setOption({ maxStep })} />
              </div>
              <div className="sec-h" title="ngspice's convergence aids. Leave empty for the simulator's defaults. Xyce takes the iteration limits and steps gmin and sources by itself; VACASK takes the tolerances only.">
                <span>Convergence</span>
                <span className="spacer" />
                {CONVERGENCE_OPTIONS.some((k) => options[k] !== undefined) && <button className="link" data-sim="conv-reset" onClick={() => setOption(Object.fromEntries(CONVERGENCE_OPTIONS.map((k) => [k, undefined])))}>Defaults</button>}
              </div>
              <div className="sim-grid" data-sim="convergence">
                <OptionalNumber label="itl1 (DC iterations)" value={options.itl1} placeholder="100" onChange={(itl1) => setOption({ itl1: intOrUndefined(itl1) })} />
                <OptionalNumber label="itl2 (DC sweep iterations)" value={options.itl2} placeholder="50" onChange={(itl2) => setOption({ itl2: intOrUndefined(itl2) })} />
                <OptionalNumber label="itl4 (transient iterations)" value={options.itl4} placeholder="10" onChange={(itl4) => setOption({ itl4: intOrUndefined(itl4) })} />
                <OptionalNumber label="gminsteps" value={options.gminsteps} placeholder="10" onChange={(gminsteps) => setOption({ gminsteps: intOrUndefined(gminsteps, 0) })} />
                <OptionalNumber label="srcsteps" value={options.srcsteps} placeholder="10" onChange={(srcsteps) => setOption({ srcsteps: intOrUndefined(srcsteps, 0) })} />
                <OptionalNumber label="trtol" value={options.trtol} placeholder="7" onChange={(trtol) => setOption({ trtol })} />
                <OptionalNumber label="gshunt" unit="S" value={options.gshunt} placeholder="none" onChange={(gshunt) => setOption({ gshunt })} />
                <OptionalNumber label="rshunt" unit="Ω" value={options.rshunt} placeholder="none" onChange={(rshunt) => setOption({ rshunt })} />
                <OptionalNumber label="cshunt" unit="F" value={options.cshunt} placeholder="none" onChange={(cshunt) => setOption({ cshunt })} />
              </div>
              <CheckRow label="noopiter" text="Go straight to gmin stepping" about="Skips the plain Newton iteration of the operating point (ngspice only)." checked={!!options.noopiter} onChange={(v) => setOption({ noopiter: v || undefined })} />
              <NetHintList label="Initial conditions (.ic)" items={sim.ic ?? []} nets={nets} onChange={(ic) => setSim({ ic: ic.length ? ic : undefined })} />
              <NetHintList label="Node bias hints (.nodeset)" items={sim.nodeset ?? []} nets={nets} onChange={(nodeset) => setSim({ nodeset: nodeset.length ? nodeset : undefined })} />
            </>
          )}

    </>
  );
  /** Scrolls to a section and puts the cursor in its first (or first wrong) control. */
  const reveal = (id: Tab) =>
    requestAnimationFrame(() => {
      const sec = document.querySelector(`.sim-body [data-sec="${id}"]`);
      sec?.scrollIntoView({ block: "nearest" });
      (sec?.querySelector(".field.bad select, .field.bad input, .sim-sec-fields input, .sim-sec-fields select") as HTMLElement | null)?.focus();
    });
  onMount.current = () => {
    if (!start) return;
    if (start !== "vars" && start !== "options" && !on[start] && !(start === "mc" && !canMc)) toggle(start, true);
    reveal(start);
  };
  const goTo = (id: Tab) => {
    if (id === "options" || id === "vars") setExpanded((x) => ({ ...x, [id]: true }));
    reveal(id);
  };

  const analysisRow = (t: (typeof TABS)[number]) => {
    const issue = problems.find((p) => p.tab === t.id);
    const blocked = t.id === "mc" && !canMc;
    return (
      <div key={t.id} className={`sim-sec${on[t.id] ? " on" : ""}`} data-sec={t.id}>
        <label className="sim-sec-head" title={t.about}>
          <input type="checkbox" className="sim-check" checked={on[t.id]} disabled={blocked} onChange={(e) => toggle(t.id, e.target.checked)} />
          <span className="sim-name">{t.label}</span>
          {issue && <span className="sim-bad" title={issue.message} />}
        </label>
        {(on[t.id] || blocked) && <div className="sim-sec-fields">{fields(t.id)}</div>}
      </div>
    );
  };
  const expandRow = (id: "vars" | "options") => {
    const t = TABS.find((x) => x.id === id)!;
    const issue = problems.find((p) => p.tab === id);
    return (
      <div className={`sim-sec${expanded[id] ? " on" : ""}`} data-sec={id}>
        <button className="sim-sec-head" aria-expanded={expanded[id]} title={t.about} onClick={() => setExpanded((x) => ({ ...x, [id]: !x[id] }))}>
          <span className="sim-name">{t.label}</span>
          {issue && <span className="sim-bad" title={issue.message} />}
          <span className="sim-chevron"><Icon name={expanded[id] ? "down" : "right"} size={12} /></span>
        </button>
        {expanded[id] && <div className="sim-sec-fields">{fields(id)}</div>}
      </div>
    );
  };
  const group = (name: string, children: React.ReactNode) => (
    <section className="sim-group">
      <h3>{name}</h3>
      <div className="sim-group-body">{children}</div>
    </section>
  );

  return (
    <>
      <div className="sim-body">
        {group("Analyses", TABS.filter((t) => t.group === "Analyses").map(analysisRow))}
        {group("Repeat", TABS.filter((t) => t.group === "Repeat").map(analysisRow))}
        {group(
          "Settings",
          <>
            {expandRow("vars")}
            {expandRow("options")}
          </>,
        )}
      </div>
      <div className="dialog-foot">
        {problems.length > 0 ? (
          <button className="sim-summary sim-problem" onClick={() => goTo(problems[0].tab as Tab)}>{problems[0].message}</button>
        ) : (
          <span className="sim-summary">
            {enabled.length === 0 ? "Nothing to run" : `${enabled.length} ${enabled.length === 1 ? "analysis" : "analyses"}${runs > 1 ? ` × ${runs} runs` : ""}`}
          </span>
        )}
        <button className="primary" disabled={problems.length > 0} onClick={() => (useApp.setState({ modal: null }), void actions.simulate())}>Simulate</button>
      </div>
    </>
  );
}
