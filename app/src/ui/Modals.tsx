// Dialogs: shortcut sheet, command palette, new cell, about.

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { commands, formatShortcut } from "../shortcuts.ts";
import { buildNetlist } from "../../../core/netlist.ts";
import { parseSpiceSubckts } from "../../../core/subckt.ts";
import { toCircuit } from "../../../core/model/circuit.ts";
import { configuredForRun } from "../../../core/model/view-config.ts";
import { uid, type ExternalSubckt } from "../../../core/model/types.ts";
import { importXschem } from "../../../core/model/xschem.ts";
import { STARTER_TEMPLATES } from "../../../core/model/templates.ts";
import { actions, derived, recents, useApp } from "../store.ts";
import { buildPaletteEntries, describePart, searchPalette, type PaletteEntry } from "../model/palette-search.ts";
import { activeTestbench, listTestbenches, switchTestbench } from "../model/testbenches.ts";
import { highlightNet } from "../model/crossprobe.ts";
import "./ergonomics.css";
import { Dialog } from "./Dialog.tsx";
import { NewCellDialog } from "./NewCell.tsx";
import { Lazy, lazyNamed } from "./Lazy.tsx";

// The heavier dialogs load when first opened, each in a chunk of its own.
const ShareDialog = lazyNamed(() => import("../collab/ShareDialog.tsx"), "ShareDialog");
const GmidAssistantBody = lazyNamed(() => import("./GmidAssistant.tsx"), "GmidAssistantBody");
const RfAssistantBody = lazyNamed(() => import("./RfAssistant.tsx"), "RfAssistantBody");
const RfMatchBody = lazyNamed(() => import("./RfMatchPanel.tsx"), "RfMatchBody");
const PdkToolsBody = lazyNamed(() => import("./PdkToolsModal.tsx"), "PdkToolsBody");
const SimSetupBody = lazyNamed(() => import("./SimSetup.tsx"), "SimSetupBody");
const SymbolEditorBody = lazyNamed(() => import("./SymbolEditor.tsx"), "SymbolEditorBody");
const CellViewEditorBody = lazyNamed(() => import("./CellViewEditor.tsx"), "CellViewEditorBody");
const TapeoutModalBody = lazyNamed(() => import("./TapeoutModal.tsx"), "TapeoutModalBody");
const VerificationToolsBody = lazyNamed(() => import("./VerificationToolsModal.tsx"), "VerificationToolsBody");
const AgentConnectBody = lazyNamed(() => import("./AgentConnectModal.tsx"), "AgentConnectBody");
const RunHistoryBody = lazyNamed(() => import("./RunHistoryDialog.tsx"), "RunHistoryBody");
const GdsImportBody = lazyNamed(() => import("./GdsImport.tsx"), "GdsImportBody");
const PluginsBody = lazyNamed(() => import("./Plugins.tsx"), "PluginsBody");
const UpdatesBody = lazyNamed(() => import("./UpdatePrompt.tsx"), "UpdatesBody");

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
              <div className="shortcut" key={c.id}><span>{c.label}</span><kbd>{formatShortcut(c.keys!)}</kbd></div>
            ))}
          </section>
        ))}
        <section>
          <h4>Mouse</h4>
          <div className="shortcut"><span>Start a wire</span><kbd>Click a pin</kbd></div>
          <div className="shortcut"><span>Draw a wire in one go</span><kbd>Drag from a pin to a pin</kbd></div>
          <div className="shortcut"><span>Flip a wire's bend</span><kbd>Tab or /</kbd></div>
          <div className="shortcut"><span>Take back a wire's corner</span><kbd>Backspace</kbd></div>
          <div className="shortcut"><span>End a wire</span><kbd>Enter or right-click</kbd></div>
          <div className="shortcut"><span>Cancel a wire</span><kbd>Esc</kbd></div>
          <div className="shortcut"><span>Plot a net</span><kbd>Double-click a wire</kbd></div>
          <div className="shortcut"><span>Plot a net or pin current</span><kbd>{formatShortcut("Alt+click")} a wire or pin</kbd></div>
          <div className="shortcut"><span>Move without its wires</span><kbd>{formatShortcut("Alt+drag")}</kbd></div>
          <div className="shortcut"><span>Slide a wire freely</span><kbd>Shift-drag</kbd></div>
          <div className="shortcut"><span>Stretch a wire or move a corner</span><kbd>Drag a wire's end</kbd></div>
          <div className="shortcut"><span>Select a whole net</span><kbd>{formatShortcut("Ctrl+click")} a wire or label</kbd></div>
          <div className="shortcut"><span>Open a block</span><kbd>Double-click it</kbd></div>
          <div className="shortcut"><span>Rename a label or pin, set a value</span><kbd>Double-click it</kbd></div>
          <div className="shortcut"><span>Drag a copy</span><kbd>{formatShortcut("Ctrl+drag")} a part</kbd></div>
          <div className="shortcut"><span>Nudge the selection</span><kbd>Arrow keys (Shift: ×4)</kbd></div>
          <div className="shortcut"><span>Context menu</span><kbd>Right-click</kbd></div>
          <div className="shortcut"><span>Pan</span><kbd>Right-drag or Space-drag</kbd></div>
          <div className="shortcut"><span>Zoom</span><kbd>Scroll or pinch</kbd></div>
          <div className="shortcut"><span>Pan with a trackpad</span><kbd>Two-finger scroll, Shift-scroll</kbd></div>
          <div className="shortcut"><span>Add to selection</span><kbd>Shift-click</kbd></div>
          <div className="shortcut"><span>Select what is inside</span><kbd>Drag left to right</kbd></div>
          <div className="shortcut"><span>Select what is touched</span><kbd>Drag right to left</kbd></div>
          <div className="shortcut"><span>Place several</span><kbd>Shift-click to place</kbd></div>
        </section>
      </div>
    </Shell>
  );
}

