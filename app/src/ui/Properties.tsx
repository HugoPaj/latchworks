// Floating panel: properties of the selection, edited with typed fields and the PDK's limits.

import { useEffect, useMemo, useState } from "react";
import { dbmToPeakVoltage } from "../../../core/rf.ts";
import { parseTouchstone, portsFromFileName } from "../../../core/touchstone.ts";
import { sparamModel, sparamSubckt } from "../../../core/model/sparam.ts";
import { isMos, ratedVoltage, type Pdk } from "../../../core/pdk.ts";
import { deviceOrientationNote, deviceSignoff, paramChoices, paramValueProblem } from "../../../core/device-offer.ts";
import { updatePart } from "../../../core/model/edit.ts";
import { fmtVolt, DEFAULT_VERILOG, PASSIVE_DEFAULT } from "../../../core/model/symbols.ts";
import { isControlled, isElectrical, type Part, type Volt, type Wave } from "../../../core/model/types.ts";
import { actions, derived, useApp } from "../store.ts";
import { panelActions, usePanels } from "./panels.ts";
import { NumberField, SelectField, TextField } from "./Fields.tsx";
import { eng, parseEng } from "../../../core/format.ts";
import { OpSection } from "./OperatingPoint.tsx";
import { formatParasitic, netParasitics } from "../../../core/pex.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";

/** A Touchstone S-parameter block: load or paste a .sNp file, see what it holds and how well it fits. */
function SparamProps({ part, patch }: { part: Part; patch: (p: Partial<Part>, merge?: boolean) => void }) {
  const model = sparamModel(part);
  const fit = useMemo(() => {
    if (model.error) return null;
    try {
      return sparamSubckt(part);
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [model.key, model.error]);
  const load = (name: string | null, text: string) => {
    let ports = name ? portsFromFileName(name) : null;
    if (ports === null) {
      try {
        ports = parseTouchstone(text, part.ports).ports;
      } catch {
        ports = null;
      }
    }
    patch({ touchstone: text, touchstoneName: name ?? undefined, ...(ports !== null ? { ports } : {}) }, false);
  };
  const d = model.data;
  return (
    <>
      <h3>S-parameter block (Touchstone)</h3>
      <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
      <label className="field">
        <span className="field-label">Touchstone file</span>
        <span className="field-input">
          <input type="file" data-prop="touchstone-file" accept=".s1p,.s2p,.s3p,.s4p,.s5p,.s6p,.s8p,.snp,.ts,.txt" onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void f.text().then((t) => load(f.name, t));
          }} />
        </span>
        <span className="field-note">{part.touchstoneName ?? (part.touchstone ? "Pasted data" : "None loaded: choose a .s1p … .sNp file or paste one below")}</span>
      </label>
      <label className="field">
        <span className="field-label">Data (paste)</span>
        <span className="field-input">
          <textarea className="points" rows={5} spellCheck={false} value={part.touchstone ?? ""} placeholder={"# GHZ S MA R 50\n1.0 0.5 -30 2.0 120 0.05 60 0.6 -45"} onChange={(e) => load(part.touchstoneName ?? null, e.target.value)} />
        </span>
      </label>
      <NumberField label="Ports (p1 … pN)" integer min={1} max={32} value={model.ports} onChange={(ports) => patch({ ports }, false)} />
      <NumberField label="Fit poles per decade" integer min={1} max={12} value={part.sparamFitOrder ?? 3} onChange={(sparamFitOrder) => patch({ sparamFitOrder }, false)} />
      <label className="check">
        <input type="checkbox" checked={part.enforcePassivity ?? true} onChange={(e) => patch({ enforcePassivity: e.target.checked }, false)} />
        Enforce passivity of the fitted model
      </label>
      {model.error && part.touchstone ? <p className="form-error">{model.error}</p> : null}
      {d && !model.error && (
        <table className="trace-table" data-prop="touchstone-summary">
          <tbody>
            <tr><td>Ports</td><td>{d.ports}</td></tr>
            <tr><td>Frequencies</td><td>{d.freq.length} points, {eng(d.freq[0], "Hz")} – {eng(d.freq[d.freq.length - 1], "Hz")}</td></tr>
            <tr><td>Z0</td><td>{d.z0s && d.z0s.some((z) => z !== d.z0) ? d.z0s.map((z) => `${z}`).join(" / ") : d.z0} Ω</td></tr>
            <tr><td>Passivity</td><td>{model.passivity ? (model.passivity.passive ? `passive (max σ ${model.passivity.maxSigma.toFixed(4)})` : `not passive: σ ${model.passivity.maxSigma.toFixed(4)} at ${eng(model.passivity.worstFreq, "Hz")}`) : "–"}</td></tr>
            <tr><td>Fit error</td><td>{fit && "maxError" in fit ? `${(100 * fit.maxError).toPrecision(3)} % (max |ΔS|)` : fit && "error" in fit ? fit.error : "–"}</td></tr>
          </tbody>
        </table>
      )}
      {fit && "warnings" in fit && fit.warnings.length > 0 && <p className="muted small">{fit.warnings.join(" ")}</p>}
      <p className="muted small">Ports p1…pN are referenced to ground.</p>
    </>
  );
}

