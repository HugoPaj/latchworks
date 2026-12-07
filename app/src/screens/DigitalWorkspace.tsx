// Digital RTL-to-GDS workspace: pick a shuttle, write Verilog, synthesize / place / route it
// to a standard-cell layout and GDSII, then run the tapeout precheck.

import { useEffect, useMemo, useRef, useState } from "react";
import { SHUTTLE_TEMPLATES, STD_CELLS, shuttleOffered, type DigitalFlowResult, type PrecheckResult } from "../../../core/digital-flow.ts";
import { cancelDigitalFlow, isCancelled, runDigitalFlowJob } from "../model/digital-worker.ts";
import { backend, type PhysicalToolInfo, type PhysicalToolName, type RunPhysicalToolResult } from "../bridge.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { LayoutCanvas } from "./LayoutCanvas.tsx";
import { useDigitalFlow, useDigitalRun, type DigitalRunState } from "../ui/digital-bridge.ts";
import type { DigitalSettings } from "../../../core/model/types.ts";
import "../ui/silicon.css";
import { Icon } from "../ui/Icon.tsx";
import { useDrag } from "../ui/panels.ts";
import { VerilogEditor } from "../ui/VerilogEditor.tsx";
import { extractVerilogErrorLine } from "../model/verilog-highlight.ts";

const STATUS_ICON: Record<string, string> = { pass: "✓", fail: "✗", warn: "!", skip: "–" };

// The RTL and results cards' widths, kept per machine like the layout workspace's (double-click a splitter resets one).
const LEFT_W = 416;
const RIGHT_W = 350;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(v)));
const readPanelW = (key: string, fallback: number, min: number, max: number) => {
  try {
    const v = Number(localStorage.getItem(`latchworks.panel.${key}`));
    return Number.isFinite(v) && v > 0 ? clamp(v, min, max) : fallback;
  } catch {
    return fallback;
  }
};
const writePanelW = (key: string, v: number) => {
  try {
    localStorage.setItem(`latchworks.panel.${key}`, String(v));
  } catch {}
};

