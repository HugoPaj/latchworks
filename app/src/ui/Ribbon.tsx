// The ribbon: every function of the editor, grouped by task, with names under the icons.
// Buttons are views of the command list in shortcuts.ts, so the ribbon, the keyboard and
// the command search always agree.

import { deviceSignoff } from "../../../core/device-offer.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { canUseAsBlock } from "../../../core/model/edit.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import type { DeviceKind } from "../../../core/pdk.ts";
import { command, deviceProto, startPlacing } from "../shortcuts.ts";
import { actions, derived, pdkOf, useApp, type RibbonTab } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { AnnotateMenu } from "./OperatingPoint.tsx";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { LAYOUT_NO_LAYOUT_OK, layoutButtonMask } from "./ribbon-state.ts";
import { useDigitalFlow } from "./digital-bridge.ts";
import { LAYER, layerTitle, type LayerName } from "../../../core/layout.ts";
import { VIA_LAYERS } from "../../../core/layout-edit.ts";
import { useCollab } from "../collab/session.ts";
import { sourceDiff, useLayoutXl } from "../model/layout-xl-store.ts";

type Special =
  | "devices"
  | "sources"
  | "analog"
  | "blocks"
  | "corner"
  | "annotate"
  | "more-analyses"
  | "sim-tools"
  | "layout-options"
  | "layout-shapes"
  | "layout-insert"
  | "layout-clear"
  | "layout-align";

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

const HELP_TAB: { id: RibbonTab; label: string; groups: Group[] } = { id: "help", label: "Help", groups: [{ label: "Learn", items: ["tutorial", "shortcuts"] }, { label: "Latchworks", items: ["addons", "about"] }] };

const TABS: { id: RibbonTab; label: string; groups: Group[] }[] = [
  {
    id: "draw",
    label: "Draw",
    groups: [
      { label: "Transistors", items: ["nmos", "pmos", { special: "devices" }] },
      { label: "Passives", items: ["res", "cap", "ind"] },
      // Current sources and the piecewise-linear source are in the All Sources menu, so the tab fits one row.
      { label: "Sources", items: ["pulse", "dc", "sine", { special: "sources" }] },
      { label: "Analog", items: [{ special: "analog" }] },
      { label: "Power", items: ["vdd", "gnd"] },
      // No-connect, the symbol editor and templates are in the Insert block menu, so the tab fits one row.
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
      { label: "Versions", items: ["compare", "keep-version"] },
      { label: "Review", items: ["comment-add", "comments"] },
    ],
  },
  {
    id: "simulate",
    label: "Simulate",
    groups: [
      { label: "Run", items: ["simulate", "autorun", "jobs"] },
      { label: "Setup", items: ["sim-setup", "sim-vars", { special: "corner" }, { special: "more-analyses" }] },
      { label: "Results", items: ["probe", "waves", "checks", "run-history"] },
      { label: "Specs", items: ["specs-run", "specs"] },
      { label: "Tools", items: [{ special: "sim-tools" }] },
    ],
  },
  {
    id: "view",
    label: "View",
    groups: [
      { label: "Zoom", items: ["fit", "zoom-box", "zoom-in", "zoom-out"] },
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
      { label: "Import", items: ["import-xschem", "import-subckt", "pdk-tools"] },
      { label: "Schematic", items: ["export-spice", "export-xschem", "export-svg", "print-schematic"] },
      { label: "Tapeout", items: ["tapeout"] },
      { label: "Waveforms", items: ["export-png", "export-csv"] },
    ],
  },
  HELP_TAB,
];

/** Tabs for the layout workspace: nothing here draws schematics. */
const LAYOUT_TABS: { id: RibbonTab; label: string; groups: Group[] }[] = [
  {
    id: "layout",
    label: "Layout",
    groups: [
      { label: "Generate", items: ["lay-generate", "lay-eco", { special: "layout-options" }] },
      { label: "Tools", items: ["lay-select", "lay-move", "lay-route", "lay-route-mode", "lay-ruler"] },
      { label: "Draw", items: ["lay-rect", "lay-path", "lay-via", { special: "layout-shapes" }] },
      { label: "Insert", items: ["lay-tap", { special: "layout-insert" }] },
      { label: "Arrange", items: ["lay-rotate", "lay-flip"] },
      { label: "View", items: ["lay-fit", "lay-zoombox", "lay-ratsnest", "lay-marknet", { special: "layout-clear" }] },
    ],
  },
  {
    id: "edit",
    label: "Edit",
    groups: [
      { label: "Modify", items: ["lay-stretch", "lay-chop", "lay-merge", "lay-delete"] },
      { label: "Copy", items: ["lay-copy", "lay-paste", "lay-duplicate", "lay-array"] },
      { label: "Align", items: [{ special: "layout-align" }] },
      { label: "Script", items: ["lay-script"] },
    ],
  },
  {
    id: "verify",
    label: "Verify",
    groups: [
      { label: "Verify", items: ["lay-drc", "lay-lvs", "lay-density", "lay-signoff"] },
      { label: "PEX", items: ["lay-pex", "lay-heatmaps", "lay-post-specs"] },
      { label: "Chip", items: ["lay-padring", "lay-harness", "lay-padring-remove", "lay-fill", "lay-unfill"] },
      { label: "Panel", items: ["lay-panel", "comments"] },
    ],
  },
  {
    id: "layout-export",
    label: "Export",
    groups: [
      { label: "Layout", items: ["lay-gds", "lay-oasis", "lay-import-gds"] },
      { label: "Schematic", items: ["lay-split", "to-schematic"] },
    ],
  },
  HELP_TAB,
];

