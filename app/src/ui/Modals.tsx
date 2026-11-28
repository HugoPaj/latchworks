// Dialogs: shortcut sheet, command palette, new schematic, about.

import { useMemo, useState } from "react";
import { commands } from "../shortcuts.ts";
import { buildNetlist } from "../../../core/netlist.ts";
import { toCircuit } from "../model/circuit.ts";
import { actions, derived, useApp } from "../store.ts";
import { NumberField } from "./Fields.tsx";
import { ShareDialog } from "../collab/Share.tsx";

function Shell(props: { title: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && useApp.setState({ modal: null })}>
      <div className={`dialog${props.wide ? " wide" : ""}`} role="dialog" aria-label={props.title}>
        <div className="dialog-head">
          <h2>{props.title}</h2>
          <button className="x" onClick={() => useApp.setState({ modal: null })} aria-label="Close">×</button>
        </div>
        {props.children}
      </div>
    </div>
  );
}

function Shortcuts() {
  const groups = ["Place", "Edit", "Simulate", "View", "File", "Help"] as const;
  return (
    <Shell title="Keyboard shortcuts" wide>
      <div className="shortcut-grid">
        {groups.map((g) => (
          <section key={g}>
            <h4>{g}</h4>
            {commands.filter((c) => c.group === g && c.keys).map((c) => (
              <div className="shortcut" key={c.id}><span>{c.label}</span><kbd>{c.keys}</kbd></div>
            ))}
          </section>
        ))}
        <section>
          <h4>Mouse</h4>
          <div className="shortcut"><span>Start a wire</span><kbd>Click a pin</kbd></div>
          <div className="shortcut"><span>Plot a net</span><kbd>Double-click a wire</kbd></div>
          <div className="shortcut"><span>Open a block</span><kbd>Double-click it</kbd></div>
          <div className="shortcut"><span>Pan</span><kbd>Right-drag or Space-drag</kbd></div>
          <div className="shortcut"><span>Zoom</span><kbd>Scroll</kbd></div>
          <div className="shortcut"><span>Add to selection</span><kbd>Shift-click</kbd></div>
          <div className="shortcut"><span>Place several</span><kbd>Shift-click to place</kbd></div>
        </section>
      </div>
    </Shell>
  );
}

function CommandPalette() {
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const list = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return commands.filter((c) => c.id !== "commands" && c.id !== "escape" && words.every((w) => `${c.group} ${c.label}`.toLowerCase().includes(w)));
  }, [q]);
  const run = (i: number) => {
    const cmd = list[i];
    if (!cmd) return;
    useApp.setState({ modal: null });
    cmd.run();
  };
  return (
    <div className="scrim top" onMouseDown={(e) => e.target === e.currentTarget && useApp.setState({ modal: null })}>
      <div className="dialog palette-dialog" role="dialog" aria-label="Commands">
        <input
          autoFocus
          placeholder="Type what you want to do…"
          value={q}
          onChange={(e) => (setQ(e.target.value), setIndex(0))}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setIndex(Math.min(list.length - 1, index + 1)));
            if (e.key === "ArrowUp") (e.preventDefault(), setIndex(Math.max(0, index - 1)));
            if (e.key === "Enter") run(index);
            if (e.key === "Escape") useApp.setState({ modal: null });
          }}
        />
        <div className="cmd-list">
          {list.map((c, i) => (
            <button key={c.id} className={i === index ? "on" : ""} onMouseEnter={() => setIndex(i)} onClick={() => run(i)}>
              <span className="muted">{c.group}</span>
              <span>{c.label}</span>
              {c.keys && <kbd>{c.keys}</kbd>}
            </button>
          ))}
          {list.length === 0 && <p className="muted pad">Nothing matches “{q}”.</p>}
        </div>
      </div>
    </div>
  );
}

