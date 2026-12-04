// The Pad Ring dialog of the layout workspace, in two forms.
// - I/O Pad Ring: which of the package's I/O pads go on which side of the die and which core net
//   each carries, the die size and the seal ring; Generate puts them around the cell's core layout
//   (core/pad-ring.ts), Remove takes them away again.
// - RF Probe Frame (GSG): probe pads for on-wafer RF probes on every PDK (core/pad-ring-rf.ts):
//   the pattern, pitch and pad size, the core nets on the signal and DC pads, and the ground.
// - Shuttle Harness: on a package that declares a shuttle's user area (core/harness.ts), which
//   core net goes to which of the area's pins and which core nets are its supplies; Place puts
//   the core in the area with its pin frame and wiring, Remove takes it out again.

import { useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { chipCore, chipFinishing, chipPadRequests, coreSupplies, PAD_SIDE_NAMES, PAD_SIDES, removeRfProbeFrame, suggestPads, type PadRequest, type PadSide } from "../../../core/pad-ring.ts";
import { harnessCore, harnessesOf, suggestHarnessConnections } from "../../../core/harness.ts";
import type { LayoutCell } from "../../../core/layout-types.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { Select } from "./Select.tsx";
import { Switch } from "./Switch.tsx";

const um = (nm: number) => String(Math.round(nm) / 1000);

/** Pointer-drag state for floating `.si-dialog` panels; double-clicking the title bar resets position. */
export function useDialogDrag() {
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const drag = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { sx: e.clientX, sy: e.clientY, ox: pos.x, oy: pos.y };
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    if (!drag.current) return;
    setPos({ x: drag.current.ox + e.clientX - drag.current.sx, y: drag.current.oy + e.clientY - drag.current.sy });
  };
  const onPointerUp = () => {
    drag.current = null;
  };
  const style: CSSProperties | undefined = pos.x || pos.y ? { transform: `translate(${pos.x}px, ${pos.y}px)` } : undefined;
  return {
    style,
    headProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onDoubleClick: () => setPos({ x: 0, y: 0 }),
      title: "Drag to move · double-click to reset",
    },
  };
}

export function PadRingDialog({ layout, pdk }: { layout: LayoutCell; pdk: Pdk }) {
  const mode0 = useLayout((s) => s.padRingMode);
  const hasHarness = useMemo(() => harnessesOf(pdk).length > 0, [pdk]);
  const mode = mode0 === "harness" && !hasHarness ? "io" : mode0;
  const bar = (
    <div className="si-padring-mode si-bar" role="tablist" data-padring="mode">
      <button role="tab" aria-selected={mode === "io"} className={`ghost small${mode === "io" ? " on" : ""}`} data-padring-mode="io" onClick={() => useLayout.setState({ padRingMode: "io" })}>I/O Pad Ring</button>
      {hasHarness ? <button role="tab" aria-selected={mode === "harness"} className={`ghost small${mode === "harness" ? " on" : ""}`} data-padring-mode="harness" title="Place the core in a shuttle's user area, whose pads the shuttle provides" onClick={() => useLayout.setState({ padRingMode: "harness" })}>Shuttle Harness</button> : null}
      <button role="tab" aria-selected={mode === "rf"} className={`ghost small${mode === "rf" ? " on" : ""}`} data-padring-mode="rf" onClick={() => useLayout.setState({ padRingMode: "rf" })}>RF Probe Frame (GSG)</button>
    </div>
  );
  return mode === "rf" ? <RfProbeFrameForm layout={layout} bar={bar} /> : mode === "harness" ? <HarnessForm layout={layout} pdk={pdk} bar={bar} /> : <IoPadRingForm layout={layout} pdk={pdk} bar={bar} />;
}

