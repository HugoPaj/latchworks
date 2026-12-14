// Logic and bus lanes in the result viewer (Waveforms.tsx): selecting signals in the signal table
// (Ctrl+click, Shift+click), the trace menu's "Show as logic" and "Group as bus", the lane menu
// (radix, bit order, threshold, rename, ungroup), the digital rows of the signal table with the
// values at the cursors, and the lane settings dialog. What the lanes hold is
// wave-digital-lanes.ts; the drawing is wave-digital-draw.ts.

import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { busAt, busSiblings, busName, formatBusValue, logicAt, RADIX_LABEL, type Radix } from "../../../core/wave-digital.ts";
import { eng, parseEng } from "../../../core/format.ts";
import { traceVariable, variableLabel, type ResultSet } from "../model/results.ts";
import { useWaveField } from "../model/wave-view-store.ts";
import { actions } from "../store.ts";
import { ContextMenu, type MenuEntry } from "./ContextMenu.tsx";
import { Dialog } from "./Dialog.tsx";
import { PanelBoundary } from "./ErrorBoundary.tsx";
import { Icon } from "./Icon.tsx";
import { NamePrompt } from "./NamePrompt.tsx";
import { Select } from "./Select.tsx";
import { digitalColour } from "./wave-digital-draw.ts";
import { busOf, digitalKinds, groupAsBus, moveBit, setLogic, setLogicLevels, ungroupBus, updateBus, type DigitalLane, type LogicLevels, type WaveDigital } from "./wave-digital-lanes.ts";
import type { Curve, Lane } from "./waveview.ts";
import "./wave-digital.css";

const RADIXES: Radix[] = ["hex", "unsigned", "signed", "binary"];

type Editing = { kind: "logic" | "bus"; id: string };

