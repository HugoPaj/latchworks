// The browser: everything in the project as a tree. Click to select and jump to a part,
// use the eye to plot a net.

import { useState, type MouseEvent, type ReactNode } from "react";
import { deviceSummary } from "../../../core/pdk.ts";
import { passiveSummary, PASSIVE_DEFAULT, waveSummary } from "../../../core/model/symbols.ts";
import { isControlled, isPassive, isSource } from "../../../core/model/types.ts";
import { startPlacing } from "../shortcuts.ts";
import { actions, derived, useApp } from "../store.ts";
import { MaxButton } from "./MaxButton.tsx";
import { panelActions } from "./panels.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { TREE_FILTER_ROWS, TreeFilter, TreeNote, TreeRow, TreeSection } from "./Tree.tsx";
import { DEVICE_ICON } from "./Ribbon.tsx";
import { RegionTag, useOpView } from "./OperatingPoint.tsx";
import { ContextMenu, menuPointFor, type MenuEntry } from "./ContextMenu.tsx";
import { NamePrompt } from "./NamePrompt.tsx";
import { copyText, showInLayout } from "./show-in.ts";
import type { Net } from "../../../core/model/connectivity.ts";
import type { Cell, Part } from "../../../core/model/types.ts";

type Prompt = { title: string; label: string; action: string; initial: string; submit: (name: string) => string | void };

/** Where a context menu opens: at the pointer, or at the row when opened from the keyboard. */
function menuAt(e: MouseEvent): { x: number; y: number } {
  e.preventDefault();
  e.stopPropagation();
  return e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : menuPointFor(e.currentTarget as Element);
}

const tryName = (fn: () => void): string | void => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
};

function cellMenu(cell: Cell, cells: Cell[], prompt: (p: Prompt) => void): MenuEntry[] {
  const usedBy = cells.find((c) => c.id !== cell.id && c.parts.some((p) => p.cell === cell.id));
  return [
    { label: "Open schematic", id: "open", onClick: () => actions.openCell(cell.id) },
    { label: "Open layout", id: "open-layout", onClick: () => (actions.openCell(cell.id), actions.setWorkspace("layout")) },
    { label: "Edit symbol", id: "edit-symbol", onClick: () => (actions.openCell(cell.id), useApp.setState({ modal: "symbol" })) },
    { type: "divider" },
    { label: "Rename…", id: "rename", onClick: () => prompt({ title: "Rename schematic", label: "Name", action: "Rename", initial: cell.name, submit: (n) => tryName(() => {
      if (cells.some((c) => c.id !== cell.id && c.name.toLowerCase() === n.toLowerCase())) throw new Error(`There is already a schematic called "${n}".`);
      actions.renameCell(cell.id, n);
    }) }) },
    { label: "Duplicate…", id: "duplicate", onClick: () => prompt({ title: "Duplicate schematic", label: "Name of the copy", action: "Duplicate", initial: `${cell.name}_copy`, submit: (n) => tryName(() => actions.duplicateCell(cell.id, n)) }) },
    { label: "New schematic…", id: "new", onClick: () => useApp.setState({ modal: "new-cell" }) },
    { type: "divider" },
    {
      label: "Delete",
      id: "delete",
      danger: true,
      disabled: cells.length < 2 || !!usedBy,
      disabledReason: cells.length < 2 ? "A project keeps at least one schematic" : `"${usedBy?.name}" places it as a block; remove it there first`,
      onClick: () => actions.deleteCell(cell.id),
    },
  ];
}

