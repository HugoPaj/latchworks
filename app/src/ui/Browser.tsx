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
import { TREE_FILTER_ROWS, TreeFilter, TreeNote, TreeRow, TreeSection } from "./Tree.tsx";
import { DEVICE_ICON } from "./Ribbon.tsx";
import { RegionTag, useOpView } from "./OperatingPoint.tsx";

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
    <TreeRow key={id} icon={icon} name={name} detail={detail} tag={tag} selected={selected.has(id)} onClick={() => pick(id)} />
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
              <TreeRow key={c.id} icon="schematic" name={c.name} strong={c.id === cellId} onClick={() => actions.openCell(c.id)} />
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
    </aside>
  );
}