function HarnessForm({ layout, pdk, bar }: { layout: LayoutCell; pdk: Pdk; bar: ReactNode }) {
  const list = useMemo(() => harnessesOf(pdk), [pdk]);
  const core = useMemo(() => harnessCore(layout.rfProbe ? removeRfProbeFrame(layout) : layout), [layout]);
  const error = useLayout((s) => s.error);
  const [id, setId] = useState(layout.harness?.id ?? list[0].id);
  const info = list.find((h) => h.id === id) ?? list[0];
  const suggest = (hid: string) => {
    try {
      return suggestHarnessConnections(core, pdk, hid);
    } catch {
      return { connections: {}, power: {} };
    }
  };
  const [pins, setPins] = useState<Record<string, string>>(() => (layout.harness ? { ...layout.harness.connections } : suggest(id).connections));
  const [power, setPower] = useState<Record<string, string>>(() => (layout.harness ? { ...layout.harness.power } : suggest(id).power));
  const [all, setAll] = useState(() => Object.keys(pins).some((p) => !info.analogPins.includes(p)));
  const shown = all || !info.analogPins.length ? [...info.analogPins, ...info.otherPins] : info.analogPins;
  const nets = core.ports;
  const drag = useDialogDrag();
  const close = () => layoutActions.setPadRingOpen(false);
  const pick = (hid: string) => {
    setId(hid);
    const s = suggest(hid);
    setPins(s.connections);
    setPower(s.power);
  };
  const set = (map: Record<string, string>, key: string, net: string) => {
    const next = { ...map };
    if (net) next[key] = net;
    else delete next[key];
    return next;
  };
  const place = () => layoutActions.placeInHarness({ harness: info.id, connections: pins, power });
  const w = (info.die.x2 - info.die.x1) / 1000, h = (info.die.y2 - info.die.y1) / 1000;
  if (layout.chip) {
    return (
      <div className="si-dialog si-padring" style={drag.style} data-layout="padring-dialog" onKeyDown={(e) => e.key === "Escape" && close()}>
        <div className="si-group-head" {...drag.headProps}>Shuttle harness</div>
        {bar}
        <p className="small" data-harness="has-ring">This layout has a pad ring, and the shuttle provides the pads. Remove the pad ring (I/O Pad Ring, Remove), then place the core here.</p>
        <div className="si-bar"><button className="ghost small" onClick={close}>Close</button></div>
      </div>
    );
  }
  return (
    <div className="si-dialog si-padring" style={drag.style} data-layout="padring-dialog" data-harness="form" onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="si-group-head" {...drag.headProps} title={`${info.source.file} · ${info.source.url}`}>Shuttle harness · {info.label} · {w} × {h} µm</div>
      {bar}
      <div className="si-form">
        {list.length > 1 ? (
          <label>Harness <Select value={id} data-field="harness" onChange={(e) => pick(e.target.value)}>{list.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</Select></label>
        ) : null}
        {info.power.map((p) => (
          <label key={p.net} title={`The core net brought out as ${p.net} (as the shuttle's power stripe, where the package declares one)`}>{p.net} <Select value={power[p.net] ?? ""} data-harness-power={p.net} onChange={(e) => setPower((m) => set(m, p.net, e.target.value))}><option value="">none</option>{nets.map((n) => <option key={n} value={n}>{n}</option>)}</Select></label>
        ))}
        {info.analogPins.length && info.otherPins.length ? <Switch label="Digital pins too" title={`Also list ${info.otherPins.length} digital and control pins`} checked={all} onChange={setAll} data-field="all-pins" /> : null}
      </div>
      <table className="si-table si-padring-table">
        <thead><tr><th>Pin</th><th>Core net</th></tr></thead>
        <tbody>
          {shown.map((pin) => (
            <tr key={pin} data-harness-pin={pin}>
              <td>{pin}</td>
              <td>
                <Select value={pins[pin] ?? ""} data-field="net" onChange={(e) => setPins((m) => set(m, pin, e.target.value))}>
                  <option value="">not wired</option>
                  {nets.map((n) => <option key={n} value={n}>{n}</option>)}
                </Select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {error ? <p className="si-bad small" data-harness="error">{error}</p> : null}
      <div className="si-bar">
        <button className="primary small" data-harness="place" title={info.requirements.join(" ")} onClick={place}>{layout.harness ? "Place again" : "Place"}</button>
        <button className="ghost small" data-harness="suggest" title="The core's signal ports on the first analog pins, its supply and ground on the area's supplies" onClick={() => pick(id)}>Suggest</button>
        <button className="ghost small" data-harness="remove" disabled={!layout.harness} title="Take the core out of the harness; the core is the cell's layout again" onClick={() => layoutActions.removeHarness()}>Remove</button>
        <button className="ghost small" onClick={close}>Cancel</button>
      </div>
    </div>
  );
}

function IoPadRingForm({ layout, pdk, bar }: { layout: LayoutCell; pdk: Pdk; bar: ReactNode }) {
  const info = useMemo(() => chipFinishing(pdk), [pdk]);
  const core = useMemo(() => (layout.rfProbe ? removeRfProbeFrame(layout) : chipCore(layout)), [layout]);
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
  const domainsNow = useMemo(() => coreSupplies(core, supplies), [core, supply, ground]);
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
  const drag = useDialogDrag();
  const close = () => layoutActions.setPadRingOpen(false);

  if (!info.padRing) {
    return (
      <div className="si-dialog si-padring" style={drag.style} data-layout="padring-dialog" onKeyDown={(e) => e.key === "Escape" && close()}>
        <div className="si-group-head" {...drag.headProps}>Pad ring and seal ring</div>
        {bar}
        <p className="small" data-padring="no-pads">{info.padRingNote}</p>
        {info.sealRingNote ? <p className="small muted">{info.sealRingNote}</p> : null}
        <div className="si-bar">
          {harnessesOf(pdk).length ? <button className="primary small" data-padring="to-harness" onClick={() => useLayout.setState({ padRingMode: "harness" })}>Place in shuttle harness</button> : null}
          <button className="ghost small" onClick={close}>Close</button>
        </div>
      </div>
    );
  }

  const count = (s: PadSide) => pads.filter((p) => p.side === s).length;
  return (
    <div className="si-dialog si-padring" style={drag.style} data-layout="padring-dialog" onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="si-group-head" {...drag.headProps}>Pad ring and seal ring · {info.library}</div>
      {bar}
      {!supply || !ground ? (
        <div className="si-padring-warn small" data-padring="no-supply">
          <p>No core {!supply && !ground ? "supply or ground" : !supply ? "supply" : "ground"} selected; pick one below or add supply pins in the schematic.</p>
        </div>
      ) : null}
      <div className="si-form">
        <label>Core supply <Select value={supply} data-field="supply" onChange={(e) => setSupply(e.target.value)}><option value="">none</option>{nets.map((n) => <option key={n} value={n}>{n}</option>)}</Select></label>
        <label>Core ground <Select value={ground} data-field="ground" onChange={(e) => setGround(e.target.value)}><option value="">none</option>{nets.map((n) => <option key={n} value={n}>{n}</option>)}</Select></label>
      </div>
      <div className="si-padring-sides muted small">{PAD_SIDES.map((s) => `${s} ${count(s)}`).join(" · ")}</div>
      <table className="si-table si-padring-table">
        <thead><tr><th>Side</th><th>Pad</th><th>Core net</th><th /></tr></thead>
        <tbody>
          {pads.map((p, i) => (
            <tr key={i} data-pad-row={i}>
              <td>
                <Select value={p.side} data-field="side" onChange={(e) => update(i, { side: e.target.value as PadSide })} title={PAD_SIDE_NAMES[p.side]}>
                  {PAD_SIDES.map((s) => <option key={s} value={s}>{s}</option>)}
                </Select>
              </td>
              <td>
                <Select value={p.kind} data-field="kind" onChange={(e) => update(i, { kind: e.target.value, ...(role(e.target.value) === role(p.kind) ? {} : { net: undefined }) })}>
                  {kinds.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
                </Select>
              </td>
              <td>
                {role(p.kind) === "signal" ? (
                  <Select value={p.net ?? ""} data-field="net" onChange={(e) => update(i, { net: e.target.value || undefined })}>
                    <option value="">choose…</option>
                    {nets.map((n) => <option key={n} value={n}>{n}</option>)}
                  </Select>
                ) : role(p.kind) === "core-supply" || role(p.kind) === "core-ground" ? (
                  (() => {
                    // A core with several supply or ground domains: the pad serves the rail's, or brings another in on its own pad.
                    const rail = role(p.kind) === "core-supply" ? supply : ground;
                    const domains = role(p.kind) === "core-supply" ? domainsNow.supplies : domainsNow.grounds;
                    return domains.length > 1 ? (
                      <Select value={p.net ?? rail} data-field="domain" title="The ring's core rail carries one supply and one ground; another domain comes in on its own pad" onChange={(e) => update(i, { net: e.target.value === rail ? undefined : e.target.value })}>
                        {domains.map((n) => <option key={n} value={n}>{n === rail ? `${n} (ring rail)` : n}</option>)}
                      </Select>
                    ) : (
                      <span className="muted small">{role(p.kind)?.replace("-", " ")}</span>
                    );
                  })()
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
        <Switch label="Seal ring" title={info.sealRingNote ?? "Draw the package's seal ring around the die"} checked={seal} disabled={!info.sealRing} onChange={setSeal} data-field="seal-ring" />
      </div>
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
  if (role(p.kind) === "core-supply" || role(p.kind) === "core-ground") {
    const { nets: _m, ...rest } = p;
    return rest;
  }
  const { net: _n, nets: _m, ...rest } = p;
  return rest;
}

/** The RF probe frame's form: pattern, pitch, pad size, the nets on the probe and DC pads, the ground. */
function RfProbeFrameForm({ layout, bar }: { layout: LayoutCell; bar: ReactNode }) {
  const core = useMemo(() => (layout.rfProbe ? removeRfProbeFrame(layout) : layout), [layout]);
  const error = useLayout((s) => s.error);
  const now = layout.rfProbe;
  const nets = core.ports;
  const sig = (side: "W" | "E", i: number) => now?.pads.filter((p) => p.side === side && p.kind === "S")[i]?.net ?? "";
  const guessIn = nets.find((n) => /^(rf_?)?in/i.test(n)) ?? "";
  const guessOut = nets.find((n) => /^(rf_?)?out/i.test(n)) ?? "";
  const guessGnd = nets.find((n) => n === "0" || /^(vss|gnd)/i.test(n)) ?? "";
  const [pattern, setPattern] = useState<"GSG" | "GSGSG">(now?.pattern ?? "GSG");
  const [pitch, setPitch] = useState(now ? um(now.pitch) : "100");
  const [padSize, setPadSize] = useState(now ? um(now.padSize) : "60");
  const [w1, setW1] = useState(now ? sig("W", 0) : guessIn);
  const [w2, setW2] = useState(now ? sig("W", 1) : "");
  const [e1, setE1] = useState(now ? sig("E", 0) : guessOut);
  const [e2, setE2] = useState(now ? sig("E", 1) : "");
  const [north, setNorth] = useState(now ? now.pads.filter((p) => p.side === "N").map((p) => p.net).join(", ") : nets.filter((n) => /^v(dd|cc|pwr)/i.test(n)).join(", "));
  const [south, setSouth] = useState(now ? now.pads.filter((p) => p.side === "S").map((p) => p.net).join(", ") : "");
  const [ground, setGround] = useState(now?.ground ?? guessGnd);
  const drag = useDialogDrag();
  const list = (t: string) => t.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  const close = () => layoutActions.setPadRingOpen(false);
  const generate = () => {
    const W = [w1, pattern === "GSGSG" ? w2 : ""].filter(Boolean);
    const E = [e1, pattern === "GSGSG" ? e2 : ""].filter(Boolean);
    layoutActions.generateRfProbeFrame({
      pattern,
      pitchUm: Number(pitch) || 100,
      padSizeUm: Number(padSize) || 60,
      signals: { W, E },
      dc: { N: list(north), S: list(south) },
      ...(ground ? { ground } : {}),
    });
  };
  const pick = (value: string, set: (v: string) => void, field: string) => (
    <Select value={value} data-field={field} onChange={(e) => set(e.target.value)}>
      <option value="">none</option>
      {nets.map((n) => <option key={n} value={n}>{n}</option>)}
    </Select>
  );
  return (
    <div className="si-dialog si-padring" style={drag.style} data-layout="padring-dialog" data-padring-form="rf" onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="si-group-head" {...drag.headProps}>RF probe frame</div>
      {bar}
      <div className="si-form">
        <label>Pattern <Select value={pattern} data-field="pattern" onChange={(e) => setPattern(e.target.value as "GSG" | "GSGSG")}><option value="GSG">GSG</option><option value="GSGSG">GSGSG (differential)</option></Select></label>
        <label>Pitch (µm) <input type="number" min={50} step={5} value={pitch} data-field="pitch" onChange={(e) => setPitch(e.target.value)} /></label>
        <label>Pad (µm) <input type="number" min={20} step={5} value={padSize} data-field="pad-size" onChange={(e) => setPadSize(e.target.value)} /></label>
        <label>Ground {pick(ground, setGround, "ground")}</label>
        <label>West signal {pick(w1, setW1, "west-1")}</label>
        {pattern === "GSGSG" ? <label>West signal 2 {pick(w2, setW2, "west-2")}</label> : null}
        <label>East signal {pick(e1, setE1, "east-1")}</label>
        {pattern === "GSGSG" ? <label>East signal 2 {pick(e2, setE2, "east-2")}</label> : null}
        <label>North DC pads <input value={north} placeholder="vdd, vbias" data-field="north" onChange={(e) => setNorth(e.target.value)} /></label>
        <label>South DC pads <input value={south} placeholder="none" data-field="south" onChange={(e) => setSouth(e.target.value)} /></label>
      </div>
      {!ground ? <p className="si-padring-warn small">No ground is chosen: the ground pads and ring are not tied to the core. Choose the core's ground net above.</p> : null}
      {error ? <p className="si-bad small" data-padring="error">{error}</p> : null}
      <div className="si-bar">
        <button className="primary small" data-padring="generate-rf" onClick={generate}>{now ? "Generate again" : "Generate"}</button>
        <button className="ghost small" data-padring="remove-rf" disabled={!now} title="Take the probe frame away; the core is the cell's layout again" onClick={() => layoutActions.removeRfProbeFrame()}>Remove</button>
        <button className="ghost small" onClick={close}>Cancel</button>
      </div>
    </div>
  );
}