function partMenu(p: Part, pick: (id: string) => void): MenuEntry[] {
  const drawn = p.kind !== "pin" && p.kind !== "label" && p.kind !== "gnd" && p.kind !== "vdd" && p.kind !== "noconn";
  return [
    { label: "Select and zoom", id: "select", onClick: () => pick(p.id) },
    { label: "Properties", id: "properties", commandId: "properties", onClick: () => (pick(p.id), panelActions.showProps(true)) },
    { label: "Show in layout", id: "show-in-layout", disabled: !drawn, disabledReason: "Only devices and blocks are drawn in the layout", onClick: () => showInLayout({ device: p.name }) },
    p.kind === "block" && !!p.cell && { label: "Descend", id: "descend", onClick: () => actions.descendBlock(p.cell!, p.name) },
    { type: "divider" },
    { label: "Duplicate", id: "duplicate", commandId: "duplicate", onClick: () => (actions.select([p.id]), actions.duplicate()) },
    { label: "Delete", id: "delete", commandId: "delete", danger: true, onClick: () => (actions.select([p.id]), actions.deleteSelection()) },
  ];
}

function netMenu(n: Net, plotted: boolean): MenuEntry[] {
  return [
    { label: plotted ? "Remove from plot" : "Plot", id: "plot", disabled: n.isGround, disabledReason: "Ground is always 0 V", onClick: () => actions.toggleTrace(n.name) },
    { label: "Select whole net", id: "select-net", disabled: !n.wires.length, disabledReason: "This net has no wires to select", onClick: () => (actions.setTool({ type: "select" }), actions.select([], n.wires)) },
    { label: "Show in layout", id: "show-in-layout", onClick: () => showInLayout({ net: n.name }) },
    { type: "divider" },
    { label: "Copy name", id: "copy-name", onClick: () => void copyText(n.isGround ? "0" : n.name, "Net name copied") },
  ];
}

