// Floating panel: properties of the selection, edited with typed fields and the PDK's limits.

import { useEffect, useState } from "react";
import { isMos, ratedVoltage, type Pdk } from "../../../core/pdk.ts";
import { updatePart } from "../model/edit.ts";
import { fmtVolt, PASSIVE_DEFAULT } from "../model/symbols.ts";
import { isElectrical, type Part, type Volt, type Wave } from "../model/types.ts";
import { actions, derived, useApp } from "../store.ts";
import { NumberField, SelectField, TextField } from "./Fields.tsx";
import { eng, parseEng } from "./format.ts";
import { OpSection } from "./OperatingPoint.tsx";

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
    return (
      <>
        <h3>{dev.label}</h3>
        <p className="muted small">{dev.description}</p>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <SelectField label="Type" value={dev.id} options={alike.map((d) => ({ value: d.id, label: d.label }))} onChange={(device) => patch({ device, params: undefined }, false)} />
        {Object.entries(dev.params).map(([key, def]) =>
          def.choices ? (
            <SelectField
              key={key}
              label={def.label}
              value={String(part.params?.[key] ?? def.default)}
              options={def.choices.map((v) => ({ value: String(v), label: `${v}${def.unit ? ` ${def.unit === "um" ? "µm" : def.unit}` : ""}` }))}
              onChange={(v) => patch({ params: { ...part.params, [key]: Number(v) } }, false)}
            />
          ) : (
            <NumberField
              key={key}
              label={def.label}
              unit={def.unit}
              value={part.params?.[key] ?? def.default}
              min={def.min}
              max={def.max}
              step={def.step}
              integer={def.integer}
              onChange={(v) => patch({ params: { ...part.params, [key]: v } })}
            />
          ),
        )}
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
        <p className="muted small">The small signal this source injects in an AC analysis. Leave the magnitude at 0 for sources that are not the input.{current ? " The current flows through the source from plus (top) to minus, along the arrow." : ""}</p>
      </>
    );
  }

  if (part.kind === "res" || part.kind === "cap" || part.kind === "ind") {
    const info = {
      res: { title: "Resistor", label: "Resistance", unit: "Ω", note: "An ideal resistor. For one you can manufacture, pick a resistor from All Devices." },
      cap: { title: "Capacitor", label: "Capacitance", unit: "F", note: "An ideal capacitor, for loads and test benches. For one you can manufacture, pick a capacitor from All Devices." },
      ind: { title: "Inductor", label: "Inductance", unit: "H", note: "An ideal inductor, for bond wires and test benches." },
    }[part.kind];
    return (
      <>
        <h3>{info.title}</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <NumberField label={info.label} mode="eng" unit={info.unit} value={part.value ?? PASSIVE_DEFAULT[part.kind]} min={1e-18} onChange={(value) => patch({ value })} />
        <p className="muted small">Type values like <b>10k</b>, <b>2.2p</b> or <b>1meg</b>. {info.note}</p>
      </>
    );
  }

  if (part.kind === "vdd") {
    return (
      <>
        <h3>Supply</h3>
        <SelectField label="Supply" value={part.supply ?? pdk.defaultSupply} options={Object.entries(pdk.supplies).map(([k, s]) => ({ value: k, label: s.label }))} onChange={(supply) => patch({ supply }, false)} />
        <p className="muted small">The supply voltage is provided automatically. You do not need to add a source for it.</p>
      </>
    );
  }
  if (part.kind === "gnd") return (<><h3>Ground</h3><p className="muted small">The 0 V reference. Every circuit needs one.</p></>);
  if (part.kind === "pin") {
    return (
      <>
        <h3>{part.dir === "out" ? "Output pin" : "Input pin"}</h3>
        <TextField key={part.id} label="Name" value={part.name} autoFocus={fresh} onChange={(name) => patch({ name })} note="Also the name of the net it is on." />
        <SelectField label="Direction" value={part.dir ?? "in"} options={[{ value: "in", label: "Input" }, { value: "out", label: "Output" }]} onChange={(dir) => patch({ dir }, false)} />
        <p className="muted small">Pins become the connections of this schematic when you use it as a block.</p>
      </>
    );
  }
  if (part.kind === "label") {
    return (
      <>
        <h3>Net label</h3>
        <TextField key={part.id} label="Name" value={part.name} autoFocus={fresh} onChange={(name) => patch({ name })} note="Places with the same label are connected." />
      </>
    );
  }
  const child = useApp.getState().project?.cells.find((c) => c.id === part.cell);
  return (
    <>
      <h3>Block: {child?.name ?? "missing"}</h3>
      <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
      {child && <button className="ghost wide" onClick={() => actions.openCell(child.id)}>Open this block</button>}
      <p className="muted small">Double-click a block to look inside. Test sources inside it are ignored here.</p>
    </>
  );
}

export function Properties() {
  const selection = useApp((s) => s.selection);
  const project = useApp((s) => s.project);
  const traces = useApp((s) => s.traces);
  useApp((s) => s.cellId);
  const d = derived();
  if (!d || !project) return null;
  const { pdk } = d.env;
  const count = selection.parts.length + selection.wires.length;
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
        {!net.named && <p className="muted small">This name is automatic. Put a net label (L) or a pin on the wire to choose your own.</p>}
      </>
    ) : null;
  } else {
    return null;
  }
  if (!body) return null;
  return (
    <aside className="props card" aria-label="Properties">
      <div className="card-head">
        <b>Properties</b>
        <button className="x" title="Close (Esc)" aria-label="Close properties" onClick={() => actions.select([], [])}>×</button>
      </div>
      <div className="props-body">{body}</div>
    </aside>
  );

}