function VoltField(props: { label: string; value: Volt; pdk: Pdk; onChange: (v: Volt) => void }) {
  const linked = typeof props.value !== "number";
  const nominal = props.pdk.supplies[props.pdk.defaultSupply].nominal;
  return (
    <div className="volt">
      <NumberField label={props.label} value={linked ? nominal : (props.value as number)} unit="V" disabled={linked} step={0.1} onChange={props.onChange} />
      <label className="check">
        <input type="checkbox" checked={linked} onChange={(e) => props.onChange(e.target.checked ? { supply: "default" } : nominal)} />
        Follow the supply ({fmtVolt({ supply: "default" }, props.pdk)})
      </label>
    </div>
  );
}

const showPoints = (points: [number, number][]) => points.map(([t, v]) => `${eng(t, "", 6).replace(" ", "")} ${eng(v, "", 6).replace(" ", "")}`).join("\n");

/** Points of a piecewise-linear source, typed one "time value" pair per line. */
function PointsField(props: { points: [number, number][]; unit: string; onChange: (points: [number, number][]) => void }) {
  const [text, setText] = useState(showPoints(props.points));
  const [bad, setBad] = useState<string | null>(null);
  useEffect(() => {
    setText(showPoints(props.points));
    setBad(null);
  }, [JSON.stringify(props.points)]);
  const commit = () => {
    const rows = text.split(/[\n;,]+/).map((r) => r.trim()).filter(Boolean);
    const points: [number, number][] = [];
    for (const [i, row] of rows.entries()) {
      const cols = row.split(/\s+/);
      const t = cols.length === 2 ? parseEng(cols[0]) : null;
      const v = cols.length === 2 ? parseEng(cols[1]) : null;
      if (t === null || v === null) return setBad(`Line ${i + 1} is not a time and a value`);
      if (points.length && t <= points[points.length - 1][0]) return setBad(`Line ${i + 1} must be later than line ${i}`);
      points.push([t, v]);
    }
    if (points.length === 0) return setBad("Type at least one point");
    setBad(null);
    if (JSON.stringify(points) !== JSON.stringify(props.points)) props.onChange(points);
    else setText(showPoints(points));
  };
  return (
    <label className={`field${bad ? " bad" : ""}`}>
      <span className="field-label">Points (time, value in {props.unit})</span>
      <span className="field-input">
        <textarea className="points" rows={Math.min(8, Math.max(3, props.points.length + 1))} value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} onBlur={commit} />
      </span>
      <span className={`field-note${bad ? " bad" : ""}`}>{bad ?? "One point per line, like 5n 1.8. The value changes in straight lines between points."}</span>
    </label>
  );
}