function NewCell() {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const create = () => {
    try {
      actions.addCell(name);
      useApp.setState({ modal: null });
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Shell title="New schematic">
      <p className="muted">A project can hold several schematics. One with input and output pins can be placed inside another as a block, for example a NAND2 inside a larger logic cell.</p>
      <label className="field">
        <span className="field-label">Name</span>
        <span className="field-input"><input autoFocus value={name} placeholder="nand2" onChange={(e) => (setName(e.target.value), setError(""))} onKeyDown={(e) => e.key === "Enter" && name.trim() && create()} /></span>
        {error && <span className="field-note bad">{error}</span>}
      </label>
      <div className="dialog-foot">
        <button className="ghost" onClick={() => useApp.setState({ modal: null })}>Cancel</button>
        <button className="primary" disabled={!name.trim()} onClick={create}>Create</button>
      </div>
    </Shell>
  );
}

function SimSetup() {
  useApp((s) => s.project);
  const d = derived();
  if (!d) return null;
  const sim = d.cell.sim;
  const setSim = (patch: Partial<typeof sim>) => actions.edit((c) => ({ ...c, sim: { ...c.sim, ...patch } }), "sim");
  return (
    <Shell title={`Analyses for “${d.cell.name}”`}>
      <label className="check"><input type="checkbox" checked={sim.tran} onChange={(e) => setSim({ tran: e.target.checked })} /><b>Transient</b>: how the circuit behaves over time</label>
      {sim.tran && (
        <div className="indent">
          <NumberField label="Simulate for" mode="eng" unit="s" value={sim.stop} min={1e-12} onChange={(stop) => setSim({ stop, step: Math.min(sim.step, stop / 50) })} />
          <NumberField label="Time step" mode="eng" unit="s" value={sim.step} min={1e-15} max={sim.stop} onChange={(step) => setSim({ step })} />
          <p className="muted small">Type times like <b>40n</b> or <b>10p</b>.</p>
        </div>
      )}
      <label className="check"><input type="checkbox" checked={sim.op} onChange={(e) => setSim({ op: e.target.checked })} /><b>DC operating point</b>: the resting voltage of every net</label>
      <p className="muted small">Operating-point voltages are written on the nets in the drawing.</p>
      <div className="dialog-foot">
        <button className="ghost" onClick={() => useApp.setState({ modal: null })}>Close</button>
        <button className="primary" onClick={() => (useApp.setState({ modal: null }), void actions.simulate())}>Simulate</button>
      </div>
    </Shell>
  );
}

function Netlist() {
  const project = useApp((s) => s.project);
  const sim = useApp((s) => s.sim);
  const [tab, setTab] = useState<"netlist" | "log">("netlist");
  const d = derived();
  if (!d || !project) return null;
  let text = "";
  let problem = "";
  try {
    text = buildNetlist(toCircuit(d.cell, d.env).circuit, d.env.pdk, { corner: project.corner });
  } catch (e) {
    problem = (e as Error).message;
  }
  const log = sim.cellId === d.cell.id ? sim.log || sim.error?.log || "" : "";
  const shown = tab === "netlist" ? text : log;
  return (
    <Shell title={`What the simulator sees: “${d.cell.name}”`} wide>
      <div className="row-between">
        <div className="seg" role="group">
          <button className={tab === "netlist" ? "on" : ""} onClick={() => setTab("netlist")}>SPICE netlist</button>
          <button className={tab === "log" ? "on" : ""} onClick={() => setTab("log")}>Simulator log</button>
        </div>
        <button className="ghost" disabled={!shown} onClick={() => void navigator.clipboard?.writeText(shown).then(() => actions.toast("Copied."))}>Copy</button>
      </div>
      {tab === "netlist" && problem && <p className="form-error">The netlist cannot be built yet: {problem}</p>}
      <pre className="log tall">{shown || (tab === "log" ? "No simulation has been run for this schematic yet." : "")}</pre>
      {tab === "netlist" && <p className="muted small"><code>{"{models}"}</code> stands for the folder holding the {d.env.pdk.manifest.name} model files; Latchworks fills it in when it runs the simulator.</p>}
    </Shell>
  );
}

function About() {
  const pdks = useApp((s) => s.pdks);
  return (
    <Shell title="About Latchworks" wide>
      <p>Latchworks {__APP_VERSION__}. Free and open-source software under the Apache License 2.0.</p>
      <p className="muted">Simulations are run by <b>ngspice 47</b> (modified BSD licence, parts LGPL-2.1), which is included and runs in the background. The full notices are in the <code>licenses</code> folder installed with the app.</p>
      <h4>Included process design kits</h4>
      <div className="about-pdks">
        {pdks.map(({ pdk }) => (
          <section key={pdk.id}>
            <b>{pdk.manifest.name}</b> <span className="muted">version {pdk.version}</span>
            <div className="muted small">{pdk.manifest.foundry} · {pdk.manifest.licence}</div>
            <div className="muted small">Source: {pdk.manifest.upstream}</div>
            {pdk.manifest.acknowledgements?.map((a) => <p className="small" key={a}>{a}</p>)}
          </section>
        ))}
      </div>
    </Shell>
  );
}

export function Modals() {
  const modal = useApp((s) => s.modal);
  if (modal === "shortcuts") return <Shortcuts />;
  if (modal === "commands") return <CommandPalette />;
  if (modal === "new-cell") return <NewCell />;
  if (modal === "about") return <About />;
  if (modal === "sim-setup") return <SimSetup />;
  if (modal === "netlist") return <Netlist />;
  if (modal === "share") return <ShareDialog />;
  return null;
}
