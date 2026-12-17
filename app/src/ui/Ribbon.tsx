// The ribbon: every function of the editor, grouped into clean task cards with Fusion-style
// interactive group footers that double as secondary tool menus, plus fast warm-up hover cards.
// Buttons are views of the command list in shortcuts.ts, so the ribbon, the keyboard and
// the command search always agree.

import { PanelToggles } from "./PanelToggles.tsx";
import { deviceSignoff } from "../../../core/device-offer.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { canUseAsBlock } from "../../../core/model/edit.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import type { DeviceKind } from "../../../core/pdk.ts";
import { command, deviceProto, formatShortcut, placeInNewSchematic, startPlacing } from "../shortcuts.ts";
import { actions, derived, pdkOf, useApp, type RibbonTab } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { AnnotateMenu } from "./OperatingPoint.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { LAYOUT_NO_LAYOUT_OK, layoutButtonMask, layoutDisabledReason } from "./ribbon-state.ts";
import { useDigitalFlow, useDigitalRun } from "./digital-bridge.ts";
import { useCollab } from "../collab/session.ts";
import { sourceDiff, useLayoutXl } from "../model/layout-xl-store.ts";

type Special =
  | "analog"
  | "corner"
  | "annotate"
  | "sim-tools"
  | "layout-align"
  | "digital-shuttle"
  | "digital-clock";

type FooterMenu =
  | "devices"
  | "sources"
  | "blocks"
  | "more-analyses"
  | "layout-options"
  | "layout-shapes"
  | "layout-insert"
  | "layout-inspect"
  | "layout-chip";

/** Icon and menu heading for each kind of PDK device. */
export const DEVICE_ICON: Record<DeviceKind, IconName> = { nmos: "nmos", pmos: "pmos", resistor: "res", capacitor: "cap", inductor: "ind", diode: "diode", npn: "npn", pnp: "pnp" };
const DEVICE_GROUPS: { title: string; kinds: DeviceKind[] }[] = [
  { title: "Transistors (MOS)", kinds: ["nmos", "pmos"] },
  { title: "Bipolar transistors", kinds: ["npn", "pnp"] },
  { title: "Resistors", kinds: ["resistor"] },
  { title: "Capacitors", kinds: ["capacitor"] },
  { title: "Inductors", kinds: ["inductor"] },
  { title: "Diodes", kinds: ["diode"] },
];

interface Group {
  label: string;
  items: (string | { special: Special })[];
  /** Interactive dropdown menu attached to this group's bottom footer strip. */
  footer?: FooterMenu;
}

const HELP_TAB: { id: RibbonTab; label: string; groups: Group[] } = {
  id: "help",
  label: "Help",
  groups: [
    { label: "Learn", items: ["tutorial", "shortcuts"] },
    { label: "Latchworks", items: ["plugins", "updates", "about"] },
  ],
};