/** What Enter (or Shift+Enter, on a net: plot it) does with a palette entry. */
function runEntry(entry: PaletteEntry, shift: boolean) {
  const s = useApp.getState();
  useApp.setState({ modal: null });
  const toSchematic = () => s.workspace !== "schematic" && actions.setWorkspace("schematic");
  switch (entry.kind) {
    case "command":
      commands.find((c) => c.id === entry.ref)?.run();
      return;
    case "cell":
      toSchematic();
      actions.openCell(entry.ref);
      return;
    case "part": {
      const part = derived()?.cell.parts.find((p) => p.id === entry.ref);
      if (!part) return;
      toSchematic();
      actions.setTool({ type: "select" });
      actions.select([part.id]);
      actions.zoomTo({ x: part.x, y: part.y });
      return;
    }
    case "net": {
      if (shift) return actions.toggleTrace(entry.ref);
      const net = derived()?.conn.byName.get(entry.ref);
      if (!net) return;
      toSchematic();
      actions.setTool({ type: "select" });
      actions.select([], net.wires);
      highlightNet(net.name);
      const at = net.pins[0] ?? null;
      const wire = derived()?.cell.wires.find((w) => w.id === net.wires[0]);
      if (at) actions.zoomTo({ x: at.x, y: at.y });
      else if (wire) actions.zoomTo({ x: (wire.x1 + wire.x2) / 2, y: (wire.y1 + wire.y2) / 2 });
      return;
    }
    case "testbench":
      try {
        actions.edit((c) => switchTestbench(c, entry.ref));
      } catch (e) {
        actions.toast((e as Error).message);
      }
      return;
    case "recent":
      void actions.openProject(entry.ref).catch((e: Error) => actions.toast(`${e.message} Pick it again with Open project.`));
      return;
  }
}

/** Ctrl+K: commands, cells, parts, nets, testbenches and recent projects in one ranked list. */
function CommandPalette() {
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const dir = useApp((s) => s.dir);
  const traces = useApp((s) => s.traces);
  const listRef = useRef<HTMLDivElement>(null);
  const entries = useMemo(() => {
    const d = derived();
    const pdk = d?.env.pdk;
    return buildPaletteEntries({
      commands,
      cells: project?.cells ?? [],
      openCellId: cellId,
      parts: (d?.cell.parts ?? []).filter((p) => p.name && p.kind !== "label" && p.kind !== "noconn" && p.kind !== "gnd").map((p) => ({ id: p.id, name: p.name, summary: describePart(p, p.kind === "device" ? pdk?.devices.find((x) => x.id === p.device) : undefined) })),
      nets: (d?.conn.nets ?? []).filter((n) => !n.isGround).map((n) => ({ name: n.name, plotted: traces.includes(n.name) })),
      testbenches: d ? listTestbenches(d.cell).map((t) => ({ name: t.name, active: t.name === activeTestbench(d.cell) })) : [],
      recents: recents(),
      currentDir: dir,
    });
  }, [project, cellId, dir, traces]);
  const list = useMemo(() => searchPalette(entries, q), [entries, q]);
  useEffect(() => {
    listRef.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [index, list]);
  const run = (i: number, shift = false) => {
    const entry = list[i];
    if (entry) runEntry(entry, shift);
  };
  return (
    <Dialog ariaLabel="Commands" scrimClassName="top" className="palette-dialog" onClose={() => useApp.setState({ modal: null })}>
      <input
        autoFocus
        placeholder="Search commands, cells, parts, nets…"
        value={q}
        aria-controls="lw-palette-list"
        aria-activedescendant={list[index] ? `lw-palette-${index}` : undefined}
        onChange={(e) => (setQ(e.target.value), setIndex(0))}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setIndex(Math.min(list.length - 1, index + 1)));
          if (e.key === "ArrowUp") (e.preventDefault(), setIndex(Math.max(0, index - 1)));
          if (e.key === "PageDown") (e.preventDefault(), setIndex(Math.min(list.length - 1, index + 8)));
          if (e.key === "PageUp") (e.preventDefault(), setIndex(Math.max(0, index - 8)));
          // Without preventDefault the rest of this key press lands on whatever the command
          // focuses next: a dialog it opens would get Enter on its Close button and shut at once.
          if (e.key === "Enter") (e.preventDefault(), run(index, e.shiftKey));
        }}
      />
      <div className="cmd-list" id="lw-palette-list" role="listbox" ref={listRef}>
        {list.map((c, i) => (
          <button
            key={c.key}
            id={`lw-palette-${i}`}
            role="option"
            aria-selected={i === index}
            className={i === index ? "on" : ""}
            data-palette-kind={c.kind}
            onMouseEnter={() => setIndex(i)}
            onClick={(e) => run(i, e.shiftKey)}
          >
            <span className={`cmd-badge ${c.kind}`}>{c.badge}</span>
            <span className="cmd-main">
              <span className="cmd-label">{c.label}</span>
              {c.detail && <span className="cmd-detail">{c.detail}</span>}
            </span>
            {c.keys ? <kbd>{formatShortcut(c.keys)}</kbd> : <span />}
          </button>
        ))}
        {list.length === 0 && <p className="muted pad">Nothing matches “{q}”. Try a command, a cell, a part name (M1) or a net (out).</p>}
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
      <Lazy><SimSetupBody /></Lazy>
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
    const run = configuredForRun(d.cell, d.env);
    text = buildNetlist(toCircuit(run.cell, run.env).circuit, d.env.pdk, { corner: project.corner });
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
      <pre className="log tall" title={tab === "netlist" ? `{models} resolves to the ${d.env.pdk.manifest.name} model directory during simulation.` : undefined}>{shown || (tab === "log" ? "No simulation has been run for this schematic yet." : "")}</pre>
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
      <Lazy><SymbolEditorBody /></Lazy>
    </Shell>
  );
}