/** Tabs for the digital (RTL to GDS) workspace. */
const DIGITAL_TABS: { id: RibbonTab; label: string; groups: Group[] }[] = [
  {
    id: "flow",
    label: "Flow",
    groups: [
      { label: "Run", items: ["dig-run"] },
      { label: "Output", items: ["dig-gds", "dig-netlist"] },
      { label: "Schematic", items: ["to-schematic"] },
    ],
  },
  HELP_TAB,
];

const TABS_BY_WORKSPACE = { schematic: TABS, layout: LAYOUT_TABS, digital: DIGITAL_TABS };

type AppState = ReturnType<typeof useApp.getState>;

function appButtonMask(s: AppState, id: string): number {
  const tool = s.tool;
  const placing = tool.type === "place" ? tool.proto : null;
  let active = false;
  switch (id) {
    case "select": active = tool.type === "select"; break;
    case "wire": active = tool.type === "wire"; break;
    case "probe": active = tool.type === "probe"; break;
    case "nmos": active = placing?.kind === "device" && placing.device === pdkOf(s.project, s.pdks)?.defaultDevices.nmos; break;
    case "pmos": active = placing?.kind === "device" && placing.device === pdkOf(s.project, s.pdks)?.defaultDevices.pmos; break;
    case "pulse": active = placing?.kind === "vsource" && placing.wave?.type === "pulse"; break;
    case "dc": active = placing?.kind === "vsource" && placing.wave?.type === "dc"; break;
    case "sine": active = placing?.kind === "vsource" && placing.wave?.type === "sine"; break;
    case "res":
    case "cap":
    case "ind":
    case "vdd":
    case "gnd":
    case "label": active = placing?.kind === id; break;
    case "in": active = placing?.kind === "pin" && placing.dir === "in"; break;
    case "out": active = placing?.kind === "pin" && placing.dir === "out"; break;
    case "autorun": active = s.autoRun; break;
    case "grid": active = s.grid; break;
    case "browser": active = s.browserOpen; break;
    case "bottom": active = s.bottomOpen; break;
    case "tutorial": active = s.tutorial; break;
  }
  let disabled = false;
  switch (id) {
    case "undo": disabled = !(s.sharedUndo ? s.sharedUndo.undo : s.past.length > 0); break;
    case "redo": disabled = !(s.sharedUndo ? s.sharedUndo.redo : s.future.length > 0); break;
    case "paste": disabled = !s.clip; break;
    case "copy":
    case "duplicate":
    case "delete": disabled = s.selection.parts.length + s.selection.wires.length === 0; break;
    case "rotate":
    case "flip": disabled = s.selection.parts.length + s.selection.wires.length === 0 && !placing; break;
  }
  const stop = id === "simulate" && s.sim.status === "running";
  return (active ? 1 : 0) | (disabled ? 2 : 0) | (stop ? 4 : 0);
}

function ButtonView({ id, active, disabled, stop, busy, badge }: { id: string; active: boolean; disabled: boolean; stop?: boolean; busy?: boolean; badge?: string }) {
  const c = command(id);
  return (
    <button
      className={`rb-btn${active ? " on" : ""}${id === "simulate" ? " run" : ""}${stop ? " stop" : ""}`}
      data-tut-id={`rb-${id}`}
      disabled={disabled}
      aria-pressed={active || undefined}
      title={stop ? "Stop the simulation" : `${c.label}${c.keys ? `  (${c.keys})` : ""}${c.hint ? `\n${c.hint}` : ""}${badge ? `\n${badge}` : ""}`}
      onClick={stop ? () => actions.stopSimulation() : c.run}
    >
      <Icon name={stop ? "halt" : (c.icon ?? "about")} size={22} />
      <span>{stop ? "Stop" : busy ? "Running…" : c.short}{badge ? <i className="si-eco-badge" aria-label={badge} /> : null}</span>
    </button>
  );
}

function LayoutButton({ id }: { id: string }) {
  const cellId = useApp((s) => (LAYOUT_NO_LAYOUT_OK.has(id) ? "" : s.cellId));
  const descended = useApp((s) => (id === "lay-return" ? s.hierarchyStack.length > 0 : false));
  const mask = useLayout((l) => layoutButtonMask(l, id, cellId, descended));
  return <ButtonView id={id} active={(mask & 1) !== 0} disabled={(mask & 2) !== 0} />;
}