export function DigitalWorkspace(_props: { onBack?: () => void }) {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const pdk = pdkOf(project, pdks);
  // The RTL, shuttle and clock are the project's (saved in project.json); the last run is kept in
  // ui/digital-bridge.ts, so both survive switching workspaces.
  const digital = project?.digital;
  const setDigital = (patch: DigitalSettings) => actions.editProject((p) => ({ ...p, digital: { ...p.digital, ...patch } }), "digital-rtl");
  const templateId = SHUTTLE_TEMPLATES.some((t) => t.id === digital?.templateId) ? digital!.templateId! : SHUTTLE_TEMPLATES[0].id;
  const template = SHUTTLE_TEMPLATES.find((t) => t.id === templateId)!;
  const source = digital?.source ?? template.exampleVerilog;
  const clockMHz = digital?.clockMHz ?? 50;
  const setSource = (v: string) => setDigital({ source: v });
  const setClockMHz = (v: number) => setDigital({ clockMHz: v });
  const result = useDigitalRun((s) => s.result);
  const precheck = useDigitalRun((s) => s.precheck);
  const error = useDigitalRun((s) => s.error);
  const nativeResult = useDigitalRun((s) => s.nativeResult);
  const rightTab = useDigitalRun((s) => s.rightTab);
  const put = (patch: Partial<DigitalRunState>) => useDigitalRun.setState(patch);
  const setResult = (result: DigitalFlowResult | null) => put({ result });
  const setPrecheck = (precheck: PrecheckResult | null) => put({ precheck });
  const setError = (error: string | null) => put({ error });
  const setNativeResult = (nativeResult: RunPhysicalToolResult | null) => put({ nativeResult });
  const setRightTab = (rightTab: DigitalRunState["rightTab"]) => put({ rightTab });
  const [busy, setBusy] = useState(false);
  const [nativeTools, setNativeTools] = useState<Record<PhysicalToolName, PhysicalToolInfo> | null>(null);
  const [nativeBusy, setNativeBusy] = useState<PhysicalToolName | null>(null);
  const [leftW, setLeftW] = useState(() => readPanelW("digitalLeft", LEFT_W, 240, 720));
  const [rightW, setRightW] = useState(() => readPanelW("digitalRight", RIGHT_W, 260, 560));
  const setLeft = (w: number) => {
    const v = clamp(w, 240, 720);
    setLeftW(v);
    writePanelW("digitalLeft", v);
  };
  const setRight = (w: number) => {
    const v = clamp(w, 260, 560);
    setRightW(v);
    writePanelW("digitalRight", v);
  };
  const dragLeft = useDrag("x", () => leftW, setLeft);
  const dragRight = useDrag("x", () => rightW, setRight, true);
  const [leftOpen, setLeftOpen] = useState(true);
  // The results card shows with each new result; its × (or Panel toggles) hides/shows it.
  const [rightOpen, setRightOpen] = useState(true);
  useEffect(() => {
    if (result) setRightOpen(true);
  }, [result]);
  const failed = precheck?.items.filter((i) => i.status === "fail").length ?? 0;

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
    // The example follows the shuttle until it is edited.
    setDigital({ templateId: id, ...(source === template.exampleVerilog ? { source: next.exampleVerilog } : {}) });
    setPrecheck(null);
  };

  // The flow runs in a worker (model/digital-worker.ts); a new run cancels the one in flight.
  const run = () => {
    if (!pdk) return;
    setBusy(true);
    setError(null);
    const job = runDigitalFlowJob({ source, pdk, templateId: template.id, clockHz: clockMHz * 1e6 });
    job.promise.then(
      ({ result, precheck }) => {
        setResult(result);
        setPrecheck(precheck);
        setBusy(false);
      },
      (e: unknown) => {
        // A cancelled run leaves the last result; a newer run owns the busy state.
        if (isCancelled(e)) return;
        setError(e instanceof Error ? e.message : String(e));
        setResult(null);
        setPrecheck(null);
        setBusy(false);
      },
    );
  };
  const cancel = () => {
    cancelDigitalFlow();
    setBusy(false);
  };
  // Leaving the workspace (or the project closing) stops a run in flight.
  useEffect(() => () => cancelDigitalFlow(), []);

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

  // The ribbon's Flow tab and global panel toggles drive these; refs keep them current without re-registering.
  const latest = useRef({ run, cancel, download, downloadNetlist, pickTemplate, setClockMHz, setLeftOpen, setRightOpen });
  latest.current = { run, cancel, download, downloadNetlist, pickTemplate, setClockMHz, setLeftOpen, setRightOpen };
  useEffect(() => {
    useDigitalFlow.setState({
      run: () => latest.current.run(),
      cancel: () => latest.current.cancel(),
      download: () => void latest.current.download(),
      netlist: () => void latest.current.downloadNetlist(),
      pickTemplate: (id) => latest.current.pickTemplate(id),
      setClockMHz: (mhz) => latest.current.setClockMHz(mhz),
      setLeftOpen: (open) => latest.current.setLeftOpen(open),
      setRightOpen: (open) => latest.current.setRightOpen(open),
    });
    return () =>
      useDigitalFlow.setState({
        run: null,
        cancel: null,
        download: null,
        netlist: null,
        pickTemplate: null,
        setClockMHz: null,
        setLeftOpen: null,
        setRightOpen: null,
        busy: false,
        hasResult: false,
      });
  }, []);
  const templateChoices = useMemo(
    () =>
      SHUTTLE_TEMPLATES.map((t) => ({
        id: t.id,
        name: t.name,
        die: `${t.dieWidth} × ${t.dieHeight} µm`,
        offered: !!offered[t.id],
        notes: `${t.notes}\n${t.dieWidth} × ${t.dieHeight} µm · power ${t.powerNets.join(" / ")}${t.requiredPins.length ? `\nPins: ${t.requiredPins.join(", ")}` : ""}`,
      })),
    [offered],
  );
  const dieText = pdk ? `${template.dieWidth} × ${template.dieHeight} µm · ${pdk.manifest.name}` : "";
  useEffect(
    () =>
      useDigitalFlow.setState({
        busy,
        hasResult: !!result,
        templateId,
        templateName: template.name,
        dieText,
        clockMHz,
        templates: templateChoices,
        leftOpen,
        rightOpen,
      }),
    [busy, result, templateId, template.name, dieText, clockMHz, templateChoices, leftOpen, rightOpen],
  );

  if (!pdk) return <div className="silicon"><div className="si-start"><p>Open a project to use the digital flow.</p></div></div>;
  const st = result?.stats;
  const errorLine = extractVerilogErrorLine(error, source);
  const showRight = !!(result && st && rightOpen);
  return (
    <div className="silicon si-cards si-digital" data-digital="workspace">
      <div className="si-body">
        {leftOpen && (
          <>
            <aside className="si-left card" style={{ width: leftW }} aria-label="Verilog RTL">
              <div className="card-head">
                <b>Verilog RTL</b>
                <span className="card-head-end">
                  <button className="ghost small" title="Replace the RTL with the shuttle's example design" onClick={() => setSource(template.exampleVerilog)}>Example</button>
                </span>
              </div>
              <div className="si-inset si-rtl">
                <VerilogEditor className="si-rtl-editor" value={source} onChange={setSource} errorLine={errorLine} errorText={error} ariaLabel="Verilog RTL" textareaProps={{ "data-digital": "source" }} />
                {error && (
                  <div className="note bad si-rtl-error" role="alert">
                    <Icon name="help" size={14} />
                    <span className="note-text">{errorLine ? `Line ${errorLine}: ` : ""}{error}</span>
                  </div>
                )}
              </div>
            </aside>
            <div className="splitter splitter-x" role="separator" aria-orientation="vertical" aria-label="Resize RTL panel" {...dragLeft} onDoubleClick={() => setLeft(LEFT_W)} />
          </>
        )}
        <div className="si-center">
          <main className="si-main">
            <div className="si-stage">
              {result ? (
                <LayoutCanvas layout={result.layout} readOnly />
              ) : (
                <div className="si-empty-state">
                  <p>{busy ? "Synthesizing, placing and routing the RTL." : "Run the flow to synthesize the RTL, place and route it, and generate the GDSII."}</p>
                  {busy ? (
                    <button className="ghost" data-digital="cancel" onClick={cancel}>Cancel</button>
                  ) : (
                    <button className="primary" data-digital="run" onClick={run}>Run flow</button>
                  )}
                </div>
              )}
            </div>
          </main>
        </div>
        {showRight && result && st && (
          <>
            <div className="splitter splitter-x" role="separator" aria-orientation="vertical" aria-label="Resize results panel" {...dragRight} onDoubleClick={() => setRight(RIGHT_W)} />
            <aside className="si-right card" style={{ width: rightW }} aria-label="Digital results">
              <div className="card-head si-tabs-row">
                <div className="seg si-tabs" role="tablist" aria-label="Digital results">
                  <button role="tab" aria-selected={rightTab === "summary"} className={rightTab === "summary" ? "on" : ""} onClick={() => setRightTab("summary")}>Summary</button>
                  <button role="tab" aria-selected={rightTab === "precheck"} className={rightTab === "precheck" ? "on" : ""} onClick={() => setRightTab("precheck")}>
                    Precheck{precheck && !precheck.pass && failed > 0 && <span className="si-tab-n" aria-label={`${failed} to fix`}>{failed}</span>}
                  </button>
                  <button role="tab" aria-selected={rightTab === "tools"} className={rightTab === "tools" ? "on" : ""} onClick={() => setRightTab("tools")}>Tools &amp; Log</button>
                </div>
                <button className="x" title="Hide panel" aria-label="Close panel" onClick={() => setRightOpen(false)}>×</button>
              </div>
              <div className="si-inset si-pane">
                <div className="si-scroll si-panel">
                  {rightTab === "summary" && (() => {
                    const cellsByType = Object.entries(st.byType).sort((a, b) => b[1] - a[1]);
                    const maxCount = cellsByType[0]?.[1] || 1;
                    const utilPct = st.dieArea > 0 ? (st.cellArea / st.dieArea) * 100 : 0;
                    const timingFail = Number.isFinite(st.fmaxMHz) && st.fmaxMHz < clockMHz;
                    const fmaxText = Number.isFinite(st.fmaxMHz) ? `${st.fmaxMHz.toFixed(0)} MHz` : "∞";
                    return (
                    <>
                      <div className="si-target" title={`${result.module} on ${pdk.manifest.name} (${template.name})`}>
                        <Icon name="chip" size={14} />
                        <b>{result.module}</b>
                        <span className="si-res">{template.dieWidth} × {template.dieHeight} µm</span>
                      </div>
                      <div className="si-kpis">
                        <div className={`si-kpi${timingFail ? " bad" : ""}`} title={timingFail ? `Slower than the ${clockMHz} MHz target clock` : `Meets the ${clockMHz} MHz target clock`}>
                          <span className="si-kpi-label">Max clock</span>
                          <span className="si-kpi-val">{fmaxText}</span>
                          <span className="si-kpi-sub">{st.criticalPathPs.toFixed(0)} ps path{timingFail ? ` · < ${clockMHz} MHz` : ""}</span>
                        </div>
                        <div className="si-kpi" title={`Dynamic ${st.power.dynamicUw.toFixed(2)} µW @ ${clockMHz} MHz, leakage ${st.power.leakageUw.toFixed(3)} µW`}>
                          <span className="si-kpi-label">Est. power</span>
                          <span className="si-kpi-val">{st.power.totalUw.toFixed(2)} µW</span>
                          <span className="si-kpi-sub">{st.power.dynamicUw.toFixed(2)} dyn · {st.power.leakageUw.toFixed(2)} leak</span>
                        </div>
                        <div className="si-kpi" title={`Cell area ${st.cellArea.toFixed(0)} µm² inside ${st.dieArea.toFixed(0)} µm² placed die`}>
                          <span className="si-kpi-label">Cell area</span>
                          <span className="si-kpi-val">{st.cellArea.toFixed(0)} µm²</span>
                          <span className="si-kpi-sub">{utilPct.toFixed(1)}% of {st.dieArea.toFixed(0)} µm²</span>
                        </div>
                        <div className="si-kpi" title={`${st.cellCount} standard cells (${st.transistors} transistors)`}>
                          <span className="si-kpi-label">Cells</span>
                          <span className="si-kpi-val">{st.cellCount}</span>
                          <span className="si-kpi-sub">{st.transistors} transistors</span>
                        </div>
                      </div>
                      <div className="si-sec-h"><span>Standard cells</span><span className="si-n">{cellsByType.length} types</span></div>
                      <table className="si-table static">
                        <thead><tr><th>Cell</th><th className="si-meter-col">Count</th><th className="num" title="Transistors">MOS</th></tr></thead>
                        <tbody>
                          {cellsByType.map(([t, n]) => {
                            const mos = (STD_CELLS[t]?.transistors ?? 0) * n;
                            return (
                              <tr key={t}>
                                <td>{t}</td>
                                <td>
                                  <span className="si-meter si-meter-compact">
                                    <span className="si-meter-track"><i style={{ width: `${Math.max(4, (n / maxCount) * 100)}%` }} /></span>
                                    <span className="num">{n}</span>
                                  </span>
                                </td>
                                <td className="num si-dim">{mos}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                        <tfoot>
                          <tr>
                            <td>Total</td>
                            <td className="num">{st.cellCount}</td>
                            <td className="num">{st.transistors}</td>
                          </tr>
                        </tfoot>
                      </table>
                      <div className="si-discs">
                        <details>
                          <summary>
                            <Icon name="right" size={11} />
                            <b>Critical path</b>
                            <span className="si-res">{st.criticalPathPs.toFixed(0)} ps</span>
                          </summary>
                          <div className="si-disc-body">
                            <div className="si-path-code">{st.criticalPath.slice(-6).join(" → ") || "—"}</div>
                            <span className="muted small">Estimated from τ = {st.tauPs.toFixed(1)} ps/inv and generic standard cells @ {clockMHz} MHz.</span>
                          </div>
                        </details>
                        {result.warnings.length > 0 && (
                          <details>
                            <summary>
                              <Icon name="right" size={11} />
                              <b>Warnings</b>
                              <span className="si-res warn">{result.warnings.length}</span>
                            </summary>
                            <div className="si-disc-body">
                              <ul className="si-warn-list">
                                {result.warnings.map((w, i) => <li key={i}>{w}</li>)}
                              </ul>
                            </div>
                          </details>
                        )}
                      </div>
                    </>
                    );
                  })()}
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
              </div>
            </aside>
          </>
        )}
      </div>
    </div>
  );
}

export default DigitalWorkspace;
