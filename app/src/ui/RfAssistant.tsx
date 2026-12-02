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
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "0 12px" }}>
        <label className="field">
          <span className="field-label">Transistor</span>
          <span className="field-input">
            <Select value={dev.id} onChange={(e) => setDeviceId(e.target.value)} aria-label="RF transistor">
              {devices.map((x) => (
                <option key={x.id} value={x.id}>{x.label} ({x.kind.toUpperCase()})</option>
              ))}
            </Select>
          </span>
        </label>
        <label className="field">
          <span className="field-label">Frequency</span>
          <span className="field-input">
            <input type="number" min={0.001} step={0.1} value={freqGHz} onChange={(e) => setFreqGHz(Math.max(0.001, Number(e.target.value) || 2.4))} aria-label="RF frequency" />
            <span className="unit">GHz</span>
          </span>
          <span className="field-note">NFmin and Zopt are taken here</span>
        </label>
        <label className="field">
          <span className="field-label">Bias current</span>
          <span className="field-input">
            <input type="number" min={0.001} step={0.5} value={currentMa} onChange={(e) => setCurrentMa(Math.max(0.001, Number(e.target.value) || 1))} aria-label="RF bias current" />
            <span className="unit">mA</span>
          </span>
        </label>
      </div>

      <div className="row-between" style={{ gap: 10, alignItems: "flex-end" }}>
        <div className="seg" role="tablist" aria-label="RF target">
          {MODES.map((m) => (
            <button key={m.id} className={mode === m.id ? "on" : ""} onClick={() => setMode(m.id)}>{m.label}</button>
          ))}
        </div>
        {mode === "custom" && (
          <label className="field" style={{ margin: 0, flex: 1 }}>
            <span className="field-input">
              <input type="number" min={0.001} step={10} value={densityUi} onChange={(e) => setDensityUi(Math.max(0.001, Number(e.target.value) || 1))} aria-label="Current density" />
              <span className="unit">{densityLabel}</span>
            </span>
          </label>
        )}
      </div>

      <div className="row-between" style={{ marginTop: 10, gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span
            style={{
              fontSize: 11,
              fontWeight: 650,
              padding: "2px 8px",
              borderRadius: 999,
              background: isLive ? "rgba(16, 185, 129, 0.16)" : "var(--warn-soft)",
              color: isLive ? "#10b981" : "var(--warn)",
            }}
          >
            {busy ? "Characterising…" : isLive ? "Live ngspice" : "Analytical estimate"}
          </span>
          <span className="muted small">
            {table.kind === "mos" ? `L = ${table.l} µm, Wref = ${table.wRef} µm` : `${table.nxRef ?? 1} emitter reference`}, V<sub>{table.kind === "mos" ? "DS" : "CE"}</sub> = {table.vds} V, corner {table.corner}
          </span>
        </span>
        <button className="ghost small" disabled={busy} onClick={() => void characterise()}>
          {busy ? "Characterising…" : isLive ? "Characterise again" : "Characterise with ngspice"}
        </button>
      </div>
      {note && <p className="muted small" style={{ marginTop: 4 }}>{note}</p>}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10, marginTop: 8 }}>
        <MiniPlot title="fT vs density" xs={densities} ys={pts.map((p) => p.ft / 1e9)} xLabel={densityLabel} yLabel="fT (GHz)" logX marker={marker(ok ? ok.ft / 1e9 : 0)} />
        <MiniPlot title="fmax vs density" xs={densities} ys={pts.map((p) => p.fmax / 1e9)} xLabel={densityLabel} yLabel="fmax (GHz)" logX marker={marker(ok ? ok.fmax / 1e9 : 0)} />
        <MiniPlot title={`NFmin at ${eng(freq, "Hz")}`} xs={densities} ys={pts.map((p) => p.nfMinDb)} xLabel={densityLabel} yLabel="NFmin (dB)" logX marker={marker(ok ? ok.nfMinDb : 0)} />
      </div>

      {sizing && "error" in sizing && <p className="form-error">{sizing.error}</p>}
      {ok && (
        <>
          <table className="trace-table meas" style={{ width: "100%", marginTop: 10 }}>
            <tbody>
              {ok.kind === "mos" ? (
                <tr><td>Width W</td><td><b>{ok.w} µm{ok.m > 1 ? ` × ${ok.m}` : ""}</b>{ok.fingers && ok.fingers > 1 ? ` (${ok.fingers} fingers)` : ""}</td><td>Length L</td><td><b>{ok.l} µm</b></td></tr>
              ) : (
                <tr><td>Emitters</td><td><b>{ok.nx ?? 1}{ok.m > 1 ? ` × ${ok.m}` : ""}</b></td><td>Devices</td><td>{ok.m}</td></tr>
              )}
              <tr><td>Current</td><td>{eng(ok.current, "A")}</td><td>Density</td><td>{(ok.density * scale).toPrecision(3)} {densityLabel}</td></tr>
              <tr><td>g<sub>m</sub></td><td>{eng(ok.gm, "S")}</td><td>{ok.kind === "mos" ? "V_GS" : "V_BE"}</td><td>{eng(ok.vbias, "V")}</td></tr>
              <tr><td>f<sub>T</sub></td><td>{eng(ok.ft, "Hz")}</td><td>f<sub>max</sub></td><td>{eng(ok.fmax, "Hz")}</td></tr>
              <tr><td>NF<sub>min</sub></td><td>{ok.nfMinDb.toFixed(2)} dB</td><td>Z<sub>opt</sub></td><td>{eng(ok.zOpt.re, "Ω")} {ok.zOpt.im >= 0 ? "+" : "−"} j{eng(Math.abs(ok.zOpt.im), "Ω")}</td></tr>
            </tbody>
          </table>
          {ok.warnings.map((w) => (
            <p key={w} className="field-note bad">{w}</p>
          ))}
        </>
      )}

      <div className="dialog-foot">
        <button className="ghost" onClick={close}>Close</button>
        <button className="ghost" disabled={!ok || !selected} title={selected ? `Set ${selected.name} to this size` : "Select one transistor in the drawing first"} onClick={apply}>
          Apply to {selected ? selected.name : "selected transistor"}
        </button>
        <button className="primary" disabled={!ok} onClick={place}>Place sized transistor</button>
      </div>
    </div>
  );
}
