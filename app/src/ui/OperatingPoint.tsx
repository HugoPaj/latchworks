// Device operating points outside the drawing itself: the ribbon menu that chooses what
// is written beside the devices, the legend on the sheet, the section in the properties
// panel, the region tags of the browser, and the table of every device.

import { useEffect, useMemo, useState } from "react";
import { opLabel, opUnit, type OpValues, type Region } from "../../../core/oppoint.ts";
import { backend } from "../bridge.ts";
import {
  ANNOTATE_MODES,
  annotateMode,
  OP_GROUP_LABEL,
  opColumns,
  opCsv,
  opGroup,
  opKindLabel,
  opRows,
  opText,
  opValueText,
  REGION_HINT,
  REGION_LABEL,
  REGIONS,
  regionVar,
  sortOps,
  type OpGroup,
  type OpSort,
} from "../model/oppoint.ts";
import type { Part } from "../../../core/model/types.ts";
import { opActions, opView, useOp, type OpView } from "../opstate.ts";
import { actions, derived, useApp } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
import { eng } from "../../../core/format.ts";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";

/** The operating point as it applies to the open schematic; re-renders when it changes. */
export function useOpView(): OpView | null {
  useApp((s) => s.project);
  useApp((s) => s.cellId);
  useOp((s) => s);
  return opView();
}

const cornerText = (view: OpView, corners: Record<string, { label: string }>) => `${corners[view.corner]?.label ?? view.corner}, ${view.temperature} °C`;

export function RegionTag({ region, short }: { region: Region; short?: boolean }) {
  return (
    <span className="region-tag" style={{ color: `var(${regionVar(region)})` }} title={`${REGION_LABEL[region]}: ${REGION_HINT[region]}`}>
      {short ? { saturation: "sat", triode: "triode", subthreshold: "subth", cutoff: "off" }[region] : REGION_LABEL[region]}
    </span>
  );
}

/** Ribbon menu (View tab): what is written beside the devices, and the commands around it. */
export function AnnotateMenu() {
  const mode = useApp((s) => annotateMode(s.project));
  const running = useOp((s) => s.status === "running");
  const current = ANNOTATE_MODES.find((m) => m.id === mode)!;
  return (
    <Dropdown
      className={`rb-btn${mode !== "off" ? " on" : ""}`}
      tutId="rb-annotate"
      title={"Operating point: write each device's region, currents and voltages beside it\nComputed at the selected corner and the schematic's temperature"}
      button={<><Icon name="opPoint" /><span>{mode === "off" ? "Operating Point" : `OP: ${current.label}`} <Icon name="down" size={10} /></span></>}
    >
      {(close) => (
        <>
          <p className="menu-title">Beside each device</p>
          {ANNOTATE_MODES.map((m) => (
            <button key={m.id} role="menuitemradio" aria-checked={m.id === mode} className={m.id === mode ? "on" : ""} onClick={() => (opActions.setMode(m.id), close())}>
              <span className="menu-check">{m.id === mode && <Icon name="check" size={12} />}</span>
              <span className="menu-two"><b>{m.label}</b><small>{m.hint}</small></span>
            </button>
          ))}
          <hr />
          <button role="menuitem" disabled={running} onClick={() => (opActions.compute(), close())}>
            <span className="menu-check" />
            <span className="menu-two"><b>{running ? "Computing…" : "Compute now"}</b><small>Run the operating point of this schematic (F6)</small></span>
          </button>
          <button role="menuitem" onClick={() => (opActions.showTable(), close())}>
            <span className="menu-check" />
            <span className="menu-two"><b>Table of all devices</b><small>Sort, compare and export every operating point</small></span>
          </button>
        </>
      )}
    </Dropdown>
  );
}