export function Browser() {
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const selection = useApp((s) => s.selection);
  const traces = useApp((s) => s.traces);
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const opv = useOpView();
  const d = derived();
  if (!d || !project) return null;
  const { pdk } = d.env;
  const parts = d.cell.parts;
  const selected = new Set(selection.parts);
  const needle = query.trim().toLowerCase();
  const matches = (...fields: (string | undefined)[]) => !needle || fields.some((f) => f && f.toLowerCase().includes(needle));
  const smallCircuit = parts.length <= 12;
  const pick = (id: string) => {
    const p = parts.find((x) => x.id === id);
    if (!p) return;
    actions.setTool({ type: "select" });
    actions.select([id]);
    actions.zoomTo({ x: p.x, y: p.y });
  };
  const row = (id: string, icon: IconName, name: string, detail?: string, tag?: ReactNode) => (
    <TreeRow key={id} icon={icon} name={name} detail={detail} tag={tag} selected={selected.has(id)} onClick={() => pick(id)} onContextMenu={(e) => {
      const p = parts.find((x) => x.id === id);
      if (p) setMenu({ ...menuAt(e), items: partMenu(p, pick) });
    }} />
  );
  const kindOf = (id?: string) => pdk.devices.find((x) => x.id === id);
  const isTransistor = (id?: string) => ["nmos", "pmos", "npn", "pnp"].includes(kindOf(id)?.kind ?? "nmos");
  const deviceDetail = (p: (typeof parts)[number]) => {
    const dev = kindOf(p.device);
    return dev ? deviceSummary(dev, p.params) : "missing";
  };
  const passiveDetail = (p: (typeof parts)[number]) =>
    p.kind === "device" ? deviceDetail(p) : passiveSummary(p.kind as "res" | "cap" | "ind", p.value ?? PASSIVE_DEFAULT[p.kind as "res" | "cap" | "ind"]);
  const sourceDetail = (p: (typeof parts)[number]) =>
    p.kind === "port" ? `P${p.portNum ?? 1} · ${p.z0 ?? 50} Ω` : waveSummary(p.wave, pdk, p.kind === "isource" ? "A" : "V");

  const cells = project.cells.filter((c) => matches(c.name, c.id === cellId ? "open" : undefined));
  const devices = parts.filter((p) => p.kind === "device" && isTransistor(p.device) && matches(p.name, deviceDetail(p), kindOf(p.device)?.label));
  // Resistors, capacitors and diodes: the PDK's own and the ideal ones, together.
  const passives = parts.filter((p) => ((p.kind === "device" && !isTransistor(p.device)) || isPassive(p.kind)) && matches(p.name, passiveDetail(p)));
  const sources = parts.filter((p) => (isSource(p.kind) || p.kind === "port") && matches(p.name, sourceDetail(p)));
  const analogExtras = parts.filter((p) => (isControlled(p.kind) || p.kind === "bsource" || p.kind === "vswitch" || p.kind === "iprobe" || p.kind === "opamp" || p.kind === "tline" || p.kind === "balun" || p.kind === "sparam" || p.kind === "mutual" || p.kind === "verilog") && matches(p.name, p.kind.toUpperCase()));
  const deviceRow = (p: (typeof parts)[number]) => {
    const dev = kindOf(p.device);
    // After an operating-point run: the region each transistor works in.
    const region = opv?.of(p)?.region;
    return row(p.id, dev ? DEVICE_ICON[dev.kind] : "nmos", p.name, deviceDetail(p), region && <span className={opv!.stale ? "stale" : ""}><RegionTag region={region} short /></span>);
  };
  const sourceIcon = (p: (typeof parts)[number]): IconName => (p.kind === "isource" ? "isource" : p.wave?.type === "pulse" ? "pulse" : p.wave?.type === "sine" ? "sine" : p.wave?.type === "pwl" ? "pwl" : "dc");
  const pins = parts.filter((p) => p.kind === "pin" && matches(p.name || "unnamed", p.dir ?? "in"));
  const blocks = parts.filter((p) => p.kind === "block" && matches(p.name, project.cells.find((c) => c.id === p.cell)?.name));
  const libraries = (project.libraries ?? []).filter((lib) => matches(lib.name, `${lib.ports.length}p`, ...lib.ports));
  const nets = d.conn.nets.filter((n) => (n.pins.length + n.wires.length > 1 || n.named) && matches(n.isGround ? "ground" : n.name));
  const wireSel = new Set(selection.wires);

  return (
    <aside className="browser card" aria-label="Browser">
      <div className="card-head" onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && panelActions.toggleMax("browser")}>
        <b>Browser</b>
        <span className="card-head-end">
          <MaxButton id="browser" label="browser" small />
        </span>
      </div>
      {(query || parts.length + nets.length + project.cells.length > TREE_FILTER_ROWS) && <TreeFilter value={query} onChange={setQuery} label="Filter browser" />}
      <div className="tree">
        {!needle && (
          <TreeSection label="Process" open={false}>
            <div className="tree-kv"><span>PDK</span><b>{pdk.manifest.name}</b></div>
            <div className="tree-kv"><span>Node</span><b>{pdk.manifest.node}</b></div>
            <div className="tree-kv"><span>Supply</span><b>{pdk.supplies[pdk.defaultSupply].nominal} V</b></div>
            <div className="tree-kv"><span>Version</span><b>{project.pdk.version}</b></div>
          </TreeSection>
        )}
        {cells.length > 0 && (
          <TreeSection label="Schematics" open forceOpen={needle ? true : undefined}>
            {cells.map((c) => (
              <TreeRow key={c.id} icon="schematic" name={c.name} strong={c.id === cellId} onClick={() => actions.openCell(c.id)} onContextMenu={(e) => setMenu({ ...menuAt(e), items: cellMenu(c, project.cells, setPrompt) })} />
            ))}
          </TreeSection>
        )}
        {devices.length > 0 && (
          <TreeSection label="Transistors" open forceOpen={needle ? true : undefined}>
            {devices.map(deviceRow)}
          </TreeSection>
        )}
        {passives.length > 0 && (
          <TreeSection label="Passives and diodes" open={smallCircuit} forceOpen={needle ? true : undefined}>
            {passives.map((p) =>
              p.kind === "device" ? deviceRow(p) : row(p.id, p.kind as "res" | "cap" | "ind", p.name, passiveDetail(p)),
            )}
          </TreeSection>
        )}
        {sources.length > 0 && (
          <TreeSection label="Sources" open={smallCircuit} forceOpen={needle ? true : undefined}>
            {sources.map((p) =>
              p.kind === "port"
                ? row(p.id, "port", p.name, sourceDetail(p))
                : row(p.id, sourceIcon(p), p.name, sourceDetail(p)),
            )}
          </TreeSection>
        )}
        {analogExtras.length > 0 && (
          <TreeSection label="Analog / RF / RTL" open={smallCircuit} forceOpen={needle ? true : undefined}>
            {analogExtras.map((p) =>
              row(p.id, isControlled(p.kind) ? "controlled" : (p.kind as IconName), p.name, p.kind.toUpperCase()),
            )}
          </TreeSection>
        )}
        {blocks.length > 0 && (
          <TreeSection label="Blocks" open forceOpen={needle ? true : undefined}>
            {blocks.map((p) => row(p.id, "block", p.name, project.cells.find((c) => c.id === p.cell)?.name))}
          </TreeSection>
        )}
        {libraries.length > 0 && (
          <TreeSection label="SPICE Libraries" open={smallCircuit} forceOpen={needle ? true : undefined}>
            {libraries.map((lib) => (
              <TreeRow
                key={lib.id}
                icon="block"
                name={lib.name}
                detail={`${lib.ports.length}p`}
                title={`Click to place ${lib.name} (${lib.ports.join(", ")})`}
                onClick={() => startPlacing({ kind: "extsubckt", subcktId: lib.id, rot: 0, flip: false })}
              />
            ))}
          </TreeSection>
        )}
        {pins.length > 0 && (
          <TreeSection label="Pins" open={smallCircuit} forceOpen={needle ? true : undefined}>
            {pins.map((p) => row(p.id, p.dir === "out" || p.dir === "inout" ? "pinOut" : p.dir === "power" ? "vdd" : p.dir === "ground" ? "gnd" : "pinIn", p.name || "unnamed", p.dir ?? "in"))}
          </TreeSection>
        )}
        {nets.length > 0 && (
          <TreeSection label="Nets" open forceOpen={needle ? true : undefined}>
            {nets.map((n) => {
              const plotted = traces.includes(n.name);
              return (
                <TreeRow
                  key={n.name}
                  name={n.isGround ? "ground" : n.name.toUpperCase()}
                  detail={`${n.pins.length} ${n.pins.length === 1 ? "pin" : "pins"}`}
                  selected={n.wires.length > 0 && n.wires.every((w) => wireSel.has(w))}
                  onClick={() => (actions.setTool({ type: "select" }), actions.select([], n.wires))}
                  onContextMenu={(e) => setMenu({ ...menuAt(e), items: netMenu(n, plotted) })}
                  before={
                    <button
                      className="tree-eye"
                      disabled={n.isGround}
                      title={n.isGround ? "Ground is always 0 V" : plotted ? "Remove from the plot" : "Plot this net"}
                      aria-label={plotted ? `Remove ${n.name} from the plot` : `Plot ${n.name}`}
                      onClick={() => actions.toggleTrace(n.name)}
                    >
                      <Icon name={plotted ? "eye" : "eyeOff"} size={15} />
                    </button>
                  }
                />
              );
            })}
          </TreeSection>
        )}
        {needle && !cells.length && !devices.length && !passives.length && !sources.length && !analogExtras.length && !blocks.length && !libraries.length && !pins.length && !nets.length && (
          <TreeNote>Nothing matches “{query.trim()}”</TreeNote>
        )}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} label="Browser" data={{ "data-browser": "ctx-menu" }} onClose={() => setMenu(null)} />}
      {prompt && <NamePrompt title={prompt.title} label={prompt.label} action={prompt.action} initial={prompt.initial} onSubmit={prompt.submit} onClose={() => setPrompt(null)} />}
    </aside>
  );
}