function PartProps({ part, pdk }: { part: Part; pdk: Pdk }) {
  const patch = (p: Partial<Part>, merge = true) => actions.edit((c) => updatePart(c, part.id, p), merge ? `prop-${part.id}-${Object.keys(p).join()}` : undefined);
  const fresh = part.name === "" || /^(net\d+|[a-eyzq]|in\d+|out\d+)$/.test(part.name);

  if (part.kind === "device") {
    const dev = pdk.devices.find((d) => d.id === part.device);
    if (!dev) return <p className="muted">This device does not exist in {pdk.manifest.name}.</p>;
    // Only devices with the same symbol are offered, so the wires stay on their pins.
    const alike = pdk.devices.filter((d) => d.kind === dev.kind && d.pins.length === dev.pins.length);
    const rated = ratedVoltage(dev);
    const signoff = deviceSignoff(pdk, dev.id);
    const orientation = deviceOrientationNote(pdk, dev.id);
    return (
      <>
        <h3>{dev.label}</h3>
        <p className="muted small">{dev.description}</p>
        {signoff.note && (
          <p className={`small signoff-note ${signoff.ready ? "ready" : "not-ready"}`} data-signoff={signoff.ready ? "ready" : "not-ready"}>
            {signoff.ready ? "" : <strong>Not sign-off ready. </strong>}
            {signoff.note}
          </p>
        )}
        {orientation && <p className="small signoff-note" data-orientation-note={dev.id}>{orientation}</p>}
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <SelectField label="Type" value={dev.id} options={alike.map((d) => ({ value: d.id, label: d.label }))} onChange={(device) => patch({ device, params: undefined }, false)} />
        {Object.entries(dev.params).map(([key, def]) => {
          const exprVal = part.paramExprs?.[key] ?? "";
          const setExpr = (val: string) => {
            const next = { ...(part.paramExprs ?? {}) };
            if (val.trim()) next[key] = val;
            else delete next[key];
            patch({ paramExprs: Object.keys(next).length ? next : undefined });
          };
          // Only the values the package offers: the models' choices, or a fixed foundry cell's one size.
          const choices = paramChoices(pdk, dev.id, key);
          const unit = def.unit ? ` ${def.unit === "um" ? "µm" : def.unit}` : "";
          const current = part.params?.[key] ?? def.default;
          const problem = choices ? paramValueProblem(pdk, dev.id, key, current) : null;
          return choices ? (
            <div key={key} data-param={key}>
              {choices.length === 1 && !problem ? (
                <label className="field">
                  <span className="field-label">{def.label}</span>
                  <span className="field-input"><input value={`${choices[0]}${unit}`} readOnly aria-readonly="true" data-fixed-param={key} /></span>
                  <span className="field-note">The foundry's cell has this size only; use the multiplier for more.</span>
                </label>
              ) : (
                <SelectField
                  label={def.label}
                  value={String(current)}
                  options={[
                    // A saved value the package does not offer stays visible (marked), so the project still loads and says how to fix it.
                    ...(problem ? [{ value: String(current), label: `${current}${unit} (not offered)`, missing: true }] : []),
                    ...choices.map((v) => ({ value: String(v), label: `${v}${unit}` })),
                  ]}
                  onChange={(v) => patch({ params: { ...part.params, [key]: Number(v) } }, false)}
                />
              )}
              {problem && <p className="small field-problem" data-param-problem={key}>{problem}</p>}
            </div>
          ) : (
            <div key={key}>
              {(() => {
                const fx = (
                  <button
                    type="button"
                    className="ghost small field-action"
                    title={exprVal ? "Switch back to numeric value" : "Use variable expression (e.g. 2*wn)"}
                    onClick={(e) => (e.preventDefault(), setExpr(exprVal ? "" : String(part.params?.[key] ?? def.default)))}
                  >
                    {exprVal ? "123" : "fx"}
                  </button>
                );
                return exprVal ? (
                  <TextField label={`${def.label} (fx)`} value={exprVal} onChange={setExpr} action={fx} />
                ) : (
                  <NumberField
                    label={def.label}
                    unit={def.unit}
                    value={part.params?.[key] ?? def.default}
                    min={def.min}
                    max={def.max}
                    step={def.step}
                    integer={def.integer}
                    onChange={(v) => patch({ params: { ...part.params, [key]: v } })}
                    action={fx}
                  />
                );
              })()}
            </div>
          );
        })}
        {rated > 0 && <p className="muted small">{isMos(dev) ? `Rated for ${rated} V.` : `Rated for ${rated} V between any two pins.`}</p>}
      </>
    );
  }

  if (part.kind === "vsource" || part.kind === "isource") {
    const current = part.kind === "isource";
    const unit = current ? "A" : "V";
    const w: Wave = part.wave ?? { type: "dc", v: 0 };
    const setWave = (wave: Wave) => patch({ wave });
    const num = (v: Volt) => (typeof v === "number" ? v : pdk.supplies[pdk.defaultSupply].nominal);
    // A level: volts may follow the supply; amperes are plain numbers.
    const level = (label: string, value: Volt, onChange: (v: Volt) => void) =>
      current ? <NumberField label={label} mode="eng" unit="A" value={num(value)} onChange={onChange} /> : <VoltField label={label} value={value} pdk={pdk} onChange={onChange} />;
    const plain = (label: string, value: number, onChange: (v: number) => void) =>
      current ? <NumberField label={label} mode="eng" unit="A" value={value} onChange={onChange} /> : <NumberField label={label} unit="V" value={value} step={0.1} onChange={onChange} />;
    const time = (label: string, key: "delay" | "rise" | "fall" | "width" | "period", min: number) =>
      w.type === "pulse" && <NumberField label={label} mode="eng" unit="s" value={w[key]} min={min} onChange={(v) => setWave({ ...w, [key]: v })} />;
    const high: Volt = w.type === "dc" ? w.v : w.type === "pulse" ? w.v2 : current ? 10e-6 : { supply: "default" };
    const half = current ? 5e-6 : num({ supply: "default" }) / 2;
    const shape = (type: Wave["type"]): Wave => {
      switch (type) {
        case "dc":
          return { type: "dc", v: high };
        case "pulse":
          return { type: "pulse", v1: 0, v2: high, delay: 0, rise: 100e-12, fall: 100e-12, width: 5e-9, period: 10e-9 };
        case "sine":
          return { type: "sine", offset: half, amplitude: half, freq: 100e6, delay: 0, damping: 0, phase: 0 };
        case "pwl":
          return { type: "pwl", points: [[0, 0], [1e-9, 0], [2e-9, num(high)], [6e-9, num(high)], [7e-9, 0]] };
      }
    };
    const ac = part.ac ?? { mag: 0, phase: 0 };
    return (
      <>
        <h3>{current ? "Current source" : "Voltage source"}</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <SelectField
          label="Shape"
          value={w.type}
          options={[{ value: "dc", label: "Constant (DC)" }, { value: "pulse", label: "Pulse (square wave)" }, { value: "sine", label: "Sine wave" }, { value: "pwl", label: "Piecewise linear (points)" }]}
          onChange={(type) => setWave(shape(type))}
        />
        {w.type === "dc" && level(current ? "Current" : "Voltage", w.v, (v) => setWave({ ...w, v }))}
        {w.type === "pulse" && (
          <>
            {plain("Low level", num(w.v1), (v) => setWave({ ...w, v1: v }))}
            {level("High level", w.v2, (v) => setWave({ ...w, v2: v }))}
            {time("Period", "period", 1e-12)}
            {time("Time high", "width", 0)}
            {time("Rise time", "rise", 1e-13)}
            {time("Fall time", "fall", 1e-13)}
            {time("Start delay", "delay", 0)}
            <p className="muted small">Type times like <b>5n</b> or <b>100p</b>. Frequency: {eng(1 / w.period, "Hz")}.</p>
          </>
        )}
        {w.type === "sine" && (
          <>
            {plain("Offset (middle level)", num(w.offset), (v) => setWave({ ...w, offset: v }))}
            {plain("Amplitude (peak)", w.amplitude, (v) => setWave({ ...w, amplitude: v }))}
            <NumberField label="Frequency" mode="eng" unit="Hz" value={w.freq} min={1e-3} onChange={(v) => setWave({ ...w, freq: v })} />
            <NumberField label="Start delay" mode="eng" unit="s" value={w.delay} min={0} onChange={(v) => setWave({ ...w, delay: v })} />
            <NumberField label="Phase" unit="deg" value={w.phase} step={15} onChange={(v) => setWave({ ...w, phase: v })} />
            <NumberField label="Damping" mode="eng" unit="1/s" value={w.damping} min={0} onChange={(v) => setWave({ ...w, damping: v })} />
            <p className="muted small">Swings between {eng(num(w.offset) - Math.abs(w.amplitude), unit)} and {eng(num(w.offset) + Math.abs(w.amplitude), unit)}. Period: {eng(1 / w.freq, "s")}.</p>
          </>
        )}
        {w.type === "pwl" && <PointsField points={w.points} unit={unit} onChange={(points) => setWave({ ...w, points })} />}
        <h4>AC analysis</h4>
        <NumberField label="AC magnitude" mode="eng" unit={unit} value={ac.mag} min={0} onChange={(mag) => patch({ ac: mag === 0 && ac.phase === 0 ? undefined : { ...ac, mag } })} />
        <NumberField label="AC phase" unit="deg" value={ac.phase} step={15} onChange={(phase) => patch({ ac: { ...ac, phase } })} />
        <p className="muted small">Small-signal AC stimulus.{current ? " Current flows plus to minus." : ""}</p>
      </>
    );
  }

  if (part.kind === "res" || part.kind === "cap" || part.kind === "ind") {
    const info = {
      res: { title: "Resistor", label: "Resistance", unit: "Ω" },
      cap: { title: "Capacitor", label: "Capacitance", unit: "F" },
      ind: { title: "Inductor", label: "Inductance", unit: "H" },
    }[part.kind];
    const defVal = PASSIVE_DEFAULT[part.kind];
    return (
      <>
        <h3>{info.title}</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        {part.valueExpr ? (
          <TextField label={`${info.label} (fx)`} value={part.valueExpr} onChange={(valueExpr) => patch({ valueExpr: valueExpr || undefined })}
            action={<button type="button" className="ghost small field-action" title="Switch back to numeric value" onClick={(e) => (e.preventDefault(), patch({ valueExpr: undefined }))}>123</button>} />
        ) : (
          <NumberField label={info.label} mode="eng" unit={info.unit} value={part.value ?? defVal} min={1e-18} onChange={(value) => patch({ value })}
            action={<button type="button" className="ghost small field-action" title="Use a variable expression (e.g. c_load)" onClick={(e) => (e.preventDefault(), patch({ valueExpr: String(part.value ?? defVal) }))}>fx</button>} />
        )}
      </>
    );
  }

  if (isControlled(part.kind)) {
    const info = {
      vcvs: { title: "Voltage-controlled voltage source (E)", label: "Voltage gain", unit: "", note: "V(p) − V(n) = gain · (V(cp) − V(cn))." },
      vccs: { title: "Voltage-controlled current source (G)", label: "Transconductance", unit: "S", note: "I(p → n) = gm · (V(cp) − V(cn))." },
      ccvs: { title: "Current-controlled voltage source (H)", label: "Transresistance", unit: "Ω", note: "V(p) − V(n) = rm · I(cp → cn)." },
      cccs: { title: "Current-controlled current source (F)", label: "Current gain", unit: "", note: "I(p → n) = gain · I(cp → cn)." },
    }[part.kind as "vcvs" | "vccs" | "ccvs" | "cccs"];
    return (
      <>
        <h3>{info.title}</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <NumberField label={info.label} mode={info.unit ? "eng" : "plain"} unit={info.unit} value={part.gain ?? 1} onChange={(gain) => patch({ gain })} />
        <p className="muted small">{info.note}</p>
      </>
    );
  }

  if (part.kind === "bsource") {
    return (
      <>
        <h3>Behavioral source (B)</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <SelectField label="Output" value={part.behavKind ?? "voltage"} options={[{ value: "voltage", label: "Voltage (V = ...)" }, { value: "current", label: "Current (I = ...)" }]} onChange={(behavKind) => patch({ behavKind }, false)} />
        <label className="field">
          <span className="field-label">Expression</span>
          <span className="field-input">
            <textarea className="points" rows={3} value={part.expr ?? ""} spellCheck={false} placeholder="v(in) * 2" onChange={(e) => patch({ expr: e.target.value })} />
          </span>
          <span className="field-note">Any ngspice behavioral expression: v(net), i(vv1), tanh(...), ternary (v(a) &gt; 0.9 ? 1.8 : 0).</span>
        </label>
      </>
    );
  }

  if (part.kind === "vswitch") {
    return (
      <>
        <h3>Voltage-controlled switch (S)</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <NumberField label="Threshold (Vt)" mode="eng" unit="V" value={part.vt ?? 0.9} onChange={(vt) => patch({ vt })} />
        <NumberField label="Hysteresis (Vh)" mode="eng" unit="V" value={part.vh ?? 0.05} min={0} onChange={(vh) => patch({ vh })} />
        <NumberField label="On resistance (Ron)" mode="eng" unit="Ω" value={part.ron ?? 10} min={1e-6} onChange={(ron) => patch({ ron })} />
        <NumberField label="Off resistance (Roff)" mode="eng" unit="Ω" value={part.roff ?? 1e9} min={1} onChange={(roff) => patch({ roff })} />
        <p className="muted small">Switch closes when V(cp) − V(cn) exceeds Vt + Vh, and opens below Vt − Vh.</p>
      </>
    );
  }

  if (part.kind === "iprobe") {
    return (
      <>
        <h3>Loop stability probe</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <p className="muted small">Acts as a 0 V short in normal analyses. Select it in <b>Simulate → Stability</b> to compute exact Tian-Middlebrook loop gain and phase margin without breaking the DC bias.</p>
      </>
    );
  }

  if (part.kind === "port") {
    const w: Wave = part.wave ?? { type: "dc", v: 0 };
    const dcV: Volt = w.type === "dc" ? w.v : 0;
    const ac = part.ac ?? { mag: 0, phase: 0 };
    const z0 = part.z0 ?? 50;
    const rf = part.powerDbm !== undefined;
    const two = part.power2Dbm !== undefined;
    const hbF1 = derived()?.cell.sim.hb?.f1;
    return (
      <>
        <h3>RF port</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <NumberField label="Port number" integer min={1} max={16} value={part.portNum ?? 1} onChange={(portNum) => patch({ portNum })} />
        <NumberField label="Impedance (Z0)" mode="eng" unit="Ω" value={z0} min={1e-3} onChange={(z0) => patch({ z0 })} />
        <VoltField label="DC bias" value={dcV} pdk={pdk} onChange={(v) => patch({ wave: { type: "dc", v } })} />
        <h4>AC stimulus (optional)</h4>
        <NumberField label="AC magnitude" mode="eng" unit="V" value={ac.mag} min={0} onChange={(mag) => patch({ ac: mag === 0 && ac.phase === 0 ? undefined : { ...ac, mag } })} />
        <h4>RF power (transient and harmonic balance)</h4>
        <label className="check" data-prop="rf-power">
          <input type="checkbox" checked={rf} onChange={(e) => patch(e.target.checked ? { powerDbm: -20, freq: part.freq ?? hbF1 ?? 1e9, phase: part.phase ?? 0 } : { powerDbm: undefined, power2Dbm: undefined, freq2: undefined }, false)} />
          Drive with available power (dBm)
        </label>
        {rf && (
          <>
            <NumberField label="Power (tone 1)" unit="dBm" step={1} value={part.powerDbm!} onChange={(powerDbm) => patch({ powerDbm })} />
            <NumberField label="Frequency (tone 1)" mode="eng" unit="Hz" min={1e-3} value={part.freq ?? 1e9} onChange={(freq) => patch({ freq })} />
            <NumberField label="Phase" unit="°" step={5} value={part.phase ?? 0} onChange={(phase) => patch({ phase })} />
            <p className="muted small">Open-circuit peak {eng(dbmToPeakVoltage(part.powerDbm!, z0), "V")} behind {z0} Ω (V<sub>pk</sub> = √(8·Z0·P)): {part.powerDbm} dBm into a matched load.</p>
            <label className="check" data-prop="rf-tone2">
              <input type="checkbox" checked={two} onChange={(e) => patch(e.target.checked ? { power2Dbm: part.powerDbm, freq2: (part.freq ?? 1e9) + 1e6 } : { power2Dbm: undefined, freq2: undefined }, false)} />
              Second tone (two-tone IMD3 / IP3 test)
            </label>
            {two && (
              <>
                <NumberField label="Power (tone 2)" unit="dBm" step={1} value={part.power2Dbm!} onChange={(power2Dbm) => patch({ power2Dbm })} />
                <NumberField label="Frequency (tone 2)" mode="eng" unit="Hz" min={1e-3} value={part.freq2 ?? (part.freq ?? 1e9) + 1e6} onChange={(freq2) => patch({ freq2 })} />
                <p className="muted small">For harmonic balance set the tones f1 = {eng(part.freq ?? 1e9, "Hz")} and f2 = {eng(part.freq2 ?? 0, "Hz")} in <b>Simulate → Harmonic balance</b>; IMD3 and IP3 then appear in the results.</p>
              </>
            )}
          </>
        )}
        <h4>Complex impedance (load-pull, matching)</h4>
        <label className="check" data-prop="port-gamma">
          <input type="checkbox" checked={part.gamma !== undefined} onChange={(e) => patch(e.target.checked ? { gamma: { mag: 0.3, angleDeg: 0 }, x0: undefined, freq: part.freq ?? hbF1 ?? 1e9 } : { gamma: undefined }, false)} />
          Set by reflection coefficient Γ (relative to 50 Ω)
        </label>
        {part.gamma ? (
          <>
            <NumberField label="|Γ|" step={0.05} min={0} max={0.99} value={part.gamma.mag} onChange={(mag) => patch({ gamma: { ...part.gamma!, mag } })} />
            <NumberField label="∠Γ" unit="°" step={5} value={part.gamma.angleDeg} onChange={(angleDeg) => patch({ gamma: { ...part.gamma!, angleDeg } })} />
          </>
        ) : (
          <NumberField label="Reactance X0" mode="eng" unit="Ω" value={part.x0 ?? 0} onChange={(x0) => patch(x0 === 0 ? { x0: undefined } : { x0, freq: part.freq ?? hbF1 ?? 1e9 })} />
        )}
        {(part.gamma || part.x0) && <p className="muted small">The reactance is drawn as a series inductor or capacitor sized at {eng(part.freq ?? hbF1 ?? 1e9, "Hz")} (the port's frequency); change the frequency above to move it.</p>}
        <p className="muted small">Used by <b>Simulate → S-Params</b> to compute S-parameters, Smith chart impedance, Rollett K and noise figure.</p>
      </>
    );
  }

  if (part.kind === "sparam") return <SparamProps part={part} patch={patch} />;

  if (part.kind === "mutual") {
    const inds = (derived()?.cell.parts ?? []).filter((p) => p.kind === "ind").map((p) => p.name);
    const opts = (cur: string | undefined) => [...(cur && !inds.includes(cur) ? [{ value: cur, label: `${cur} (missing)`, missing: true }] : []), ...(cur ? [] : [{ value: "", label: "Choose an inductor" }]), ...inds.map((n) => ({ value: n, label: n }))];
    return (
      <>
        <h3>Inductor coupling (K)</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <SelectField label="First inductor (L1)" value={part.l1 ?? ""} options={opts(part.l1)} onChange={(l1) => patch({ l1 }, false)} />
        <SelectField label="Second inductor (L2)" value={part.l2 ?? ""} options={opts(part.l2)} onChange={(l2) => patch({ l2 }, false)} />
        <NumberField label="Coupling coefficient k" min={-1} max={1} step={0.05} value={part.k ?? 0.7} onChange={(k) => patch({ k })} />
        <p className="muted small">Mutual inductance M = k·√(L1·L2). The dotted ends are each inductor's plus pin; a negative k reverses the dot. Typical on-chip transformers reach k ≈ 0.6–0.9.</p>
      </>
    );
  }

  if (part.kind === "opamp") {
    return (
      <>
        <h3>Ideal op-amp</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <NumberField label="Open-loop DC gain" mode="eng" unit="" value={part.gain ?? 1e5} min={1} onChange={(gain) => patch({ gain })} />
        <NumberField label="Gain-bandwidth (GBW)" mode="eng" unit="Hz" value={part.gbw ?? 100e6} min={1} onChange={(gbw) => patch({ gbw })} />
        <p className="muted small">Single-pole ideal op-amp (pole at GBW / gain). Great for macromodels, filters and loop stability test benches.</p>
      </>
    );
  }

  if (part.kind === "tline") {
    return (
      <>
        <h3>Transmission line (T)</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <NumberField label="Characteristic impedance (Z0)" mode="eng" unit="Ω" value={part.z0 ?? 50} min={1e-3} onChange={(z0) => patch({ z0 })} />
        <NumberField label="Propagation delay (TD)" mode="eng" unit="s" value={part.td ?? 1e-9} min={1e-15} onChange={(td) => patch({ td })} />
        <p className="muted small">Ideal lossless transmission line between port 1 (left) and port 2 (right).</p>
      </>
    );
  }

  if (part.kind === "balun") {
    return (
      <>
        <h3>Ideal balun / transformer</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <NumberField label="Turns ratio (1 : N)" value={part.ratio ?? 1} min={0.01} step={0.1} onChange={(ratio) => patch({ ratio })} />
        <p className="muted small">Broadband single-ended (left) to balanced differential (right) transformer.</p>
      </>
    );
  }

  if (part.kind === "verilog") {
    return (
      <>
        <h3>Verilog digital block (RTL)</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <VoltField label="Logic high (VDD)" value={part.vdd ?? { supply: pdk.defaultSupply }} pdk={pdk} onChange={(vdd) => patch({ vdd })} />
        <label className="field">
          <span className="field-label">Verilog module</span>
          <span className="field-input">
            <textarea className="points" rows={10} value={part.verilog ?? DEFAULT_VERILOG} spellCheck={false} onChange={(e) => patch({ verilog: e.target.value })} />
          </span>
          <span className="field-note">Supports <b>assign</b> logic and <b>always @(posedge/negedge clk)</b> flip-flops. Pins update automatically from the module ports.</span>
        </label>
      </>
    );
  }

  if (part.kind === "vdd") {
    return (
      <>
        <h3>Supply</h3>
        <SelectField label="Supply" value={part.supply ?? pdk.defaultSupply} options={Object.entries(pdk.supplies).map(([k, s]) => ({ value: k, label: s.label }))} onChange={(supply) => patch({ supply }, false)} />
        <label className="check">
          <input type="checkbox" checked={!!part.localSupply} onChange={(e) => patch({ localSupply: e.target.checked || undefined }, false)} />
          Local supply (do not share globally across blocks)
        </label>
        <p className="muted small">Global supplies get an automatic source. Use an explicit <b>Power pin</b> or local supply for isolated AVDD/DVDD domains.</p>
      </>
    );
  }
  if (part.kind === "gnd") return (<><h3>Ground</h3><p className="muted small">The 0 V reference. Every circuit needs one.</p></>);
  if (part.kind === "noconn") return (<><h3>No-connect marker</h3><p className="muted small">Marks a pin as intentionally left open, silencing unconnected-pin checks.</p></>);
  if (part.kind === "pin") {
    const title = { in: "Input pin", out: "Output pin", inout: "Bidirectional pin", power: "Power pin", ground: "Ground pin" }[part.dir ?? "in"];
    return (
      <>
        <h3>{title}</h3>
        <TextField key={part.id} label="Name" value={part.name} autoFocus={fresh} onChange={(name) => patch({ name })} note="Also the net or bus name (e.g. data[7:0], avdd)." />
        <SelectField
          label="Direction"
          value={part.dir ?? "in"}
          options={[
            { value: "in", label: "Input" },
            { value: "out", label: "Output" },
            { value: "inout", label: "Bidirectional (inout)" },
            { value: "power", label: "Power (explicit supply)" },
            { value: "ground", label: "Ground (explicit return)" },
          ]}
          onChange={(dir) => patch({ dir }, false)}
        />
        <p className="muted small">Pins become the connections of this schematic when you use it as a block. Power/ground pins allow isolated per-block supply rails.</p>
      </>
    );
  }
  if (part.kind === "label") {
    return (
      <>
        <h3>Net / bus label</h3>
        <TextField key={part.id} label="Name" value={part.name} autoFocus={fresh} onChange={(name) => patch({ name })} note="Supports scalar nets (mid) and buses (data[7:0], a[1:0],en, 4*vdd)." />
      </>
    );
  }
  if (part.kind === "extsubckt") {
    const lib = useApp.getState().project?.libraries?.find((l) => l.id === part.subcktId);
    const paramKeys = [...new Set([...Object.keys(lib?.params ?? {}), ...Object.keys(part.blockParams ?? {})])];
    return (
      <>
        <h3>External .subckt: {lib?.name ?? "missing"}</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} note="Use X1<3:0> for an iterated array." />
        {lib && <p className="muted small">Ports: {lib.ports.join(", ")}{lib.source ? ` · from ${lib.source}` : ""}</p>}
        {paramKeys.length > 0 && (
          <>
            <h4>Instance parameters</h4>
            {paramKeys.map((k) => (
              <TextField
                key={k}
                label={k}
                value={part.blockParams?.[k] ?? lib?.params?.[k] ?? ""}
                onChange={(v) => patch({ blockParams: { ...(part.blockParams ?? {}), [k]: v } })}
              />
            ))}
          </>
        )}
      </>
    );
  }
  const project = useApp.getState().project;
  const child = project?.cells.find((c) => c.id === part.cell);
  const childParamKeys = [...new Set([...Object.keys(child?.params ?? {}), ...Object.keys(part.blockParams ?? {})])];
  const views = child?.views ?? [];
  return (
    <>
      <h3>Block: {child?.name ?? "missing"}</h3>
      <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} note="Supports iterated instances like Xbuf<3:0>." />
      {child && (
        <SelectField
          label="Active view (Config)"
          value={part.view ?? "schematic"}
          options={[
            { value: "schematic", label: "Schematic (transistor-level)" },
            ...views.map((v) => ({ value: v.id, label: `${v.name} (${v.kind === "extracted" ? "PEX" : v.kind === "behavioral" ? "Verilog" : "SPICE"})` })),
          ]}
          onChange={(view) => patch({ view: view === "schematic" ? undefined : view }, false)}
        />
      )}
      {childParamKeys.length > 0 && (
        <>
          <h4>Block parameters</h4>
          {childParamKeys.map((k) => (
            <TextField
              key={k}
              label={k}
              value={part.blockParams?.[k] ?? child?.params?.[k] ?? ""}
              onChange={(v) => {
                const next = { ...(part.blockParams ?? {}) };
                if (v.trim()) next[k] = v;
                else delete next[k];
                patch({ blockParams: Object.keys(next).length ? next : undefined });
              }}
            />
          ))}
        </>
      )}
      {child && (
        <div className="row" style={{ gap: 6, marginTop: 6 }}>
          <button className="ghost" style={{ flex: 1 }} onClick={() => actions.descendBlock(child.id, part.name)}>Descend</button>
          <button
            className="ghost"
            style={{ flex: 1 }}
            onClick={() => {
              actions.openCell(child.id);
              useApp.setState({ modal: "symbol" });
            }}
          >
            Edit symbol
          </button>
        </div>
      )}
      <p className="muted small">Double-click a block to descend.</p>
    </>
  );
}