/** Update from schematic: enabled, with a badge, while the layout and its schematic differ. */
function EcoButton() {
  const cell = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId) ?? null);
  const layout = useLayout((l) => (cell ? l.layouts[cell.id] ?? null : null));
  const diff = layout && cell ? sourceDiff(layout, cell) : null;
  const out = !!diff && !diff.inSync;
  return <ButtonView id="lay-eco" active={false} disabled={!out} badge={out ? `Out of sync: ${diff!.summary}` : undefined} />;
}

function InspectorButton() {
  const cellId = useApp((s) => s.cellId);
  const open = useLayoutXl((s) => s.inspectorOpen);
  const has = useLayout((l) => !!l.layouts[cellId]);
  return <ButtonView id="lay-inspector" active={open} disabled={!has} />;
}

function DigitalButton({ id }: { id: string }) {
  const mask = useDigitalFlow((d) => {
    const busy = id === "dig-run" && d.busy;
    const disabled = id === "dig-run" ? d.busy || !d.run : !d.hasResult;
    return (busy ? 1 : 0) | (disabled ? 2 : 0);
  });
  return <ButtonView id={id} active={false} disabled={(mask & 2) !== 0} busy={(mask & 1) !== 0} />;
}

function ReviewModeButton() {
  const reviewOn = useCollab((c) => c.review);
  return <ButtonView id="review-mode" active={reviewOn} disabled={false} />;
}

function AppButton({ id }: { id: string }) {
  const mask = useApp((s) => appButtonMask(s, id));
  return <ButtonView id={id} active={(mask & 1) !== 0} disabled={(mask & 2) !== 0} stop={(mask & 4) !== 0} />;
}

function Button({ id }: { id: string }) {
  if (id === "lay-eco") return <EcoButton />;
  if (id === "lay-inspector") return <InspectorButton />;
  if (id.startsWith("lay-")) return <LayoutButton id={id} />;
  if (id.startsWith("dig-")) return <DigitalButton id={id} />;
  if (id === "review-mode") return <ReviewModeButton />;
  return <AppButton id={id} />;
}

