// Impedance-matching assistant: the frequency, the source and load impedances (typed, or read
// from the S-parameter result), the topology and the Q; every network that matches them with
// its values, its path on a small Smith chart, and "Insert into schematic" as one undo step.
// The synthesis is core/rf-match.ts.

import { useEffect, useMemo, useState } from "react";
import { allMatchSolutions, insertMatchNetwork, matchTrajectory, portImpedanceFromSparams, type MatchElement, type MatchSolution, type MatchTopology } from "../../../core/rf-match.ts";
import type { Complex } from "../../../core/rf.ts";
import { actions, derived, useApp } from "../store.ts";
import { eng } from "../../../core/format.ts";
import { Select } from "./Select.tsx";
import { Icon } from "./Icon.tsx";

const TOPOLOGIES: { id: MatchTopology | "all"; label: string }[] = [
  { id: "all", label: "All" },
  { id: "lowpass", label: "Low-pass" },
  { id: "highpass", label: "High-pass" },
  { id: "bandpass", label: "Band-pass" },
  { id: "line", label: "Stub" },
];

/** One element of a network in words with its value in engineering units. */
export function describeElement(e: MatchElement): string {
  switch (e.kind) {
    case "series-l":
      return `Series L ${eng(e.value, "H")}`;
    case "series-c":
      return `Series C ${eng(e.value, "F")}`;
    case "shunt-l":
      return `Shunt L ${eng(e.value, "H")}`;
    case "shunt-c":
      return `Shunt C ${eng(e.value, "F")}`;
    case "line":
      return `Line ${e.z0} Ω, ${e.thetaDeg.toFixed(1)}° (${e.lengthWl.toFixed(3)} λ, ${eng(e.td, "s")})`;
    case "stub-open":
    case "stub-short":
      return `${e.kind === "stub-open" ? "Open" : "Shorted"} stub ${e.z0} Ω, ${e.thetaDeg.toFixed(1)}° (${e.lengthWl.toFixed(3)} λ)`;
  }
}

const fmtZ = (z: Complex) => `${eng(z.re, "Ω")} ${z.im >= 0 ? "+" : "−"} j${eng(Math.abs(z.im), "Ω")}`;

function MiniSmith(props: { zLoad: Complex; elements: MatchElement[]; freq: number; z0: number }) {
  const S = 220;
  const R = S / 2 - 10;
  const cx = S / 2;
  const cy = S / 2;
  const tr = useMemo(() => matchTrajectory(props.zLoad, props.elements, props.freq, props.z0, 40), [props.zLoad, props.elements, props.freq, props.z0]);
  const X = (g: Complex) => cx + g.re * R;
  const Y = (g: Complex) => cy - g.im * R;
  const colors = ["var(--accent)", "var(--good)", "var(--warn)", "var(--error)"];
  return (
    <svg viewBox={`0 0 ${S} ${S}`} width="100%" style={{ maxWidth: S, display: "block" }} role="img" aria-label="Matching path on the Smith chart" data-match-smith>
      <circle cx={cx} cy={cy} r={R} fill="none" stroke="var(--line)" />
      {[0.2, 0.5, 1, 2, 5].map((r) => (
        <circle key={r} cx={cx + (r / (1 + r)) * R} cy={cy} r={R / (1 + r)} fill="none" stroke="var(--line)" strokeOpacity={0.6} />
      ))}
      <line x1={cx - R} y1={cy} x2={cx + R} y2={cy} stroke="var(--line)" />
      {tr.steps.map((s, i) => (
        <polyline key={i} fill="none" stroke={colors[i % colors.length]} strokeWidth={2} points={s.gamma.filter((g) => Number.isFinite(g.re) && Number.isFinite(g.im)).map((g) => `${X(g).toFixed(1)},${Y(g).toFixed(1)}`).join(" ")} />
      ))}
      <circle cx={X(tr.start)} cy={Y(tr.start)} r={4} fill="var(--ink)" />
      <text x={X(tr.start) + 6} y={Y(tr.start) - 6} fontSize={9} fill="var(--ink)">Z_L</text>
      <rect x={X(tr.end) - 3.5} y={Y(tr.end) - 3.5} width={7} height={7} fill="var(--accent)" />
      <text x={X(tr.end) + 6} y={Y(tr.end) + 12} fontSize={9} fill="var(--ink)">Z_in</text>
    </svg>
  );
}

