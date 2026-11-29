// The ribbon: every function of the editor, grouped by task, with names under the icons.
// Buttons are views of the command list in shortcuts.ts, so the ribbon, the keyboard and
// the command search always agree.

import { canUseAsBlock } from "../model/edit.ts";
import { cellPorts } from "../model/symbols.ts";
import type { DeviceKind } from "../../../core/pdk.ts";
import { command, deviceProto, startPlacing } from "../shortcuts.ts";
import { actions, derived, useApp, type RibbonTab } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { AnnotateMenu } from "./OperatingPoint.tsx";

type Special = "devices" | "sources" | "blocks" | "corner" | "annotate";

/** Icon and menu heading for each kind of PDK device. */
export const DEVICE_ICON: Record<DeviceKind, IconName> = { nmos: "nmos", pmos: "pmos", resistor: "res", capacitor: "cap", diode: "diode", npn: "npn", pnp: "pnp" };
const DEVICE_GROUPS: { title: string; kinds: DeviceKind[] }[] = [
  { title: "Transistors (MOS)", kinds: ["nmos", "pmos"] },
  { title: "Bipolar transistors", kinds: ["npn", "pnp"] },
  { title: "Resistors", kinds: ["resistor"] },
  { title: "Capacitors", kinds: ["capacitor"] },
  { title: "Diodes", kinds: ["diode"] },
];
interface Group {
  label: string;
  items: (string | { special: Special })[];
}

const TABS: { id: RibbonTab; label: string; groups: Group[] }[] = [
  {
    id: "draw",
    label: "Draw",
    groups: [
      { label: "Transistors", items: ["nmos", "pmos", { special: "devices" }] },
      { label: "Passives", items: ["res", "cap", "ind"] },
      // Current sources and the piecewise-linear source are in the All Sources menu, so the tab fits one row.
      { label: "Sources", items: ["pulse", "dc", "sine", { special: "sources" }] },
      { label: "Power", items: ["vdd", "gnd"] },
      { label: "Connect", items: ["wire", "label", "in", "out"] },
      { label: "Hierarchy", items: [{ special: "blocks" }, "new-cell"] },
    ],
  },
  {
    id: "edit",
    label: "Edit",
    groups: [
      { label: "Tool", items: ["select"] },
      { label: "Clipboard", items: ["copy", "paste", "duplicate"] },
      { label: "Arrange", items: ["rotate", "flip"] },
      { label: "Selection", items: ["all", "delete"] },
      { label: "History", items: ["undo", "redo"] },
      { label: "Versions", items: ["compare", "keep-version"] },
    ],
  },
  {
    id: "simulate",
    label: "Simulate",
    groups: [
      { label: "Run", items: ["simulate", "autorun"] },
      { label: "Setup", items: ["sim-setup", { special: "corner" }] },
      { label: "Analyses", items: ["sim-dc", "sim-ac", "sim-noise", "sim-sweep", "sim-mc", "sim-options"] },
      { label: "Results", items: ["probe", "waves", "checks"] },
      { label: "Specs", items: ["specs-run", "specs"] },
      { label: "Inspect", items: ["netlist"] },
    ],
  },
  {
    id: "view",
    label: "View",
    groups: [
      { label: "Zoom", items: ["fit", "zoom-in", "zoom-out"] },
      { label: "Show", items: ["grid", "browser", "bottom"] },
      // One menu for everything about the operating point, so the tab stays one row.
      { label: "Annotate", items: [{ special: "annotate" }] },
      { label: "Appearance", items: ["theme"] },
    ],
  },
  {
    id: "export",
    label: "Export",
    groups: [
      { label: "Schematic", items: ["export-spice", "export-xschem"] },
      { label: "Waveforms", items: ["export-png", "export-csv"] },
      { label: "Together", items: ["share"] },
    ],
  },
  { id: "help", label: "Help", groups: [{ label: "Learn", items: ["tutorial", "shortcuts"] }, { label: "Latchworks", items: ["about"] }] },
];