function Devices() {
  const pdk = useApp((s) => pdkOf(s.project, s.pdks));
  if (!pdk) return null;
  return (
    <Dropdown className="rb-btn" title={`Every device in ${pdk.manifest.name}: transistors, resistors, capacitors, diodes`} button={<><Icon name="chip" size={22} /><span>All devices <Icon name="down" size={10} /></span></>}>
      {(close) => {
        const tool = useApp.getState().tool;
        const placing = tool.type === "place" ? tool.proto.device : undefined;
        return (
          <div className="menu-scroll">
            {DEVICE_GROUPS.map((group) => {
              const devices = pdk.devices.filter((dev) => group.kinds.includes(dev.kind));
              if (devices.length === 0) return null;
              return (
                <div key={group.title}>
                  <p className="menu-title">{group.title} · {pdk.manifest.name}</p>
                  {devices.map((dev) => {
                    // A device the package does not sign off carries a visible mark, with the reason on hover and in the line below.
                    const so = deviceSignoff(pdk, dev.id);
                    return (
                      <button key={dev.id} role="menuitem" data-device={dev.id} data-signoff={so.ready ? "ready" : "not-ready"} title={so.note ? `${dev.description}\n\n${so.ready ? "" : "Not sign-off ready: "}${so.note}` : dev.description} className={placing === dev.id ? "on" : ""} onClick={() => (startPlacing(deviceProto(dev)), close())}>
                        <Icon name={DEVICE_ICON[dev.kind]} size={18} />
                        <span className="menu-two">
                          <b>{dev.label}{!so.ready && <span className="signoff-mark" data-signoff-mark>not sign-off ready</span>}</b>
                          <small>{dev.description}</small>
                          {!so.ready && so.note && <small className="signoff-why" data-signoff-why>{so.note}</small>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        );
      }}
    </Dropdown>
  );
}

function Sources() {
  const items: [string, string[]][] = [["Voltage sources", ["dc", "pulse", "sine", "pwl"]], ["Current sources", ["idc", "ipulse", "isine", "ipwl"]]];
  return (
    <Dropdown className="rb-btn" title="Every kind of voltage and current source" button={<><Icon name="pwl" size={22} /><span>All sources <Icon name="down" size={10} /></span></>}>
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

function AnalogRf() {
  const groups: [string, string[]][] = [
    ["Probes & RF", ["iprobe", "port", "tline", "balun", "sparam", "mutual"]],
    ["Controlled sources", ["vcvs", "vccs", "ccvs", "cccs"]],
    ["Behavioral & Mixed-Signal", ["bsource", "vswitch", "opamp", "verilog"]],
  ];
  return (
    <Dropdown className="rb-btn" title="Controlled sources, behavioral blocks, stability & RF primitives, Verilog co-sim" button={<><Icon name="opamp" size={22} /><span>Analog / RF <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <div className="menu-scroll">
          {groups.map(([title, ids]) => (
            <div key={title}>
              <p className="menu-title">{title}</p>
              {ids.map((id) => {
                const c = command(id);
                return (
                  <button key={id} role="menuitem" onClick={() => (c.run(), close())}>
                    <Icon name={c.icon ?? "opamp"} size={18} />
                    <span className="menu-two"><b>{c.label}</b><small>{c.hint}</small></span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </Dropdown>
  );
}

function Blocks() {
  const ready = useApp((s) => !!s.project && !!pdkOf(s.project, s.pdks));
  if (!ready) return null;
  return (
    <Dropdown className="rb-btn" title="Place another schematic or imported SPICE .subckt as a block" button={<><Icon name="block" size={22} /><span>Insert block <Icon name="down" size={10} /></span></>}>
      {(close) => {
        const project = useApp.getState().project;
        const d = derived();
        if (!d || !project) return null;
        const blocks = project.cells.filter((c) => canUseAsBlock(d.cell, c, d.env));
        const libs = project.libraries ?? [];
        return (
          <div className="menu-scroll">
            <p className="menu-title">Schematics with pins</p>
            {blocks.map((c) => (
              <button key={c.id} role="menuitem" onClick={() => (startPlacing({ kind: "block", cell: c.id, rot: 0, flip: false }), close())}>
                <Icon name="block" size={18} />
                <span className="menu-two"><b>{c.name}</b><small>{cellPorts(c).map((p) => p.name).join(", ")}</small></span>
              </button>
            ))}
            {blocks.length === 0 && <p className="menu-note">Any other schematic with pins appears here.</p>}
            {libs.length > 0 && (
              <>
                <p className="menu-title">Imported SPICE .subckt libraries</p>
                {libs.map((lib) => (
                  <button key={lib.id} role="menuitem" onClick={() => (startPlacing({ kind: "extsubckt", subcktId: lib.id, rot: 0, flip: false }), close())}>
                    <Icon name="block" size={18} />
                    <span className="menu-two"><b>{lib.name}</b><small>{lib.ports.join(", ")}</small></span>
                  </button>
                ))}
              </>
            )}
            <p className="menu-title">Special pins</p>
            {(["inout", "pwrpin", "gndpin", "noconn"] as const).map((id) => {
              const c = command(id);
              return (
                <button key={id} role="menuitem" onClick={() => (c.run(), close())}>
                  <Icon name={c.icon ?? "pinIn"} size={18} />
                  <span className="menu-two"><b>{c.label}</b><small>{c.hint}</small></span>
                </button>
              );
            })}
            <p className="menu-title">This cell</p>
            {(["edit-symbol", "templates"] as const).map((id) => {
              const c = command(id);
              return (
                <button key={id} role="menuitem" onClick={() => (c.run(), close())}>
                  <Icon name={c.icon ?? "block"} size={18} />
                  <span className="menu-two"><b>{c.label}</b><small>{c.hint}</small></span>
                </button>
              );
            })}
          </div>
        );
      }}
    </Dropdown>
  );
}

function CommandMenuItem({ id, close, compact }: { id: string; close: () => void; compact?: boolean }) {
  const c = command(id);
  const cellId = useApp((s) => (id === "lay-return" || LAYOUT_NO_LAYOUT_OK.has(id) ? "" : s.cellId));
  const descended = useApp((s) => (id === "lay-return" ? s.hierarchyStack.length > 0 : false));
  const mask = useLayout((l) => (id.startsWith("lay-") ? layoutButtonMask(l, id, cellId, descended) : 0));
  const disabled = (mask & 2) !== 0;
  return (
    <button key={id} role="menuitem" data-tut-id={`rb-${id}`} disabled={disabled} onClick={() => (c.run(), close())}>
      <Icon name={c.icon ?? "about"} size={18} />
      {compact ? (
        <span className="menu-grow">{c.short}</span>
      ) : (
        <span className="menu-two"><b>{c.label}</b>{c.hint && <small>{c.hint}</small>}</span>
      )}
      {c.keys && <kbd>{c.keys}</kbd>}
    </button>
  );
}

function MoreAnalyses() {
  return (
    <Dropdown className="rb-btn" tutId="rb-more-analyses" title="DC, AC, noise, sweep, stability, S-parameters, harmonic balance, pole-zero and Monte Carlo" button={<><Icon name="simMc" size={22} /><span>Analyses <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <div className="menu-scroll">
          <p className="menu-title">Analyses</p>
          {(["sim-dc", "sim-ac", "sim-noise", "sim-sweep", "sim-stb", "sim-sp", "sim-hb", "sim-pz", "sim-mc", "sim-options"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
        </div>
      )}
    </Dropdown>
  );
}

function SimTools() {
  return (
    <Dropdown className="rb-btn" tutId="rb-sim-tools" title="Sizing, impedance matching, optimizer, lint and SPICE netlist" button={<><Icon name="opPoint" size={22} /><span>Tools <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <>
          <p className="menu-title">Design &amp; Inspect</p>
          {(["gmid", "rf-sizing", "rf-match", "verification", "netlist"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
        </>
      )}
    </Dropdown>
  );
}

function Corner() {
  const corner = useApp((s) => s.project?.corner);
  const pdk = useApp((s) => pdkOf(s.project, s.pdks));
  if (!corner || !pdk) return null;
  const corners = pdk.simulator.ngspice.corners;
  return (
    <Dropdown className="rb-btn" title="Process corner: how fast or slow the manufactured transistors turn out" button={<><Icon name="corner" size={22} /><span>{corners[corner]?.label ?? "Corner"} <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <>
          <p className="menu-title">Process corner</p>
          {Object.entries(corners).map(([k, c]) => (
            <button key={k} role="menuitem" className={k === corner ? "on" : ""} onClick={() => (actions.setCorner(k), close())}>
              <span className="menu-check">{k === corner && <Icon name="check" size={12} />}</span>
              {c.label}
            </button>
          ))}
        </>
      )}
    </Dropdown>
  );
}

/** How Generate lays out the schematic. Toggles keep the menu open so several can be set. */
function LayoutOptions() {
  const gen = useLayout((s) => s.gen);
  const check = (on: boolean) => <span className="menu-check">{on && <Icon name="check" size={12} />}</span>;
  return (
    <Dropdown className="rb-btn" title="How Generate lays out the schematic" button={<><Icon name="setup" size={22} /><span>Options <Icon name="down" size={10} /></span></>}>
      {() => (
        <>
          <p className="menu-title">Generate</p>
          <button role="menuitemcheckbox" aria-checked={gen.addDummies} onClick={() => layoutActions.setGen({ addDummies: !gen.addDummies })}>{check(gen.addDummies)}Dummy fingers</button>
          <button role="menuitemcheckbox" aria-checked={gen.guardRings} onClick={() => layoutActions.setGen({ guardRings: !gen.guardRings })}>{check(gen.guardRings)}Guard rings</button>
          <button role="menuitemcheckbox" aria-checked={gen.bodyTies !== false} onClick={() => layoutActions.setGen({ bodyTies: gen.bodyTies === false })}>{check(gen.bodyTies !== false)}Body ties</button>
          <hr />
          <p className="menu-title">Routing</p>
          {([["full", "Full", "Every net routed in the metal-3 channel"], ["no-channel", "Channel off", "Each device's metal-2 risers to the access edge; the nets stay on the ratsnest"], ["devices-only", "Devices only", "The devices placed with their terminal pads, nothing wired between them; every net stays on the ratsnest"]] as const).map(([v, label, tip]) => {
            const on = (gen.wiring ?? (gen.route ? "full" : "no-channel")) === v;
            return <button key={v} role="menuitemradio" aria-checked={on} title={tip} onClick={() => layoutActions.setGen({ wiring: v, route: v === "full" })}>{check(on)}{label}</button>;
          })}
          <hr />
          <p className="menu-title">Diffusion</p>
          {([["shared", "Shared (abutted)", "A device's fingers, and a matched pair's common source, share their diffusion"], ["per-device", "One island per transistor", "No transistor shares diffusion with another"], ["per-finger", "One island per finger", "Every finger on its own contacted island at the diffusion spacing"]] as const).map(([v, label, tip]) => (
            <button key={v} role="menuitemradio" aria-checked={(gen.diffusion ?? "shared") === v} title={tip} onClick={() => layoutActions.setGen({ diffusion: v })}>{check((gen.diffusion ?? "shared") === v)}{label}</button>
          ))}
          <hr />
          <p className="menu-title">Floorplan</p>
          {([["row", "One row"], ["2d-rows", "PMOS over NMOS"], ["symmetric", "Symmetric (pairs mirrored)"]] as const).map(([v, label]) => (
            <button key={v} role="menuitemradio" aria-checked={(gen.floorplan ?? "row") === v} onClick={() => layoutActions.setGen({ floorplan: v })}>{check((gen.floorplan ?? "row") === v)}{label}</button>
          ))}
          <button role="menuitemcheckbox" aria-checked={gen.placement !== "schematic"} title="Order and mirror the devices for the fewest channel tracks and the shortest wires; off keeps the schematic's order" onClick={() => layoutActions.setGen({ placement: gen.placement === "schematic" ? "optimized" : "schematic" })}>{check(gen.placement !== "schematic")}Optimise placement</button>
          <hr />
          <p className="menu-title">Matched pairs</p>
          {([[false, "None"], ["common-centroid", "Common centroid"], ["interdigitated", "Interdigitated"]] as const).map(([v, label]) => (
            <button key={label} role="menuitemradio" aria-checked={gen.matchPairs === v} onClick={() => layoutActions.setGen({ matchPairs: v })}>{check(gen.matchPairs === v)}{label}</button>
          ))}
        </>
      )}
    </Dropdown>
  );
}

/** Polygon, Pin, Label, and Via & Path options. */
function LayoutShapes() {
  const draw = useLayout((s) => s.draw);
  const pdk = derived()?.env.pdk;
  const check = (on: boolean) => <span className="menu-check">{on && <Icon name="check" size={12} />}</span>;
  const name = (l: LayerName) => (pdk ? layerTitle(pdk, l) : LAYER[l].label);
  return (
    <Dropdown className="rb-btn" title="Polygon, Pin, Label, and Via & Path options" button={<><Icon name="polygon" size={22} /><span>More <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <div className="menu-scroll" data-layout="draw-options">
          <p className="menu-title">Shapes &amp; Pins</p>
          {(["lay-polygon", "lay-pin", "lay-label"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
          <hr />
          <p className="menu-title">Via from</p>
          {VIA_LAYERS.slice(0, -1).map((l) => (
            <button key={`f${l}`} role="menuitemradio" aria-checked={draw.viaFrom === l} onClick={() => layoutActions.setDraw({ viaFrom: l, ...(VIA_LAYERS.indexOf(draw.viaTo) <= VIA_LAYERS.indexOf(l) ? { viaTo: VIA_LAYERS[VIA_LAYERS.indexOf(l) + 1] === "POLY" ? "MET1" : VIA_LAYERS[VIA_LAYERS.indexOf(l) + 1] } : {}) })}>{check(draw.viaFrom === l)}{name(l)}</button>
          ))}
          <hr />
          <p className="menu-title">Via to</p>
          {VIA_LAYERS.slice(2).map((l) => (
            <button key={`t${l}`} role="menuitemradio" aria-checked={draw.viaTo === l} disabled={VIA_LAYERS.indexOf(l) <= VIA_LAYERS.indexOf(draw.viaFrom)} onClick={() => layoutActions.setDraw({ viaTo: l })}>{check(draw.viaTo === l)}{name(l)}</button>
          ))}
          <hr />
          <p className="menu-title">Path width</p>
          {[1, 2, 3, 5].map((k) => (
            <button key={k} role="menuitemradio" aria-checked={draw.pathScale === k} onClick={() => layoutActions.setDraw({ pathScale: k })}>{check(draw.pathScale === k)}{k === 1 ? "Minimum width of the layer" : `${k} x the minimum width`}</button>
          ))}
        </div>
      )}
    </Dropdown>
  );
}

/** Hierarchy and Chip & RF insertion menu. */
function LayoutInsert() {
  return (
    <Dropdown className="rb-btn" title="Place sub-cells, descend/return, taps, pad ring, RF passives and probe frames" button={<><Icon name="block" size={22} /><span>Insert <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <div className="menu-scroll">
          <p className="menu-title">Hierarchy</p>
          {(["lay-place-cell", "lay-descend", "lay-return", "lay-update-placed"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
          <hr />
          <p className="menu-title">Taps</p>
          {(["lay-tap", "lay-body-taps", "lay-route-open"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
          <hr />
          <p className="menu-title">Chip &amp; RF</p>
          {(["lay-padring", "lay-harness", "lay-rf-device", "lay-rf-probe"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
        </div>
      )}
    </Dropdown>
  );
}

/** Clear marked nets and rulers. */
function LayoutClear() {
  return (
    <Dropdown className="rb-btn" title="Clear marked nets or rulers" button={<><Icon name="trash" size={22} /><span>Clear <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <>
          <p className="menu-title">Clear</p>
          {(["lay-clear-marks", "lay-clear-rulers"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} compact />
          ))}
        </>
      )}
    </Dropdown>
  );
}

/** Align and distribute menu. */
function LayoutAlign() {
  return (
    <Dropdown className="rb-btn" tutId="rb-layout-align" title="Align or distribute selected items" button={<><Icon name="alignLeft" size={22} /><span>Align <Icon name="down" size={10} /></span></>}>
      {(close) => (
        <div className="menu-scroll">
          <p className="menu-title">Align</p>
          {(["lay-align-left", "lay-align-hcenter", "lay-align-right", "lay-align-top", "lay-align-vcenter", "lay-align-bottom"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} compact />
          ))}
          <hr />
          <p className="menu-title">Distribute</p>
          {(["lay-distribute-x", "lay-distribute-y"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} compact />
          ))}
        </div>
      )}
    </Dropdown>
  );
}

/**
 * Keeps the ribbon on one row at any window width, giving up as little as possible at each
 * step (after SolidCraft's ribbon): buttons tighten; then, one at a time, the last button of
 * the group showing the most buttons folds into that group's drop-down; a group showing a
 * single button folds whole. Only when every group is folded do the last groups move into
 * the "More" flyout. Each step frees about one button, so no large gap opens up.
 */
function useRibbonFit(tab: RibbonTab, sizes: number[]) {
  const ref = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<{ tight: boolean; folds: number[]; hidden: number }>({ tight: false, folds: [], hidden: 0 });
  const key = sizes.join(",");
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Every button and drop-down stays in the DOM; classes hide what is folded, so each
    // arrangement can be measured directly in one pass, with no chain of re-renders.
    const measure = () => {
      const cs = getComputedStyle(el);
      const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) + 1;
      const groups = [...el.querySelectorAll<HTMLElement>(":scope > .rb-group")];
      const slots = groups.map((g) => [...g.querySelectorAll<HTMLElement>(":scope > .rb-items > .rb-slot")]);
      const n = slots.map((x) => x.length);
      const folds = n.map(() => 0);
      // A fold is worth having only if it leaves more than one button showing (or none),
      // and moves at least one plain command (a lone drop-down in a drop-down helps nobody).
      const valid = (i: number, f: number) => f === 0 || (n[i] - f !== 1 && slots[i].slice(n[i] - f).some((x) => !x.dataset.menu));
      const step = (i: number, f: number, dir: 1 | -1) => {
        for (let k = f + dir; k >= 0 && k <= n[i]; k += dir) if (valid(i, k)) return k;
        return -1;
      };
      const setFolds = () =>
        groups.forEach((g, i) => {
          g.classList.toggle("has-fold", folds[i] > 0);
          g.classList.toggle("collapsed", folds[i] > 0 && folds[i] === n[i]);
          g.querySelectorAll(":scope > .rb-items > .rb-slot").forEach((slot, j) => slot.classList.toggle("folded", j >= n[i] - folds[i]));
        });
      const width = () => groups.reduce((a, g) => a + (g.classList.contains("rb-off") ? 0 : g.getBoundingClientRect().width), 0);
      const done = (tight: boolean, hidden: number) => setFit({ tight, folds: [...folds], hidden });

      groups.forEach((g) => g.classList.remove("rb-off"));
      el.classList.remove("tight");
      setFolds();
      if (width() <= room) return done(false, 0);
      el.classList.add("tight");
      if (width() <= room) return done(true, 0);
      const settle = () => {
        // A fold can free more than needed; give back what still fits, leftmost groups first.
        for (let again = true; again; ) {
          again = false;
          for (let i = 0; i < n.length; i++) {
            const back = folds[i] > 0 ? step(i, folds[i], -1) : -1;
            if (back < 0) continue;
            const was = folds[i];
            folds[i] = back;
            setFolds();
            if (width() <= room) again = true;
            else (folds[i] = was), setFolds();
          }
        }
      };
      for (;;) {
        // The group showing the most buttons gives one up; the rightmost wins a tie.
        let pick = -1, next = -1;
        for (let i = 0; i < n.length; i++) {
          const k = step(i, folds[i], 1);
          if (k >= 0 && (pick < 0 || n[i] - folds[i] >= n[pick] - folds[pick])) (pick = i), (next = k);
        }
        if (pick < 0) break;
        folds[pick] = next;
        setFolds();
        if (width() <= room) return settle(), done(true, 0);
      }
      const w = groups.map((g) => g.getBoundingClientRect().width);
      const more = el.querySelector<HTMLElement>(":scope > .menu-wrap")?.getBoundingClientRect().width || 48;
      let used = more, shown = 0;
      while (shown < w.length && used + w[shown] <= room) used += w[shown++];
      const hidden = Math.max(1, w.length - shown);
      groups.forEach((g, i) => g.classList.toggle("rb-off", i >= w.length - hidden));
      done(true, hidden);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el.parentElement ?? el);
    // Labels change width when the bundled font replaces the fallback.
    void document.fonts?.ready.then(measure);
    return () => ro.disconnect();
  }, [tab, key]);
  return { ref, ...fit };
}

type Item = Group["items"][number];
const SPECIAL_ICON: Record<Special, IconName> = {
  devices: "chip",
  sources: "pwl",
  analog: "opamp",
  blocks: "block",
  corner: "corner",
  annotate: "opPoint",
  "more-analyses": "simMc",
  "sim-tools": "opPoint",
  "layout-options": "setup",
  "layout-shapes": "polygon",
  "layout-insert": "block",
  "layout-clear": "trash",
  "layout-align": "alignLeft",
};
const itemIcon = (it: Item): IconName => (typeof it === "string" ? command(it).icon ?? "about" : SPECIAL_ICON[it.special]);
const itemKey = (it: Item) => (typeof it === "string" ? it : it.special);

function RibbonItem({ it }: { it: Item }) {
  if (typeof it === "string") return <Button id={it} />;
  switch (it.special) {
    case "devices": return <Devices />;
    case "sources": return <Sources />;
    case "analog": return <AnalogRf />;
    case "blocks": return <Blocks />;
    case "annotate": return <AnnotateMenu />;
    case "more-analyses": return <MoreAnalyses />;
    case "sim-tools": return <SimTools />;
    case "layout-options": return <LayoutOptions />;
    case "layout-shapes": return <LayoutShapes />;
    case "layout-insert": return <LayoutInsert />;
    case "layout-clear": return <LayoutClear />;
    case "layout-align": return <LayoutAlign />;
    default: return <Corner />;
  }
}

/** The drop-down a group's folded buttons move into. Shown only while something is folded. */
function FoldMenu({ group, folded }: { group: Group; folded: number }) {
  const items = group.items.slice(group.items.length - folded);
  return (
    <span className="rb-fold">
      <Dropdown className="rb-btn" title={`${group.label}: ${items.map((it) => (typeof it === "string" ? command(it).label : itemKey(it))).join(", ")}`}
        button={<><Icon name={itemIcon(items[0] ?? group.items[0])} size={22} /><span><span className="rb-fold-name">{group.label}</span> <Icon name="down" size={10} /></span></>}>
        {(close) => (
          <div className="rb-fold-menu" onClick={(e) => {
            const t = e.target as HTMLElement;
            // Close once a command runs; opening a nested menu keeps this one open.
            if (t.closest("[role=menuitem]") && !t.closest("[aria-haspopup]")) close();
          }}>
            <p className="menu-title">{group.label}</p>
            {items.map((it) => {
              if (typeof it !== "string") return <RibbonItem key={itemKey(it)} it={it} />;
              const c = command(it);
              return (
                <button key={it} role="menuitem" data-command={it} onClick={() => c.run()}>
                  <Icon name={c.icon ?? "about"} size={16} />
                  <span className="menu-grow">{c.label}</span>
                  {c.keys && <kbd>{c.keys}</kbd>}
                </button>
              );
            })}
          </div>
        )}
      </Dropdown>
    </span>
  );
}

function GroupView({ group, folded = 0, className = "", measured = false }: { group: Group; folded?: number; className?: string; measured?: boolean }) {
  return (
    <div className={`rb-group${folded ? " has-fold" : ""}${folded && folded === group.items.length ? " collapsed" : ""}${className}`}>
      <div className="rb-items">
        {group.items.map((it, j) => (
          <span key={itemKey(it)} className={`rb-slot${j >= group.items.length - folded ? " folded" : ""}`} data-menu={typeof it === "string" ? undefined : ""}><RibbonItem it={it} /></span>
        ))}
        {measured && <FoldMenu group={group} folded={folded} />}
      </div>
    </div>
  );
}

export function Ribbon() {
  const tab = useApp((s) => s.ribbonTab);
  const workspace = useApp((s) => s.workspace);
  const tabs = TABS_BY_WORKSPACE[workspace];
  // Each workspace has its own tabs; a tab from another workspace falls back to the first one here.
  const current = tabs.find((t) => t.id === tab) ?? tabs[0];
  const density = useRibbonFit(current.id, current.groups.map((g) => g.items.length));
  const firstHidden = current.groups.length - density.hidden;
  const wsMeta = {
    schematic: { label: "Schematic", icon: "schematic" as IconName },
    layout: { label: "Layout", icon: "grid" as IconName },
    digital: { label: "Digital", icon: "verilog" as IconName },
  }[workspace];
  return (
    <div className="ribbon">
      <div className="rb-main">
        <div className="rb-tabs" role="tablist">
          <Dropdown className="workspace" title="Switch workspace (Schematic / Layout / Digital flow)" button={<><Icon name={wsMeta.icon} size={15} /><b>{wsMeta.label}</b><Icon name="down" size={10} /></>}>
            {(close) => (
              <>
                <p className="menu-title">Workspace</p>
              {([
                ["schematic", "schematic", "Schematic", "Draw and simulate circuits", "Ctrl+1"],
                ["layout", "grid", "Layout", "GDSII, DRC, LVS and extraction", "Ctrl+2"],
                ["digital", "verilog", "Digital", "RTL to GDS flow", "Ctrl+3"],
              ] as const).map(([id, icon, name, note, keys]) => (
                <button key={id} role="menuitem" className={workspace === id ? "on" : ""} onClick={() => (actions.setWorkspace(id), close())}>
                  <Icon name={icon} size={16} />
                  <span className="menu-two menu-grow"><b>{name}</b><small>{note}</small></span>
                  <kbd>{keys}</kbd>
                  <span className="menu-check">{workspace === id && <Icon name="check" size={12} />}</span>
                </button>
              ))}
              </>
            )}
          </Dropdown>
          <span className="rb-tabs-sep" />
          {tabs.map((t) => (
            <button key={t.id} role="tab" aria-selected={t.id === current.id} className={`rb-tab${t.id === current.id ? " on" : ""}`} onClick={() => useApp.setState({ ribbonTab: t.id })}>{t.label}</button>
          ))}
          <span className="spacer" />
          <button className="rb-search" title="Search commands (Ctrl+K)" onClick={() => useApp.setState({ modal: "commands" })}>
            <Icon name="search" size={13} /><span className="rb-search-text">Search commands</span><kbd>Ctrl K</kbd>
          </button>
        </div>
        <div ref={density.ref} className={`rb-groups${density.tight ? " tight" : ""}`} role="tabpanel">
          {current.groups.map((g, i) => (
            <GroupView key={g.label} group={g} folded={density.folds[i] ?? 0} measured
              className={`${i >= firstHidden ? " rb-off" : ""}${density.hidden > 0 && i === firstHidden - 1 ? " rb-end" : ""}`} />
          ))}
          {density.hidden > 0 && (
            <Dropdown className="rb-btn rb-more-btn" align="right" title={`More: ${current.groups.slice(firstHidden).map((g) => g.label).join(", ")}`}
              button={<><Icon name="more" size={22} /><span>More</span></>}>
              {() => (
                <div className="rb-groups rb-flyout">
                  {current.groups.slice(firstHidden).map((g) => <GroupView key={g.label} group={g} />)}
                </div>
              )}
            </Dropdown>
          )}
        </div>
      </div>
    </div>
  );
}