const TABS: { id: RibbonTab; label: string; groups: Group[] }[] = [
  {
    id: "draw",
    label: "Draw",
    groups: [
      { label: "Devices", items: ["nmos", "pmos"], footer: "devices" },
      { label: "Passives", items: ["res", "cap", "ind"] },
      { label: "Sources", items: ["pulse", "dc"], footer: "sources" },
      { label: "Analog", items: [{ special: "analog" }] },
      { label: "Power", items: ["vdd", "gnd"] },
      { label: "Connect", items: ["wire", "label", "in", "out"] },
      { label: "Blocks", items: ["new-cell"], footer: "blocks" },
    ],
  },
  {
    id: "edit",
    label: "Edit",
    groups: [
      { label: "Tool", items: ["select"] },
      { label: "Clipboard", items: ["cut", "copy", "paste", "duplicate"] },
      { label: "Arrange", items: ["rotate", "flip"] },
      { label: "Layout intent", items: ["con-match", "con-symmetric", "con-net-rule"] },
      { label: "Selection", items: ["all", "delete"] },
      { label: "Versions", items: ["compare", "keep-version"] },
      { label: "Review", items: ["comment-add", "comments"] },
    ],
  },
  {
    id: "simulate",
    label: "Simulate",
    groups: [
      { label: "Run", items: ["simulate", "autorun", "sim-tune", "jobs"] },
      { label: "Setup", items: ["sim-setup", "sim-vars", { special: "corner" }], footer: "more-analyses" },
      { label: "Results", items: ["probe", "waves", "checks", "run-history"] },
      { label: "Specs", items: ["specs-run", "specs"] },
      { label: "Tools", items: [{ special: "sim-tools" }] },
    ],
  },
  {
    id: "view",
    label: "View",
    groups: [
      { label: "Zoom", items: ["fit", "zoom-box", "zoom-in", "zoom-out", "grid"] },
      { label: "Annotate", items: [{ special: "annotate" }] },
      { label: "Panels", items: ["panel-left", "panel-bottom", "panel-right", "reset-layout"] },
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
      { label: "Schematic", items: ["lay-generate"], footer: "layout-options" },
      { label: "Tools", items: ["lay-select", "lay-move", "lay-route", "lay-ruler"] },
      { label: "Draw", items: ["lay-rect", "lay-path", "lay-via"], footer: "layout-shapes" },
      { label: "Insert", items: ["lay-tap"], footer: "layout-insert" },
      { label: "Arrange", items: ["lay-rotate", "lay-flip"] },
      { label: "View", items: ["lay-fit", "lay-ratsnest"], footer: "layout-inspect" },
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
      { label: "Check", items: ["lay-drc", "lay-lvs", "lay-density", "lay-signoff"] },
      { label: "Parasitics", items: ["lay-pex", "lay-heatmaps", "lay-post-specs"] },
      { label: "Chip", items: ["lay-padring", "lay-fill"], footer: "layout-chip" },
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
      // Harden (shown only when the PDK declares its standard cells) leads; Preview is the quick estimate.
      { label: "Run", items: ["dig-harden", "dig-run"] },
      { label: "Target", items: [{ special: "digital-shuttle" }, { special: "digital-clock" }] },
      { label: "Output", items: ["dig-gds", "dig-netlist", "dig-librelane"] },
      { label: "Foundry", items: ["dig-foundry", "dig-import-macro", "dig-macro"] },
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
    case "tutorial": active = s.tutorial; break;
  }
  let disabled = false;
  switch (id) {
    case "undo": disabled = !(s.sharedUndo ? s.sharedUndo.undo : s.past.length > 0); break;
    case "redo": disabled = !(s.sharedUndo ? s.sharedUndo.redo : s.future.length > 0); break;
    case "paste": disabled = !s.clip; break;
    case "cut":
    case "copy":
    case "duplicate":
    case "delete": disabled = s.selection.parts.length + s.selection.wires.length === 0; break;
    case "rotate":
    case "flip": disabled = s.selection.parts.length + s.selection.wires.length === 0 && !placing; break;
    case "con-match":
    case "con-symmetric": disabled = s.selection.parts.length < 2; break;
    case "con-net-rule": disabled = s.selection.wires.length === 0; break;
  }
  const stop = id === "simulate" && s.sim.status === "running";
  return (active ? 1 : 0) | (disabled ? 2 : 0) | (stop ? 4 : 0);
}

function appDisabledReason(s: AppState, id: string): string | undefined {
  const placing = s.tool.type === "place" ? s.tool.proto : null;
  switch (id) {
    case "undo": return !(s.sharedUndo ? s.sharedUndo.undo : s.past.length > 0) ? "Nothing to undo" : undefined;
    case "redo": return !(s.sharedUndo ? s.sharedUndo.redo : s.future.length > 0) ? "Nothing to redo" : undefined;
    case "paste": return !s.clip ? "Copy something first" : undefined;
    case "cut":
    case "copy":
    case "duplicate":
    case "delete": return s.selection.parts.length + s.selection.wires.length === 0 ? "Select a part or wire first" : undefined;
    case "rotate":
    case "flip": return s.selection.parts.length + s.selection.wires.length === 0 && !placing ? "Select or start placing a part first" : undefined;
    case "con-match":
    case "con-symmetric": return s.selection.parts.length < 2 ? "Select two or more devices first" : undefined;
    case "con-net-rule": return s.selection.wires.length === 0 ? "Select a wire first" : undefined;
  }
  return undefined;
}

const STOP_TEXT: Record<string, [string, string]> = {
  "dig-run": ["Stop flow", "Stop the synthesis and place-and-route run"],
  "dig-harden": ["Cancel hardening", "Stop the harden run; nothing is written to macros/"],
};

function ButtonView({ id, active, disabled, disabledNote, stop, onStop, busy, badge, run }: { id: string; active: boolean; disabled: boolean; disabledNote?: string; stop?: boolean; onStop?: () => void; busy?: boolean; badge?: string; run?: boolean }) {
  const c = command(id);
  const stopText = STOP_TEXT[id] ?? ["Stop simulation", "Stop the running simulation and keep any results already produced"];
  return (
    <Tooltip
      title={stop ? stopText[0] : c.label}
      keys={stop ? undefined : c.keys}
      hint={stop ? stopText[1] : c.hint}
      note={disabled ? disabledNote : badge}
      noteTone={badge && !disabled ? "warn" : "muted"}
    >
      <button
        className={`rb-btn${active ? " on" : ""}${(run ?? (id === "simulate" || id === "dig-run")) ? " run" : ""}${stop ? " stop" : ""}`}
        data-tut-id={`rb-${id}`}
        data-digital={id === "dig-run" ? (stop ? "cancel" : "run") : id === "dig-harden" ? (stop ? "cancel-harden-rb" : "harden-rb") : undefined}
        disabled={disabled}
        aria-pressed={active || undefined}
        onClick={stop ? (onStop ?? (() => actions.stopSimulation())) : c.run}
      >
        <Icon name={stop ? "halt" : (c.icon ?? "about")} size={20} />
        <span>{stop ? (id === "dig-harden" ? "Cancel" : "Stop") : busy ? "Running…" : c.short}{badge ? <i className="si-eco-badge" aria-label={badge} /> : null}</span>
      </button>
    </Tooltip>
  );
}

function LayoutButton({ id }: { id: string }) {
  const cellId = useApp((s) => (LAYOUT_NO_LAYOUT_OK.has(id) ? "" : s.cellId));
  const descended = useApp((s) => (id === "lay-return" ? s.hierarchyStack.length > 0 : false));
  const mask = useLayout((l) => layoutButtonMask(l, id, cellId, descended));
  const disabledNote = useLayout((l) => ((mask & 2) !== 0 ? layoutDisabledReason(l, id, cellId, descended) : undefined));
  return <ButtonView id={id} active={(mask & 1) !== 0} disabled={(mask & 2) !== 0} disabledNote={disabledNote} />;
}

function InspectorButton() {
  const cellId = useApp((s) => s.cellId);
  const open = useLayoutXl((s) => s.inspectorOpen);
  const has = useLayout((l) => !!l.layouts[cellId]);
  return <ButtonView id="lay-inspector" active={open} disabled={!has} disabledNote="Generate a layout first" />;
}

function DigitalButton({ id }: { id: string }) {
  const cancel = useDigitalFlow((d) => (id === "dig-harden" ? d.cancelHarden : d.cancel));
  const canHarden = useDigitalFlow((d) => d.canHarden);
  const hardening = useDigitalRun((r) => r.macroBusy === "harden");
  const macroBusy = useDigitalRun((r) => r.macroBusy !== null);
  const mask = useDigitalFlow((d) => {
    const busy = id === "dig-run" ? d.busy : id === "dig-harden" && hardening;
    const stop = busy && (id === "dig-harden" ? !!d.cancelHarden : !!d.cancel);
    const disabled =
      id === "dig-run" ? (!stop && (d.busy || !d.run))
      : id === "dig-harden" ? (!stop && (!d.harden || macroBusy))
      : id === "dig-foundry" || id === "dig-macro" ? !d.showFoundry
      : id === "dig-import-macro" ? !d.importMacro
      : id === "dig-gds" ? !d.hasGds
      : id === "dig-librelane" ? !d.librelane
      : !d.hasResult;
    return (busy ? 1 : 0) | (disabled ? 2 : 0) | (stop ? 4 : 0);
  });
  // Harden exists only on a PDK with standard cells, where it is the main action and Preview the quick estimate.
  if ((id === "dig-harden" || id === "dig-librelane") && !canHarden) return null;
  const opensWorkspace = id === "dig-run" || id === "dig-foundry" || id === "dig-macro" || id === "dig-harden" || id === "dig-import-macro" || id === "dig-librelane";
  return (
    <ButtonView
      id={id}
      active={false}
      disabled={(mask & 2) !== 0}
      disabledNote={opensWorkspace ? (id === "dig-harden" && macroBusy ? "A harden or import is running" : "Open the Digital workspace first") : id === "dig-gds" ? "Run the Instant Preview or open a hardened macro first" : "Run the Instant Preview first"}
      busy={(mask & 1) !== 0}
      stop={(mask & 4) !== 0}
      onStop={() => cancel?.()}
      run={id === "dig-harden" || (id === "dig-run" && !canHarden)}
    />
  );
}

function ReviewModeButton() {
  const reviewOn = useCollab((c) => c.review);
  return <ButtonView id="review-mode" active={reviewOn} disabled={false} />;
}

function AppButton({ id }: { id: string }) {
  const mask = useApp((s) => appButtonMask(s, id));
  const disabledNote = useApp((s) => ((mask & 2) !== 0 ? appDisabledReason(s, id) : undefined));
  return <ButtonView id={id} active={(mask & 1) !== 0} disabled={(mask & 2) !== 0} disabledNote={disabledNote} stop={(mask & 4) !== 0} />;
}

function Button({ id }: { id: string }) {
  if (id === "lay-inspector") return <InspectorButton />;
  if (id.startsWith("lay-")) return <LayoutButton id={id} />;
  if (id.startsWith("dig-")) return <DigitalButton id={id} />;
  if (id === "review-mode") return <ReviewModeButton />;
  return <AppButton id={id} />;
}

function AnalogRf() {
  const groups: [string, string[]][] = [
    ["Probes & RF", ["iprobe", "port", "tline", "balun", "sparam", "mutual"]],
    ["Controlled sources", ["vcvs", "vccs", "ccvs", "cccs"]],
    ["Behavioral & Mixed-Signal", ["bsource", "vswitch", "opamp", "verilog"]],
  ];
  return (
    <Dropdown
      className="rb-btn"
      tip={{ title: "Analog, RF & Behavioral", hint: "Controlled sources, loop probes, 50 Ω RF ports, behavioral blocks, and Verilog RTL" }}
      button={<><Icon name="opamp" size={20} /><span>Analog / RF <Icon name="down" size={10} /></span></>}
    >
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
      {c.keys && <kbd>{formatShortcut(c.keys)}</kbd>}
    </button>
  );
}

function SimTools() {
  return (
    <Dropdown
      className="rb-btn"
      tutId="rb-sim-tools"
      tip={{ title: "Design & inspection tools", hint: "gm/ID and RF sizing assistants, impedance matching, optimizer, SOA lint, and SPICE netlist" }}
      button={<><Icon name="tools" size={20} /><span>Design tools <Icon name="down" size={10} /></span></>}
    >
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
    <Dropdown
      className="rb-btn"
      tip={{ title: "Process corner", hint: "Choose how fast or slow manufactured transistors behave (TT, FF, SS, SF, FS)" }}
      button={<><Icon name="corner" size={20} /><span>{corners[corner]?.label ?? "Corner"} <Icon name="down" size={10} /></span></>}
    >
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

/** Shuttle target picker for the Digital workspace, styled like Corner. */
function DigitalShuttle() {
  const templateId = useDigitalFlow((d) => d.templateId);
  const templateName = useDigitalFlow((d) => d.templateName);
  const templateShortName = useDigitalFlow((d) => d.templateShortName);
  const dieText = useDigitalFlow((d) => d.dieText);
  const templates = useDigitalFlow((d) => d.templates);
  const pick = useDigitalFlow((d) => d.pickTemplate);
  return (
    <Dropdown
      className="rb-btn"
      tip={{ title: `Shuttle: ${templateName}`, hint: dieText || "Choose the target shuttle die and pinout" }}
      button={<><Icon name="chip" size={20} /><span>{templateShortName} <Icon name="down" size={10} /></span></>}
    >
      {(close) => (
        <>
          <p className="menu-title">Target shuttle{dieText ? ` · ${dieText}` : ""}</p>
          {templates.map((t) => (
            <button
              key={t.id}
              role="menuitem"
              data-digital-template={t.id}
              className={t.id === templateId ? "on" : ""}
              title={t.notes}
              onClick={() => (pick?.(t.id), close())}
            >
              <span className="menu-check">{t.id === templateId && <Icon name="check" size={12} />}</span>
              <span className="menu-two menu-grow"><b>{t.name}{t.offered ? " ★" : ""}</b><small>{t.die}</small></span>
            </button>
          ))}
        </>
      )}
    </Dropdown>
  );
}

const DIGITAL_CLOCKS = [10, 25, 50, 100, 200];

/** Clock frequency picker for the Digital workspace. */
function DigitalClock() {
  const clockMHz = useDigitalFlow((d) => d.clockMHz);
  const setClock = useDigitalFlow((d) => d.setClockMHz);
  return (
    <Dropdown
      className="rb-btn"
      tip={{ title: "Target clock", hint: `Timing and dynamic power target (${clockMHz} MHz)` }}
      button={<><Icon name="pulse" size={20} /><span>{clockMHz} MHz <Icon name="down" size={10} /></span></>}
    >
      {(close) => (
        <>
          <p className="menu-title">Clock frequency</p>
          {DIGITAL_CLOCKS.map((mhz) => (
            <button key={mhz} role="menuitem" className={clockMHz === mhz ? "on" : ""} onClick={() => (setClock?.(mhz), close())}>
              <span className="menu-check">{clockMHz === mhz && <Icon name="check" size={12} />}</span>
              <span>{mhz} MHz</span>
            </button>
          ))}
          <hr />
          <label className="rb-menu-field" onClick={(e) => e.stopPropagation()}>
            <span>Custom (MHz)</span>
            <input
              type="number"
              min={1}
              max={2000}
              value={clockMHz}
              onChange={(e) => setClock?.(Math.max(1, Number(e.target.value) || 1))}
              onKeyDown={(e) => e.key === "Enter" && close()}
            />
          </label>
        </>
      )}
    </Dropdown>
  );
}

/** Align and distribute menu. */
function LayoutAlign() {
  return (
    <Dropdown
      className="rb-btn"
      tutId="rb-layout-align"
      tip={{ title: "Align & distribute", hint: "Line up edges or evenly space selected shapes and cells" }}
      button={<><Icon name="alignLeft" size={20} /><span>Align <Icon name="down" size={10} /></span></>}
    >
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

/* ---------- Fusion-style interactive group footers ---------- */

function DevicesFooter({ label }: { label: string }) {
  const pdk = useApp((s) => pdkOf(s.project, s.pdks));
  if (!pdk) return <div className="rb-foot-static">{label}</div>;
  return (
    <Dropdown
      className="rb-foot-btn"
      ariaLabel="All devices"
      tip={{ title: `All ${pdk.manifest.name} devices`, hint: "Browse all process transistors, bipolars, resistors, capacitors, and diodes" }}
      button={<><span>{label}</span><Icon name="down" size={9} /></>}
    >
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

function SourcesFooter({ label }: { label: string }) {
  const items: [string, string[]][] = [["Voltage sources", ["dc", "pulse", "sine", "pwl"]], ["Current sources", ["idc", "ipulse", "isine", "ipwl"]]];
  return (
    <Dropdown
      className="rb-foot-btn"
      ariaLabel="All sources"
      footerItems={items.flatMap(([, ids]) => ids)}
      tip={{ title: "All voltage & current sources", hint: "Place DC, pulse, sine, or piecewise-linear voltage and current sources" }}
      button={<><span>{label}</span><Icon name="down" size={9} /></>}
    >
      {(close) => (
        <>
          {items.map(([title, ids]) => (
            <div key={title}>
              <p className="menu-title">{title}</p>
              {ids.map((id) => <CommandMenuItem key={id} id={id} close={close} />)}
            </div>
          ))}
        </>
      )}
    </Dropdown>
  );
}

function BlocksFooter({ label }: { label: string }) {
  const ready = useApp((s) => !!s.project && !!pdkOf(s.project, s.pdks));
  if (!ready) return <div className="rb-foot-static">{label}</div>;
  return (
    <Dropdown
      className="rb-foot-btn"
      ariaLabel="Insert block"
      footerItems={["inout", "pwrpin", "gndpin", "noconn", "edit-symbol", "templates"]}
      tip={{ title: "Insert block, special pins & templates", hint: "Place another schematic, imported SPICE .subckt, power/ground pin, symbol editor, or starter template" }}
      button={<><span>{label}</span><Icon name="down" size={9} /></>}
    >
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
            {cellPorts(d.cell).length > 0 && (
              <button role="menuitem" data-place-new={d.cell.name} onClick={() => (placeInNewSchematic(d.cell.id), close())}>
                <Icon name="plus" size={18} />
                <span>Place {d.cell.name} in a new schematic</span>
              </button>
            )}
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
            {(["inout", "pwrpin", "gndpin", "noconn"] as const).map((id) => <CommandMenuItem key={id} id={id} close={close} />)}
            <p className="menu-title">This cell</p>
            {(["edit-symbol", "cell-views", "templates"] as const).map((id) => <CommandMenuItem key={id} id={id} close={close} />)}
          </div>
        );
      }}
    </Dropdown>
  );
}

function AnalysesFooter({ label }: { label: string }) {
  const ids = ["sim-dc", "sim-ac", "sim-noise", "sim-sweep", "sim-stb", "sim-sp", "sim-hb", "sim-pz", "sim-mc", "sim-options"] as const;
  return (
    <Dropdown
      className="rb-foot-btn"
      tutId="rb-more-analyses"
      footerItems={[...ids]}
      tip={{ title: "Jump to an analysis", hint: "Open DC, AC, noise, sweep, stability, S-parameters, harmonic balance, pole-zero, or Monte Carlo directly" }}
      button={<><span>{label}</span><Icon name="down" size={9} /></>}
    >
      {(close) => (
        <div className="menu-scroll">
          <p className="menu-title">Jump to analysis</p>
          {ids.map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
        </div>
      )}
    </Dropdown>
  );
}

function LayoutOptionsFooter({ label }: { label: string }) {
  const gen = useLayout((s) => s.gen);
  // Only a package that names foundry PCells (core/pcell.ts) offers drawing devices with them.
  const pcellLibraries = useApp((s) => pdkOf(s.project, s.pdks)?.layout?.pcellLibraries);
  const pcellLibs = Object.values(pcellLibraries ?? {});
  const cell = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId) ?? null);
  const layout = useLayout((l) => (cell ? l.layouts[cell.id] ?? null : null));
  const diff = layout && cell ? sourceDiff(layout, cell) : null;
  const out = !!diff && !diff.inSync;
  const check = (on: boolean) => <span className="menu-check">{on && <Icon name="check" size={12} />}</span>;
  return (
    <Dropdown
      className={`rb-foot-btn${out ? " attention" : ""}`}
      tutId="rb-layout-options"
      footerItems={["lay-eco"]}
      tip={{
        title: "Generator options & ECO",
        hint: "Configure dummies, guard rings, routing, diffusion sharing, floorplan, and matched pairs",
        note: out ? `Out of sync: ${diff!.summary}` : undefined,
      }}
      button={<><span>{label}</span>{out && <i className="si-eco-badge" aria-label={`Out of sync: ${diff!.summary}`} />}<Icon name="down" size={9} /></>}
    >
      {(close) => (
        <div className="menu-scroll">
          {out && (
            <>
              <p className="menu-title">Schematic changed</p>
              <CommandMenuItem id="lay-eco" close={close} />
              <hr />
            </>
          )}
          <p className="menu-title">Generate options</p>
          <button role="menuitemcheckbox" aria-checked={gen.addDummies} onClick={() => layoutActions.setGen({ addDummies: !gen.addDummies })}>{check(gen.addDummies)}Dummy fingers</button>
          <button role="menuitemcheckbox" aria-checked={gen.guardRings} onClick={() => layoutActions.setGen({ guardRings: !gen.guardRings })}>{check(gen.guardRings)}Guard rings</button>
          <button role="menuitemcheckbox" aria-checked={gen.bodyTies !== false} onClick={() => layoutActions.setGen({ bodyTies: gen.bodyTies === false })}>{check(gen.bodyTies !== false)}Body ties</button>
          {pcellLibs.length > 0 && (
            <button role="menuitemcheckbox" aria-checked={!!gen.pcells} title={`Draw the devices the package names with ${pcellLibs.map((l) => l.label ?? "the foundry's PCell library").join(", ")}; the rest stay Latchworks'`} onClick={() => layoutActions.setGen({ pcells: !gen.pcells })}>{check(!!gen.pcells)}Foundry PCells</button>
          )}
          <hr />
          <p className="menu-title">Routing</p>
          {([["full", "Full", "Every net routed in the metal-3 channel"], ["no-channel", "Channel off", "Each device's metal-2 risers to the access edge; the nets stay on the ratsnest"], ["devices-only", "Devices only", "The devices placed with their terminal pads, nothing wired between them; every net stays on the ratsnest"]] as const).map(([v, text, tip]) => {
            const on = (gen.wiring ?? (gen.route ? "full" : "no-channel")) === v;
            return <button key={v} role="menuitemradio" aria-checked={on} title={tip} onClick={() => layoutActions.setGen({ wiring: v, route: v === "full" })}>{check(on)}{text}</button>;
          })}
          <hr />
          <p className="menu-title">Diffusion</p>
          {([["shared", "Shared (abutted)", "A device's fingers, and a matched pair's common source, share their diffusion"], ["per-device", "One island per transistor", "No transistor shares diffusion with another"], ["per-finger", "One island per finger", "Every finger on its own contacted island at the diffusion spacing"]] as const).map(([v, text, tip]) => (
            <button key={v} role="menuitemradio" aria-checked={(gen.diffusion ?? "shared") === v} title={tip} onClick={() => layoutActions.setGen({ diffusion: v })}>{check((gen.diffusion ?? "shared") === v)}{text}</button>
          ))}
          <hr />
          <p className="menu-title">Floorplan</p>
          {([[undefined, "Automatic", "Symmetric when the cell has a vertical symmetry constraint, else one row"], ["row", "One row", undefined], ["2d-rows", "PMOS over NMOS", undefined], ["symmetric", "Symmetric (pairs mirrored)", undefined]] as const).map(([v, text, tip]) => (
            <button key={v ?? "auto"} role="menuitemradio" aria-checked={gen.floorplan === v} title={tip} onClick={() => layoutActions.setGen({ floorplan: v })}>{check(gen.floorplan === v)}{text}</button>
          ))}
          <button role="menuitemcheckbox" aria-checked={gen.placement !== "schematic"} title="Order and mirror the devices for the fewest channel tracks and the shortest wires; off keeps the schematic's order" onClick={() => layoutActions.setGen({ placement: gen.placement === "schematic" ? "optimized" : "schematic" })}>{check(gen.placement !== "schematic")}Optimise placement</button>
          <hr />
          <p className="menu-title">Matched pairs</p>
          {([[false, "None"], ["common-centroid", "Common centroid"], ["interdigitated", "Interdigitated"]] as const).map(([v, text]) => (
            <button key={text} role="menuitemradio" aria-checked={gen.matchPairs === v} onClick={() => layoutActions.setGen({ matchPairs: v })}>{check(gen.matchPairs === v)}{text}</button>
          ))}
        </div>
      )}
    </Dropdown>
  );
}

function LayoutShapesFooter({ label }: { label: string }) {
  const tool = useLayout((s) => s.tool);
  const active = tool === "polygon" || tool === "pin" || tool === "label";
  const ids = ["lay-polygon", "lay-pin", "lay-label"] as const;
  return (
    <Dropdown
      className={`rb-foot-btn${active ? " on" : ""}`}
      footerItems={[...ids]}
      tip={{ title: "More drawing tools", hint: "Draw custom polygons, metal port pins, or net name labels" }}
      button={<><span>{label}</span><Icon name="down" size={9} /></>}
    >
      {(close) => (
        <div className="menu-scroll" data-layout="draw-options">
          <p className="menu-title">Shapes &amp; Pins</p>
          {ids.map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
        </div>
      )}
    </Dropdown>
  );
}

function LayoutInsertFooter({ label }: { label: string }) {
  const ids = ["lay-place-cell", "lay-descend", "lay-return", "lay-update-placed", "lay-body-taps", "lay-route-open", "lay-rf-device", "lay-rf-probe"] as const;
  return (
    <Dropdown
      className="rb-foot-btn"
      tutId="rb-layout-insert"
      footerItems={[...ids]}
      tip={{ title: "Insert sub-cells, taps & RF", hint: "Place hierarchical sub-cells, add body taps, auto-route open nets, or insert RF passives" }}
      button={<><span>{label}</span><Icon name="down" size={9} /></>}
    >
      {(close) => (
        <div className="menu-scroll">
          <p className="menu-title">Hierarchy</p>
          {(["lay-place-cell", "lay-descend", "lay-return", "lay-update-placed"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
          <hr />
          <p className="menu-title">Auto-assist</p>
          {(["lay-body-taps", "lay-route-open"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
          <hr />
          <p className="menu-title">RF Passives</p>
          {(["lay-rf-device", "lay-rf-probe"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
        </div>
      )}
    </Dropdown>
  );
}

function LayoutInspectFooter({ label }: { label: string }) {
  const tool = useLayout((s) => s.tool);
  const active = tool === "zoombox" || tool === "marknet";
  const ids = ["lay-zoombox", "lay-marknet", "lay-clear-marks", "lay-clear-rulers"] as const;
  return (
    <Dropdown
      className={`rb-foot-btn${active ? " on" : ""}`}
      footerItems={[...ids]}
      tip={{ title: "Zoom, mark & clear", hint: "Drag-zoom to a box, trace a net across vias and sub-cells, or clear marks and rulers" }}
      button={<><span>{label}</span><Icon name="down" size={9} /></>}
    >
      {(close) => (
        <>
          <p className="menu-title">Inspect</p>
          {(["lay-zoombox", "lay-marknet"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} />
          ))}
          <hr />
          <p className="menu-title">Clear overlays</p>
          {(["lay-clear-marks", "lay-clear-rulers"] as const).map((id) => (
            <CommandMenuItem key={id} id={id} close={close} compact />
          ))}
        </>
      )}
    </Dropdown>
  );
}

function LayoutChipFooter({ label }: { label: string }) {
  const ids = ["lay-harness", "lay-padring-remove", "lay-unfill"] as const;
  return (
    <Dropdown
      className="rb-foot-btn"
      footerItems={[...ids]}
      tip={{ title: "Chip frame & fill options", hint: "Place in a shuttle harness, remove a pad ring, or clear dummy fill" }}
      button={<><span>{label}</span><Icon name="down" size={9} /></>}
    >
      {(close) => (
        <>
          <p className="menu-title">Shuttle &amp; Cleanup</p>
          <CommandMenuItem id="lay-harness" close={close} />
          <hr />
          <CommandMenuItem id="lay-padring-remove" close={close} />
          <CommandMenuItem id="lay-unfill" close={close} />
        </>
      )}
    </Dropdown>
  );
}

function GroupFooter({ group }: { group: Group }) {
  if (!group.footer) return <div className="rb-foot-static" aria-hidden="true">{group.label}</div>;
  switch (group.footer) {
    case "devices": return <DevicesFooter label={group.label} />;
    case "sources": return <SourcesFooter label={group.label} />;
    case "blocks": return <BlocksFooter label={group.label} />;
    case "more-analyses": return <AnalysesFooter label={group.label} />;
    case "layout-options": return <LayoutOptionsFooter label={group.label} />;
    case "layout-shapes": return <LayoutShapesFooter label={group.label} />;
    case "layout-insert": return <LayoutInsertFooter label={group.label} />;
    case "layout-inspect": return <LayoutInspectFooter label={group.label} />;
    case "layout-chip": return <LayoutChipFooter label={group.label} />;
  }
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
    const measure = () => {
      const cs = getComputedStyle(el);
      const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) + 1;
      const groups = [...el.querySelectorAll<HTMLElement>(":scope > .rb-group")];
      const slots = groups.map((g) => [...g.querySelectorAll<HTMLElement>(":scope > .rb-items > .rb-slot")]);
      const n = slots.map((x) => x.length);
      const folds = n.map(() => 0);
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
    void document.fonts?.ready.then(measure);
    return () => ro.disconnect();
  }, [tab, key]);
  return { ref, ...fit };
}

type Item = Group["items"][number];
const SPECIAL_ICON: Record<Special, IconName> = {
  analog: "opamp",
  corner: "corner",
  annotate: "opPoint",
  "sim-tools": "tools",
  "layout-align": "alignLeft",
  "digital-shuttle": "chip",
  "digital-clock": "pulse",
};
const itemIcon = (it: Item): IconName => (typeof it === "string" ? command(it).icon ?? "about" : SPECIAL_ICON[it.special]);
const itemKey = (it: Item) => (typeof it === "string" ? it : it.special);

function RibbonItem({ it }: { it: Item }) {
  if (typeof it === "string") return <Button id={it} />;
  switch (it.special) {
    case "analog": return <AnalogRf />;
    case "annotate": return <AnnotateMenu />;
    case "sim-tools": return <SimTools />;
    case "layout-align": return <LayoutAlign />;
    case "digital-shuttle": return <DigitalShuttle />;
    case "digital-clock": return <DigitalClock />;
    default: return <Corner />;
  }
}

/** The drop-down a group's folded buttons move into. Shown only while something is folded. */
function FoldMenu({ group, folded }: { group: Group; folded: number }) {
  const items = group.items.slice(group.items.length - folded);
  return (
    <span className="rb-fold">
      <Dropdown
        className="rb-btn"
        tip={{ title: group.label, hint: items.map((it) => (typeof it === "string" ? command(it).label : itemKey(it))).join(", ") }}
        button={<><Icon name={itemIcon(items[0] ?? group.items[0])} size={20} /><span><span className="rb-fold-name">{group.label}</span> <Icon name="down" size={10} /></span></>}
      >
        {(close) => (
          <div className="rb-fold-menu" onClick={(e) => {
            const t = e.target as HTMLElement;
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
                  {c.keys && <kbd>{formatShortcut(c.keys)}</kbd>}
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
      <div className="rb-foot">
        <GroupFooter group={group} />
      </div>
    </div>
  );
}

export function Ribbon() {
  const tab = useApp((s) => s.ribbonTab);
  const workspace = useApp((s) => s.workspace);
  const tabs = TABS_BY_WORKSPACE[workspace];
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
          <Dropdown
            className="workspace"
            tip={{ title: "Switch workspace", hint: "Move between Schematic & simulation, Layout, and Digital RTL-to-GDS", keys: "Ctrl+1–3" }}
            button={<><Icon name={wsMeta.icon} size={15} /><b>{wsMeta.label}</b><Icon name="down" size={10} /></>}
          >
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
                  <kbd>{formatShortcut(keys)}</kbd>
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
          <PanelToggles />
          <Tooltip title="Search every command" keys="Ctrl+K" hint="Find and run any schematic, simulation, layout, or export command by name">
            <button className="rb-search" onClick={() => useApp.setState({ modal: "commands" })}>
              <Icon name="search" size={13} /><span className="rb-search-text">Search commands</span><kbd>Ctrl K</kbd>
            </button>
          </Tooltip>
        </div>
        <div ref={density.ref} className={`rb-groups${density.tight ? " tight" : ""}`} role="tabpanel">
          {current.groups.map((g, i) => (
            <GroupView key={g.label} group={g} folded={density.folds[i] ?? 0} measured
              className={`${i >= firstHidden ? " rb-off" : ""}${density.hidden > 0 && i === firstHidden - 1 ? " rb-end" : ""}`} />
          ))}
          {density.hidden === 0 && (
            <div className="rb-tail" aria-hidden="true">
              <div className="rb-tail-top" />
              <div className="rb-tail-foot" />
            </div>
          )}
          {density.hidden > 0 && (
            <Dropdown
              className="rb-btn rb-more-btn"
              align="right"
              tip={{ title: "More tools", hint: current.groups.slice(firstHidden).map((g) => g.label).join(", ") }}
              button={<><Icon name="more" size={20} /><span>More</span></>}
            >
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