/** Legend on the sheet: region colours, what the values belong to, and whether they are current. */
export function OpLegend() {
  const mode = useApp((s) => annotateMode(s.project));
  const cellId = useApp((s) => s.cellId);
  const status = useOp((s) => s.status);
  const error = useOp((s) => s.error);
  const view = useOpView();
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (status === "running") setDismissed(false);
  }, [status]);
  const d = derived();
  // Nothing computed and nothing going on: there is nothing to say, so the sheet stays clear.
  // The ribbon and F6 compute it. Once shown, it can be put away until the next run.
  if (mode === "off" || !d || (!view && status !== "running" && !error) || (dismissed && !view?.stale && status !== "running")) return null;
  const corners = d.env.pdk.simulator.ngspice.corners;
  const hasMos = !!view?.all.some((o) => o.region);
  const inBlock = view && view.prefix !== "";
  return (
    <div className={`op-legend${view?.stale ? " stale" : ""}`} role="status" aria-label="Operating point">
      <div className="op-legend-head">
        <b>Operating point</b>
        {view && <span className="muted">{cornerText(view, corners)}</span>}
        <button className="link" disabled={status === "running"} onClick={() => void opActions.run()}>{status === "running" ? "Computing…" : view ? "Update" : "Compute"}</button>
        <button className="x" title="Hide until the next run" aria-label="Hide the operating-point legend" onClick={() => setDismissed(true)}>×</button>
      </div>
      {hasMos && (
        <div className="op-regions">
          {REGIONS.map((r) => (
            <span key={r} title={REGION_HINT[r]}><i style={{ background: `var(${regionVar(r)})` }} />{REGION_LABEL[r]}</span>
          ))}
        </div>
      )}
      {view?.stale && <p className="op-note warn">Out of date: the drawing or the corner changed since these values were computed.</p>}
      {inBlock && (
        <p className="op-note">
          From the run of <b>{view.rootName}</b>, where this schematic is block{" "}
          {view.prefixes.length > 1 ? (
            <Select value={view.prefix} aria-label="Which use of this block" onChange={(e) => opActions.pickInstance(cellId, e.target.value)}>
              {view.prefixes.map((p) => <option key={p} value={p}>{p.slice(0, -1)}</option>)}
            </Select>
          ) : (
            <b>{view.prefix.slice(0, -1)}</b>
          )}
          .
        </p>
      )}
      {!view && status !== "running" && <p className="op-note">{error ?? "Not computed for this schematic yet."}</p>}
    </div>
  );
}