function Button({ id }: { id: string }) {
  const c = command(id);
  const tool = useApp((s) => s.tool);
  const flags = useApp((s) => `${s.autoRun}|${s.grid}|${s.browserOpen}|${s.bottomOpen}|${s.tutorial}|${s.sharedUndo ? s.sharedUndo.undo : s.past.length > 0}|${s.sharedUndo ? s.sharedUndo.redo : s.future.length > 0}|${s.selection.parts.length + s.selection.wires.length > 0}|${!!s.clip}|${s.sim.status}`);
  const [autoRun, grid, browser, bottom, tutorial, canUndo, canRedo, hasSel, hasClip, simStatus] = flags.split("|");
  const pdk = derived()?.env.pdk;
  const placing = tool.type === "place" ? tool.proto : null;

  const active =
    (id === "select" && tool.type === "select") ||
    (id === "wire" && tool.type === "wire") ||
    (id === "probe" && tool.type === "probe") ||
    (id === "nmos" && placing?.kind === "device" && placing.device === pdk?.defaultDevices.nmos) ||
    (id === "pmos" && placing?.kind === "device" && placing.device === pdk?.defaultDevices.pmos) ||
    (id === "pulse" && placing?.kind === "vsource" && placing.wave?.type === "pulse") ||
    (id === "dc" && placing?.kind === "vsource" && placing.wave?.type === "dc") ||
    (id === "sine" && placing?.kind === "vsource" && placing.wave?.type === "sine") ||
    ((id === "res" || id === "cap" || id === "ind") && placing?.kind === id) ||
    (id === "vdd" && placing?.kind === "vdd") ||
    (id === "gnd" && placing?.kind === "gnd") ||
    (id === "label" && placing?.kind === "label") ||
    (id === "in" && placing?.kind === "pin" && placing.dir === "in") ||
    (id === "out" && placing?.kind === "pin" && placing.dir === "out") ||
    (id === "autorun" && autoRun === "true") ||
    (id === "grid" && grid === "true") ||
    (id === "browser" && browser === "true") ||
    (id === "bottom" && bottom === "true") ||
    (id === "tutorial" && tutorial === "true");
  const disabled =
    (id === "undo" && canUndo !== "true") ||
    (id === "redo" && canRedo !== "true") ||
    (id === "paste" && hasClip !== "true") ||
    (["copy", "duplicate", "delete"].includes(id) && hasSel !== "true") ||
    (["rotate", "flip"].includes(id) && hasSel !== "true" && !placing);
  // While a simulation runs, Simulate is the Stop control.
  const stop = id === "simulate" && simStatus === "running";

  return (
    <button
      className={`rb-btn${active ? " on" : ""}${id === "simulate" ? " run" : ""}${stop ? " stop" : ""}`}
      data-tut-id={`rb-${id}`}
      disabled={disabled}
      aria-pressed={active || undefined}
      title={stop ? "Stop the simulation" : `${c.label}${c.keys ? `  (${c.keys})` : ""}${c.hint ? `\n${c.hint}` : ""}`}
      onClick={stop ? () => actions.stopSimulation() : c.run}
    >
      <Icon name={stop ? "halt" : (c.icon ?? "about")} />
      <span>{stop ? "Stop" : c.short}</span>
    </button>
  );
}

