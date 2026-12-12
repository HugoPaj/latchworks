// The browser: everything in the project as a tree. Cells open to their views (schematic,
// symbol, layout, and each behavioural, SPICE or extracted view; "Add view…" adds one). Click to
// select and jump to a part, use the eye to plot a net.

import { useState, type MouseEvent, type ReactNode } from "react";
import { deviceSummary } from "../../../core/pdk.ts";
import { passiveSummary, PASSIVE_DEFAULT, resolvedPartParams, sourceSummary } from "../../../core/model/symbols.ts";
import { isControlled, isPassive, isSource } from "../../../core/model/types.ts";
import { placeInNewSchematic, startPlacing } from "../shortcuts.ts";
import { actions, derived, useApp } from "../store.ts";
import { MaxButton } from "./MaxButton.tsx";
import { panelActions } from "./panels.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { TREE_FILTER_ROWS, TreeBranch, TreeFilter, TreeNote, TreeRow, TreeSection } from "./Tree.tsx";
import { cellViewRows, cellViewTags, showsSchematic, type CellViewRow } from "../model/cell-views-ui.ts";
import { defaultCellView } from "../../../core/model/cell-views.ts";
import { canUseAsBlock } from "../../../core/model/edit.ts";
import { pressCellRow } from "../canvas/schematic-drop.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import "./cell-views.css";
import { DEVICE_ICON } from "./Ribbon.tsx";
import { RegionTag, useOpView } from "./OperatingPoint.tsx";
import { ContextMenu, menuPointFor, type MenuEntry } from "./ContextMenu.tsx";
import { NamePrompt } from "./NamePrompt.tsx";
import { copyText, showInLayout } from "./show-in.ts";
import type { Net } from "../../../core/model/connectivity.ts";
import type { Cell, Part } from "../../../core/model/types.ts";
import type { MenuItem } from "./ContextMenu.tsx";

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

/** Opens a cell where it is edited: its schematic, else its layout, else its default view in the view editor. */
function openCellMain(cell: Cell) {
  actions.openCell(cell.id);
  if (showsSchematic(cell)) return actions.setWorkspace("schematic");
  if (cell.layout) return actions.setWorkspace("layout");
  const v = defaultCellView(cell) ?? cell.views?.[0];
  if (v) actions.openCellView(cell.id, v.id);
}

/** Opens one of a cell's views (a Browser row under the cell). */
function openViewRow(cell: Cell, row: CellViewRow) {
  if (row.kind === "schematic") return (actions.openCell(cell.id), actions.setWorkspace("schematic"));
  if (row.kind === "layout") return (actions.openCell(cell.id), actions.setWorkspace("layout"));
  if (row.kind === "symbol") return (actions.openCell(cell.id), useApp.setState({ modal: "symbol" }));
  if (row.viewId) actions.openCellView(cell.id, row.viewId);
}

/** "Add view…": a layout, a Verilog or SPICE view with the cell's ports, or its symbol. */
function addViewItems(cell: Cell): MenuItem[] {
  return [
    { label: cell.layout ? "Open layout" : "Layout", id: "add-layout", icon: "chip", onClick: () => (actions.openCell(cell.id), actions.setWorkspace("layout")) },
    { label: "Behavioural (Verilog)", id: "add-behavioral", icon: "verilog", onClick: () => (actions.openCell(cell.id), actions.addCellView("behavioral")) },
    { label: "SPICE (.subckt)", id: "add-spice", icon: "netlist", onClick: () => (actions.openCell(cell.id), actions.addCellView("spice")) },
    { label: "Symbol", id: "add-symbol", icon: "block", onClick: () => (actions.openCell(cell.id), useApp.setState({ modal: "symbol" })) },
  ];
}

