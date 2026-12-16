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
import { Select } from "../ui/Select.tsx";
import { Switch } from "../ui/Switch.tsx";
import { Icon } from "../ui/Icon.tsx";
import { usePdk } from "./LayoutPanels.tsx";

const um = (nm: number) => (nm / 1000).toFixed(3).replace(/\.?0+$/, "") || "0";

const commitOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => e.key === "Enter" && e.currentTarget.blur();

/** A number in µm, committed on Enter or when the field loses focus. */
function UmInput({ label, nm, onCommit }: { label: string; nm: number; onCommit: (nm: number) => void }) {
  const [text, setText] = useState(um(nm));
  useEffect(() => setText(um(nm)), [nm]);
  const commit = () => {
    const v = Number(text);
    if (Number.isFinite(v) && Math.round(v * 1000) !== nm) onCommit(Math.round(v * 1000));
    else setText(um(nm));
  };
  return (
    <span className="si-unit">
      <input type="number" step="0.005" value={text} aria-label={`${label} (µm)`} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={commitOnEnter} />
      <i>µm</i>
    </span>
  );
}

/** A setting row of the side pane: the name on the left, the value or control on the right. */
const Prop = ({ k, children, title }: { k: string; children: React.ReactNode; title?: string }) => (
  <div className="si-prow" title={title}><span>{k}</span>{children}</div>
);

/** A read-only fact. */
const Row = ({ k, v }: { k: string; v: React.ReactNode }) => <Prop k={k}><span className="si-prow-v">{v}</span></Prop>;

/** Two edges of a box on one axis: from – to. */
function Span({ k, a, b }: { k: string; a: { label: string; nm: number; on: (nm: number) => void }; b: { label: string; nm: number; on: (nm: number) => void } }) {
  return (
    <Prop k={k}>
      <span className="si-prow-pair">
        <UmInput label={a.label} nm={a.nm} onCommit={a.on} />
        <span className="si-prow-sep">–</span>
        <UmInput label={b.label} nm={b.nm} onCommit={b.on} />
      </span>
    </Prop>
  );
}

function TextProp({ label, value, onCommit, placeholder }: { label: string; value: string; onCommit: (v: string) => void; placeholder?: string }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <Prop k={label}>
      <span className="si-unit text">
        <input value={text} placeholder={placeholder} aria-label={label} onChange={(e) => setText(e.target.value)} onBlur={() => text !== value && onCommit(text)} onKeyDown={commitOnEnter} />
      </span>
    </Prop>
  );
}

/** A section heading: its title, then what it is about in --ink-faint. */
const Head = ({ title, meta, tip }: { title: string; meta?: string; tip?: string }) => (
  <div className="si-sec-h" title={tip}><span>{title}</span>{meta && <span className="si-sec-meta">{meta}</span>}</div>
);

function LayerProp({ layer, metalOnly, on }: { layer: LayerName; metalOnly?: boolean; on: (l: LayerName) => void }) {
  const pdk = usePdk();
  return (
    <Prop k="Layer">
      <Select value={layer} aria-label="Layer" onChange={(e) => on(e.target.value as LayerName)}>
        {LAYERS.filter((l) => !metalOnly || l.kind === "metal" || l.kind === "poly").map((l) => <option key={l.name} value={l.name}>{pdk ? layerTitle(pdk, l.name) : l.label}</option>)}
      </Select>
    </Prop>
  );
}

function ShapeSection({ layout, id }: { layout: LayoutCell; id: string }) {
  const s = layout.shapes.find((x) => x.id === id);
  if (!s) return null;
  const edit = (p: Parameters<typeof layoutXlActions.editShape>[1]) => layoutXlActions.editShape(id, p);
  return (
    <div className="si-sec" data-layout="inspector-shape">
      <Head title="Shape" meta={[s.id, s.device && `of ${s.device}`, s.role].filter(Boolean).join(" · ")} />
      <LayerProp layer={s.layer} on={(layer) => edit({ layer })} />
      <TextProp label="Net" value={s.net ?? ""} placeholder="None" onCommit={(net) => edit({ net })} />
      <Span k="X" a={{ label: "x1", nm: s.x1, on: (x1) => edit({ x1 }) }} b={{ label: "x2", nm: s.x2, on: (x2) => edit({ x2 }) }} />
      <Span k="Y" a={{ label: "y1", nm: s.y1, on: (y1) => edit({ y1 }) }} b={{ label: "y2", nm: s.y2, on: (y2) => edit({ y2 }) }} />
      <Row k="Size" v={`${um(s.x2 - s.x1)} × ${um(s.y2 - s.y1)} µm`} />
    </div>
  );
}

