// Digital RTL-to-GDS workspace: pick a shuttle, write Verilog, synthesize / place / route it
// to a standard-cell layout and GDSII, then run the tapeout precheck.

import { useEffect, useMemo, useRef, useState } from "react";
import { runDigitalFlow, runTapeoutPrecheck, SHUTTLE_TEMPLATES, shuttleOffered, type DigitalFlowResult, type PrecheckResult } from "../../../core/digital-flow.ts";
import { backend, type PhysicalToolInfo, type PhysicalToolName, type RunPhysicalToolResult } from "../bridge.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { LayoutCanvas } from "./LayoutCanvas.tsx";
import { useDigitalFlow } from "../ui/digital-bridge.ts";
import "../ui/silicon.css";
import { Select } from "../ui/Select.tsx";

const STATUS_ICON: Record<string, string> = { pass: "✓", fail: "✗", warn: "!", skip: "–" };

export function DigitalWorkspace(_props: { onBack?: () => void }) {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const pdk = pdkOf(project, pdks);
  const [templateId, setTemplateId] = useState(SHUTTLE_TEMPLATES[0].id);
  const template = SHUTTLE_TEMPLATES.find((t) => t.id === templateId)!;
  const [source, setSource] = useState(template.exampleVerilog);
  const [clockMHz, setClockMHz] = useState(50);
  const [result, setResult] = useState<DigitalFlowResult | null>(null);
  const [precheck, setPrecheck] = useState<PrecheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nativeTools, setNativeTools] = useState<Record<PhysicalToolName, PhysicalToolInfo> | null>(null);
  const [nativeBusy, setNativeBusy] = useState<PhysicalToolName | null>(null);
  const [nativeResult, setNativeResult] = useState<RunPhysicalToolResult | null>(null);
  const [rightTab, setRightTab] = useState<"summary" | "precheck" | "tools">("summary");

  useEffect(() => {
    let active = true;
    void backend()
      .then((b) => b.detectPhysicalTools())
      .then((t) => { if (active) setNativeTools(t); })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const runNativeDigital = async (tool: "yosys" | "openroad") => {
    if (!pdk) return;
    setNativeBusy(tool);
    try {
      const res = await (await backend()).runPhysicalTool({
        tool,
        action: "synth",
        pdkId: pdk.id,
        cellName: result?.module ?? "top",
        verilog: source,
      });
      setNativeResult(res);
      actions.toast(res.ok ? `${tool} finished` : `${tool}: ${res.available ? "failed" : "not installed"}`);
    } catch (e) {
      setNativeResult({ ok: false, tool, available: false, findings: [], log: e instanceof Error ? e.message : String(e) });
    } finally {
      setNativeBusy(null);
    }
  };

  const offered = useMemo(() => (pdk ? Object.fromEntries(SHUTTLE_TEMPLATES.map((t) => [t.id, shuttleOffered(t, pdk)])) : {}), [pdk]);

  const pickTemplate = (id: string) => {
    const next = SHUTTLE_TEMPLATES.find((t) => t.id === id)!;
    if (source === template.exampleVerilog) setSource(next.exampleVerilog);
    setTemplateId(id);
    setPrecheck(null);
  };

  const run = () => {
    if (!pdk) return;
    setBusy(true);
    setError(null);
    // let the button repaint before the (synchronous) flow runs
    setTimeout(() => {
      try {
        const r = runDigitalFlow(source, pdk, { template, clockHz: clockMHz * 1e6 });
        setResult(r);
        setPrecheck(runTapeoutPrecheck({ template, layout: r.layout, gds: r.gds, drc: r.drc, lvs: r.connectivity, designPorts: r.netlist.ports.flatMap((p) => p.bits) }));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setResult(null);
        setPrecheck(null);
      } finally {
        setBusy(false);
      }
    }, 10);
  };

  const download = async () => {
    if (!result) return;
    const s = useApp.getState();
    if (await (await backend()).saveFile(`${result.layout.name}.gds`, result.gds, s.dir ?? undefined)) actions.toast(`Saved ${result.layout.name}.gds`);
  };
  const downloadNetlist = async () => {
    if (!result) return;
    const lines = [`// Gate-level netlist of ${result.module} (Latchworks generic standard cells)`, `module ${result.module} (${result.netlist.ports.map((p) => p.name).join(", ")});`];
    for (const p of result.netlist.ports) lines.push(`  ${p.dir === "in" ? "input" : "output"} ${p.width > 1 ? `[${p.width - 1}:0] ` : ""}${p.name};`);
    for (const g of result.netlist.gates) lines.push(`  ${g.type} ${g.name} (${Object.entries(g.pins).map(([k, v]) => `.${k}(${v.replace(/^_/, "n_")})`).join(", ")});`);
    lines.push("endmodule", "");
    const s = useApp.getState();
    await (await backend()).saveFile(`${result.module}_gates.v`, lines.join("\n"), s.dir ?? undefined);
  };

  // The ribbon's Flow tab runs these; refs keep them current without re-registering.
  const latest = useRef({ run, download, downloadNetlist });
  latest.current = { run, download, downloadNetlist };
  useEffect(() => {
    useDigitalFlow.setState({ run: () => latest.current.run(), download: () => void latest.current.download(), netlist: () => void latest.current.downloadNetlist() });
    return () => useDigitalFlow.setState({ run: null, download: null, netlist: null, busy: false, hasResult: false });
  }, []);
  useEffect(() => useDigitalFlow.setState({ busy, hasResult: !!result }), [busy, result]);

  if (!pdk) return <div className="silicon"><div className="si-start"><p>Open a project to use the digital flow.</p></div></div>;
  const st = result?.stats;
  return (
    <div className="silicon" data-digital="workspace">
      <div className="si-toolbar">
        <b className="si-title">RTL to GDS</b>
        <label className="si-field">
          <span>Shuttle</span>
          <Select value={templateId} onChange={(e) => pickTemplate(e.target.value)} data-digital="template"
            title={`${template.notes}\n${template.dieWidth} × ${template.dieHeight} µm · power ${template.powerNets.join(" / ")}${template.requiredPins.length ? `\nPins: ${template.requiredPins.join(", ")}` : ""}${offered[templateId] ? `\n★ Offered for ${pdk.manifest.name}` : ""}`}>
            {SHUTTLE_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name}{offered[t.id] ? " ★" : ""}</option>)}
          </Select>
        </label>
        <label className="si-field">
          <span>Clock</span>
          <span className="si-unit"><input type="number" min={1} max={2000} value={clockMHz} onChange={(e) => setClockMHz(Math.max(1, Number(e.target.value) || 1))} /><i>MHz</i></span>
        </label>
        <button className="primary" data-digital="run-toolbar" disabled={busy} title="Run RTL to GDS flow (F5)" onClick={run}>{busy ? "Running…" : "Run Flow"}</button>
        {result && (
          <>
            <button className="ghost small" onClick={() => void download()}>GDSII</button>
            <button className="ghost small" onClick={() => void downloadNetlist()}>Netlist</button>
          </>
        )}
        <span className="spacer" />
        <span className="si-status" title="The shuttle's die size">{template.dieWidth} × {template.dieHeight} µm · {pdk.manifest.name}</span>
      </div>
      <div className="si-body">
        <aside className="si-left wide">
          <div className="si-section grow">
            <div className="si-head"><span>Verilog RTL</span><span className="spacer" /><button className="link small" onClick={() => setSource(template.exampleVerilog)}>Example</button></div>
            <textarea className="si-code" spellCheck={false} wrap="off" value={source} onChange={(e) => setSource(e.target.value)} data-digital="source" />
            {error && <p className="si-bad small">{error}</p>}
          </div>
        </aside>
        <main className="si-main">
          {result ? (
            <LayoutCanvas layout={result.layout} readOnly />
          ) : (
            <div className="si-empty-state">
              <p>Synthesize RTL, place &amp; route, and generate GDSII.</p>
              <button className="primary" data-digital="run" disabled={busy} onClick={run}>{busy ? "Running…" : "Run flow"}</button>
            </div>
          )}
        </main>
        {result && st && (
          <aside className="si-right">
            <div className="seg si-tabs" role="tablist" aria-label="Digital results">
              <button role="tab" aria-selected={rightTab === "summary"} className={rightTab === "summary" ? "on" : ""} onClick={() => setRightTab("summary")}>Summary</button>
              <button role="tab" aria-selected={rightTab === "precheck"} className={rightTab === "precheck" ? "on" : ""} onClick={() => setRightTab("precheck")}>Precheck</button>
              <button role="tab" aria-selected={rightTab === "tools"} className={rightTab === "tools" ? "on" : ""} onClick={() => setRightTab("tools")}>Tools &amp; Log</button>
            </div>
            <div className="si-panel">
              {rightTab === "summary" && (
                <>
                  <div className="si-group-head">Synthesis</div>
                  <div className="si-cols">
                    <div><b>{st.cellCount}</b> <span className="muted">cells</span></div>
                    <div><b>{st.transistors}</b> <span className="muted">transistors</span></div>
                    <div><b>{st.cellArea.toFixed(0)}</b> <span className="muted">µm² cells</span></div>
                    <div><b>{st.dieArea.toFixed(0)}</b> <span className="muted">µm² die</span></div>
                  </div>
                  <table className="si-table">
                    <thead><tr><th>Cell</th><th className="num">Count</th></tr></thead>
                    <tbody>{Object.entries(st.byType).sort((a, b) => b[1] - a[1]).map(([t, n]) => <tr key={t}><td>{t}</td><td className="num">{n}</td></tr>)}</tbody>
                  </table>
                  <div className="si-group-head">Timing and power</div>
                  <div className="si-line">Critical path <b>{st.criticalPathPs.toFixed(0)} ps</b> → f<sub>max</sub> ≈ <b>{Number.isFinite(st.fmaxMHz) ? st.fmaxMHz.toFixed(0) : "∞"} MHz</b>{Number.isFinite(st.fmaxMHz) && st.fmaxMHz < clockMHz ? <span className="si-bad"> (slower than {clockMHz} MHz)</span> : null}</div>
                  <div className="si-line muted small">Path: {st.criticalPath.slice(-6).join(" → ") || "—"}</div>
                  <div className="si-line">Power ≈ <b>{st.power.totalUw.toFixed(2)} µW</b> <span className="muted">({st.power.dynamicUw.toFixed(2)} dynamic @ {clockMHz} MHz, {st.power.leakageUw.toFixed(3)} leakage)</span></div>
                  <div className="si-line muted small">Estimated from τ = {st.tauPs.toFixed(1)} ps/inv and generic standard cells.</div>
                  {result.warnings.length > 0 && (
                    <details className="si-details"><summary>{result.warnings.length} warning{result.warnings.length > 1 ? "s" : ""}</summary>{result.warnings.map((w, i) => <div key={i} className="muted small">{w}</div>)}</details>
                  )}
                </>
              )}
              {rightTab === "precheck" && (
                precheck ? (
                  <>
                    <div className="si-group-head">Tapeout precheck · {precheck.template.name}</div>
                    <div className={`si-badge ${precheck.pass ? "good" : "bad"}`}>{precheck.summary}</div>
                    <ul className="si-checklist" data-digital="precheck">
                      {precheck.items.map((i) => (
                        <li key={i.id} className={i.status}>
                          <span className="si-check-icon">{STATUS_ICON[i.status]}</span>
                          <span><b>{i.label}</b><br /><span className="muted small">{i.detail}</span></span>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="muted small" data-digital="precheck">No precheck results yet.</p>
                )
              )}
              {rightTab === "tools" && (
                <>
                  <div className="si-group-head">Native RTL-to-GDS tools</div>
                  <div className="si-bar">
                    {(["yosys", "openroad"] as const).map((t) => {
                      const info = nativeTools?.[t];
                      return (
                        <button
                          key={t}
                          className="ghost small"
                          disabled={nativeBusy !== null}
                          title={info?.available ? `${info.path ?? t}${info.version ? ` (${info.version})` : ""}` : `${t} not detected on PATH`}
                          onClick={() => void runNativeDigital(t)}
                        >
                          {nativeBusy === t ? "Running…" : t}
                          {info ? (info.available ? " ✓" : " ·") : ""}
                        </button>
                      );
                    })}
                  </div>
                  {nativeResult && (
                    <div className="si-line">
                      <span className={`si-badge ${nativeResult.ok ? "good" : nativeResult.available ? "bad" : ""}`}>
                        {nativeResult.tool}: {nativeResult.ok ? "pass" : nativeResult.available ? "failed" : "not installed"}
                      </span>
                      {nativeResult.log && <details className="si-details"><summary>Native tool log</summary><pre className="si-pre">{nativeResult.log}</pre></details>}
                    </div>
                  )}
                  <details className="si-details" open><summary>Flow log</summary>{result.log.map((l, i) => <div key={i} className="small">{l}</div>)}</details>
                </>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

export default DigitalWorkspace;
