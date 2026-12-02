// Dialogs: shortcut sheet, command palette, new cell, about.

import { useMemo, useState } from "react";
import { commands } from "../shortcuts.ts";
import { buildNetlist } from "../../../core/netlist.ts";
import { parseSpiceSubckts } from "../../../core/subckt.ts";
import { toCircuit } from "../../../core/model/circuit.ts";
import { uid, type ExternalSubckt } from "../../../core/model/types.ts";
import { importXschem } from "../../../core/model/xschem.ts";
import { STARTER_TEMPLATES } from "../../../core/model/templates.ts";
import { actions, derived, useApp } from "../store.ts";
import { ShareDialog } from "../collab/Share.tsx";
import { Dialog } from "./Dialog.tsx";
import { GmidAssistantBody } from "./GmidAssistant.tsx";
import { RfAssistantBody } from "./RfAssistant.tsx";
import { RfMatchBody } from "./RfMatchPanel.tsx";
import { PdkToolsBody } from "./PdkToolsModal.tsx";
import { SimSetupBody } from "./SimSetup.tsx";
import { SymbolEditorBody } from "./SymbolEditor.tsx";
import { TapeoutModalBody } from "./TapeoutModal.tsx";
import { NewCellDialog } from "./NewCell.tsx";
import { VerificationToolsBody } from "./VerificationToolsModal.tsx";
import { AgentConnectBody } from "./AgentConnectModal.tsx";
import { RunHistoryBody } from "./RunHistory.tsx";
import { GdsImportBody } from "./GdsImport.tsx";
import { AddonsBody } from "./Addons.tsx";

function Shell(props: { title: string; children: React.ReactNode; wide?: boolean; className?: string; floating?: boolean; windowName?: string }) {
  return (
    <Dialog
      title={props.title}
      wide={props.wide}
      className={props.className}
      floating={props.floating}
      windowName={props.windowName}
      onClose={() => useApp.setState({ modal: null })}
    >
      {props.children}
    </Dialog>
  );
}

function Shortcuts() {
  const workspace = useApp((s) => s.workspace);
  const groups =
    workspace === "layout"
      ? (["Layout", "View", "Edit", "File", "Place", "Simulate", "Digital", "Help"] as const)
      : workspace === "digital"
        ? (["Digital", "View", "Edit", "File", "Place", "Simulate", "Layout", "Help"] as const)
        : (["Place", "Edit", "Simulate", "View", "File", "Layout", "Digital", "Help"] as const);
  return (
    <Shell title="Keyboard shortcuts" wide floating windowName="lw-shortcuts">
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
          <div className="shortcut"><span>Context menu</span><kbd>Right-click</kbd></div>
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
    <Dialog ariaLabel="Commands" scrimClassName="top" className="palette-dialog" onClose={() => useApp.setState({ modal: null })}>
      <input
        autoFocus
        placeholder="Type what you want to do…"
        value={q}
        onChange={(e) => (setQ(e.target.value), setIndex(0))}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setIndex(Math.min(list.length - 1, index + 1)));
          if (e.key === "ArrowUp") (e.preventDefault(), setIndex(Math.max(0, index - 1)));
          // Without preventDefault the rest of this key press lands on whatever the command
          // focuses next: a dialog it opens would get Enter on its Close button and shut at once.
          if (e.key === "Enter") (e.preventDefault(), run(index));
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
    </Dialog>
  );
}

function SimSetup() {
  useApp((s) => s.project);
  const d = derived();
  if (!d) return null;
  return (
    <Shell title="Simulation settings" className="sim-dialog" floating windowName="lw-sim-setup">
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
    <Shell title={`SPICE netlist · “${d.cell.name}”`} wide floating windowName="lw-netlist">
      <div className="row-between">
        <div className="seg" role="group">
          <button className={tab === "netlist" ? "on" : ""} onClick={() => setTab("netlist")}>SPICE netlist</button>
          <button className={tab === "log" ? "on" : ""} onClick={() => setTab("log")}>Simulator log</button>
        </div>
        <button className="ghost" disabled={!shown} onClick={() => void navigator.clipboard?.writeText(shown).then(() => actions.toast("Copied."))}>Copy</button>
      </div>
      {tab === "netlist" && problem && <p className="form-error">The netlist cannot be built yet: {problem}</p>}
      <pre className="log tall">{shown || (tab === "log" ? "No simulation has been run for this schematic yet." : "")}</pre>
      {tab === "netlist" && <p className="muted small"><code>{"{models}"}</code> resolves to the {d.env.pdk.manifest.name} model directory during simulation.</p>}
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
    <Shell title={`Symbol for “${d.cell.name}”`} wide floating windowName="lw-symbol">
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
      <p className="muted">Select <code>.sch</code> / <code>.sym</code> files or paste a schematic below. PDK devices, wires, pins, labels, and hierarchy are converted automatically.</p>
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
      <p className="muted">Import standard cells, macromodels, or extracted SPICE subcircuits. Added under <b>SPICE Libraries</b> in the Project Browser.</p>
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
  if (modal === "new-cell") return <NewCellDialog />;
  if (modal === "about") return <About />;
  if (modal === "sim-setup") return <SimSetup />;
  if (modal === "netlist") return <Netlist />;
  if (modal === "share") return <ShareDialog />;
  if (modal === "symbol") return <SymbolEditorModal />;
  if (modal === "import-xschem") return <ImportXschemModal />;
  if (modal === "import-subckt") return <ImportSubcktModal />;
  if (modal === "gmid") return <Shell title="gm/ID Transistor Sizing Assistant" wide floating windowName="lw-gmid"><GmidAssistantBody /></Shell>;
  if (modal === "rf-sizing") return <Shell title="RF Transistor Sizing · fT, fmax, NFmin" wide floating windowName="lw-rf-sizing"><RfAssistantBody /></Shell>;
  if (modal === "rf-match") return <Shell title="Impedance Matching Network" wide floating windowName="lw-rf-match"><RfMatchBody /></Shell>;
  if (modal === "pdk-tools") return <Shell title="PDKs" wide floating windowName="lw-pdk-tools"><PdkToolsBody /></Shell>;
  if (modal === "templates") return <NewCellDialog template={STARTER_TEMPLATES[0].id} />;
  if (modal === "verification") return <Shell title="Analog Verification · Optimizer, Sensitivity & SOA Lint" wide floating windowName="lw-verification"><VerificationToolsBody /></Shell>;
  if (modal === "tapeout") return <Shell title="Tapeout & Ecosystem Export" wide floating windowName="lw-tapeout"><TapeoutModalBody /></Shell>;
  if (modal === "agent") return <Shell title="Connect AI Agent (MCP)" wide><AgentConnectBody /></Shell>;
  if (modal === "runs") return <Shell title="Run history" wide floating windowName="lw-runs"><RunHistoryBody /></Shell>;
  if (modal === "gds-import") return <Shell title="Import GDS or OASIS" wide><GdsImportBody /></Shell>;
  if (modal === "addons") return <Shell title="Add-ons · openEMS, Xyce" wide><AddonsBody /></Shell>;
  return null;
}
