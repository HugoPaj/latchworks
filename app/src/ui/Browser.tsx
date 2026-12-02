// The browser: everything in the project as a tree. Click to select and jump to a part,
// use the eye to plot a net.

import { useState, type ReactNode } from "react";
import { deviceSummary } from "../../../core/pdk.ts";
import { passiveSummary, PASSIVE_DEFAULT, waveSummary } from "../../../core/model/symbols.ts";
import { isControlled, isPassive, isSource } from "../../../core/model/types.ts";
import { startPlacing } from "../shortcuts.ts";
import { actions, derived, useApp } from "../store.ts";
import { MaxButton } from "./MaxButton.tsx";
import { panelActions } from "./panels.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { DEVICE_ICON } from "./Ribbon.tsx";
import { RegionTag, useOpView } from "./OperatingPoint.tsx";

/** Rows shown in a folder before "Show all": a sheet can hold thousands of parts and nets. */
const FOLDER_ROWS = 200;

function Folder(props: { label: string; icon?: IconName; count?: number; open?: boolean; forceOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(props.open ?? false);
  const [all, setAll] = useState(false);
  const expanded = props.forceOpen ?? open;
  const rows = Array.isArray(props.children) ? props.children : null;
  const hidden = rows && !all && rows.length > FOLDER_ROWS ? rows.length - FOLDER_ROWS : 0;
  return (
    <>
      <button className="tree-row folder" aria-expanded={expanded} onClick={() => setOpen(!expanded)}>
        <Icon name={expanded ? "down" : "right"} size={11} />
        <Icon name={props.icon ?? "folder"} size={15} />
        <span className="tree-name">{props.label}</span>
        {props.count !== undefined && <span className="tree-count">{props.count}</span>}
      </button>
      {expanded && (
        <div className="tree-kids">
          {hidden ? rows!.slice(0, FOLDER_ROWS) : props.children}
          {hidden > 0 && (
            <button className="tree-row" onClick={() => setAll(true)}>
              <span className="tree-indent" />
              <span className="tree-detail">Show all {rows!.length} ({hidden} more)</span>
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function Browser() {
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const selection = useApp((s) => s.selection);
  const traces = useApp((s) => s.traces);
  const [query, setQuery] = useState("");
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
    <button key={id} className={`tree-row${selected.has(id) ? " on" : ""}`} onClick={() => pick(id)}>
      <span className="tree-indent" />
      <Icon name={icon} size={15} />
      <span className="tree-name">{name}</span>
      {detail && <span className="tree-detail">{detail}</span>}
      {tag}
    </button>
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
          <span className="muted small">{parts.length} {parts.length === 1 ? "part" : "parts"}</span>
          <MaxButton id="browser" label="browser" small />
        </span>
      </div>
      <div className="browser-search">
        <Icon name="search" size={13} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && query && setQuery("")}
          placeholder="Filter…"
          aria-label="Filter browser"
          spellCheck={false}
        />
        {query && (
          <button className="browser-search-clear" title="Clear filter" aria-label="Clear filter" onClick={() => setQuery("")}>×</button>
        )}
      </div>
      <div className="tree">
        <div className="tree-row root"><Icon name="folderOpen" size={15} /><span className="tree-name">{project.name}</span></div>
        {!needle && (
          <Folder label="Process" icon="chip">
            <div className="tree-kv"><span>PDK</span><b>{pdk.manifest.name}</b></div>
            <div className="tree-kv"><span>Node</span><b>{pdk.manifest.node}</b></div>
            <div className="tree-kv"><span>Supply</span><b>{pdk.supplies[pdk.defaultSupply].nominal} V</b></div>
            <div className="tree-kv"><span>Version</span><b>{project.pdk.version}</b></div>
          </Folder>
        )}
        {(!needle || cells.length > 0) && (
          <Folder label="Schematics" count={cells.length} open forceOpen={needle ? true : undefined}>
            {cells.map((c) => (
              <button key={c.id} className={`tree-row${c.id === cellId ? " current" : ""}`} onClick={() => actions.openCell(c.id)}>
                <span className="tree-indent" />
                <Icon name="schematic" size={15} />
                <span className="tree-name">{c.name}</span>
                {c.id === cellId && <span className="tree-detail">open</span>}
              </button>
            ))}
          </Folder>
        )}
        {(!needle || devices.length > 0) && (
          <Folder label="Transistors" count={devices.length} open forceOpen={needle ? true : undefined}>
            {devices.map(deviceRow)}
          </Folder>
        )}
        {passives.length > 0 && (
          <Folder label="Passives and diodes" count={passives.length} open={smallCircuit} forceOpen={needle ? true : undefined}>
            {passives.map((p) =>
              p.kind === "device" ? deviceRow(p) : row(p.id, p.kind as "res" | "cap" | "ind", p.name, passiveDetail(p)),
            )}
          </Folder>
        )}
        {(!needle || sources.length > 0) && (
          <Folder label="Sources" count={sources.length} open={smallCircuit} forceOpen={needle ? true : undefined}>
            {sources.map((p) =>
              p.kind === "port"
                ? row(p.id, "port", p.name, sourceDetail(p))
                : row(p.id, sourceIcon(p), p.name, sourceDetail(p)),
            )}
          </Folder>
        )}
        {analogExtras.length > 0 && (
          <Folder label="Analog / RF / RTL" count={analogExtras.length} open={smallCircuit} forceOpen={needle ? true : undefined}>
            {analogExtras.map((p) =>
              row(p.id, isControlled(p.kind) ? "controlled" : (p.kind as IconName), p.name, p.kind.toUpperCase()),
            )}
          </Folder>
        )}
        {blocks.length > 0 && (
          <Folder label="Blocks" count={blocks.length} open forceOpen={needle ? true : undefined}>
            {blocks.map((p) => row(p.id, "block", p.name, project.cells.find((c) => c.id === p.cell)?.name))}
          </Folder>
        )}
        {libraries.length > 0 && (
          <Folder label="SPICE Libraries" count={libraries.length} open={smallCircuit} forceOpen={needle ? true : undefined}>
            {libraries.map((lib) => (
              <button
                key={lib.id}
                className="tree-row"
                title={`Click to place ${lib.name} (${lib.ports.join(", ")})`}
                onClick={() => startPlacing({ kind: "extsubckt", subcktId: lib.id, rot: 0, flip: false })}
              >
                <span className="tree-indent" />
                <Icon name="block" size={15} />
                <span className="tree-name">{lib.name}</span>
                <span className="tree-detail">{lib.ports.length}p</span>
              </button>
            ))}
          </Folder>
        )}
        {(!needle || pins.length > 0) && (
          <Folder label="Pins" count={pins.length} open={smallCircuit} forceOpen={needle ? true : undefined}>
            {pins.map((p) => row(p.id, p.dir === "out" || p.dir === "inout" ? "pinOut" : p.dir === "power" ? "vdd" : p.dir === "ground" ? "gnd" : "pinIn", p.name || "unnamed", p.dir ?? "in"))}
          </Folder>
        )}
        {(!needle || nets.length > 0) && (
          <Folder label="Nets" count={nets.length} open forceOpen={needle ? true : undefined}>
            {nets.map((n) => {
              const plotted = traces.includes(n.name);
              return (
                <div key={n.name} className={`tree-row split${n.wires.length > 0 && n.wires.every((w) => wireSel.has(w)) ? " on" : ""}`}>
                  <button
                    className="tree-eye"
                    disabled={n.isGround}
                    title={n.isGround ? "Ground is always 0 V" : plotted ? "Remove from the plot" : "Plot this net"}
                    aria-label={plotted ? `Remove ${n.name} from the plot` : `Plot ${n.name}`}
                    onClick={() => actions.toggleTrace(n.name)}
                  >
                    <Icon name={plotted ? "eye" : "eyeOff"} size={15} />
                  </button>
                  <button className="tree-main" onClick={() => (actions.setTool({ type: "select" }), actions.select([], n.wires))}>
                    <span className="tree-name">{n.isGround ? "ground" : n.name.toUpperCase()}</span>
                    <span className="tree-detail">{n.pins.length} {n.pins.length === 1 ? "pin" : "pins"}</span>
                  </button>
                </div>
              );
            })}
          </Folder>
        )}
      </div>
    </aside>
  );
}