/** For a part with no PDK device: whether it is part of the testbench (no layout asked for) or of the chip. */
function OffChipField({ part }: { part: Part }) {
  if (!isElectrical(part.kind) || part.kind === "device" || part.kind === "block" || part.kind === "extsubckt" || part.kind === "mutual") return null;
  const tip = part.offChip
    ? "Layout, LVS and tapeout do not ask for this part."
    : "Ideal parts inside the cell have no layout: LVS reports them until they are PDK devices or marked off chip.";
  return (
    <label className="check" data-prop="off-chip" title={tip}>
      <input type="checkbox" checked={!!part.offChip} onChange={(e) => actions.edit((c) => updatePart(c, part.id, { offChip: e.target.checked || undefined }))} />
      Off chip (testbench only)
    </label>
  );
}

export function Properties() {
  const selection = useApp((s) => s.selection);
  const project = useApp((s) => s.project);
  const traces = useApp((s) => s.traces);
  useApp((s) => s.cellId);
  const open = usePanels((s) => s.props);
  const count = selection.parts.length + selection.wires.length;
  const d = derived();
  if (!open || !d || !project) return null;
  const { pdk } = d.env;
  let body;

  if (count > 1) {
    body = (
      <>
        <h3>{count} items selected</h3>
        <div className="row">
          <button className="ghost" onClick={() => actions.transform("rotate")}>Rotate</button>
          <button className="ghost" onClick={() => actions.transform("flip")}>Mirror</button>
          <button className="ghost danger" onClick={actions.deleteSelection}>Delete</button>
        </div>
        <p className="muted small">Drag to move them together. Wires stay attached.</p>
      </>
    );
  } else if (selection.parts.length === 1) {
    const part = d.cell.parts.find((p) => p.id === selection.parts[0]);
    body = part ? (
      <>
        <PartProps part={part} pdk={pdk} />
        <OffChipField part={part} />
        <OpSection part={part} />
        <div className="row">
          <button className="ghost" onClick={() => actions.transform("rotate")} title="R">Rotate</button>
          <button className="ghost" onClick={() => actions.transform("flip")} title="M">Mirror</button>
          <button className="ghost danger" onClick={actions.deleteSelection} title="Del">Delete</button>
        </div>
      </>
    ) : null;
  } else if (selection.wires.length === 1) {
    const net = d.conn.byWire.get(selection.wires[0]);
    body = net ? (
      <>
        <h3>Wire</h3>
        <div className="kv"><span>Net</span><b>{net.isGround ? "ground" : net.name.toUpperCase()}</b></div>
        <div className="kv"><span>Connects</span><b>{net.pins.filter((p) => isElectrical(p.part.kind)).length} pins</b></div>
        {!net.isGround && (
          <button className="ghost wide" onClick={() => actions.toggleTrace(net.name)}>
            {traces.includes(net.name) ? "Remove from plot" : "Plot this net"}
          </button>
        )}
        <NetParasitics net={net.isGround ? "0" : net.name} cellName={d.cell.name} />
        {!net.named && <p className="muted small">Auto-named. Add a label (L) or pin to name it.</p>}
      </>
    ) : null;
  }
  return (
    <aside className="inspector card" aria-label="Properties" data-panel="properties">
      <div className="card-head">
        <b>Properties</b>
        <button className="x" title="Close (Q)" aria-label="Close" onClick={() => panelActions.showProps(false)}>×</button>
      </div>
      <div className="props-body">
        {body ?? <p className="muted small pad">Select a part or wire to inspect.</p>}
      </div>
    </aside>
  );

}