/** Properties panel: every value of the selected device, with copy as text. */
export function OpSection({ part }: { part: Part }) {
  const view = useOpView();
  const mode = useApp((s) => annotateMode(s.project));
  const d = derived();
  const [copied, setCopied] = useState(false);
  if (!d || part.kind === "block" || !view) {
    // Nothing computed: say how to get it, but only once the annotation is in use.
    if (mode === "off" || !d || !["device", "res", "cap", "ind", "vsource", "isource"].includes(part.kind)) return null;
    return (
      <>
        <h4>Operating point</h4>
        <p className="muted small">Not computed yet. <button className="link" onClick={() => void opActions.run()}>Compute</button></p>
      </>
    );
  }
  const op = view.of(part);
  if (!op) return null;
  const where = cornerText(view, d.env.pdk.simulator.ngspice.corners);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(opText(`${view.prefix}${part.name}`, op, where));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      actions.toast("Could not reach the clipboard.");
    }
  };
  return (
    <div className={`op-section${view.stale ? " stale" : ""}`}>
      <div className="op-section-head">
        <h4>Operating point</h4>
        <button className="link small" onClick={() => void copy()}>{copied ? "Copied" : "Copy as text"}</button>
      </div>
      <p className="muted small">{where}{view.stale ? " · out of date" : ""}</p>
      <div className="op-values">
        {opRows(op).map(([k, v]) => (
          <div className="kv" key={k}>
            <span>{k}</span>
            {k === "region" && op.region ? <RegionTag region={op.region} /> : <b>{v}</b>}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Results dock: every device of the run in one table. */
export function OpTable() {
  const view = useOpView();
  const status = useOp((s) => s.status);
  const error = useOp((s) => s.error);
  const selection = useApp((s) => s.selection);
  const d = derived();
  const [group, setGroup] = useState<OpGroup | null>(null);
  const [sort, setSort] = useState<OpSort>({ column: "name", down: false });
  const [filter, setFilter] = useState("");

  const groups = useMemo(() => (["mos", "bjt", "other"] as OpGroup[]).filter((g) => view?.all.some((o) => opGroup(o.kind) === g)), [view]);
  const shown: OpGroup | null = group && groups.includes(group) ? group : groups[0] ?? null;
  const rows = useMemo(() => {
    if (!view || !shown) return [];
    const text = filter.trim().toLowerCase();
    return sortOps(view.all.filter((o) => opGroup(o.kind) === shown && (!text || `${o.path} ${o.device ?? ""} ${o.region ?? ""}`.toLowerCase().includes(text))), sort);
  }, [view, shown, sort, filter]);

  if (!d) return null;
  if (!view || !shown) {
    return (
      <div className="wave-empty">
        <h3>{status === "running" ? "Computing the operating point…" : "No operating point yet"}</h3>
        <p className="muted">{error ?? "The DC operating point of every device: currents, bias voltages, gm, gds and the region each transistor works in."}</p>
        <button className="primary gap" disabled={status === "running"} onClick={opActions.compute}>Compute the operating point</button>
      </div>
    );
  }
  const columns = opColumns(rows);
  const head = (column: string, label: string, numeric = false) => (
    <th key={column} className={numeric ? "num" : ""} aria-sort={sort.column === column ? (sort.down ? "descending" : "ascending") : undefined}>
      <button onClick={() => setSort((s) => ({ column, down: s.column === column ? !s.down : numeric }))} title={`Sort by ${label}${numeric && shown !== "other" ? ". P-type devices report voltages in their own polarity (source above gate and drain)." : ""}`}>
        {label}
        {sort.column === column && <Icon name={sort.down ? "down" : "up"} size={10} />}
      </button>
    </th>
  );
  // Rows of the open schematic select their part on the sheet.
  const local = (o: OpValues): Part | undefined => {
    if (!o.path.startsWith(view.prefix)) return undefined;
    const name = o.path.slice(view.prefix.length);
    return name.includes("/") ? undefined : d.cell.parts.find((p) => p.name === name && p.kind !== "block");
  };
  const exportCsv = async () => {
    const all = sortOps(view.all.filter((o) => opGroup(o.kind) === shown), sort);
    const s = useApp.getState();
    if (await (await backend()).saveFile(`${view.rootName}-operating-point.csv`, opCsv(all), s.dir ?? undefined)) actions.toast("Operating points exported.");
  };
  return (
    <div className={`op-table-wrap${view.stale ? " stale" : ""}`}>
      <div className="op-table-bar">
        <div className="seg" role="tablist" aria-label="Kind of device">
          {groups.map((g) => (
            <button key={g} role="tab" aria-selected={g === shown} className={g === shown ? "on" : ""} onClick={() => setGroup(g)}>
              {OP_GROUP_LABEL[g]}<span className="op-count">{view.all.filter((o) => opGroup(o.kind) === g).length}</span>
            </button>
          ))}
        </div>
        <input className="op-filter" type="search" placeholder="Filter by name, type or region" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter devices" />
        <span className="spacer" />
        <span className="op-where" title="The run and the corner these values come from">
          {view.rootName} · {cornerText(view, d.env.pdk.simulator.ngspice.corners)}
        </span>
        {!view.stale && <button className="ghost" disabled={status === "running"} onClick={() => void opActions.run()}>{status === "running" ? "Computing…" : "Update"}</button>}
        <button className="ghost with-ico" onClick={() => void exportCsv()} title="Save this table as CSV, in base units"><Icon name="export" size={14} />Export CSV</button>
      </div>
      {view.stale && (
        <div className="op-stale stale-note" role="status">
          <span><b>Out of date.</b> The drawing or the corner changed since these values were computed.</span>
          <button className="ghost" disabled={status === "running"} onClick={() => void opActions.run()}>{status === "running" ? "Computing…" : "Update"}</button>
        </div>
      )}
      <div className="op-table-scroll">
        <table className="op-table">
          <thead>
            <tr>
              {head("name", "Device")}
              {head("kind", "Type")}
              {shown === "mos" && head("region", "Region")}
              {columns.map((k) => head(k, `${opLabel(k, "nmos")}${opUnit(k) ? ` (${opUnit(k)})` : ""}`, true))}
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => {
              const part = local(o);
              const dev = o.device ? d.env.pdk.devices.find((x) => x.id === o.device) : undefined;
              return (
                <tr
                  key={o.path}
                  className={`${part ? "local" : ""}${part && selection.parts.includes(part.id) ? " on" : ""}`}
                  onClick={() => part && (actions.setTool({ type: "select" }), actions.select([part.id]), useApp.setState((s) => ({ viewRequest: { n: s.viewRequest.n + 1, pan: { x: part.x, y: part.y } } })))}
                  title={part ? "Click to select on the sheet" : "Inside a block: open the block to see it on its sheet"}
                >
                  <td><b>{o.path}</b></td>
                  <td className="muted">{dev?.label ?? opKindLabel(o.kind)}</td>
                  {shown === "mos" && <td>{o.region && <RegionTag region={o.region} />}</td>}
                  {columns.map((k) => {
                    const v = o.values.find(([key]) => key === k);
                    return <td key={k} className="num" title={v ? opValueText(k, v[1], o.units, 6) : "Not reported by this device's model"}>{v ? <span className={v[1] === 0 ? "zero" : ""}>{eng(v[1], "")}</span> : <span className="zero">–</span>}</td>;
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 && <p className="muted pad">No device matches “{filter}”.</p>}
      </div>
    </div>
  );
}
