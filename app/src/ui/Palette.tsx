// Left panel: tools and everything that can be placed. Transistors come from the PDK package.

import { canUseAsBlock } from "../model/edit.ts";
import { cellPorts } from "../model/symbols.ts";
import { protoFor, startPlacing } from "../shortcuts.ts";
import { actions, derived, useApp } from "../store.ts";

function Item(props: { id: string; label: string; hint?: string; keys?: string; active?: boolean; onClick: () => void }) {
  return (
    <button className={`pal-item${props.active ? " on" : ""}`} data-tut-id={`palette-${props.id}`} onClick={props.onClick} title={props.hint}>
      <span className="pal-label">{props.label}</span>
      {props.hint && <span className="pal-hint">{props.hint}</span>}
      {props.keys && <kbd>{props.keys}</kbd>}
    </button>
  );
}

export function Palette() {
  const tool = useApp((s) => s.tool);
  const project = useApp((s) => s.project);
  useApp((s) => s.cellId);
  const d = derived();
  if (!d || !project) return null;
  const { pdk } = d.env;
  const placing = tool.type === "place" ? tool.proto : null;
  const keyFor = (deviceId: string) => (pdk.defaultDevices.nmos === deviceId ? "N" : pdk.defaultDevices.pmos === deviceId ? "P" : undefined);
  const blocks = project.cells.filter((c) => canUseAsBlock(d.cell, c, d.env));
  const candidates = project.cells.filter((c) => c.id !== d.cell.id && cellPorts(c).length === 0);

  return (
    <aside className="palette" aria-label="Parts">
      <section>
        <h4>Tools</h4>
        <Item id="select" label="Select and move" keys="Esc" active={tool.type === "select"} onClick={() => actions.setTool({ type: "select" })} />
        <Item id="wire" label="Wire" hint="Click pin to pin" keys="W" active={tool.type === "wire"} onClick={() => actions.setTool({ type: "wire" })} />
        <Item id="probe" label="Probe" hint="Click a net to plot it" keys="T" active={tool.type === "probe"} onClick={() => actions.setTool({ type: "probe" })} />
      </section>
      <section>
        <h4>Transistors <span className="tag">{pdk.manifest.name}</span></h4>
        {pdk.devices.map((dev) => (
          <Item
            key={dev.id}
            id={dev.kind === "nmos" && pdk.defaultDevices.nmos === dev.id ? "nmos" : dev.kind === "pmos" && pdk.defaultDevices.pmos === dev.id ? "pmos" : dev.id}
            label={dev.label}
            hint={dev.description}
            keys={keyFor(dev.id)}
            active={placing?.device === dev.id}
            onClick={() => startPlacing({ kind: "device", device: dev.id, rot: 0, flip: false })}
          />
        ))}
      </section>
      <section>
        <h4>Power and sources</h4>
        <Item id="vdd" label="Supply (VDD)" hint={`${pdk.supplies[pdk.defaultSupply].nominal} V, provided automatically`} keys="D" active={placing?.kind === "vdd"} onClick={() => startPlacing(protoFor("vdd", pdk))} />
        <Item id="gnd" label="Ground" hint="0 V reference" keys="G" active={placing?.kind === "gnd"} onClick={() => startPlacing(protoFor("gnd", pdk))} />
        <Item id="pulse" label="Pulse source" hint="A square wave, for inputs" keys="U" active={placing?.kind === "vsource" && placing.wave?.type === "pulse"} onClick={() => startPlacing(protoFor("pulse", pdk))} />
        <Item id="dc" label="DC source" hint="A constant voltage" keys="V" active={placing?.kind === "vsource" && placing.wave?.type === "dc"} onClick={() => startPlacing(protoFor("dc", pdk))} />
      </section>
      <section>
        <h4>Pins and names</h4>
        <Item id="in" label="Input pin" keys="I" active={placing?.kind === "pin" && placing.dir === "in"} onClick={() => startPlacing(protoFor("in", pdk))} />
        <Item id="out" label="Output pin" keys="O" active={placing?.kind === "pin" && placing.dir === "out"} onClick={() => startPlacing(protoFor("out", pdk))} />
        <Item id="label" label="Net label" hint="Same name = connected" keys="L" active={placing?.kind === "label"} onClick={() => startPlacing(protoFor("label", pdk))} />
      </section>
      <section>
        <h4>Blocks</h4>
        {blocks.map((c) => (
          <Item key={c.id} id={`block-${c.name}`} label={c.name} hint={cellPorts(c).length === 1 ? "1 pin" : `${cellPorts(c).length} pins`} active={placing?.cell === c.id} onClick={() => startPlacing({ kind: "block", cell: c.id, rot: 0, flip: false })} />
        ))}
        {blocks.length === 0 && (
          <p className="muted small">
            {candidates.length > 0
              ? "Add input and output pins to a schematic and it appears here as a reusable block."
              : "Any other schematic with pins can be placed here as a block. Add one with + in the tab bar."}
          </p>
        )}
      </section>
    </aside>
  );
}