function Devices() {
  const tool = useApp((s) => s.tool);
  const pdk = derived()?.env.pdk;
  if (!pdk) return null;
  const placing = tool.type === "place" ? tool.proto.device : undefined;
  return (
    <Dropdown className="rb-btn" title={`Every device in ${pdk.manifest.name}: transistors, resistors, capacitors, diodes`} button={<><Icon name="chip" /><span>All Devices <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <div className="menu-scroll">
          {DEVICE_GROUPS.map((group) => {
            const devices = pdk.devices.filter((dev) => group.kinds.includes(dev.kind));
            if (devices.length === 0) return null;
            return (
              <div key={group.title}>
                <p className="menu-title">{group.title} · {pdk.manifest.name}</p>
                {devices.map((dev) => (
                  <button key={dev.id} role="menuitem" title={dev.description} className={placing === dev.id ? "on" : ""} onClick={() => (startPlacing(deviceProto(dev)), close())}>
                    <Icon name={DEVICE_ICON[dev.kind]} size={18} />
                    <span className="menu-two"><b>{dev.label}</b><small>{dev.description}</small></span>
                  </button>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </Dropdown>
  );
}

function Sources() {
  const items: [string, string[]][] = [["Voltage sources", ["dc", "pulse", "sine", "pwl"]], ["Current sources", ["idc", "ipulse", "isine", "ipwl"]]];
  return (
    <Dropdown className="rb-btn" title="Every kind of voltage and current source" button={<><Icon name="pwl" /><span>All Sources <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <>
          {items.map(([title, ids]) => (
            <div key={title}>
              <p className="menu-title">{title}</p>
              {ids.map((id) => {
                const c = command(id);
                return (
                  <button key={id} role="menuitem" onClick={() => (c.run(), close())}>
                    <Icon name={c.icon ?? "dc"} size={18} />
                    <span className="menu-two"><b>{c.label}</b><small>{c.hint}</small></span>
                  </button>
                );
              })}
            </div>
          ))}
        </>
      )}
    </Dropdown>
  );
}

function Blocks() {
  const project = useApp((s) => s.project);
  useApp((s) => s.cellId);
  const d = derived();
  if (!d || !project) return null;
  const blocks = project.cells.filter((c) => canUseAsBlock(d.cell, c, d.env));
  return (
    <Dropdown className="rb-btn" title="Place another schematic of this project as a block" button={<><Icon name="block" /><span>Insert Block <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <>
          <p className="menu-title">Schematics with pins</p>
          {blocks.map((c) => (
            <button key={c.id} role="menuitem" onClick={() => (startPlacing({ kind: "block", cell: c.id, rot: 0, flip: false }), close())}>
              <Icon name="block" size={18} />
              <span className="menu-two"><b>{c.name}</b><small>{cellPorts(c).map((p) => p.name).join(", ")}</small></span>
            </button>
          ))}
          {blocks.length === 0 && <p className="menu-note">Nothing to insert yet. Any other schematic that has input or output pins appears here, with a symbol made for you.</p>}
        </>
      )}
    </Dropdown>
  );
}

function Corner() {
  const project = useApp((s) => s.project);
  const pdk = derived()?.env.pdk;
  if (!project || !pdk) return null;
  const corners = pdk.simulator.ngspice.corners;
  return (
    <Dropdown className="rb-btn" title="Process corner: how fast or slow the manufactured transistors turn out" button={<><Icon name="corner" /><span>{corners[project.corner]?.label ?? "Corner"} <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <>
          <p className="menu-title">Process corner</p>
          {Object.entries(corners).map(([k, c]) => (
            <button key={k} role="menuitem" className={k === project.corner ? "on" : ""} onClick={() => (actions.setCorner(k), close())}>
              <span className="menu-check">{k === project.corner && <Icon name="check" size={12} />}</span>
              {c.label}
            </button>
          ))}
        </>
      )}
    </Dropdown>
  );
}


export function Ribbon() {
  const tab = useApp((s) => s.ribbonTab);
  const current = TABS.find((t) => t.id === tab) ?? TABS[0];
  return (
    <div className="ribbon">
      <Dropdown className="workspace" title="Workspace" button={<><Icon name="schematic" size={26} /><b>Schematic</b><small>Workspace <Icon name="down" size={9} /></small></>}>
        {() => (
          <>
            <p className="menu-title">Workspaces</p>
            <button role="menuitem" className="on"><span className="menu-check"><Icon name="check" size={12} /></span>Schematic and simulation</button>
            <button role="menuitem" disabled><span className="menu-check" />Layout (planned)</button>
            <button role="menuitem" disabled><span className="menu-check" />Digital flow (planned)</button>
          </>
        )}
      </Dropdown>
      <div className="rb-main">
        <div className="rb-tabs" role="tablist">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={t.id === tab} className={`rb-tab${t.id === tab ? " on" : ""}`} onClick={() => useApp.setState({ ribbonTab: t.id })}>{t.label}</button>
          ))}
          <span className="spacer" />
          <button className="rb-search" title="Search commands (Ctrl+K)" onClick={() => useApp.setState({ modal: "commands" })}>
            <Icon name="search" size={13} /> Search commands <kbd>Ctrl K</kbd>
          </button>
        </div>
        <div className="rb-groups" role="tabpanel">
          {current.groups.map((g) => (
            <div className="rb-group" key={g.label}>
              <div className="rb-items">
                {g.items.map((it) =>
                  typeof it === "string" ? <Button key={it} id={it} /> : it.special === "devices" ? <Devices key="devices" /> : it.special === "sources" ? <Sources key="sources" /> : it.special === "blocks" ? <Blocks key="blocks" /> : it.special === "annotate" ? <AnnotateMenu key="annotate" /> : <Corner key="corner" />,
                )}
              </div>
              <div className="rb-label">{g.label}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
