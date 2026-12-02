// The layout inspector (Q): properties of the selected shape (edges in µm, layer, net), device
// (size, nets, box, orientation, and per-instance PCell overrides that redraw it in place) or
// placed sub-cell (position, rotation, mirror, its pins' nets), the cell's layout constraints
// with what their check finds, and whether the layout still matches the schematic.
// Every change goes through the store as one undo step (model/layout-xl-store.ts).

import { useEffect, useState } from "react";
import { LAYERS, layerTitle, PATTERN_LABEL, freeConstraintId, type DeviceOrientation, type LayerName, type LayoutCell, type LayoutConstraint, type LayoutDevice, type ModgenPattern } from "../../../core/layout.ts";
import { currentCell, useApp } from "../store.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { constraintFindings, layoutXlActions, sourceDiff, useLayoutXl } from "../model/layout-xl-store.ts";
import { usePdk } from "./LayoutPanels.tsx";

const um = (nm: number) => (nm / 1000).toFixed(3).replace(/\.?0+$/, "") || "0";

/** A number in µm, committed on Enter or when the field loses focus. */
function UmField({ label, nm, onCommit, title }: { label: string; nm: number; onCommit: (nm: number) => void; title?: string }) {
  const [text, setText] = useState(um(nm));
  useEffect(() => setText(um(nm)), [nm]);
  const commit = () => {
    const v = Number(text);
    if (Number.isFinite(v) && Math.round(v * 1000) !== nm) onCommit(Math.round(v * 1000));
    else setText(um(nm));
  };
  return (
    <label className="si-field" title={title}>
      <span className="si-insp-k">{label}</span>
      <span className="si-unit">
        <input type="number" step="0.005" value={text} aria-label={`${label} (µm)`} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()} />
        <i>µm</i>
      </span>
    </label>
  );
}

function TextField({ label, value, onCommit, placeholder }: { label: string; value: string; onCommit: (v: string) => void; placeholder?: string }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <label className="si-field">
      <span className="si-insp-k">{label}</span>
      <input value={text} placeholder={placeholder} aria-label={label} onChange={(e) => setText(e.target.value)} onBlur={() => text !== value && onCommit(text)} onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()} />
    </label>
  );
}

const Row = ({ k, v }: { k: string; v: React.ReactNode }) => (
  <div className="si-insp-row"><span className="si-insp-k">{k}</span><span>{v}</span></div>
);

function ShapeSection({ layout, id }: { layout: LayoutCell; id: string }) {
  const pdk = usePdk();
  const s = layout.shapes.find((x) => x.id === id);
  if (!s) return null;
  const edit = (p: Parameters<typeof layoutXlActions.editShape>[1]) => layoutXlActions.editShape(id, p);
  return (
    <div className="si-section" data-layout="inspector-shape">
      <div className="si-head"><span>Shape</span><span className="muted">{s.id}{s.device ? ` · of ${s.device}` : ""}{s.role ? ` · ${s.role}` : ""}</span></div>
      <label className="si-field">
        <span className="si-insp-k">Layer</span>
        <select value={s.layer} aria-label="Layer" onChange={(e) => edit({ layer: e.target.value as LayerName })}>
          {LAYERS.map((l) => <option key={l.name} value={l.name}>{pdk ? layerTitle(pdk, l.name) : l.label}</option>)}
        </select>
      </label>
      <TextField label="Net" value={s.net ?? ""} placeholder="none" onCommit={(net) => edit({ net })} />
      <div className="si-insp-grid">
        <UmField label="x1" nm={s.x1} onCommit={(x1) => edit({ x1 })} />
        <UmField label="y1" nm={s.y1} onCommit={(y1) => edit({ y1 })} />
        <UmField label="x2" nm={s.x2} onCommit={(x2) => edit({ x2 })} />
        <UmField label="y2" nm={s.y2} onCommit={(y2) => edit({ y2 })} />
      </div>
      <div className="muted small">{um(s.x2 - s.x1)} × {um(s.y2 - s.y1)} µm. Edges snap to the manufacturing grid.</div>
    </div>
  );
}