/** Placing the cell as a block: in the schematic open now, when it can hold it, or in a new one. */
function placeItems(cell: Cell): MenuEntry[] {
  const d = derived();
  if (!d) return [];
  const ports = cellPorts(cell).length > 0;
  const here = d.cell.id !== cell.id && canUseAsBlock(d.cell, cell, d.env);
  return [
    ...(d.cell.id !== cell.id
      ? [{
          label: `Place in ${d.cell.name}`,
          id: "place-here",
          disabled: !here,
          disabledReason: ports ? `${cell.name} already contains ${d.cell.name}` : "Add pins to its schematic, layout or a view first",
          onClick: () => (actions.setWorkspace("schematic"), startPlacing({ kind: "block", cell: cell.id, rot: 0, flip: false })),
        } as MenuEntry]
      : []),
    {
      label: "Place in a new schematic",
      id: "place-new",
      disabled: !ports,
      disabledReason: "Add pins to its schematic, layout or a view first",
      onClick: () => placeInNewSchematic(cell.id),
    },
  ];
}

function cellMenu(cell: Cell, cells: Cell[], prompt: (p: Prompt) => void): MenuEntry[] {
  const usedBy = cells.find((c) => c.id !== cell.id && c.parts.some((p) => p.cell === cell.id));
  return [
    { label: "Open schematic", id: "open", onClick: () => (actions.openCell(cell.id), actions.setWorkspace("schematic")) },
    { label: "Open layout", id: "open-layout", onClick: () => (actions.openCell(cell.id), actions.setWorkspace("layout")) },
    { label: "Edit symbol", id: "edit-symbol", onClick: () => (actions.openCell(cell.id), useApp.setState({ modal: "symbol" })) },
    { label: "Edit views…", id: "edit-views", disabled: !cell.views?.length, disabledReason: "This cell has no Verilog, SPICE or extracted view yet", onClick: () => actions.openCellView(cell.id, cell.views![0].id) },
    { label: "Add view", id: "add-view", submenu: addViewItems(cell) },
    { type: "divider" },
    ...placeItems(cell),
    { type: "divider" },
    { label: "Rename cell…", id: "rename", onClick: () => prompt({ title: "Rename cell", label: "Name", action: "Rename", initial: cell.name, submit: (n) => tryName(() => {
      if (cells.some((c) => c.id !== cell.id && c.name.toLowerCase() === n.toLowerCase())) throw new Error(`There is already a cell called "${n}".`);
      actions.renameCell(cell.id, n);
    }) }) },
    { label: "Duplicate cell…", id: "duplicate", onClick: () => prompt({ title: "Duplicate cell", label: "Name of the copy", action: "Duplicate", initial: `${cell.name}_copy`, submit: (n) => tryName(() => actions.duplicateCell(cell.id, n)) }) },
    { label: "New cell…", id: "new", onClick: () => useApp.setState({ modal: "new-cell" }) },
    { type: "divider" },
    {
      label: "Delete",
      id: "delete",
      danger: true,
      disabled: cells.length < 2 || !!usedBy,
      disabledReason: cells.length < 2 ? "A project keeps at least one cell" : `"${usedBy?.name}" places it as a block; remove it there first`,
      onClick: () => actions.deleteCell(cell.id),
    },
  ];
}

