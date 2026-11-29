// Dialogs: shortcut sheet, command palette, new schematic, about.

import { useMemo, useState } from "react";
import { commands } from "../shortcuts.ts";
import { buildNetlist } from "../../../core/netlist.ts";
import { parseSpiceSubckts } from "../../../core/subckt.ts";
import { toCircuit } from "../model/circuit.ts";
import { uid, type ExternalSubckt } from "../model/types.ts";
import { importXschem } from "../model/xschem.ts";
import { actions, derived, useApp } from "../store.ts";
import { ShareDialog } from "../collab/Share.tsx";
import { GmidAssistantBody } from "./GmidAssistant.tsx";
import { PdkToolsBody } from "./PdkToolsModal.tsx";
import { SimSetupBody } from "./SimSetup.tsx";
import { SymbolEditorBody } from "./SymbolEditor.tsx";
import { TapeoutModalBody } from "./TapeoutModal.tsx";
import { TemplatePickerBody } from "./TemplatePicker.tsx";
import { VerificationToolsBody } from "./VerificationToolsModal.tsx";
import { AgentConnectBody } from "./AgentConnectModal.tsx";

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
  return (
    <Shell title={`Simulation settings for “${d.cell.name}”`} wide>
      <SimSetupBody />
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

function SymbolEditorModal() {
  useApp((s) => s.project);
  const d = derived();
  if (!d) return null;
  return (
    <Shell title={`Symbol for “${d.cell.name}”`} wide>
      <SymbolEditorBody />
    </Shell>
  );
}

function ImportXschemModal() {
  const [files, setFiles] = useState<Record<string, string>>({});
  const [paste, setPaste] = useState("");
  const [pasteName, setPasteName] = useState("imported.sch");
  const [error, setError] = useState("");
  const d = derived();
  if (!d) return null;

  const doImport = () => {
    try {
      const bundle: Record<string, string> = { ...files };
      if (paste.trim()) bundle[pasteName.endsWith(".sch") ? pasteName : `${pasteName}.sch`] = paste;
      const res = importXschem(bundle, d.env.pdk);
      actions.importCells(res.cells);
      if (res.warnings.length) actions.toast(res.warnings[0]);
      useApp.setState({ modal: null });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const count = Object.keys(files).length;
  return (
    <Shell title="Import Xschem schematics (.sch / .sym)" wide>
      <p className="muted">Choose one or more <code>.sch</code> and <code>.sym</code> files (e.g. from Tiny Tapeout or IIC-OSIC-TOOLS), or paste a schematic below. PDK devices, wires, pins, labels and hierarchical blocks are converted automatically.</p>
      <div className="row" style={{ gap: 8, margin: "8px 0" }}>
        <input
          type="file"
          multiple
          accept=".sch,.sym"
          onChange={(e) => {
            const list = Array.from(e.target.files ?? []);
            Promise.all(list.map(async (f) => [f.name, await f.text()] as const)).then((pairs) => {
              setFiles(Object.fromEntries(pairs));
              setError("");
            });
          }}
        />
        {count > 0 && <span className="muted small">{count} file{count === 1 ? "" : "s"} ready</span>}
      </div>
      <label className="field">
        <span className="field-label">Or paste a .sch file</span>
        <span className="field-input">
          <input value={pasteName} onChange={(e) => setPasteName(e.target.value)} placeholder="cell.sch" style={{ marginBottom: 6 }} />
        </span>
        <span className="field-input">
          <textarea className="points" rows={7} value={paste} spellCheck={false} placeholder="v {xschem version=3.4.5 ...}" onChange={(e) => (setPaste(e.target.value), setError(""))} />
        </span>
      </label>
      {error && <p className="form-error">{error}</p>}
      <div className="dialog-foot">
        <button className="ghost" onClick={() => useApp.setState({ modal: null })}>Cancel</button>
        <button className="primary" disabled={count === 0 && !paste.trim()} onClick={doImport}>Import</button>
      </div>
    </Shell>
  );
}

function ImportSubcktModal() {
  const [text, setText] = useState("");
  const [source, setSource] = useState("");
  const [error, setError] = useState("");
  const parsed = useMemo(() => (text.trim() ? parseSpiceSubckts(text) : []), [text]);

  const doImport = () => {
    if (!parsed.length) {
      setError("No .subckt ... .ends definitions found in the provided SPICE text.");
      return;
    }
    const libs: ExternalSubckt[] = parsed.map((s) => ({
      id: uid("lib"),
      name: s.name,
      ports: s.ports,
      ...(Object.keys(s.params).length ? { params: s.params } : {}),
      raw: s.raw,
      ...(source ? { source } : {}),
    }));
    actions.importLibraries(libs);
    useApp.setState({ modal: null });
  };

  return (
    <Shell title="Import SPICE .subckt library" wide>
      <p className="muted">Import standard cells (SKY130/GF180/IHP stdcells), third-party macromodels, or post-layout extracted SPICE subcircuits. Imported subcircuits appear in the Project Browser under <b>SPICE Libraries</b> ready to place.</p>
      <div className="row" style={{ gap: 8, margin: "8px 0" }}>
        <input
          type="file"
          accept=".spice,.sp,.cir,.lib,.scs,.net,.txt"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            setSource(f.name);
            void f.text().then((t) => (setText(t), setError("")));
          }}
        />
        {parsed.length > 0 && <span className="muted small">Found {parsed.length} subcircuit{parsed.length === 1 ? "" : "s"}: {parsed.slice(0, 5).map((s) => s.name).join(", ")}{parsed.length > 5 ? "…" : ""}</span>}
      </div>
      <label className="field">
        <span className="field-label">SPICE .subckt definitions</span>
        <span className="field-input">
          <textarea className="points" rows={9} value={text} spellCheck={false} placeholder={".subckt my_buf a y vdd vss\n...\n.ends"} onChange={(e) => (setText(e.target.value), setError(""))} />
        </span>
      </label>
      {error && <p className="form-error">{error}</p>}
      <div className="dialog-foot">
        <button className="ghost" onClick={() => useApp.setState({ modal: null })}>Cancel</button>
        <button className="primary" disabled={parsed.length === 0} onClick={doImport}>Import {parsed.length ? `(${parsed.length})` : ""}</button>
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
  if (modal === "symbol") return <SymbolEditorModal />;
  if (modal === "import-xschem") return <ImportXschemModal />;
  if (modal === "import-subckt") return <ImportSubcktModal />;
  if (modal === "gmid") return <Shell title="gm/ID Transistor Sizing Assistant" wide><GmidAssistantBody /></Shell>;
  if (modal === "pdk-tools") return <Shell title="PDK Migration & Custom PDKs" wide><PdkToolsBody /></Shell>;
  if (modal === "templates") return <Shell title="Starter Circuit Library" wide><TemplatePickerBody /></Shell>;
  if (modal === "verification") return <Shell title="Analog Verification · Optimizer, Sensitivity & SOA Lint" wide><VerificationToolsBody /></Shell>;
  if (modal === "tapeout") return <Shell title="Tapeout & Ecosystem Export" wide><TapeoutModalBody /></Shell>;
  if (modal === "agent") return <Shell title="Connect AI Agent (MCP)" wide><AgentConnectBody /></Shell>;
  return null;
}