/** The selected pin or label: its name or text, layer, box or point; each change is one undo step. */
function PinSection({ layout, sel }: { layout: LayoutCell; sel: { kind: "pin" | "label"; index: number } }) {
  const pdk = usePdk();
  const layerSelect = (layer: LayerName, on: (l: LayerName) => void) => (
    <label className="si-field">
      <span className="si-insp-k">Layer</span>
      <select value={layer} aria-label="Layer" onChange={(e) => on(e.target.value as LayerName)}>
        {LAYERS.filter((l) => l.kind === "metal" || l.kind === "poly").map((l) => <option key={l.name} value={l.name}>{pdk ? layerTitle(pdk, l.name) : l.label}</option>)}
      </select>
    </label>
  );
  if (sel.kind === "pin") {
    const p = layout.pins[sel.index];
    if (!p) return null;
    const edit = (patch: Parameters<typeof layoutActions.updatePin>[1]) => layoutActions.updatePin(sel.index, patch);
    return (
      <div className="si-section" data-layout="inspector-pin">
        <div className="si-head"><span>Pin</span><span className="muted">{p.name}</span></div>
        <TextField label="Name" value={p.name} onCommit={(name) => name.trim() && edit({ name })} />
        <TextField label="Net" value={p.net} onCommit={(net) => net.trim() && edit({ net })} />
        {layerSelect(p.layer, (layer) => edit({ layer }))}
        <div className="si-insp-grid">
          <UmField label="x1" nm={p.x1} onCommit={(x1) => edit({ x1 })} />
          <UmField label="y1" nm={p.y1} onCommit={(y1) => edit({ y1 })} />
          <UmField label="x2" nm={p.x2} onCommit={(x2) => edit({ x2 })} />
          <UmField label="y2" nm={p.y2} onCommit={(y2) => edit({ y2 })} />
        </div>
        <div className="si-bar"><button className="ghost small" data-layout="delete-pin" onClick={() => layoutActions.deletePin(sel.index)}>Delete pin</button></div>
      </div>
    );
  }
  const l = layout.labels[sel.index];
  if (!l) return null;
  const edit = (patch: Parameters<typeof layoutActions.updateLabel>[1]) => layoutActions.updateLabel(sel.index, patch);
  return (
    <div className="si-section" data-layout="inspector-label">
      <div className="si-head"><span>Label</span><span className="muted">{l.text}</span></div>
      <TextField label="Text" value={l.text} onCommit={(text) => text.trim() && edit({ text })} />
      {layerSelect(l.layer, (layer) => edit({ layer }))}
      <div className="si-insp-grid">
        <UmField label="x" nm={l.x} onCommit={(x) => edit({ x })} />
        <UmField label="y" nm={l.y} onCommit={(y) => edit({ y })} />
      </div>
      <div className="si-bar"><button className="ghost small" data-layout="delete-label" onClick={() => layoutActions.deleteLabel(sel.index)}>Delete label</button></div>
    </div>
  );
}

const ORIENTATIONS: [DeviceOrientation, string][] = [["R0", "R0 (as generated)"], ["MY", "MY (mirrored left-right)"]];