/** The selected pin or label: its name or text, layer, box or point; each change is one undo step. */
function PinSection({ layout, sel }: { layout: LayoutCell; sel: { kind: "pin" | "label"; index: number } }) {
  if (sel.kind === "pin") {
    const p = layout.pins[sel.index];
    if (!p) return null;
    const edit = (patch: Parameters<typeof layoutActions.updatePin>[1]) => layoutActions.updatePin(sel.index, patch);
    return (
      <div className="si-sec" data-layout="inspector-pin">
        <Head title="Pin" meta={p.name} />
        <TextProp label="Name" value={p.name} onCommit={(name) => name.trim() && edit({ name })} />
        <TextProp label="Net" value={p.net} onCommit={(net) => net.trim() && edit({ net })} />
        <LayerProp layer={p.layer} metalOnly on={(layer) => edit({ layer })} />
        <Span k="X" a={{ label: "x1", nm: p.x1, on: (x1) => edit({ x1 }) }} b={{ label: "x2", nm: p.x2, on: (x2) => edit({ x2 }) }} />
        <Span k="Y" a={{ label: "y1", nm: p.y1, on: (y1) => edit({ y1 }) }} b={{ label: "y2", nm: p.y2, on: (y2) => edit({ y2 }) }} />
        <div className="si-bar end"><button className="ghost small" data-layout="delete-pin" onClick={() => layoutActions.deletePin(sel.index)}>Delete pin</button></div>
      </div>
    );
  }
  const l = layout.labels[sel.index];
  if (!l) return null;
  const edit = (patch: Parameters<typeof layoutActions.updateLabel>[1]) => layoutActions.updateLabel(sel.index, patch);
  return (
    <div className="si-sec" data-layout="inspector-label">
      <Head title="Label" meta={l.text} />
      <TextProp label="Text" value={l.text} onCommit={(text) => text.trim() && edit({ text })} />
      <LayerProp layer={l.layer} metalOnly on={(layer) => edit({ layer })} />
      <Span k="Position" a={{ label: "x", nm: l.x, on: (x) => edit({ x }) }} b={{ label: "y", nm: l.y, on: (y) => edit({ y }) }} />
      <div className="si-bar end"><button className="ghost small" data-layout="delete-label" onClick={() => layoutActions.deleteLabel(sel.index)}>Delete label</button></div>
    </div>
  );
}

const ORIENTATIONS: [DeviceOrientation, string][] = [["R0", "R0 (as generated)"], ["MY", "MY (mirrored left-right)"]];
const DEVICE_KIND: Record<string, string> = { nmos: "NMOS", pmos: "PMOS" };
const num = (v: number) => v.toFixed(3).replace(/\.?0+$/, "");