/** The viewer's digital state and the pieces Waveforms.tsx puts in its table, menus and plot. */
export function useWaveDigital({ slot, set, shown, traces, lanes, cursors, colour }: {
  slot: string;
  set: ResultSet | null;
  shown: string[];
  traces: string[];
  lanes: Lane[];
  cursors: { a: number | null; b: number | null };
  colour: (c: Curve) => string;
}) {
  const [digital, setDigital] = useWaveField(slot, "digital");
  const [selected, setSelected] = useState<string[]>([]);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; lane: DigitalLane; doc: Document } | null>(null);
  const enabled = !!set && digitalKinds(set.kind);
  const digitalLanes = useMemo(() => lanes.map((l) => l.digital).filter((d): d is DigitalLane => !!d), [lanes]);

  // The signal table's order: the analog rows, then the logic rows.
  const order = useMemo(() => {
    const out: string[] = [];
    for (const l of lanes) for (const c of l.curves) if (shown[c.signal] && !out.includes(shown[c.signal])) out.push(shown[c.signal]);
    for (const d of digitalLanes) if (d.kind === "logic") out.push(d.id);
    return out;
  }, [lanes, shown, digitalLanes]);
  // A selection keeps only rows still listed.
  useEffect(() => {
    setSelected((s) => (s.every((v) => order.includes(v)) ? s : s.filter((v) => order.includes(v))));
  }, [order]);

  const label = (v: string) => variableLabel(v);
  const traceOf = (v: string) => traces.find((t) => traceVariable(t) === v || t === v);

  /** A click on a row: Ctrl / ⌘ adds or removes it, Shift selects the rows from the last one; returns true when it changed the selection. */
  const clickRow = (variable: string, e: ReactMouseEvent) => {
    if (e.shiftKey && anchor && order.includes(anchor)) {
      const [i, j] = [order.indexOf(anchor), order.indexOf(variable)].sort((p, q) => p - q);
      setSelected(order.slice(i, j + 1));
      return true;
    }
    if (e.ctrlKey || e.metaKey) {
      setSelected((s) => (s.includes(variable) ? s.filter((v) => v !== variable) : [...s, variable]));
      setAnchor(variable);
      return true;
    }
    setSelected([]);
    setAnchor(variable);
    return false;
  };

  const group = (variables: string[]) => {
    // Bits not plotted yet are added to the plot.
    for (const v of variables) if (!traceOf(v)) actions.toggleTrace(/^v\((.*)\)$/.exec(v)?.[1] ?? v);
    const { digital: next, bus } = groupAsBus(digital, variables, label);
    setDigital(next);
    setSelected([]);
    actions.toast(`Grouped ${bus.bits.length} signals as ${bus.name}.`);
  };

  /** "Group as bus" for a row: the selection when it holds the row and another, else the other bits of the row's bus by name. */
  const groupItem = (variable: string): MenuEntry => {
    const sel = selected.includes(variable) && selected.length > 1 ? selected : null;
    const siblings = !sel && set ? busSiblings(variable, set.variables.filter((v) => v.startsWith("v("))) : [];
    const what = sel ?? (siblings.length > 1 ? siblings : null);
    return {
      label: sel ? `Group ${sel.length} signals as bus` : what ? `Group ${busName(what.map(label))} as bus` : "Group as bus",
      id: "group-bus",
      disabled: !enabled || !what,
      disabledReason: !enabled ? "Buses are read along time or a DC sweep: open a transient result" : "Select two or more signals first: Ctrl+click their rows",
      onClick: () => what && group(what),
    };
  };

  /** Items for the trace menu of an analog row. */
  const traceItems = (variable: string): MenuEntry[] => [
    {
      label: "Show as logic",
      id: "show-logic",
      checked: false,
      disabled: !enabled,
      disabledReason: "Logic is read along time or a DC sweep: open a transient result",
      onClick: () => setDigital(setLogic(digital, variable, true)),
    },
    groupItem(variable),
  ];

  const removeFromPlot = (bits: string[]) => {
    for (const v of bits) {
      const t = traceOf(v);
      if (t) actions.toggleTrace(t);
    }
  };

  const busOfLane = (lane: DigitalLane) => digital.buses.find((b) => b.id === lane.id) ?? null;

  /** The menu of a logic or bus lane (its row in the table, or the lane in the plot). */
  const laneItems = (lane: DigitalLane): MenuEntry[] => {
    if (lane.kind === "logic") {
      return [
        { label: "Show as logic", id: "show-logic", checked: true, onClick: () => setDigital(setLogic(digital, lane.id, false)) },
        { label: "Threshold…", id: "threshold", onClick: () => setEditing({ kind: "logic", id: lane.id }) },
        groupItem(lane.id),
        { type: "divider" },
        { label: "Remove from plot", id: "remove", danger: true, disabled: !traceOf(lane.id), disabledReason: "This signal is part of the analysis and is always shown", onClick: () => (removeFromPlot([lane.id]), setDigital(setLogic(digital, lane.id, false))) },
      ];
    }
    const bus = busOfLane(lane);
    if (!bus) return [];
    return [
      { label: "Radix", id: "radix", submenu: RADIXES.map((r) => ({ label: RADIX_LABEL[r], id: `radix-${r}`, checked: bus.radix === r, onClick: () => setDigital(updateBus(digital, bus.id, { radix: r })) })) },
      { label: "Reverse bit order", id: "reverse", disabled: bus.bits.length < 2, disabledReason: "The bus has one bit", onClick: () => setDigital(updateBus(digital, bus.id, { bits: [...bus.bits].reverse() })) },
      { label: "Bits and threshold…", id: "settings", onClick: () => setEditing({ kind: "bus", id: bus.id }) },
      { label: "Rename…", id: "rename", onClick: () => setRenaming(bus.id) },
      { type: "divider" },
      { label: "Ungroup", id: "ungroup", onClick: () => setDigital(ungroupBus(digital, bus.id)) },
      { label: "Remove from plot", id: "remove", danger: true, onClick: () => (removeFromPlot(bus.bits), setDigital(ungroupBus(digital, bus.id))) },
    ];
  };

  const openLaneMenu = (lane: DigitalLane, x: number, y: number, doc: Document) => setMenu({ x, y, lane, doc });

  /** The value of a digital lane at a cursor, as the table shows it. */
  const valueAt = (lane: DigitalLane, at: number | null): string => {
    if (at === null) return "–";
    if (lane.kind === "logic") return String(logicAt(lane.logic[0] ?? [], at) ?? "–");
    const seg = busAt(lane.bus ?? [], at);
    return seg ? formatBusValue(seg.code, lane.bits.length, lane.radix, true) : "–";
  };
  const deltaOf = (lane: DigitalLane): string => {
    if (lane.kind !== "bus" || cursors.a === null || cursors.b === null) return "–";
    const a = busAt(lane.bus ?? [], cursors.a)?.code ?? null;
    const b = busAt(lane.bus ?? [], cursors.b)?.code ?? null;
    if (a === null || b === null) return "–";
    const w = BigInt(lane.bits.length);
    const signed = (c: bigint) => (lane.radix === "signed" && c >= 1n << (w - 1n) ? c - (1n << w) : c);
    const d = signed(b) - signed(a);
    return d > 0n ? `+${d}` : String(d);
  };

  /** The digital lanes' rows of the signal table, after the analog ones. */
  const tableRows = (showA: boolean, hasB: boolean) =>
    digitalLanes.map((lane) => {
      const isLogic = lane.kind === "logic";
      const sel = isLogic && selected.includes(lane.id);
      return (
        <tr
          key={`${lane.kind}:${lane.id}`}
          className={`dg-row${sel ? " sel" : ""}`}
          data-wave-digital={lane.kind}
          data-trace-row={isLogic ? lane.id : undefined}
          title={`${isLogic ? `${lane.name} as logic` : `${lane.bits.map(label).join(", ")}, most significant first`}: threshold ${eng(lane.threshold, "V")}${lane.firstRunOnly ? ". Read from the first run" : ""}`}
          onClick={(e) => isLogic && clickRow(lane.id, e)}
          onContextMenu={(e) => {
            e.preventDefault();
            openLaneMenu(lane, e.clientX, e.clientY, e.currentTarget.ownerDocument);
          }}
        >
          <td><span className="chip" style={{ background: digitalColour(lane, colour) }} />{lane.name}</td>
          {showA && <td>{valueAt(lane, cursors.a)}</td>}
          {hasB && <td>{valueAt(lane, cursors.b)}</td>}
          {hasB && <td>{deltaOf(lane)}</td>}
          <td>
            <button className="x" title={isLogic ? "Show as analog" : "Ungroup"} onClick={(e) => {
              e.stopPropagation();
              setDigital(isLogic ? setLogic(digital, lane.id, false) : ungroupBus(digital, lane.id));
            }}>×</button>
          </td>
        </tr>
      );
    });

  const editedBus = editing?.kind === "bus" ? digital.buses.find((b) => b.id === editing.id) ?? null : null;
  const editedLane = editing ? digitalLanes.find((d) => d.kind === editing.kind && d.id === editing.id) ?? null : null;
  const renamed = renaming ? digital.buses.find((b) => b.id === renaming) ?? null : null;
  const dialogs = (
    <>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          doc={menu.doc}
          label={`${menu.lane.name} menu`}
          data={{ "data-wave": "digital-menu" }}
          items={laneItems(menu.lane)}
          onClose={() => setMenu(null)}
        />
      )}
      {editing && (editing.kind === "logic" ? digital.logic[editing.id] : editedBus) && (
        <PanelBoundary panel="wave-digital" label="logic lane settings">
          <DigitalSettings
            digital={digital}
            editing={editing}
            lane={editedLane}
            label={label}
            onChange={setDigital}
            onClose={() => setEditing(null)}
          />
        </PanelBoundary>
      )}
      {renamed && (
        <PanelBoundary panel="wave-digital-rename" label="rename bus">
          <NamePrompt
            title="Rename bus"
            label="Name"
            action="Rename"
            initial={renamed.name}
            onSubmit={(name) => void setDigital(updateBus(digital, renamed.id, { name }))}
            onClose={() => setRenaming(null)}
          />
        </PanelBoundary>
      )}
    </>
  );

  return {
    digital,
    count: digitalLanes.length,
    isSelected: (v: string) => selected.includes(v),
    clickRow,
    traceItems,
    openLaneMenu,
    tableRows,
    dialogs,
    busOf: (v: string) => busOf(digital, v),
  };
}

