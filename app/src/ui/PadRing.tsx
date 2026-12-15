// The Chip finishing dialog of the layout workspace, in three forms (what each shows is worked
// out in pad-ring-view.ts: the form it opens on, the plan's problems, the ring preview, the pin list).
// - I/O Pad Ring: which of the package's I/O pads go on which side of the die and which core net
//   each carries, the die size and the seal ring; Generate puts them around the cell's core layout
//   (core/pad-ring.ts), Remove takes them away again.
// - RF Probe Frame (GSG): probe pads for on-wafer RF probes on every PDK (core/pad-ring-rf.ts):
//   the pattern, pitch and pad size, the core nets on the signal and DC pads, and the ground.
// - Shuttle Harness: on a package that declares a shuttle's user area (core/harness.ts), which
//   core net goes to which of the area's pins and which core nets are its supplies; Place puts
//   the core in the area with its pin frame and wiring, Remove takes it out again.

import { useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { chipFinishing, chipPadRequests, coreSupplies, PAD_SIDE_NAMES, PAD_SIDES, padRingSizing, pinApproaches, suggestPads, type PadRequest, type PadSide } from "../../../core/pad-ring.ts";
import { harnessesOf, suggestHarnessConnections } from "../../../core/harness.ts";
import { coreForWrapper } from "../../../core/layout-core.ts";
import type { LayoutCell } from "../../../core/layout-types.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { HARNESS_VIEW_LABELS, defaultHarnessPinView, dieText, harnessPinList, issueCounts, movePadOnSide, padLevels, padPlan, parseDie, roleLegend, shownChipMode, sideNeighbour, type HarnessPinView, type RingPreview } from "./pad-ring-view.ts";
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
  const mode = shownChipMode(mode0, pdk);
  const bar = (
    <div className="si-padring-mode si-bar" role="tablist" data-padring="mode">
      <button role="tab" aria-selected={mode === "io"} className={`ghost small${mode === "io" ? " on" : ""}`} data-padring-mode="io" onClick={() => useLayout.setState({ padRingMode: "io" })}>I/O Pad Ring</button>
      {hasHarness ? <button role="tab" aria-selected={mode === "harness"} className={`ghost small${mode === "harness" ? " on" : ""}`} data-padring-mode="harness" title="Place the core in a shuttle's user area, whose pads the shuttle provides" onClick={() => useLayout.setState({ padRingMode: "harness" })}>Shuttle Harness</button> : null}
      <button role="tab" aria-selected={mode === "rf"} className={`ghost small${mode === "rf" ? " on" : ""}`} data-padring-mode="rf" onClick={() => useLayout.setState({ padRingMode: "rf" })}>RF Probe Frame (GSG)</button>
    </div>
  );
  // A pad ring and a harness exclude each other, and neither goes in a probe frame: the form says
  // what to remove first (`coreForWrapper`, the rule the CLI and MCP tools share).
  const next = mode === "rf" ? "RF probe frame" : mode === "harness" ? "harness" : "pad ring";
  if (!coreForWrapper(layout, next)) return <WrapperRefusal layout={layout} next={next} bar={bar} />;
  return mode === "rf" ? <RfProbeFrameForm layout={layout} bar={bar} /> : mode === "harness" ? <HarnessForm layout={layout} pdk={pdk} bar={bar} /> : <IoPadRingForm layout={layout} pdk={pdk} bar={bar} />;
}

