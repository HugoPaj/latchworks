// Right panel: properties of the selection, edited with typed fields and the PDK's limits.

import type { Pdk } from "../../../core/pdk.ts";
import { updatePart } from "../model/edit.ts";
import { fmtVolt } from "../model/symbols.ts";
import type { Part, Volt, Wave } from "../model/types.ts";
import { actions, derived, useApp } from "../store.ts";
import { NumberField, SelectField, TextField } from "./Fields.tsx";
import { eng } from "./format.ts";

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

function PartProps({ part, pdk }: { part: Part; pdk: Pdk }) {
  const patch = (p: Partial<Part>, merge = true) => actions.edit((c) => updatePart(c, part.id, p), merge ? `prop-${part.id}-${Object.keys(p).join()}` : undefined);
  const fresh = part.name === "" || /^(net\d+|[a-eyzq]|in\d+|out\d+)$/.test(part.name);

  if (part.kind === "device") {
    const dev = pdk.devices.find((d) => d.id === part.device);
    if (!dev) return <p className="muted">This transistor does not exist in {pdk.manifest.name}.</p>;
    return (
      <>
        <h3>{dev.label}</h3>
        <p className="muted small">{dev.description}</p>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <SelectField label="Type" value={dev.id} options={pdk.devices.map((d) => ({ value: d.id, label: d.label }))} onChange={(device) => patch({ device, params: undefined }, false)} />
        {Object.entries(dev.params).map(([key, def]) => (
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
        ))}
        <p className="muted small">Rated for {Math.max(dev.ratings.vgsMax, dev.ratings.vdsMax)} V.</p>
      </>
    );
  }

  if (part.kind === "vsource") {
    const w: Wave = part.wave ?? { type: "dc", v: 0 };
    const setWave = (wave: Wave) => patch({ wave });
    const time = (label: string, key: "delay" | "rise" | "fall" | "width" | "period", min: number) =>
      w.type === "pulse" && <NumberField label={label} mode="eng" unit="s" value={w[key]} min={min} onChange={(v) => setWave({ ...w, [key]: v })} />;
    return (
      <>
        <h3>Voltage source</h3>
        <TextField label="Name" value={part.name} onChange={(name) => patch({ name: name.trim() || part.name })} />
        <SelectField
          label="Shape"
          value={w.type}
          options={[{ value: "dc", label: "Constant (DC)" }, { value: "pulse", label: "Pulse (square wave)" }]}
          onChange={(type) =>
            setWave(type === "dc" ? { type: "dc", v: w.type === "pulse" ? w.v2 : w.v } : { type: "pulse", v1: 0, v2: w.type === "dc" ? w.v : { supply: "default" }, delay: 0, rise: 100e-12, fall: 100e-12, width: 5e-9, period: 10e-9 })
          }
        />
        {w.type === "dc" ? (
          <VoltField label="Voltage" value={w.v} pdk={pdk} onChange={(v) => setWave({ ...w, v })} />
        ) : (
          <>
            <NumberField label="Low level" unit="V" value={typeof w.v1 === "number" ? w.v1 : 0} step={0.1} onChange={(v) => setWave({ ...w, v1: v })} />
            <VoltField label="High level" value={w.v2} pdk={pdk} onChange={(v) => setWave({ ...w, v2: v })} />
            {time("Period", "period", 1e-12)}
            {time("Time high", "width", 0)}
            {time("Rise time", "rise", 1e-13)}
            {time("Fall time", "fall", 1e-13)}
            {time("Start delay", "delay", 0)}
            <p className="muted small">Type times like <b>5n</b> or <b>100p</b>. Frequency: {eng(1 / w.period, "Hz")}.</p>
          </>
        )}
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
        <div className="kv"><span>Connects</span><b>{net.pins.filter((p) => p.part.kind === "device" || p.part.kind === "vsource" || p.part.kind === "block").length} pins</b></div>
        {!net.isGround && (
          <button className="ghost wide" onClick={() => actions.toggleTrace(net.name)}>
            {traces.includes(net.name) ? "Remove from plot" : "Plot this net"}
          </button>
        )}
        {!net.named && <p className="muted small">This name is automatic. Put a net label (L) or a pin on the wire to choose your own.</p>}
      </>
    ) : null;
  } else {
    const sim = d.cell.sim;
    const setSim = (patch: Partial<typeof sim>) => actions.edit((c) => ({ ...c, sim: { ...c.sim, ...patch } }), "sim");
    body = (
      <>
        <h3>Simulation</h3>
        <label className="check"><input type="checkbox" checked={sim.tran} onChange={(e) => setSim({ tran: e.target.checked })} />Over time (transient)</label>
        {sim.tran && (
          <>
            <NumberField label="Simulate for" mode="eng" unit="s" value={sim.stop} min={1e-12} onChange={(stop) => setSim({ stop, step: Math.min(sim.step, stop / 50) })} />
            <NumberField label="Time step" mode="eng" unit="s" value={sim.step} min={1e-15} max={sim.stop} onChange={(step) => setSim({ step })} />
          </>
        )}
        <label className="check"><input type="checkbox" checked={sim.op} onChange={(e) => setSim({ op: e.target.checked })} />Steady state (DC operating point)</label>
        <p className="muted small">The operating point writes the resting voltage on every net.</p>
        <h3 className="gap">Process</h3>
        <div className="kv"><span>PDK</span><b>{pdk.manifest.name}</b></div>
        <div className="kv"><span>Node</span><b>{pdk.manifest.node}</b></div>
        <div className="kv"><span>Supply</span><b>{pdk.supplies[pdk.defaultSupply].nominal} V</b></div>
        <div className="kv"><span>Version</span><b>{project.pdk.version}</b></div>
        <p className="muted small">Select a part or a wire to edit it.</p>
      </>
    );
  }
  return <aside className="props" aria-label="Properties">{body}</aside>;
}