/** A voltage entry that commits on Enter or blur; "Auto" returns it to the default. */
function LevelField({ label, value, isSet, onChange, title }: { label: string; value: number; isSet: boolean; onChange: (v: number | undefined) => void; title: string }) {
  const [text, setText] = useState(eng(value, "V"));
  const [bad, setBad] = useState(false);
  useEffect(() => {
    setText(eng(value, "V"));
    setBad(false);
  }, [value]);
  const commit = () => {
    const v = parseEng(text);
    if (v === null) return setBad(true);
    setBad(false);
    // Only an edit sets the level: focusing and leaving the field keeps it on Auto.
    if (text.trim() !== eng(value, "V").trim() && (v !== value || !isSet)) onChange(v);
  };
  return (
    <label className="set-row" title={title}>
      <span className="set-label">{label}</span>
      <span className={`set-value${bad ? " bad" : ""}`}>
        {isSet && <button className="ghost small" onClick={(e) => (e.preventDefault(), onChange(undefined))} title="Return to the default">Auto</button>}
        <input value={text} inputMode="decimal" aria-invalid={bad} onChange={(e) => (setText(e.target.value), setBad(false))} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
      </span>
    </label>
  );
}

/** Threshold and hysteresis of a logic lane; also name, radix and bit order of a bus. Changes apply at once. */
function DigitalSettings({ digital, editing, lane, label, onChange, onClose }: {
  digital: WaveDigital;
  editing: Editing;
  lane: DigitalLane | null;
  label: (v: string) => string;
  onChange: (d: WaveDigital) => void;
  onClose: () => void;
}) {
  const bus = editing.kind === "bus" ? digital.buses.find((b) => b.id === editing.id) ?? null : null;
  const levels: LogicLevels = bus ?? digital.logic[editing.id] ?? {};
  const setLevels = (patch: LogicLevels) => onChange(bus ? updateBus(digital, bus.id, patch) : setLogicLevels(digital, editing.id, patch));
  const from = lane?.from === "supply" ? "the midpoint of the supply V(VDD)" : "the midpoint of the signal's own range";
  const name = bus ? bus.name : label(editing.id);
  return (
    <Dialog title={bus ? `Bus ${name}` : `Logic ${name}`} floating windowName="wave-digital" className="dg-dialog" onClose={onClose}>
      <div className="set-rows" data-wave="digital-settings">
        {bus && (
          <label className="set-row">
            <span className="set-label">Radix</span>
            <span className="set-value">
              <Select value={bus.radix} aria-label="Radix" onChange={(e) => onChange(updateBus(digital, bus.id, { radix: e.target.value as Radix }))}>
                {RADIXES.map((r) => <option key={r} value={r}>{RADIX_LABEL[r]}</option>)}
              </Select>
            </span>
          </label>
        )}
        <LevelField label="Threshold" value={lane?.threshold ?? levels.threshold ?? 0} isSet={levels.threshold !== undefined} title={`A sample above the band is 1, below it 0, inside it X. By default ${from}.`} onChange={(threshold) => setLevels({ threshold })} />
        <LevelField label="Hysteresis band" value={lane?.hysteresis ?? levels.hysteresis ?? 0} isSet={levels.hysteresis !== undefined} title="The band's full width, centred on the threshold. By default a tenth of the swing." onChange={(hysteresis) => setLevels({ hysteresis: hysteresis === undefined ? undefined : Math.max(0, hysteresis) })} />
      </div>
      {bus && (
        <>
          <div className="sec-h">
            Bits <span className="n">{bus.bits.length}</span>
            <span className="spacer" />
            <button className="ghost small" disabled={bus.bits.length < 2} onClick={() => onChange(updateBus(digital, bus.id, { bits: [...bus.bits].reverse() }))}>Reverse</button>
          </div>
          <ol className="dg-bits" data-wave="bus-bits">
            {bus.bits.map((v, i) => (
              <li key={v}>
                <span className="dg-bit-n">{bus.bits.length - 1 - i}</span>
                <span className="dg-bit-name">{label(v)}</span>
                <button className="icon small" title="Move towards the most significant bit" aria-label={`Move ${label(v)} up`} disabled={i === 0} onClick={() => onChange(updateBus(digital, bus.id, { bits: moveBit(bus.bits, i, -1) }))}><Icon name="up" size={13} /></button>
                <button className="icon small" title="Move towards the least significant bit" aria-label={`Move ${label(v)} down`} disabled={i === bus.bits.length - 1} onClick={() => onChange(updateBus(digital, bus.id, { bits: moveBit(bus.bits, i, 1) }))}><Icon name="down" size={13} /></button>
                <button className="icon small" title="Take out of the bus" aria-label={`Take ${label(v)} out of the bus`} disabled={bus.bits.length < 2} onClick={() => onChange(updateBus(digital, bus.id, { bits: bus.bits.filter((x) => x !== v) }))}><Icon name="close" size={13} /></button>
              </li>
            ))}
          </ol>
        </>
      )}
    </Dialog>
  );
}