function DeviceSection({ layout, dev }: { layout: LayoutCell; dev: LayoutDevice }) {
  const cell = useApp((s) => currentCell(s));
  const override = cell?.layoutConstraints?.find((c) => c.kind === "device" && c.device === dev.id);
  const o = override?.kind === "device" ? override : undefined;
  const mos = dev.kind === "nmos" || dev.kind === "pmos";
  const others = layout.devices.filter((d) => d.id !== dev.id && d.kind === dev.kind);
  const [abutTo, setAbutTo] = useState("");
  const set = (patch: Parameters<typeof layoutXlActions.setDeviceOverride>[1]) => layoutXlActions.setDeviceOverride(dev.id, patch);
  return (
    <>
      <div className="si-sec" data-layout="inspector-device">
        <Head title={`Device ${dev.id}`} meta={DEVICE_KIND[dev.kind] ?? dev.kind} />
        <Row k="Type" v={dev.device} />
        <Row k="W / L" v={`${num(dev.w)} / ${num(dev.l)} µm`} />
        <Row k="Fingers × m" v={`${dev.fingers} × ${dev.m ?? 1}`} />
        <Row k="Nets" v={Object.entries(dev.nets).map(([p, n]) => `${p}=${n}`).join(", ")} />
        <Row k="Box" v={`(${um(dev.bbox.x1)}, ${um(dev.bbox.y1)}) – (${um(dev.bbox.x2)}, ${um(dev.bbox.y2)}) µm`} />
        {dev.modgen && <Row k="Modgen" v={dev.modgen} />}
        {dev.matchedWith && <Row k="Matched with" v={dev.matchedWith} />}
      </div>
      <div className="si-sec" data-layout="inspector-overrides">
        <Head title="Overrides" tip="Each change redraws this device in place" />
        {mos && <Switch label="Dummy fingers" checked={!!(o?.dummies ?? dev.dummies)} onChange={(on) => set({ dummies: on || undefined })} />}
        {mos && <Switch label="Guard ring" checked={!!(o?.guardRing ?? dev.guardRing)} onChange={(on) => set({ guardRing: on || undefined })} />}
        {dev.kind === "pmos" && <Switch label="Well of its own" checked={!!o?.isolatedWell} onChange={(on) => set({ isolatedWell: on || undefined })} />}
        {(mos || dev.kind === "resistor") && (
          <Prop k={mos ? "Rows" : "Legs"} title={mos ? "Rows the fingers are split over (it must divide the finger count)" : "Legs of a serpentine resistor"}>
            <Select value={o?.folds ?? dev.folds ?? 1} aria-label={mos ? "Rows" : "Legs"} onChange={(e) => set({ folds: Number(e.target.value) > 1 ? Number(e.target.value) : undefined })}>
              {[1, 2, 3, 4, 6, 8].filter((k) => !mos || (dev.fingers * (dev.m ?? 1)) % k === 0).map((k) => <option key={k} value={k}>{k}</option>)}
            </Select>
          </Prop>
        )}
        <Prop k="Orientation">
          <Select value={o?.orientation ?? "R0"} aria-label="Orientation" onChange={(e) => set({ orientation: e.target.value === "R0" ? undefined : (e.target.value as DeviceOrientation) })}>
            {ORIENTATIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </Select>
        </Prop>
        {mos && others.length > 0 && (
          <Prop k="Abut to">
            <Select value={abutTo} aria-label="Abut to" onChange={(e) => setAbutTo(e.target.value)}>
              <option value="">Pick…</option>
              {others.map((d) => <option key={d.id} value={d.id}>{d.id}</option>)}
            </Select>
            <button className="ghost small" disabled={!abutTo} data-layout="abut" onClick={() => layoutXlActions.abut(abutTo, dev.id)} title={`Move ${dev.id} against the device picked, as close as the rules allow`}>Abut</button>
          </Prop>
        )}
      </div>
    </>
  );
}

function RefSection({ layout, id }: { layout: LayoutCell; id: string }) {
  const r = layout.refs?.find((x) => x.id === id);
  if (!r) return null;
  return (
    <div className="si-sec" data-layout="inspector-ref">
      <Head title={`Placed cell ${r.id}`} meta={r.cell} />
      <Span k="Position" a={{ label: "x", nm: r.x, on: (x) => layoutXlActions.moveRefTo(id, x, r.y) }} b={{ label: "y", nm: r.y, on: (y) => layoutXlActions.moveRefTo(id, r.x, y) }} />
      <Prop k="Rotation">
        <span className="si-prow-v">{r.rot}°{r.mirror ? ", mirrored" : ""}</span>
        <button className="ghost small" onClick={() => layoutActions.rotateInstance()} title="Rotate 90° (R)">Rotate</button>
        <button className="ghost small" onClick={() => layoutActions.flipInstance(undefined, "x")} title="Flip horizontal (H, Shift+H vertical)">Mirror</button>
      </Prop>
      {r.nets && Object.keys(r.nets).length > 0 && <Row k="Pins" v={Object.entries(r.nets).map(([p, n]) => `${p}→${n}`).join(", ")} />}
    </div>
  );
}

function describe(c: LayoutConstraint): string {
  if (c.kind === "matched-group") return `${PATTERN_LABEL[c.pattern]}: ${c.devices.join(", ")}${c.dummies ? ", dummies" : ""}${c.guardRing ? ", guard ring" : ""}`;
  if (c.kind === "symmetry") return `Symmetry (${c.axis}): ${c.pairs.map((p) => p.join("↔")).join(", ")}${c.selfSymmetric?.length ? `; on the axis ${c.selfSymmetric.join(", ")}` : ""}`;
  if (c.kind === "net") return `Net ${c.net}${c.role ? `: ${c.role}` : ""}${c.partnerNet ? ` with ${c.partnerNet}` : ""}${c.minWidthNm ? `, ≥ ${um(c.minWidthNm)} µm` : ""}${c.shieldNet ? `, shield ${c.shieldNet}` : ""}`;
  return `${c.device}: ${[c.dummies && "dummies", c.guardRing && "guard ring", c.isolatedWell && "own well", c.folds && `${c.folds} rows`, c.orientation && c.orientation].filter(Boolean).join(", ")}`;
}

const PATTERN_GLYPH: Record<ModgenPattern, { cols: number; cells: string }> = {
  "common-centroid-1d": { cols: 4, cells: "abba" },
  "common-centroid-2d": { cols: 2, cells: "abba" },
  interdigitated: { cols: 4, cells: "abab" },
};
const PATTERN_SHORT: Record<ModgenPattern, string> = {
  "common-centroid-1d": "Centroid 1D",
  "common-centroid-2d": "Centroid 2D",
  interdigitated: "Interdigitated",
};
const KIND_LABEL: Record<string, string> = { nmos: "NMOS", pmos: "PMOS" };

type Builder = ReturnType<typeof useConstraintBuilder>;

/** The new constraint being built: its kind, the devices or net picked, and its options. */
function useConstraintBuilder(layout: LayoutCell) {
  const cell = useApp((s) => currentCell(s));
  const list = cell?.layoutConstraints ?? [];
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
  const ok = kind === "net" ? !!net : picked.length >= 2;
  const add = () => {
    if (!ok) return;
    const id = freeConstraintId(list, kind);
    if (kind === "matched-group") layoutXlActions.upsertConstraint({ id, kind, devices: picked, pattern, ...(dummies ? { dummies } : {}), ...(guard ? { guardRing: guard } : {}) });
    else if (kind === "symmetry") {
      const pairs: [string, string][] = [];
      for (let i = 0; i + 1 < picked.length; i += 2) pairs.push([picked[i], picked[i + 1]]);
      layoutXlActions.upsertConstraint({ id, kind, axis: "vertical", pairs, ...(picked.length % 2 ? { selfSymmetric: [picked[picked.length - 1]] } : {}) });
    } else layoutXlActions.upsertConstraint({ id, kind, net, ...(role ? { role } : {}), ...(partner && role === "diff-pair" ? { partnerNet: partner } : {}), ...(partner && role === "shielded" ? { shieldNet: partner } : {}), ...(Number(width) > 0 ? { minWidthNm: Math.round(Number(width) * 1000) } : {}) });
    setPicked([]);
  };
  return { kind, setKind, picked, toggle, pattern, setPattern, dummies, setDummies, guard, setGuard, net, setNet, role, setRole, partner, setPartner, width, setWidth, nets, ok, add };
}

/** The devices as chips, grouped by kind. In a match the first one picked is A, the others B. */
function DeviceChips({ layout, b }: { layout: LayoutCell; b: Builder }) {
  const kinds = [...new Set(layout.devices.map((d) => d.kind))];
  const tone = (id: string) => {
    const i = b.picked.indexOf(id);
    if (i < 0) return "";
    if (b.kind === "symmetry") return " on";
    return i === 0 ? " a" : " b";
  };
  return (
    <div className="si-insp-devs">
      {kinds.map((k) => (
        <div key={k} className="si-chips">
          {kinds.length > 1 && <span className="si-chips-kind">{KIND_LABEL[k] ?? k}</span>}
          {layout.devices.filter((d) => d.kind === k).map((d) => (
            <label key={d.id} className={`si-chip${tone(d.id)}`}>
              <input type="checkbox" checked={b.picked.includes(d.id)} onChange={() => b.toggle(d.id)} />
              {d.id}
              {b.kind === "symmetry" && b.picked.includes(d.id) ? <sup>{b.picked.indexOf(d.id) + 1}</sup> : null}
            </label>
          ))}
        </div>
      ))}
    </div>
  );
}

function PatternTiles({ b }: { b: Builder }) {
  return (
    <div className="si-tiles" role="radiogroup" aria-label="Pattern">
      {(Object.keys(PATTERN_LABEL) as ModgenPattern[]).map((p) => {
        const g = PATTERN_GLYPH[p];
        return (
          <button key={p} role="radio" aria-checked={b.pattern === p} className={`si-tile${b.pattern === p ? " on" : ""}`} title={PATTERN_LABEL[p]} onClick={() => b.setPattern(p)}>
            <span className="si-glyph" style={{ gridTemplateColumns: `repeat(${g.cols}, 9px)` }}>{[...g.cells].map((c, i) => <i key={i} className={c} />)}</span>
            {PATTERN_SHORT[p]}
          </button>
        );
      })}
    </div>
  );
}

function ConstraintsSection({ layout, b }: { layout: LayoutCell; b: Builder }) {
  const cell = useApp((s) => currentCell(s));
  const list = cell?.layoutConstraints ?? [];
  const findings = constraintFindings(layout, cell);
  return (
    <div className="si-sec" data-layout="inspector-constraints">
      <div className="si-sec-h"><span>Constraints</span>{list.length > 0 && <span className="si-n">{list.length}</span>}</div>
      {list.length > 0 && (
        <div>
          {list.filter((c) => c.kind !== "device").map((c) => {
            const mine = findings.filter((f) => f.constraint === c.id);
            return (
              <div key={c.id} className="si-con" data-constraint={c.id}>
                <div className="si-con-head">
                  <b>{c.id}</b><span className="si-insp-grow">{describe(c)}</span>
                  {mine.length === 0 && <span className="si-good" title="Met"><Icon name="check" size={13} /></span>}
                  {c.kind === "matched-group" && <button className="ghost small" onClick={() => layoutXlActions.applyConstraint(c.id)} title="Redraw the group's devices as one modgen, in place">Apply</button>}
                  <button className="icon small" aria-label={`Remove ${c.id}`} title="Remove" onClick={() => layoutXlActions.removeConstraint(c.id)}><Icon name="close" size={12} /></button>
                </div>
                {mine.map((f, i) => <div key={i} className={`small ${f.severity === "error" ? "si-bad" : "si-warn"}`}>{f.message} {f.fix}</div>)}
              </div>
            );
          })}
          {list.filter((c) => c.kind === "device").map((c) => (
            <div key={c.id} className="si-con" data-constraint={c.id}>
              <div className="si-con-head">
                <span className="si-insp-grow">{describe(c)}</span>
                <button className="icon small" aria-label={`Remove ${c.id}`} title="Drop the override; regenerate or redraw the device to apply" onClick={() => layoutXlActions.removeConstraint(c.id)}><Icon name="close" size={12} /></button>
              </div>
            </div>
          ))}
        </div>
      )}
      {findings.filter((f) => !list.some((c) => c.id === f.constraint && c.kind !== "device")).map((f, i) => <div key={`x${i}`} className={`small ${f.severity === "error" ? "si-bad" : "si-warn"}`}>{f.message} {f.fix}</div>)}
      <div className="seg si-seg" role="group" aria-label="New constraint">
        {([["matched-group", "Match"], ["symmetry", "Symmetry"], ["net", "Net"]] as const).map(([k, l]) => <button key={k} className={b.kind === k ? "on" : ""} onClick={() => b.setKind(k)}>{l}</button>)}
      </div>
      {b.kind !== "net" ? (
        <>
          <DeviceChips layout={layout} b={b} />
          {b.kind === "matched-group" && (
            <>
              <PatternTiles b={b} />
              <div>
                <Switch label="Dummies" checked={b.dummies} onChange={b.setDummies} />
                <Switch label="Guard ring" checked={b.guard} onChange={b.setGuard} />
              </div>
            </>
          )}
        </>
      ) : (
        <div>
          <div className="si-prow"><span>Net</span><Select value={b.net} aria-label="Net" onChange={(e) => b.setNet(e.target.value)}><option value="">Pick…</option>{b.nets.map((n) => <option key={n} value={n}>{n}</option>)}</Select></div>
          <div className="si-prow">
            <span>Role</span>
            <Select value={b.role} aria-label="Role" onChange={(e) => b.setRole(e.target.value as typeof b.role)}>
              <option value="">None</option><option value="diff-pair">Differential pair</option><option value="shielded">Shielded</option><option value="supply">Supply</option><option value="clock">Clock</option>
            </Select>
          </div>
          {(b.role === "diff-pair" || b.role === "shielded") && (
            <div className="si-prow">
              <span>{b.role === "shielded" ? "Shield net" : "Partner net"}</span>
              <Select value={b.partner} aria-label={b.role === "shielded" ? "Shield net" : "Partner net"} onChange={(e) => b.setPartner(e.target.value)}><option value="">Pick…</option>{b.nets.filter((n) => n !== b.net).map((n) => <option key={n} value={n}>{n}</option>)}</Select>
            </div>
          )}
          <div className="si-prow"><span>Min width</span><span className="si-unit"><input type="number" step="0.01" value={b.width} aria-label="Minimum width (µm)" onChange={(e) => b.setWidth(e.target.value)} /><i>µm</i></span></div>
        </div>
      )}
    </div>
  );
}

/** Shown only while the layout and the schematic differ. */
function SyncSection({ layout }: { layout: LayoutCell }) {
  const cell = useApp((s) => currentCell(s));
  const diff = sourceDiff(layout, cell);
  const last = useLayoutXl((s) => s.lastEco);
  const unrouted = last?.unrouted.length ? last.unrouted : null;
  if (!diff || (diff.inSync && !unrouted)) return null;
  const details = [
    diff.added.length ? `New: ${diff.added.map((a) => a.id).join(", ")}` : "",
    diff.removed.length ? `Gone: ${diff.removed.map((a) => a.id).join(", ")}` : "",
    ...diff.changed.map((c) => `${c.id}: ${c.params.map((p) => `${p.param} ${p.layout} → ${p.schematic}`).join(", ")}`),
    ...diff.rewired.map((c) => `${c.id}: ${c.pins.map((p) => `${p.pin} ${p.layout} → ${p.schematic}`).join(", ")}`),
  ].filter(Boolean);
  return (
    <div className="si-sec" data-layout="inspector-sync">
      {!diff.inSync && (
        <div className="si-note warn" title={details.join("\n")}>
          <Icon name="help" size={14} />
          <span className="si-note-text">{diff.summary}</span>
          <button className="ghost small" data-layout="eco-update" onClick={() => layoutXlActions.updateFromSource()}>Update</button>
        </div>
      )}
      {unrouted && <div className="si-note bad"><Icon name="ratsnest" size={14} /><span className="si-note-text">Route {unrouted.join(", ")} by hand; the ratsnest shows where.</span></div>}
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
  const b = useConstraintBuilder(layout);
  return (
    <div className="si-pane si-inspector" data-layout="inspector">
      <div className="si-scroll">
        <SyncSection layout={layout} />
        {shape && <ShapeSection layout={layout} id={shape} />}
        {dev && <DeviceSection layout={layout} dev={dev} />}
        {ref && <RefSection layout={layout} id={ref} />}
        {pin && <PinSection layout={layout} sel={pin} />}
        {!shape && !dev && !ref && !pin && (
          <div className="si-sec">
            <div className="si-none"><Icon name="select" size={16} /><div><b>Nothing selected</b><span>Click a shape, device or pin to edit it.</span></div></div>
          </div>
        )}
        <ConstraintsSection layout={layout} b={b} />
      </div>
      <div className="si-foot">
        <span className="spacer" />
        <button className="primary small" disabled={!b.ok} data-layout="add-constraint" onClick={b.add}><Icon name="plus" size={11} />Add constraint</button>
      </div>
    </div>
  );
}

export default LayoutInspector;