function DeviceSection({ layout, dev }: { layout: LayoutCell; dev: LayoutDevice }) {
  const cell = useApp((s) => currentCell(s));
  const override = cell?.layoutConstraints?.find((c) => c.kind === "device" && c.device === dev.id);
  const o = override?.kind === "device" ? override : undefined;
  const mos = dev.kind === "nmos" || dev.kind === "pmos";
  const others = layout.devices.filter((d) => d.id !== dev.id && d.kind === dev.kind);
  const [abutTo, setAbutTo] = useState("");
  const set = (patch: Parameters<typeof layoutXlActions.setDeviceOverride>[1]) => layoutXlActions.setDeviceOverride(dev.id, patch);
  return (
    <div className="si-section" data-layout="inspector-device">
      <div className="si-head"><span>Device {dev.id}</span><span className="muted">{dev.kind}</span></div>
      <Row k="Type" v={dev.device} />
      <Row k="W / L" v={`${dev.w.toFixed(3).replace(/\.?0+$/, "")} / ${dev.l.toFixed(3).replace(/\.?0+$/, "")} µm`} />
      <Row k="Fingers × m" v={`${dev.fingers} × ${dev.m ?? 1}`} />
      <Row k="Nets" v={Object.entries(dev.nets).map(([p, n]) => `${p}=${n}`).join("  ")} />
      <Row k="Box" v={`(${um(dev.bbox.x1)}, ${um(dev.bbox.y1)}) – (${um(dev.bbox.x2)}, ${um(dev.bbox.y2)}) µm`} />
      <Row k="Orientation" v={dev.orientation ?? "R0"} />
      {dev.modgen && <Row k="Modgen" v={dev.modgen} />}
      {dev.matchedWith && <Row k="Matched with" v={dev.matchedWith} />}
      <div className="si-head"><span>Overrides</span><span className="muted">redraw this device in place</span></div>
      {mos && <label className="si-check"><input type="checkbox" checked={!!(o?.dummies ?? dev.dummies)} onChange={(e) => set({ dummies: e.target.checked || undefined })} /> Dummy fingers</label>}
      {mos && <label className="si-check"><input type="checkbox" checked={!!(o?.guardRing ?? dev.guardRing)} onChange={(e) => set({ guardRing: e.target.checked || undefined })} /> Guard ring</label>}
      {dev.kind === "pmos" && <label className="si-check"><input type="checkbox" checked={!!o?.isolatedWell} onChange={(e) => set({ isolatedWell: e.target.checked || undefined })} /> Well of its own</label>}
      {(mos || dev.kind === "resistor") && (
        <label className="si-field" title={mos ? "Rows the fingers are split over (it must divide the finger count)" : "Legs of a serpentine resistor"}>
          <span className="si-insp-k">{mos ? "Rows" : "Legs"}</span>
          <select value={o?.folds ?? dev.folds ?? 1} aria-label={mos ? "Rows" : "Legs"} onChange={(e) => set({ folds: Number(e.target.value) > 1 ? Number(e.target.value) : undefined })}>
            {[1, 2, 3, 4, 6, 8].filter((k) => !mos || (dev.fingers * (dev.m ?? 1)) % k === 0).map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </label>
      )}
      <label className="si-field">
        <span className="si-insp-k">Orientation</span>
        <select value={o?.orientation ?? "R0"} aria-label="Orientation" onChange={(e) => set({ orientation: e.target.value === "R0" ? undefined : (e.target.value as DeviceOrientation) })}>
          {ORIENTATIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      </label>
      {mos && others.length > 0 && (
        <div className="si-insp-row">
          <select value={abutTo} aria-label="Abut to" onChange={(e) => setAbutTo(e.target.value)}>
            <option value="">Abut to…</option>
            {others.map((d) => <option key={d.id} value={d.id}>{d.id}</option>)}
          </select>
          <button className="ghost small" disabled={!abutTo} data-layout="abut" onClick={() => layoutXlActions.abut(abutTo, dev.id)} title={`Move ${dev.id} against the device picked, as close as the rules allow`}>Abut</button>
        </div>
      )}
    </div>
  );
}

function RefSection({ layout, id }: { layout: LayoutCell; id: string }) {
  const r = layout.refs?.find((x) => x.id === id);
  if (!r) return null;
  return (
    <div className="si-section" data-layout="inspector-ref">
      <div className="si-head"><span>Placed cell {r.id}</span><span className="muted">{r.cell}</span></div>
      <div className="si-insp-grid">
        <UmField label="x" nm={r.x} onCommit={(x) => layoutXlActions.moveRefTo(id, x, r.y)} />
        <UmField label="y" nm={r.y} onCommit={(y) => layoutXlActions.moveRefTo(id, r.x, y)} />
      </div>
      <div className="si-insp-row">
        <span className="si-insp-k">Rotation</span><span>{r.rot}°{r.mirror ? ", mirrored" : ""}</span>
        <button className="ghost small" onClick={() => layoutActions.rotateInstance()} title="Rotate 90° (T)">Rotate</button>
        <button className="ghost small" onClick={() => layoutActions.flipInstance(undefined, "x")} title="Mirror (F)">Mirror</button>
      </div>
      {r.nets && Object.keys(r.nets).length > 0 && <Row k="Pins" v={Object.entries(r.nets).map(([p, n]) => `${p}→${n}`).join("  ")} />}
    </div>
  );
}

function describe(c: LayoutConstraint): string {
  if (c.kind === "matched-group") return `${PATTERN_LABEL[c.pattern]}: ${c.devices.join(", ")}${c.dummies ? ", dummies" : ""}${c.guardRing ? ", guard ring" : ""}`;
  if (c.kind === "symmetry") return `Symmetry (${c.axis}): ${c.pairs.map((p) => p.join("↔")).join(", ")}${c.selfSymmetric?.length ? `; on the axis ${c.selfSymmetric.join(", ")}` : ""}`;
  if (c.kind === "net") return `Net ${c.net}${c.role ? `: ${c.role}` : ""}${c.partnerNet ? ` with ${c.partnerNet}` : ""}${c.minWidthNm ? `, ≥ ${um(c.minWidthNm)} µm` : ""}${c.shieldNet ? `, shield ${c.shieldNet}` : ""}`;
  return `${c.device}: ${[c.dummies && "dummies", c.guardRing && "guard ring", c.isolatedWell && "own well", c.folds && `${c.folds} rows`, c.orientation && c.orientation].filter(Boolean).join(", ")}`;
}

function ConstraintsSection({ layout }: { layout: LayoutCell }) {
  const cell = useApp((s) => currentCell(s));
  const list = cell?.layoutConstraints ?? [];
  const findings = constraintFindings(layout, cell);
  const [kind, setKind] = useState<"matched-group" | "symmetry" | "net">("matched-group");
  const [picked, setPicked] = useState<string[]>([]);
  const [pattern, setPattern] = useState<ModgenPattern>("common-centroid-1d");
  const [dummies, setDummies] = useState(false);
  const [guard, setGuard] = useState(false);
  const [net, setNet] = useState("");
  const [role, setRole] = useState<"" | "diff-pair" | "shielded" | "supply" | "clock">("");
  const [partner, setPartner] = useState("");
  const [width, setWidth] = useState("");
  const nets = [...new Set(layout.devices.flatMap((d) => Object.values(d.nets)))].sort();
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const add = () => {
    const id = freeConstraintId(list, kind);
    if (kind === "matched-group") layoutXlActions.upsertConstraint({ id, kind, devices: picked, pattern, ...(dummies ? { dummies } : {}), ...(guard ? { guardRing: guard } : {}) });
    else if (kind === "symmetry") {
      const pairs: [string, string][] = [];
      for (let i = 0; i + 1 < picked.length; i += 2) pairs.push([picked[i], picked[i + 1]]);
      layoutXlActions.upsertConstraint({ id, kind, axis: "vertical", pairs, ...(picked.length % 2 ? { selfSymmetric: [picked[picked.length - 1]] } : {}) });
    } else layoutXlActions.upsertConstraint({ id, kind, net, ...(role ? { role } : {}), ...(partner && role === "diff-pair" ? { partnerNet: partner } : {}), ...(partner && role === "shielded" ? { shieldNet: partner } : {}), ...(Number(width) > 0 ? { minWidthNm: Math.round(Number(width) * 1000) } : {}) });
    setPicked([]);
  };
  const ok = kind === "net" ? !!net : picked.length >= 2;
  return (
    <div className="si-section" data-layout="inspector-constraints">
      <div className="si-head"><span>Constraints</span><span className="muted">{list.length ? `${list.length}` : "none"}</span></div>
      {list.filter((c) => c.kind !== "device").map((c) => {
        const mine = findings.filter((f) => f.constraint === c.id);
        return (
          <div key={c.id} className="si-insp-con" data-constraint={c.id}>
            <div className="si-insp-row">
              <b>{c.id}</b><span className="si-insp-grow">{describe(c)}</span>
              {c.kind === "matched-group" && <button className="ghost small" onClick={() => layoutXlActions.applyConstraint(c.id)} title="Redraw the group's devices as one modgen, in place">Apply</button>}
              <button className="ghost small" aria-label={`Remove ${c.id}`} onClick={() => layoutXlActions.removeConstraint(c.id)}>×</button>
            </div>
            {mine.length ? mine.map((f, i) => <div key={i} className={`small ${f.severity === "error" ? "si-bad" : "muted"}`}>{f.message} {f.fix}</div>) : <div className="small si-good">Met.</div>}
          </div>
        );
      })}
      {list.filter((c) => c.kind === "device").map((c) => (
        <div key={c.id} className="si-insp-row muted small" data-constraint={c.id}>
          <span className="si-insp-grow">{describe(c)}</span>
          <button className="ghost small" aria-label={`Remove ${c.id}`} title="Drop the override; Regenerate or redraw the device to apply" onClick={() => layoutXlActions.removeConstraint(c.id)}>×</button>
        </div>
      ))}
      {findings.filter((f) => !list.some((c) => c.id === f.constraint && c.kind !== "device")).map((f, i) => <div key={`x${i}`} className={`small ${f.severity === "error" ? "si-bad" : "muted"}`}>{f.message} {f.fix}</div>)}
      <div className="seg si-seg" role="group" aria-label="New constraint">
        {([["matched-group", "Match"], ["symmetry", "Symmetry"], ["net", "Net"]] as const).map(([k, l]) => <button key={k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>{l}</button>)}
      </div>
      {kind !== "net" ? (
        <>
          <div className="si-insp-devs">
            {layout.devices.map((d) => <label key={d.id} className="si-check inline"><input type="checkbox" checked={picked.includes(d.id)} onChange={() => toggle(d.id)} />{d.id}{kind === "symmetry" && picked.includes(d.id) ? <sup>{picked.indexOf(d.id) + 1}</sup> : null}</label>)}
          </div>
          {kind === "matched-group" ? (
            <>
              <select value={pattern} aria-label="Pattern" onChange={(e) => setPattern(e.target.value as ModgenPattern)}>
                {(Object.keys(PATTERN_LABEL) as ModgenPattern[]).map((p) => <option key={p} value={p}>{PATTERN_LABEL[p]}</option>)}
              </select>
              <label className="si-check"><input type="checkbox" checked={dummies} onChange={(e) => setDummies(e.target.checked)} /> Dummies</label>
              <label className="si-check"><input type="checkbox" checked={guard} onChange={(e) => setGuard(e.target.checked)} /> Guard ring</label>
            </>
          ) : <div className="muted small">Pick devices in pairs (1↔2, 3↔4); an odd last one sits on the axis. Use the Symmetric floorplan to place them.</div>}
        </>
      ) : (
        <>
          <select value={net} aria-label="Net" onChange={(e) => setNet(e.target.value)}><option value="">Net…</option>{nets.map((n) => <option key={n} value={n}>{n}</option>)}</select>
          <select value={role} aria-label="Role" onChange={(e) => setRole(e.target.value as typeof role)}>
            <option value="">No role</option><option value="diff-pair">Differential pair</option><option value="shielded">Shielded</option><option value="supply">Supply</option><option value="clock">Clock</option>
          </select>
          {(role === "diff-pair" || role === "shielded") && <select value={partner} aria-label={role === "shielded" ? "Shield net" : "Partner net"} onChange={(e) => setPartner(e.target.value)}><option value="">{role === "shielded" ? "Shield net…" : "Partner net…"}</option>{nets.filter((n) => n !== net).map((n) => <option key={n} value={n}>{n}</option>)}</select>}
          <label className="si-field"><span className="si-insp-k">Min width</span><span className="si-unit"><input type="number" step="0.01" value={width} aria-label="Minimum width (µm)" onChange={(e) => setWidth(e.target.value)} /><i>µm</i></span></label>
        </>
      )}
      <button className="ghost small wide-btn" disabled={!ok} data-layout="add-constraint" onClick={add}>Add constraint</button>
    </div>
  );
}

function SyncSection({ layout }: { layout: LayoutCell }) {
  const cell = useApp((s) => currentCell(s));
  const diff = sourceDiff(layout, cell);
  const last = useLayoutXl((s) => s.lastEco);
  if (!diff) return null;
  return (
    <div className="si-section" data-layout="inspector-sync">
      <div className="si-head"><span>Schematic</span><span className={diff.inSync ? "si-good" : "si-bad"}>{diff.summary}</span></div>
      {!diff.inSync && (
        <>
          {diff.added.length > 0 && <div className="small">New: {diff.added.map((a) => a.id).join(", ")}</div>}
          {diff.removed.length > 0 && <div className="small">Gone: {diff.removed.map((a) => a.id).join(", ")}</div>}
          {diff.changed.map((c) => <div key={c.id} className="small">{c.id}: {c.params.map((p) => `${p.param} ${p.layout} → ${p.schematic}`).join(", ")}</div>)}
          {diff.rewired.map((c) => <div key={c.id} className="small">{c.id}: {c.pins.map((p) => `${p.pin} ${p.layout} → ${p.schematic}`).join(", ")}</div>)}
          <button className="primary small" data-layout="eco-update" onClick={() => layoutXlActions.updateFromSource()}>Update from schematic</button>
        </>
      )}
      {last?.unrouted.length ? <div className="small si-bad">Route {last.unrouted.join(", ")} by hand (see the ratsnest).</div> : null}
    </div>
  );
}

/** The inspector panel: what is selected, the cell's constraints and its sync with the schematic. */
export function LayoutInspector({ layout }: { layout: LayoutCell }) {
  const selected = useLayout((s) => s.selected);
  const inst = useLayout((s) => s.selectedInstance);
  const ref = useLayout((s) => s.selectedRef);
  const dev = inst ? layout.devices.find((d) => d.id === inst) : undefined;
  const shape = selected.length === 1 ? selected[0] : null;
  const pin = useLayout((s) => s.selectedPin);
  return (
    <div className="si-inspector" data-layout="inspector">
      <div className="si-tabs-row">
        <b className="si-insp-title">Inspector</b>
        <button className="x" title="Hide the inspector (Q)" aria-label="Close inspector" onClick={() => layoutXlActions.toggleInspector(false)}>×</button>
      </div>
      <SyncSection layout={layout} />
      {shape && <ShapeSection layout={layout} id={shape} />}
      {dev && <DeviceSection layout={layout} dev={dev} />}
      {ref && <RefSection layout={layout} id={ref} />}
      {pin && <PinSection layout={layout} sel={pin} />}
      {!shape && !dev && !ref && !pin && <div className="si-section muted small">Select a shape, a device or a placed cell to see and edit its properties.</div>}
      <ConstraintsSection layout={layout} />
    </div>
  );
}

export default LayoutInspector;