/** The form a layout cannot take as it is wrapped now, with what to remove first. */
function WrapperRefusal({ layout, next, bar }: { layout: LayoutCell; next: "pad ring" | "harness" | "RF probe frame"; bar: ReactNode }) {
  const drag = useDialogDrag();
  const close = () => layoutActions.setPadRingOpen(false);
  const text = layout.chip
    ? `This layout has a pad ring${next === "harness" ? ", and the shuttle provides the pads" : ""}. Remove the pad ring (I/O Pad Ring, Remove), then ${next === "harness" ? "place the core here" : "put the RF probe frame around the core"}.`
    : `This layout is placed in the ${layout.harness?.label ?? "harness"}${next === "pad ring" ? ", whose shuttle provides the pads" : ""}. Take the core out (Shuttle Harness, Remove), then put the ${next} around it.`;
  return (
    <div className="si-dialog si-padring" style={drag.style} data-layout="padring-dialog" onKeyDown={(e) => e.key === "Escape" && close()}>
      <ChipHead drag={drag} sub={next === "pad ring" ? "I/O pad ring" : next === "harness" ? "Shuttle harness" : "RF probe frame"} />
      {bar}
      <p className="small" data-harness={layout.chip ? "has-ring" : "in-harness"}>{text}</p>
      <div className="si-bar"><button className="ghost small" onClick={close}>Close</button></div>
    </div>
  );
}

/** The dialog's title bar: "Chip finishing" and what the open form works with (the pad library, the harness). */
function ChipHead({ drag, sub, title }: { drag: ReturnType<typeof useDialogDrag>; sub?: string; title?: string }) {
  return (
    <div className="si-group-head si-padring-head" {...drag.headProps} data-padring="title">
      <span>Chip finishing</span>
      {sub ? <span className="si-padring-sub" title={title}>{sub}</span> : null}
    </div>
  );
}

/** Pin rows drawn at once in a harness's list; the rest come with "Show more" (a frame may have hundreds). */
const PIN_PAGE = 60;