function CellViewEditorModal() {
  useApp((s) => s.project);
  const d = derived();
  if (!d) return null;
  return (
    <Dialog title={`Views of “${d.cell.name}”`} wide floating windowName="lw-cell-views" onClose={() => useApp.setState({ modal: null, viewEditor: null })}>
      <Lazy><CellViewEditorBody /></Lazy>
    </Dialog>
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
    <Shell title="Import Xschem schematics" wide>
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
    <Shell title="Import a SPICE library" wide>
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
  if (modal === "share") return <Suspense fallback={null}><ShareDialog /></Suspense>;
  if (modal === "symbol") return <SymbolEditorModal />;
  if (modal === "cell-view") return <CellViewEditorModal />;
  if (modal === "import-xschem") return <ImportXschemModal />;
  if (modal === "import-subckt") return <ImportSubcktModal />;
  if (modal === "gmid") return <Shell title="gm/ID sizing" wide floating windowName="lw-gmid"><Lazy><GmidAssistantBody /></Lazy></Shell>;
  if (modal === "rf-sizing") return <Shell title="RF transistor sizing" wide floating windowName="lw-rf-sizing"><Lazy><RfAssistantBody /></Lazy></Shell>;
  if (modal === "rf-match") return <Shell title="Impedance matching" wide floating windowName="lw-rf-match"><Lazy><RfMatchBody /></Lazy></Shell>;
  if (modal === "pdk-tools") return <Shell title="PDKs" wide floating windowName="lw-pdk-tools"><Lazy><PdkToolsBody /></Lazy></Shell>;
  if (modal === "templates") return <NewCellDialog template={STARTER_TEMPLATES[0].id} />;
  if (modal === "verification") return <Shell title="Analog verification" wide floating windowName="lw-verification"><Lazy><VerificationToolsBody /></Lazy></Shell>;
  if (modal === "tapeout") return <Shell title="Tapeout" wide floating windowName="lw-tapeout"><Lazy><TapeoutModalBody /></Lazy></Shell>;
  if (modal === "agent") return <Shell title="Connect an AI agent" wide><Lazy><AgentConnectBody /></Lazy></Shell>;
  if (modal === "runs") return <Shell title="Run history" wide floating windowName="lw-runs"><Lazy><RunHistoryBody /></Lazy></Shell>;
  if (modal === "gds-import") return <Shell title="Import GDS or OASIS" wide><Lazy><GdsImportBody /></Lazy></Shell>;
  // Add-ons are a tab of Plug-ins: the inline offers (an analysis, the EM section) open it there.
  if (modal === "plugins" || modal === "addons") return <Shell title="Plug-ins" wide><Lazy><PluginsBody initialTab={modal === "addons" ? "addons" : "installed"} /></Lazy></Shell>;
  if (modal === "updates") return <Shell title="Updates"><Lazy><UpdatesBody /></Lazy></Shell>;
  return null;
}