function DecimalInput(props: {
  value: number;
  onChange: (n: number) => void;
  min?: number;
  fallback?: number;
  ariaLabel: string;
}) {
  const [text, setText] = useState(String(props.value));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(String(props.value));
  }, [props.value, focused]);
  return (
    <input
      type="text"
      inputMode="decimal"
      value={text}
      aria-label={props.ariaLabel}
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false);
        const trimmed = text.trim();
        const n = Number(trimmed);
        if (!trimmed || !Number.isFinite(n)) {
          const fb = props.fallback ?? props.value;
          setText(String(fb));
          props.onChange(fb);
        } else {
          const clamped = props.min !== undefined ? Math.max(props.min, n) : n;
          setText(String(clamped));
          props.onChange(clamped);
        }
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const trimmed = raw.trim();
        if (trimmed === "" || trimmed === "-" || trimmed === "." || trimmed === "-.") return;
        const n = Number(trimmed);
        if (Number.isFinite(n)) {
          props.onChange(props.min !== undefined ? Math.max(props.min, n) : n);
        }
      }}
    />
  );
}

function ZField(props: { label: React.ReactNode; name: string; z: Complex; onChange: (z: Complex) => void }) {
  return (
    <div className="set-row">
      <span className="set-label">{props.label}</span>
      <span className="set-value rf-match-z">
        <DecimalInput value={props.z.re} min={0} fallback={50} onChange={(re) => props.onChange({ ...props.z, re })} ariaLabel={`${props.name} resistance`} />
        <span className="z-op">+j</span>
        <DecimalInput value={props.z.im} fallback={0} onChange={(im) => props.onChange({ ...props.z, im })} ariaLabel={`${props.name} reactance`} />
        <span className="z-unit">Ω</span>
      </span>
    </div>
  );
}