const VIEW_ROW_ICON: Record<CellViewRow["kind"], IconName> = { schematic: "schematic", symbol: "block", layout: "chip", view: "verilog" };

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
  // Cells opened or closed by hand; the others: the open cell expanded, the rest collapsed.
  const [openCells, setOpenCells] = useState<Record<string, boolean>>({});
  const workspace = useApp((s) => s.workspace);
  const modal = useApp((s) => s.modal);
  const viewEditor = useApp((s) => s.viewEditor);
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
    return dev ? deviceSummary(dev, resolvedPartParams(p, d.env)) : "missing";
  };
  const passiveDetail = (p: (typeof parts)[number]) =>
    p.kind === "device" ? deviceDetail(p) : passiveSummary(p.kind as "res" | "cap" | "ind", p.value ?? PASSIVE_DEFAULT[p.kind as "res" | "cap" | "ind"]);
  const sourceDetail = (p: (typeof parts)[number]) =>
    p.kind === "port" ? `P${p.portNum ?? 1} · ${p.z0 ?? 50} Ω` : sourceSummary(p, pdk);

  const cells = project.cells.filter((c) => matches(c.name, c.id === cellId ? "open" : undefined, ...(c.views ?? []).map((v) => v.name)));
  // The row of the view being edited in the open cell.
  const activeRow = modal === "cell-view" && viewEditor ? `view:${viewEditor}` : modal === "symbol" ? "symbol" : workspace === "layout" ? "layout" : workspace === "schematic" ? "schematic" : "";
  const cellBranch = (c: Cell) => {
    const expanded = openCells[c.id] ?? (c.id === cellId || (!!needle && !!c.views?.some((v) => matches(v.name))));
    const rows = cellViewRows(c);
    const tags = cellViewTags(c);
    const primary = showsSchematic(c) ? "schematic" : c.layout ? "chip" : "verilog";
    const addView = (e: MouseEvent) => setMenu({ ...menuAt(e), items: addViewItems(c) });
    return (
      <TreeBranch
        key={c.id}
        expanded={expanded}
        row={
          <TreeRow
            icon={primary}
            name={c.name}
            strong={c.id === cellId}
            tag={!expanded && tags.length > 0 && <span className="cell-tags" aria-label={`Views: ${tags.join(", ")}`}>{tags.map((t) => <span key={t} className="cell-tag">{t}</span>)}</span>}
            toggle={{ expanded, label: c.name, onToggle: () => setOpenCells((o) => ({ ...o, [c.id]: !expanded })) }}
            main={{
              "data-cell": c.name,
              title: "Drag onto the schematic to place it",
              onPointerDown: (e) => pressCellRow(e, c.id, actions.toast),
            }}
            onClick={() => openCellMain(c)}
            onContextMenu={(e) => setMenu({ ...menuAt(e), items: cellMenu(c, project.cells, setPrompt) })}
            actions={
              <button className="icon small" aria-label={`Add a view to ${c.name}`} title="Add view…" data-add-view-menu={c.name} onClick={addView}>
                <Icon name="plus" size={13} />
              </button>
            }
          />
        }
      >
        {rows.map((r) => (
          <TreeBranch
            key={r.key}
            row={
              <TreeRow
                icon={r.kind === "view" ? (r.viewKind === "behavioral" ? "verilog" : "netlist") : VIEW_ROW_ICON[r.kind]}
                name={r.name}
                detail={r.detail}
                tag={r.isDefault && c.parts.length === 0 && r.kind === "view" ? <span className="cell-default" title="A block placing this cell simulates this view">default</span> : undefined}
                selected={c.id === cellId && activeRow === r.key}
                main={{ "data-cell-view": `${c.name}/${r.key}` }}
                onClick={() => openViewRow(c, r)}
                onContextMenu={(e) =>
                  setMenu({
                    ...menuAt(e),
                    items: [
                      { label: "Open", id: "open-view", onClick: () => openViewRow(c, r) },
                      r.kind === "view" && { label: "Delete view", id: "delete-view", danger: true, onClick: () => (actions.openCell(c.id), actions.removeCellView(r.viewId!)) },
                    ],
                  })
                }
              />
            }
          />
        ))}
        <TreeBranch
          key="add"
          row={<TreeRow icon="plus" name={<span className="tree-detail">Add view…</span>} main={{ "data-add-view": c.name, onClick: addView }} onContextMenu={addView} title="Add a layout, a Verilog or SPICE view, or edit the symbol" />}
        />
      </TreeBranch>
    );
  };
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
          <TreeSection label="Cells" open forceOpen={needle ? true : undefined} data={{ "data-browser": "cells" }}>
            {cells.map(cellBranch)}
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