/** The net's parasitics from the last layout extraction of this cell (back-annotated). */
function NetParasitics(props: { net: string; cellName: string }) {
  const pex = useLayout((s) => s.pex);
  const rank = useLayout((s) => s.pexRank);
  if (!pex || pex.name !== `${props.cellName.replace(/[^A-Za-z0-9_]/g, "_")}_pex`) return null;
  const p = netParasitics(pex).get(props.net.toLowerCase());
  if (!p) return <p className="muted small" data-props="parasitics">No parasitics for this net in the last extraction: it has no drawn wiring. Extract again after routing it.</p>;
  const impact = rank?.rows.find((r) => r.net.toLowerCase() === props.net.toLowerCase());
  return (
    <div data-props="parasitics">
      <h4 style={{ margin: "8px 0 2px" }}>Layout parasitics</h4>
      <div className="kv"><span>Wire R</span><b>{formatParasitic(p.r, "Ω")}</b></div>
      <div className="kv"><span>C to ground</span><b>{formatParasitic(p.c, "F")}</b></div>
      {p.couplings.length > 0 && <div className="kv"><span>Coupling</span><b>{formatParasitic(p.cc, "F")}</b></div>}
      {p.couplings.slice(0, 3).map((k) => <div key={k.net} className="kv"><span className="muted">to {k.net}</span><b>{formatParasitic(k.c, "F")}</b></div>)}
      {impact?.worstSpec && <div className="kv"><span>Moves</span><b>{impact.worstSpec} by {(impact.worstPct * 100).toFixed(1)} %</b></div>}
      <button className="link small" onClick={() => layoutActions.probe(props.net, null)}>Show in layout</button>
    </div>
  );
}