function HarnessForm({ layout, pdk, bar }: { layout: LayoutCell; pdk: Pdk; bar: ReactNode }) {
  const list = useMemo(() => harnessesOf(pdk), [pdk]);
  const core = useMemo(() => coreForWrapper(layout, "harness")!, [layout]);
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
  const [view, setView] = useState<HarnessPinView>(() => defaultHarnessPinView(info, pins));
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PIN_PAGE);
  const pinList = useMemo(() => harnessPinList(info, pins, view, query), [info, pins, view, query]);
  const shown = pinList.rows.slice(0, limit);
  const nets = core.ports;
  const drag = useDialogDrag();
  const close = () => layoutActions.setPadRingOpen(false);
  const pick = (hid: string) => {
    const next = list.find((h) => h.id === hid) ?? info;
    setId(hid);
    const s = suggest(hid);
    setPins(s.connections);
    setPower(s.power);
    setView(defaultHarnessPinView(next, s.connections));
    setQuery("");
    setLimit(PIN_PAGE);
  };
  const set = (map: Record<string, string>, key: string, net: string) => {
    const next = { ...map };
    if (net) next[key] = net;
    else delete next[key];
    return next;
  };
  const place = () => layoutActions.placeInHarness({ harness: info.id, connections: pins, power });
  const w = (info.die.x2 - info.die.x1) / 1000, h = (info.die.y2 - info.die.y1) / 1000;
  return (
    <div className="si-dialog si-padring" style={drag.style} data-layout="padring-dialog" data-harness="form" onKeyDown={(e) => e.key === "Escape" && close()}>
      <ChipHead drag={drag} sub={`${info.label} · ${w} × ${h} µm`} title={`${info.source.file} · ${info.source.url}`} />
      {bar}
      <div className="si-form">
        {list.length > 1 ? (
          <label>Harness <Select value={id} data-field="harness" onChange={(e) => pick(e.target.value)}>{list.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</Select></label>
        ) : null}
        {info.power.map((p) => (
          <label key={p.net} title={`The core net brought out as ${p.net} (as the shuttle's power stripe, where the package declares one)`}>{p.net} <Select value={power[p.net] ?? ""} data-harness-power={p.net} onChange={(e) => setPower((m) => set(m, p.net, e.target.value))}><option value="">none</option>{nets.map((n) => <option key={n} value={n}>{n}</option>)}</Select></label>
        ))}
      </div>
      <div className="si-padring-pinbar">
        <input type="search" value={query} placeholder="Find a pin or net" aria-label="Find a pin or net" data-harness="search" onChange={(e) => { setQuery(e.target.value); setLimit(PIN_PAGE); }} onKeyDown={(e) => { if (e.key === "Escape" && query) { e.stopPropagation(); setQuery(""); } }} />
        <div className="seg" role="tablist" aria-label="Pins shown" data-harness="views">
          {pinList.views.map((v) => (
            <button key={v} role="tab" aria-selected={view === v} className={view === v ? "on" : ""} data-harness-view={v} onClick={() => { setView(v); setLimit(PIN_PAGE); }}>
              {HARNESS_VIEW_LABELS[v]} <span className="si-padring-count" data-harness-count={v}>{pinList.counts[v]}</span>
            </button>
          ))}
        </div>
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
          {!pinList.rows.length ? (
            <tr data-harness="no-rows">
              <td colSpan={2}>
                {query.trim()
                  ? `No ${view === "all" ? "" : `${HARNESS_VIEW_LABELS[view].toLowerCase()} `}pin or net matches “${query.trim()}”. Clear the search${view === "all" ? "" : ", or look under All"}.`
                  : view === "connected" ? "No pin is wired yet. Pick a core net for a pin under All, or use Suggest." : "This harness declares no pins."}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
      {pinList.rows.length > shown.length ? (
        <div className="si-bar">
          <button className="ghost small" data-harness="more" onClick={() => setLimit((n) => n + PIN_PAGE * 2)}>Show {Math.min(PIN_PAGE * 2, pinList.rows.length - shown.length)} more of {pinList.rows.length}</button>
        </div>
      ) : null}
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

/** The die drawn to scale: corners, the pads of each side in order coloured by what they are, the core and each pad's way to its core pin. */
function RingPreviewSvg({ preview, hot, onHot, onPick }: { preview: RingPreview; hot: number | null; onHot: (i: number | null) => void; onPick: (i: number) => void }) {
  const W = 416, H = 196, M = 16;
  const k = Math.min((W - 2 * M) / preview.die.width, (H - 2 * M) / preview.die.height);
  const dw = preview.die.width * k, dh = preview.die.height * k;
  const ox = (W - dw) / 2, oy = (H - dh) / 2;
  const X = (x: number) => ox + x * k, Y = (y: number) => oy + dh - y * k;
  const rect = (b: { x1: number; y1: number; x2: number; y2: number }) => ({ x: X(b.x1), y: Y(b.y2), width: Math.max(1, (b.x2 - b.x1) * k), height: Math.max(1, (b.y2 - b.y1) * k) });
  const core = rect(preview.core);
  const sideAt: Record<PadSide, { x: number; y: number }> = { N: { x: W / 2, y: oy - 5 }, S: { x: W / 2, y: oy + dh + 11 }, W: { x: ox - 9, y: H / 2 + 3 }, E: { x: ox + dw + 9, y: H / 2 + 3 } };
  return (
    <svg className="si-padring-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`The die, ${dieText(preview.die)}, with ${preview.pads.filter((p) => p.index >= 0).length} pads`} data-padring="preview" onMouseLeave={() => onHot(null)}>
      <rect className="die" x={ox} y={oy} width={dw} height={dh} />
      {preview.corners.map((c, i) => <rect key={i} className="corner" {...rect(c)} />)}
      {preview.pads.map((p, i) => (p.wire ? <line key={i} className={`way${p.level === "error" ? " bad" : ""}${hot === p.index ? " hot" : ""}`} data-role={p.role} x1={X(p.wire.x1)} y1={Y(p.wire.y1)} x2={X(p.wire.x2)} y2={Y(p.wire.y2)} /> : null))}
      <rect className="core" {...core} />
      {core.width > 30 && core.height > 12 ? <text className="core-label" x={core.x + core.width / 2} y={core.y + core.height / 2 + 3}>core</text> : null}
      {preview.pads.map((p, i) => {
        const r = rect(p.box);
        if (p.index < 0) return <rect key={i} className="pad link" {...r}><title>{p.title}</title></rect>;
        return (
          <g key={i} className={`pad-g${hot === p.index ? " hot" : ""}`} data-preview-pad={p.index} data-side={p.side} data-role={p.role} data-level={p.level} onMouseEnter={() => onHot(p.index)} onClick={() => onPick(p.index)}>
            <title>{p.title}</title>
            <rect className={`pad${p.level ? ` ${p.level}` : ""}`} {...r} />
            {r.width >= 11 && r.height >= 10 ? <text className="pad-label" x={r.x + r.width / 2} y={r.y + r.height / 2 + 3}>{p.index + 1}</text> : null}
          </g>
        );
      })}
      {PAD_SIDES.map((s) => (
        <text key={s} className={`side${preview.sides[s].over ? " bad" : ""}`} data-preview-side={s} x={sideAt[s].x} y={sideAt[s].y}>
          <title>{`${PAD_SIDE_NAMES[s]}: ${preview.sides[s].count} pad${preview.sides[s].count === 1 ? "" : "s"}`}</title>
          {s}
        </text>
      ))}
    </svg>
  );
}

function IoPadRingForm({ layout, pdk, bar }: { layout: LayoutCell; pdk: Pdk; bar: ReactNode }) {
  const info = useMemo(() => chipFinishing(pdk), [pdk]);
  const core = useMemo(() => coreForWrapper(layout, "pad ring")!, [layout]);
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
  const [hot, setHot] = useState<number | null>(null);
  const rowRefs = useRef<(HTMLTableRowElement | null)[]>([]);
  // Which core edges each pin can be reached across: of the core alone, so it is found once.
  const approaches = useMemo(() => {
    if (!info.padRing) return undefined;
    try {
      return pinApproaches(core, padRingSizing(core, pdk, []).trackW);
    } catch {
      return undefined;
    }
  }, [core, pdk, info.padRing]);
  const die = parseDie(width, height);
  const plan = useMemo(() => padPlan({ core, pdk, pads, ...supplies, ...(die ? { die } : {}), ...(approaches ? { approaches } : {}) }), [core, pdk, pads, supply, ground, die?.width, die?.height, approaches]);
  const rowIssue = useMemo(() => padLevels(plan.issues), [plan]);
  const kinds = info.kinds;
  const role = (k: string) => kinds.find((x) => x.id === k)?.role;
  const nets = core.ports;
  const update = (i: number, p: Partial<PadRequest>) => setPads((all) => all.map((x, k) => (k === i ? cleanPad({ ...x, ...p }, role) : x)));
  const addPad = (kind: string) => setPads((all) => {
    // A new pad goes on the side with the fewest.
    const side = [...PAD_SIDES].sort((a, b) => all.filter((p) => p.side === a).length - all.filter((p) => p.side === b).length)[0];
    return [...all, cleanPad({ side, kind }, role)];
  });
  const generate = () => layoutActions.generatePadRing({ pads, ...supplies, ...(die ? { die } : {}), sealRing: seal });
  const drag = useDialogDrag();
  const close = () => layoutActions.setPadRingOpen(false);

  if (!info.padRing) {
    return (
      <div className="si-dialog si-padring" style={drag.style} data-layout="padring-dialog" onKeyDown={(e) => e.key === "Escape" && close()}>
        <ChipHead drag={drag} sub="No pad library" />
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

  const counts = issueCounts(plan.issues);
  const preview = plan.preview;
  return (
    <div className="si-dialog si-padring" style={drag.style} data-layout="padring-dialog" onKeyDown={(e) => e.key === "Escape" && close()}>
      <ChipHead drag={drag} sub={info.library} title={`Pad library ${info.library}${info.sealRing ? ", with a seal ring" : ""}`} />
      {bar}
      {preview ? (
        <div className="si-padring-preview">
          <RingPreviewSvg preview={preview} hot={hot} onHot={setHot} onPick={(i) => rowRefs.current[i]?.scrollIntoView({ block: "nearest" })} />
          <div className="si-padring-legend small">
            {roleLegend(preview.pads).map((r) => <span key={r.role} className="si-padring-key" data-role={r.role}><i />{r.label} {r.count}</span>)}
            <span className="si-padring-die" data-padring="die" title={preview.smallest ? "The smallest die that holds the core, its wiring and these pads" : `The smallest die for this plan is ${dieText(preview.minDie)}`}>{dieText(preview.die)}{preview.smallest ? " (smallest)" : ""}</span>
          </div>
        </div>
      ) : null}
      {plan.issues.length ? (
        <div className="si-padring-warn small" data-padring="issues" data-errors={counts.errors} data-warnings={counts.warnings}>
          <strong>{[counts.errors ? `${counts.errors} to fix before Generate` : "", counts.warnings ? `${counts.warnings} to check` : ""].filter(Boolean).join(" · ")}</strong>
          <ul>
            {plan.issues.map((x) => (
              <li key={x.id} className={x.level} data-padring-issue={x.id} data-padring={x.id === "no-supply" ? "no-supply" : undefined} onMouseEnter={() => x.pad !== undefined && setHot(x.pad)} onMouseLeave={() => setHot(null)}>
                <span>{x.text}</span>
                {x.addKind ? <button className="ghost small" data-padring-add={x.addKind} onClick={() => addPad(x.addKind!)}>Add</button> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="si-form">
        <label>Core supply <Select value={supply} data-field="supply" onChange={(e) => setSupply(e.target.value)}><option value="">none</option>{nets.map((n) => <option key={n} value={n}>{n}</option>)}</Select></label>
        <label>Core ground <Select value={ground} data-field="ground" onChange={(e) => setGround(e.target.value)}><option value="">none</option>{nets.map((n) => <option key={n} value={n}>{n}</option>)}</Select></label>
      </div>
      <table className="si-table si-padring-table">
        <thead><tr><th className="num">#</th><th>Side</th><th>Pad</th><th>Core net</th><th /></tr></thead>
        <tbody>
          {pads.map((p, i) => {
            const issue = rowIssue.get(i);
            return (
            <tr key={i} ref={(el) => { rowRefs.current[i] = el; }} className={hot === i ? "hot" : undefined} data-pad-row={i} data-pad-issue={issue?.level} onMouseEnter={() => setHot(i)} onMouseLeave={() => setHot(null)}>
              <td className="num"><span className={`si-padring-n${issue ? ` ${issue.level}` : ""}`} data-role={role(p.kind)} title={issue?.text}>{i + 1}</span></td>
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
                <button className="ghost small" title="Earlier on its side (left or down)" data-pad-move="earlier" disabled={sideNeighbour(pads, i, -1) < 0} onClick={() => setPads((all) => movePadOnSide(all, i, -1))}>↑</button>
                <button className="ghost small" title="Later on its side (right or up)" data-pad-move="later" disabled={sideNeighbour(pads, i, 1) < 0} onClick={() => setPads((all) => movePadOnSide(all, i, 1))}>↓</button>
                <button className="ghost small" title="Remove this pad" data-pad-remove={i} onClick={() => setPads((all) => all.filter((_, k) => k !== i))}>×</button>
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
      <div className="si-bar">
        <button className="ghost small" data-padring="add" onClick={() => setPads((all) => [...all, cleanPad({ side: "S", kind: kinds.find((k) => k.role === "signal")?.id ?? kinds[0].id }, role)])}>Add pad</button>
        <button className="ghost small" data-padring="suggest" title="One pad per core port plus the supply pads, spread round the die for the smallest die that routes" onClick={() => setPads(suggestPads(core, pdk, supplies))}>Suggest</button>
      </div>
      <div className="si-form">
        <label>Die width (µm) <input type="number" min={0} step={1} placeholder={preview ? um(preview.minDie.width) : "smallest"} value={width} onChange={(e) => setWidth(e.target.value)} data-field="die-width" /></label>
        <label>Die height (µm) <input type="number" min={0} step={1} placeholder={preview ? um(preview.minDie.height) : "smallest"} value={height} onChange={(e) => setHeight(e.target.value)} data-field="die-height" /></label>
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
  const core = useMemo(() => coreForWrapper(layout, "RF probe frame")!, [layout]);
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
      <ChipHead drag={drag} sub="RF probe frame" />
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
