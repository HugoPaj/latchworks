// RF sizing assistant: pick a transistor (MOSFET or bipolar), a frequency and a target
// (peak fT, peak fmax, lowest NFmin or a chosen current density) and a bias current, and get
// the size, with fT / fmax / NFmin curves against current density. The curves start as an
// instant analytical estimate and can be replaced by an ngspice characterisation with the
// PDK's own models (core/rf-char.ts).

import { useEffect, useMemo, useRef, useState } from "react";
import { buildAnalyticalRfTable, characterizeRfNgspice, rfDevices, sizeForRfTarget, type RfMode, type RfPlotLike, type RfSizing, type RfTable } from "../../../core/rf-char.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { backend } from "../bridge.ts";
import { updatePart } from "../../../core/model/edit.ts";
import { actions, derived, useApp } from "../store.ts";
import { eng } from "../../../core/format.ts";
import { Select } from "./Select.tsx";
import { MiniPlot } from "./GmidAssistant.tsx";
import { Icon } from "./Icon.tsx";

const MODES: { id: RfMode; label: string }[] = [
  { id: "peak_ft", label: "Peak fT" },
  { id: "peak_fmax", label: "Peak fmax" },
  { id: "min_nf", label: "Lowest NFmin" },
  { id: "custom", label: "Chosen density" },
];

/** Live tables by (pdk, device, frequency, corner), so reopening the assistant is instant. */
const rfTableCache = new Map<string, RfTable>();

/** How the UI shows a density: µA/µm for a MOSFET, mA per emitter (or device) for a bipolar. */
export function densityScale(table: Pick<RfTable, "kind">): number {
  return table.kind === "mos" ? 1e6 : 1e3;
}