export function RfMatchBody(props: { onClose?: () => void } = {}) {
  useApp((s) => s.project);
  const sim = useApp((s) => s.sim);
  const d = derived();
  const [freqGHz, setFreqGHz] = useState(2.4);
  const [zS, setZS] = useState<Complex>({ re: 50, im: 0 });
  const [zL, setZL] = useState<Complex>({ re: 20, im: -15 });
  const [q, setQ] = useState(3);
  const [z0, setZ0] = useState(50);
  const [topology, setTopology] = useState<MatchTopology | "all">("all");
  const [pick, setPick] = useState(0);
  const [note, setNote] = useState<string | null>(null);

  const freq = Math.max(1e3, (Number.isFinite(freqGHz) ? freqGHz : 2.4) * 1e9);
  const { solutions, problems } = useMemo(() => {
    if (!(zS.re > 0) || !(zL.re > 0)) return { solutions: [] as MatchSolution[], problems: ["Both impedances need a resistance above zero."] };
    return allMatchSolutions(zL, zS, freq, { q, z0 });
  }, [zL, zS, freq, q, z0]);
  const shown = solutions.filter((s) => topology === "all" || s.topology === topology);
  const sel = shown[Math.min(pick, shown.length - 1)] ?? null;
  const close = () => (props.onClose ? props.onClose() : useApp.setState({ modal: null }));

  const spPlot = sim.plots.find((p) => /sp analysis/i.test(p.name) || p.vars.some((v) => v.name.toLowerCase() === "s_1_1"));
  const fromResult = (port: number, target: "source" | "load") => {
    if (!spPlot) return;
    const r = portImpedanceFromSparams(spPlot, port, freq, z0);
    if (!r) {
      setNote(`The S-parameter result has no S${port}${port}. Run Simulate → S-Params with ${port} ports.`);
      return;
    }
    // Matching makes the network look like the conjugate of what it faces: the port's own Z.
    const z = { re: Number(r.z.re.toPrecision(4)), im: Number(r.z.im.toPrecision(4)) };
    (target === "source" ? setZS : setZL)(z);
    setNote(`Took ${fmtZ(z)} from S${port}${port} at ${eng(r.freq, "Hz")}.`);
  };

  const insert = () => {
    if (!sel || !d) return;
    const xs = d.cell.parts.map((p) => p.x);
    const ys = d.cell.parts.map((p) => p.y);
    const x = Math.round(((xs.length ? Math.max(...xs) : 0) + 120) / 10) * 10;
    const y = Math.round((ys.length ? Math.min(...ys) : 0) / 10) * 10;
    let ids: string[] = [];
    actions.edit((c) => {
      const r = insertMatchNetwork(c, sel.elements, x, y);
      ids = r.partIds;
      return r.cell;
    });
    actions.toast(`Inserted the ${sel.name} network (${ids.length} parts). Wire its left end to the source and its right end to the load.`);
    close();
  };

  if (!d) return <p className="muted">Open a project first.</p>;

  return (
    <div className="gmid-assistant rf-match">
      <div className="set-grid">
        <label className="set-row">
          <span className="set-label">Frequency</span>
          <span className="set-value">
            <DecimalInput value={freqGHz} min={0.001} fallback={2.4} onChange={setFreqGHz} ariaLabel="Match frequency" />
            <span className="unit">GHz</span>
          </span>
        </label>
        <div className="set-row">
          <span className="set-label">Topology</span>
          <span className="set-value">
            <Select value={topology} onChange={(e) => { setTopology(e.target.value as MatchTopology | "all"); setPick(0); }} aria-label="Match topology">
              {TOPOLOGIES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </Select>
          </span>
        </div>
        <ZField label={<>Source Z<sub>S</sub></>} name="Source Z_S" z={zS} onChange={setZS} />
        <label className="set-row" title="Used by the Pi and T networks">
          <span className="set-label">Q</span>
          <span className="set-value"><DecimalInput value={q} min={0.5} fallback={3} onChange={setQ} ariaLabel="Network Q" /></span>
        </label>
        <ZField label={<>Load Z<sub>L</sub></>} name="Load Z_L" z={zL} onChange={setZL} />
        <label className="set-row" title="Used by the stub networks">
          <span className="set-label">Line impedance</span>
          <span className="set-value">
            <DecimalInput value={z0} min={1} fallback={50} onChange={setZ0} ariaLabel="Line impedance" />
            <span className="unit">Ω</span>
          </span>
        </label>
      </div>
      {spPlot && (
        <div className="rf-match-sp">
          <span className="set-label">From the S-parameters</span>
          <span style={{ display: "inline-flex", gap: 6 }}>
            <button className="ghost small" onClick={() => fromResult(1, "source")}>Z<sub>S</sub> ← S11</button>
            <button className="ghost small" onClick={() => fromResult(1, "load")}>Z<sub>L</sub> ← S11</button>
            <button className="ghost small" onClick={() => fromResult(2, "load")}>Z<sub>L</sub> ← S22</button>
          </span>
        </div>
      )}
      {note && <div className="note warn"><Icon name="help" size={14} /><span className="note-text">{note}</span></div>}

      {shown.length === 0 ? (
        <div className="note bad"><Icon name="help" size={14} /><span className="note-text">{problems[0] ?? "No network of this topology matches these impedances. Choose another topology or a different Q."}</span></div>
      ) : (
        <div className="match-grid">
          <div className="match-list" role="radiogroup" aria-label="Matching solutions">
            {shown.map((s, i) => {
              const active = s === sel;
              return (
                <button
                  key={i}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`match-row${active ? " on" : ""}`}
                  onClick={() => setPick(i)}
                  data-match-solution={i}
                >
                  <span className="match-radio" aria-hidden="true" />
                  <div className="match-info">
                    <div className="match-name">{s.name}</div>
                    <div className="match-chain">{[...s.elements].reverse().map(describeElement).join(" → ")}</div>
                  </div>
                  <div className="match-chips">
                    <span className="match-chip">Q {s.q.toFixed(2)}</span>
                    <span className="match-chip" title="Bandwidth">≈ {eng(s.bandwidth * freq, "Hz")}</span>
                  </div>
                </button>
              );
            })}
          </div>
          {sel && (
            <div className="match-smith-card">
              <MiniSmith zLoad={zL} elements={sel.elements} freq={freq} z0={50} />
              <div className="match-readout">
                <div><span>Z_in</span><b>{fmtZ(sel.zIn)}</b></div>
                <div><span>Target Z_S*</span><span>{fmtZ({ re: zS.re, im: -zS.im })}</span></div>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="dialog-foot">
        <button className="primary" disabled={!sel} onClick={insert}>Insert into schematic</button>
      </div>
    </div>
  );
}
