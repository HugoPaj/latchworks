// The Pad Ring dialog of the layout workspace: which of the package's I/O pads go on which side
// of the die and which core net each carries, the die size and the seal ring; Generate puts
// them around the cell's core layout (core/pad-ring.ts), Remove takes them away again.

import { useMemo, useState } from "react";
import { chipCore, chipFinishing, chipPadRequests, coreSupplies, PAD_SIDE_NAMES, PAD_SIDES, suggestPads, type PadRequest, type PadSide } from "../../../core/pad-ring.ts";
import type { LayoutCell } from "../../../core/layout-types.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";

const um = (nm: number) => String(Math.round(nm) / 1000);

export function PadRingDialog({ layout, pdk }: { layout: LayoutCell; pdk: Pdk }) {
  const info = useMemo(() => chipFinishing(pdk), [pdk]);
  const core = useMemo(() => chipCore(layout), [layout]);
  const error = useLayout((s) => s.error);
  const initial = (): PadRequest[] => {
    if (!info.padRing) return [];
    try {
      return layout.chip ? chipPadRequests(layout, pdk) : suggestPads(core, pdk, coreSupplies(core));
    } catch {
      return [];
    }
  };
  const [pads, setPads] = useState<PadRequest[]>(initial);
  const die0 = layout.chip?.die;
  const [width, setWidth] = useState(die0 ? um(die0.x2 - die0.x1) : "");
  const [height, setHeight] = useState(die0 ? um(die0.y2 - die0.y1) : "");
  const [seal, setSeal] = useState(info.sealRing && (layout.chip ? layout.chip.sealRing : true));
  const guessed = useMemo(() => coreSupplies(core), [core]);
  const [supply, setSupply] = useState(layout.chip?.supply ?? guessed.supply ?? "");
  const [ground, setGround] = useState(layout.chip?.ground ?? guessed.ground ?? "");
  const supplies = { ...(supply ? { supply } : {}), ...(ground ? { ground } : {}) };
  const kinds = info.kinds;
  const role = (k: string) => kinds.find((x) => x.id === k)?.role;
  const nets = core.ports;
  const update = (i: number, p: Partial<PadRequest>) => setPads((all) => all.map((x, k) => (k === i ? cleanPad({ ...x, ...p }, role) : x)));
  const move = (i: number, d: -1 | 1) => setPads((all) => {
    const j = i + d;
    if (j < 0 || j >= all.length) return all;
    const next = [...all];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  });
  const generate = () => {
    const w = Number(width), h = Number(height);
    const die = width.trim() && w > 0 ? { width: Math.round(w * 1000), height: Math.round((height.trim() && h > 0 ? h : w) * 1000) } : undefined;
    layoutActions.generatePadRing({ pads, ...supplies, ...(die ? { die } : {}), sealRing: seal });
  };
  const close = () => layoutActions.setPadRingOpen(false);

  if (!info.padRing) {
    return (
      <div className="si-dialog si-padring" data-layout="padring-dialog" onKeyDown={(e) => e.key === "Escape" && close()}>
        <div className="si-group-head">Pad ring and seal ring</div>
        <p className="small" data-padring="no-pads">{info.padRingNote}</p>
        {info.sealRingNote ? <p className="small muted">{info.sealRingNote}</p> : null}
        <div className="si-bar"><button className="ghost small" onClick={close}>Close</button></div>
      </div>
    );
  }

  const count = (s: PadSide) => pads.filter((p) => p.side === s).length;
  return (
    <div className="si-dialog si-padring" data-layout="padring-dialog" onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="si-group-head">Pad ring and seal ring · {info.library}</div>
      <p className="muted small">
        The foundry's I/O pads go around this cell's layout, closed by corner and filler cells; each signal pad is wired to its core pin and the supply pads to the core's supply rails. Order is left to right on the south and north sides, bottom to top on the east and west.
        {info.required.length ? ` The ring needs at least one each of: ${info.required.map((k) => kinds.find((x) => x.id === k)?.label ?? k).join(", ")}.` : ""}
      </p>
      {!supply || !ground ? (
        <div className="si-padring-warn small" data-padring="no-supply">
          <p>No core {!supply && !ground ? "supply or ground" : !supply ? "supply" : "ground"} is chosen, so the supply pads have nothing to tie to. Choose it below from the core's pins; if it is not listed, no device of the core connects to it: wire the devices to the supply and ground in the schematic, then generate the layout again.</p>
        </div>
      ) : null}
      <div className="si-form">
        <label>Core supply <select value={supply} data-field="supply" onChange={(e) => setSupply(e.target.value)}><option value="">none</option>{nets.map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
        <label>Core ground <select value={ground} data-field="ground" onChange={(e) => setGround(e.target.value)}><option value="">none</option>{nets.map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
      </div>
      <div className="si-padring-sides muted small">{PAD_SIDES.map((s) => `${s} ${count(s)}`).join(" · ")}</div>
      <table className="si-table si-padring-table">
        <thead><tr><th>Side</th><th>Pad</th><th>Core net</th><th /></tr></thead>
        <tbody>
          {pads.map((p, i) => (
            <tr key={i} data-pad-row={i}>
              <td>
                <select value={p.side} data-field="side" onChange={(e) => update(i, { side: e.target.value as PadSide })} title={PAD_SIDE_NAMES[p.side]}>
                  {PAD_SIDES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </td>
              <td>
                <select value={p.kind} data-field="kind" onChange={(e) => update(i, { kind: e.target.value })}>
                  {kinds.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
                </select>
              </td>
              <td>
                {role(p.kind) === "signal" ? (
                  <select value={p.net ?? ""} data-field="net" onChange={(e) => update(i, { net: e.target.value || undefined })}>
                    <option value="">choose…</option>
                    {nets.map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                ) : (
                  <span className="muted small">{role(p.kind)?.replace("-", " ")}</span>
                )}
              </td>
              <td className="si-padring-row-actions">
                <button className="ghost small" title="Earlier on its side" disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                <button className="ghost small" title="Later on its side" disabled={i === pads.length - 1} onClick={() => move(i, 1)}>↓</button>
                <button className="ghost small" title="Remove this pad" data-pad-remove={i} onClick={() => setPads((all) => all.filter((_, k) => k !== i))}>×</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="si-bar">
        <button className="ghost small" data-padring="add" onClick={() => setPads((all) => [...all, cleanPad({ side: "S", kind: kinds.find((k) => k.role === "signal")?.id ?? kinds[0].id }, role)])}>Add pad</button>
        <button className="ghost small" data-padring="suggest" title="One pad per core port on the side its pin faces, plus the supply pads" onClick={() => setPads(suggestPads(core, pdk, supplies))}>Suggest</button>
      </div>
      <div className="si-form">
        <label>Die width (µm) <input type="number" min={0} step={1} placeholder="smallest" value={width} onChange={(e) => setWidth(e.target.value)} data-field="die-width" /></label>
        <label>Die height (µm) <input type="number" min={0} step={1} placeholder="smallest" value={height} onChange={(e) => setHeight(e.target.value)} data-field="die-height" /></label>
        <label className="si-check" title={info.sealRingNote ?? "Draw the package's seal ring around the die"}>
          <input type="checkbox" checked={seal} disabled={!info.sealRing} onChange={(e) => setSeal(e.target.checked)} data-field="seal-ring" /> Seal ring
        </label>
      </div>
      {info.sealRingNote ? <p className="muted small">{info.sealRingNote}</p> : null}
      {error ? <p className="si-bad small" data-padring="error">{error}</p> : null}
      <div className="si-bar">
        <button className="primary small" data-padring="generate" disabled={!pads.length} onClick={generate}>{layout.chip ? "Generate again" : "Generate"}</button>
        <button className="ghost small" data-padring="remove" disabled={!layout.chip} title="Take the pad ring and seal ring away; the core is the cell's layout again" onClick={() => layoutActions.removePadRing()}>Remove</button>
        <button className="ghost small" onClick={close}>Cancel</button>
      </div>
    </div>
  );
}

/** A supply pad carries no core net of its own. */
function cleanPad(p: PadRequest, role: (k: string) => string | undefined): PadRequest {
  if (role(p.kind) === "signal") return p;
  const { net: _n, nets: _m, ...rest } = p;
  return rest;
}