export function RfAssistantBody(props: { onClose?: () => void } = {}) {
  useApp((s) => s.project);
  const selection = useApp((s) => s.selection);
  const d = derived();
  const pdk: Pdk | null = d?.env.pdk ?? null;
  const devices = useMemo(() => (pdk ? rfDevices(pdk) : []), [pdk]);
  const selected = d && selection.parts.length === 1 ? d.cell.parts.find((p) => p.id === selection.parts[0] && p.kind === "device" && devices.some((x) => x.id === p.device)) : undefined;

  const [deviceId, setDeviceId] = useState<string>(() => selected?.device ?? devices[0]?.id ?? "");
  const dev = devices.find((x) => x.id === deviceId) ?? devices[0];
  const [freqGHz, setFreqGHz] = useState(2.4);
  const [mode, setMode] = useState<RfMode>("peak_ft");
  const [densityUi, setDensityUi] = useState(100);
  const [currentMa, setCurrentMa] = useState(2);
  const [live, setLive] = useState<RfTable | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const seq = useRef(0);

  const freq = Math.max(1e6, (Number.isFinite(freqGHz) ? freqGHz : 2.4) * 1e9);
  const corner = d?.env.project.corner ?? pdk?.simulator.ngspice.defaultCorner ?? "tt";
  const key = pdk && dev ? `${pdk.id}|${dev.id}|${freq.toPrecision(4)}|${corner}` : "";

  useEffect(() => {
    setLive(key ? rfTableCache.get(key) ?? null : null);
    setNote(null);
    seq.current++;
    setBusy(false);
  }, [key]);

  const analytical = useMemo(() => {
    if (!pdk || !dev) return null;
    try {
      return buildAnalyticalRfTable(pdk, dev.id, { freq, corner });
    } catch {
      return null;
    }
  }, [pdk, dev, freq, corner]);
  const table = live ?? analytical;
  const scale = table ? densityScale(table) : 1;

  const sizing = useMemo((): RfSizing | { error: string } | null => {
    if (!table || !pdk || !dev) return null;
    try {
      return sizeForRfTarget(table, pdk, dev.id, { mode, current: currentMa * 1e-3, density: densityUi / scale });
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [table, pdk, dev, mode, currentMa, densityUi, scale]);

  const characterise = async () => {
    if (!pdk || !dev) return;
    const mine = ++seq.current;
    setBusy(true);
    setNote(null);
    try {
      const api = await backend();
      const run = async (netlist: string): Promise<RfPlotLike[]> => {
        const out = await api.simulate(pdk.id, netlist);
        if (!out.ok) throw new Error(out.message);
        return out.plots;
      };
      const t = await characterizeRfNgspice(pdk, dev.id, { freq, corner, steps: 12 }, run);
      if (mine !== seq.current) return;
      rfTableCache.set(key, t);
      setLive(t);
    } catch (e) {
      if (mine !== seq.current) return;
      setLive(null);
      setNote(`ngspice characterisation failed (${(e as Error).message}); the curves stay on the analytical estimate. Run npm run setup or check the simulator under Simulate → Settings.`);
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  };

  if (!d || !pdk) return <p className="muted">Open a project first.</p>;
  if (!dev || !table) return <p className="muted">{pdk.manifest.name} has no transistors RF sizing can work on. Pick another PDK under Project → PDK.</p>;

  const ok = sizing && !("error" in sizing) ? sizing : null;
  const pts = table.points;
  const densities = pts.map((p) => p.density * scale);
  const marker = (y: number) => (ok ? { x: ok.density * scale, y } : null);
  const close = () => (props.onClose ? props.onClose() : useApp.setState({ modal: null }));
  const densityLabel = table.densityUnit;
  const isLive = table.source === "ngspice";

  const apply = () => {
    if (!ok || !selected) return;
    const params = { ...(selected.device === dev.id ? selected.params : {}), ...ok.params };
    actions.edit((c) => updatePart(c, selected.id, { device: dev.id, params }));
    actions.toast(`${selected.name}: ${ok.kind === "mos" ? `W = ${ok.w} µm, L = ${ok.l} µm` : `nx = ${ok.nx ?? 1}`}${ok.m > 1 ? `, m = ${ok.m}` : ""}; bias at ${eng(ok.vbias, "V")}`);
  };
  const place = () => {
    if (!ok) return;
    actions.setTool({ type: "place", proto: { kind: "device", device: dev.id, params: ok.params, rot: 0, flip: false } });
    close();
  };

  return (
    <div className="gmid-assistant rf-assistant">
      <div className="tool-cols">
        <div className="set-rows">
          <div className="set-row">
            <span className="set-label">Transistor</span>
            <span className="set-value">
              <Select value={dev.id} onChange={(e) => setDeviceId(e.target.value)} aria-label="RF transistor">
                {devices.map((x) => (
                  <option key={x.id} value={x.id}>{x.label} ({x.kind.toUpperCase()})</option>
                ))}
              </Select>
            </span>
          </div>
          <label className="set-row" title="NFmin and Zopt are taken at this frequency">
            <span className="set-label">Frequency</span>
            <span className="set-value">
              <input type="number" min={0.001} step={0.1} value={freqGHz} onChange={(e) => setFreqGHz(Math.max(0.001, Number(e.target.value) || 2.4))} aria-label="RF frequency" />
              <span className="unit">GHz</span>
            </span>
          </label>
          <label className="set-row">
            <span className="set-label">Bias current</span>
            <span className="set-value">
              <input type="number" min={0.001} step={0.5} value={currentMa} onChange={(e) => setCurrentMa(Math.max(0.001, Number(e.target.value) || 1))} aria-label="RF bias current" />
              <span className="unit">mA</span>
            </span>
          </label>
          <div className="set-row">
            <span className="set-label">Size for</span>
            <span className="set-value">
              <Select value={mode} aria-label="RF target" onChange={(e) => setMode(e.target.value as RfMode)}>
                {MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
              </Select>
            </span>
          </div>
          {mode === "custom" && (
            <label className="set-row">
              <span className="set-label">Current density</span>
              <span className="set-value">
                <input type="number" min={0.001} step={10} value={densityUi} onChange={(e) => setDensityUi(Math.max(0.001, Number(e.target.value) || 1))} aria-label="Current density" />
                <span className="unit">{densityLabel}</span>
              </span>
            </label>
          )}
        </div>
        <div className="tool-plots">
          <MiniPlot title="fT vs density" xs={densities} ys={pts.map((p) => p.ft / 1e9)} xLabel={densityLabel} yLabel="fT (GHz)" logX marker={marker(ok ? ok.ft / 1e9 : 0)} />
          <MiniPlot title="fmax vs density" xs={densities} ys={pts.map((p) => (p.fmax === null ? NaN : p.fmax / 1e9))} xLabel={densityLabel} yLabel="fmax (GHz)" logX marker={ok && ok.fmax !== null ? marker(ok.fmax / 1e9) : null} />
          <MiniPlot title={`NFmin at ${eng(freq, "Hz")}`} xs={densities} ys={pts.map((p) => p.nfMinDb)} xLabel={densityLabel} yLabel="NFmin (dB)" logX marker={marker(ok ? ok.nfMinDb : 0)} />
        </div>
      </div>

      {note && <div className="note warn"><Icon name="help" size={14} /><span className="note-text">{note}</span></div>}
      {isLive && (table.notes ?? []).map((n) => (
        <div key={n} className="note warn"><Icon name="help" size={14} /><span className="note-text">{n}</span></div>
      ))}
      {sizing && "error" in sizing && <div className="note bad"><Icon name="help" size={14} /><span className="note-text">{sizing.error}</span></div>}
      {ok && (
        <>
          <div className="sec-h">
            <span>Size</span>
            <span className="spacer" />
            <span className="muted small" title={`${table.kind === "mos" ? `L = ${table.l} µm, Wref = ${table.wRef} µm` : `${table.nxRef ?? 1} emitter reference`}, V${table.kind === "mos" ? "DS" : "CE"} = ${table.vds} V`}>{isLive ? `ngspice, corner ${table.corner}` : "Estimate"}</span>
          </div>
          <div className="figures">
            {ok.kind === "mos" ? (
              <>
                <div className="figure"><span>Width W</span><b>{ok.w} µm{ok.m > 1 ? ` × ${ok.m}` : ""}{ok.fingers && ok.fingers > 1 ? `, ${ok.fingers} fingers` : ""}</b></div>
                <div className="figure"><span>Length L</span><b>{ok.l} µm</b></div>
              </>
            ) : (
              <>
                <div className="figure"><span>Emitters</span><b>{ok.nx ?? 1}{ok.m > 1 ? ` × ${ok.m}` : ""}</b></div>
                <div className="figure"><span>Devices</span><b>{ok.m}</b></div>
              </>
            )}
            <div className="figure"><span>Current</span><b>{eng(ok.current, "A")}</b></div>
            <div className="figure"><span>Density</span><b>{(ok.density * scale).toPrecision(3)} {densityLabel}</b></div>
            <div className="figure"><span>g<sub>m</sub></span><b>{eng(ok.gm, "S")}</b></div>
            <div className="figure"><span>{ok.kind === "mos" ? <>V<sub>GS</sub></> : <>V<sub>BE</sub></>}</span><b>{eng(ok.vbias, "V")}</b></div>
            <div className="figure"><span>f<sub>T</sub></span><b>{eng(ok.ft, "Hz")}</b></div>
            <div className="figure" title={ok.fmax === null ? "Not available from these models at this bias" : undefined}><span>f<sub>max</sub></span><b>{ok.fmax === null ? "—" : eng(ok.fmax, "Hz")}</b></div>
            <div className="figure" title={isLive && ok.noise === "analytical" ? "Analytical estimate: ngspice gave no noise parameters at this bias" : undefined}><span>NF<sub>min</sub>{isLive && ok.noise === "analytical" ? " (est.)" : ""}</span><b>{ok.nfMinDb.toFixed(2)} dB</b></div>
            <div className="figure" title={isLive && ok.noise === "analytical" ? "Analytical estimate: ngspice gave no noise parameters at this bias" : undefined}><span>Z<sub>opt</sub>{isLive && ok.noise === "analytical" ? " (est.)" : ""}</span><b>{eng(ok.zOpt.re, "Ω")} {ok.zOpt.im >= 0 ? "+" : "−"} j{eng(Math.abs(ok.zOpt.im), "Ω")}</b></div>
          </div>
          {ok.warnings.map((w) => (
            <div key={w} className="note warn"><Icon name="help" size={14} /><span className="note-text">{w}</span></div>
          ))}
        </>
      )}

      <div className="dialog-foot">
        <button className="ghost" disabled={busy} onClick={() => void characterise()}>
          {busy ? "Characterising…" : isLive ? "Characterise again" : "Characterise with ngspice"}
        </button>
        <span className="spacer" />
        <button className="ghost" disabled={!ok || !selected} title={selected ? `Set ${selected.name} to this size` : "Select one transistor in the drawing first"} onClick={apply}>
          {selected ? `Apply to ${selected.name}` : "Apply to selection"}
        </button>
        <button className="primary" disabled={!ok} onClick={place}>Place transistor</button>
      </div>
    </div>
  );
}
