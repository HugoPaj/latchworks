// The layout workspace's side panels: the layer palette (left), and PEX and Export on the right
// (Inspect is LayoutInspector.tsx, Verify is LayoutVerify.tsx). Each right-hand tab is a pane: its
// content scrolls and its actions sit in a footer pinned to the bottom.

import { useMemo, useState } from "react";
import { Switch } from "../ui/Switch.tsx";
import { LAYER, LAYERS, layerTitle, maskLayer, type LayerName, type LayoutCell } from "../../../core/layout.ts";
import { formatParasitic } from "../../../core/pex.ts";
import { formatValue, unitOf } from "../model/specs.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { currentLayout, layoutActions, useLayout } from "../model/layout-store.ts";
import { derived, useApp } from "../store.ts";
import { Icon } from "../ui/Icon.tsx";
import { ContextMenu, menuPointFor, type MenuEntry } from "../ui/ContextMenu.tsx";
import { pexTools, usePexTools, type PexTab } from "../model/pex-tools.ts";
import { RfEmSection } from "./RfEmSection.tsx";
import { useSignoffClean } from "./LayoutVerify.tsx";
import { CornersSection, HeatSection, PexDetails, PexModeSelect, SignoffPexSection, SpecBudgetSection, ViewConfigSection } from "./PexTools.tsx";

/** The PDK of the open project (stable while the project and PDK list do not change). */
export function usePdk(): Pdk | null {
  return useApp((s) => derived(s)?.env.pdk ?? null);
}

/** Single eye toggle button for the Layers header: hides every layer when all are shown, shows every layer otherwise. */
export function LayersVisibilityButton() {
  const visible = useLayout((s) => s.visible);
  const layout = useLayout((s) => currentLayout(s));
  const pdk = usePdk();
  const present = useMemo(() => (pdk?.layout ? LAYERS.map((l) => l.name).filter((n) => maskLayer(pdk, n)) : undefined), [pdk]);
  const used = useMemo(() => new Set<LayerName>(layout ? [...layout.shapes.map((r) => r.layer), ...Object.values(layout.library ?? {}).flatMap((c) => c.shapes.map((r) => r.layer))] : []), [layout]);
  const rows = LAYERS.filter((l) => l.name !== "BOUNDARY" && (!present || present.includes(l.name) || used.has(l.name)));
  const allVisible = rows.length > 0 && rows.every((l) => visible[l.name]);
  return (
    <button
      className="icon small"
      data-layout="layers-all"
      aria-pressed={allVisible}
      title={allVisible ? "Hide every layer" : "Show every layer"}
      aria-label={allVisible ? "Hide every layer" : "Show every layer"}
      onClick={() => layoutActions.setAllLayersVisible(!allVisible)}
    >
      <Icon name={allVisible ? "eye" : "eyeOff"} size={13} />
    </button>
  );
}

export function LayerPalette() {
  const visible = useLayout((s) => s.visible);
  const selectable = useLayout((s) => s.selectable);
  const usedOnly = useLayout((s) => s.usedOnly);
  const active = useLayout((s) => s.activeLayer);
  const layout = useLayout((s) => currentLayout(s));
  const pdk = usePdk();
  const [menu, setMenu] = useState<{ x: number; y: number; layer: LayerName } | null>(null);
  // The layers the package draws (a mask of its own), and those the layout uses.
  const present = useMemo(() => (pdk?.layout ? LAYERS.map((l) => l.name).filter((n) => maskLayer(pdk, n)) : undefined), [pdk]);
  const used = useMemo(() => new Set<LayerName>(layout ? [...layout.shapes.map((r) => r.layer), ...Object.values(layout.library ?? {}).flatMap((c) => c.shapes.map((r) => r.layer))] : []), [layout]);
  const rows = LAYERS.filter((l) => (!usedOnly || used.has(l.name)) && (!present || present.includes(l.name) || used.has(l.name) || l.name === "BOUNDARY"));
  // With a PDK layer map: the PDK's own layer name and mask numbers; a layer it has no mask for says so.
  const tip = (name: LayerName, label: string) => {
    if (!pdk?.layout) return `Draw on ${label} (generic GDS ${LAYER[name].gds.layer}/${LAYER[name].gds.datatype}; this PDK package has no layer map)`;
    const m = maskLayer(pdk, name);
    return m ? `Draw on ${label}: ${m.name}, GDS ${m.gds[0]}/${m.gds[1]}` : `${label} has no mask of its own in this PDK; it is not written to the GDS file`;
  };
  return (
    <div className="si-section">
      <Switch label="Used layers only" data-layout="used-only" checked={usedOnly} onChange={layoutActions.setUsedOnly} />
      <div className="si-layers" role="list">
        {rows.map((l) => (
          <div
            key={l.name}
            className={`si-layer${active === l.name ? " on" : ""}${visible[l.name] ? "" : " hidden"}`}
            role="listitem"
            data-layer-row={l.name}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ ...(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : menuPointFor(e.currentTarget)), layer: l.name });
            }}
          >
            <button className="si-layer-pick" onClick={() => layoutActions.setActiveLayer(l.name)} title={tip(l.name, l.label)}>
              <i style={{ background: l.color }} />
              <span>{pdk ? layerTitle(pdk, l.name) : l.label}</span>
            </button>
            <button
              className={`si-layer-sel${selectable[l.name] ? "" : " locked"}`}
              data-selectable={l.name}
              aria-pressed={!selectable[l.name]}
              title={selectable[l.name] ? `Lock ${l.label}` : `Unlock ${l.label}`}
              onClick={() => layoutActions.setLayerSelectable(l.name, !selectable[l.name])}
            >
              <Icon name={selectable[l.name] ? "unlock" : "lock"} size={13} />
            </button>
            <button className="si-eye" aria-pressed={visible[l.name]} title={visible[l.name] ? `Hide ${l.label}` : `Show ${l.label}`} onClick={() => layoutActions.setLayerVisible(l.name, !visible[l.name])}>
              <Icon name={visible[l.name] ? "eye" : "eyeOff"} size={14} />
            </button>
          </div>
        ))}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} label="Layer" data={{ "data-layout": "layer-menu" }} items={layerMenuItems(menu.layer, visible[menu.layer], selectable[menu.layer] !== false, active === menu.layer)} onClose={() => setMenu(null)} />}
    </div>
  );
}

/** A layer row's right-click menu. */
function layerMenuItems(layer: LayerName, shown: boolean, selectable: boolean, active: boolean): MenuEntry[] {
  return [
    { label: "Set as drawing layer", id: "set-active", checked: active, disabled: active, disabledReason: "It is the drawing layer already", onClick: () => layoutActions.setActiveLayer(layer) },
    { type: "divider" },
    { label: "Show only this layer", id: "show-only", onClick: () => layoutActions.showOnlyLayer(layer) },
    { label: shown ? "Hide this layer" : "Show this layer", id: "toggle-visible", onClick: () => layoutActions.setLayerVisible(layer, !shown) },
    { label: "Show all layers", id: "show-all", onClick: () => layoutActions.setAllLayersVisible(true) },
    { type: "divider" },
    { label: selectable ? "Lock layer" : "Unlock layer", id: "lock", onClick: () => layoutActions.setLayerSelectable(layer, !selectable) },
    { label: "Select all shapes on layer", id: "select-layer", disabled: !shown || !selectable, disabledReason: !shown ? "Show the layer first" : "Unlock the layer first", onClick: () => layoutActions.selectLayerShapes(layer) },
  ];
}

const PEX_TABS: [PexTab, string][] = [
  ["extract", "Extract"],
  ["impact", "Impact"],
  ["power", "Power"],
  ["rf", "RF / EM"],
];

/** The PEX tab: extract (or import) the parasitics, see what they do to the specs, power and RF. */
export function PexPanel() {
  const pex = useLayout((s) => s.pex);
  const imported = useLayout((s) => s.pexImported);
  const cmp = useLayout((s) => s.prePost);
  const pre = useLayout((s) => s.preMetrics);
  const post = useLayout((s) => s.postMetrics);
  const nets = useMemo(() => (pex ? [...pex.nets].sort((a, b) => b.c - a.c) : []), [pex]);
  const rank = useLayout((s) => s.pexRank);
  const busy = useLayout((s) => s.postLayoutBusy);
  const cellId = useApp((s) => s.cellId);
  const ranked = rank && rank.cellId === cellId ? rank : null;
  const layout = useLayout((s) => currentLayout(s));
  const pdk = usePdk();
  const pexTab = usePexTools((s) => s.pexTab);
  const [fromFile, setFromFile] = useState(false);
  const [allNets, setAllNets] = useState(false);
  const shown = allNets ? nets : nets.slice(0, 8);
  const maxC = nets[0]?.c || 1;
  const hasParasitics = !!pex || !!imported;
  // Each spec's unit, so the pre/post values read as the Specs panel shows them (78.5 ps, not 7.85e-11).
  const measurements = useApp((s) => s.project?.cells.find((c) => c.id === s.cellId)?.specs?.measurements);
  const unitByName = useMemo(() => new Map((measurements ?? []).map((m) => [m.name, unitOf(m)])), [measurements]);
  return (
    <div className="si-pane" data-layout="pex">
      <div className="si-subtabs" role="tablist" aria-label="PEX sections">
        {PEX_TABS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={pexTab === id} className={pexTab === id ? "on" : ""} data-pex-tab={id} onClick={() => pexTools.setPexTab(id)}>{label}</button>
        ))}
      </div>
      <div className="si-scroll">
        {pexTab === "extract" && (
          <>
            <div className="si-sec">
              <PexModeSelect fromFile={fromFile} onFromFile={setFromFile} />
            </div>
            {pex && (
              <div className="si-sec">
                <div className="si-sec-h">
                  <span>Heaviest nets</span><span className="si-n">{nets.length}</span>
                </div>
                <table className="si-table">
                  <thead><tr><th>Net</th><th className="si-meter-col" title="Capacitance to ground">C</th><th className="num">R</th></tr></thead>
                  <tbody>
                    {shown.map((n) => (
                      <tr key={n.net} onClick={() => layoutActions.probe(n.net, null)} title={`${n.terminals} pins`}>
                        <td>{n.net}</td>
                        <td><span className="si-meter"><span className="si-meter-track"><i style={{ width: `${Math.max(3, (n.c / maxC) * 100)}%` }} /></span><span className="num">{formatParasitic(n.c, "F")}</span></span></td>
                        <td className="num">{formatParasitic(n.r, "Ω")}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr title={`${pex.stats.capacitors} capacitors and ${pex.stats.resistors} resistors; ${formatParasitic(pex.stats.totalCouplingC, "F")} more between nets`}>
                      <td>Total</td>
                      <td className="num">{formatParasitic(nets.reduce((a, n) => a + n.c, 0), "F")}</td>
                      <td className="num si-dim" title="Each net's R is along its own wires; summed across nets it has no meaning">—</td>
                    </tr>
                  </tfoot>
                </table>
                {nets.length > 8 && <button className="link small" onClick={() => setAllNets(!allNets)}>{allNets ? "Fewer nets" : `All ${nets.length} nets`}</button>}
                <PexDetails pex={pex} />
              </div>
            )}
            {imported && (
              <div className="si-sec">
                <div className="si-sec-h"><span>Imported</span><span className="spacer" /><span className="si-res">{imported.name}</span></div>
                <div className="si-line">{imported.stats.resistors} resistors, {formatParasitic(imported.stats.totalR, "Ω")}</div>
                <div className="si-line">{imported.stats.capacitors} capacitors, {formatParasitic(imported.stats.totalC, "F")} ({imported.stats.couplingCaps} coupling)</div>
                <div className="si-line">{imported.stats.devices} devices; {imported.stats.coupledNets.length} coupled net pairs</div>
              </div>
            )}
            <SignoffPexSection />
            <ViewConfigSection />
          </>
        )}
        {pexTab === "impact" && (
          <>
            <div className="si-sec">
              <CornersSection>{null}</CornersSection>
              {ranked?.running && <div className="si-note"><span className="si-st run" aria-hidden="true" /><span className="si-note-text">Ranking nets, {ranked.done} of {ranked.total}</span><button className="ghost small" onClick={() => layoutActions.stopPexRank()}>Stop</button></div>}
            </div>
            {ranked && ranked.rows.length > 0 && (
              <div className="si-sec" data-layout="net-impact">
                <div className="si-sec-h" title="Each net's parasitics alone, against the laid-out devices with no wiring"><span>Nets that move the specs most</span></div>
                <table className="si-table">
                  <thead><tr><th>Net</th><th>Spec</th><th className="num">Change</th></tr></thead>
                  <tbody>
                    {ranked.devices?.worstSpec && (
                      <tr data-net-impact="(devices)" title="The laid-out devices with no wiring (their drawn diffusion, stress and well values), against the schematic">
                        <td>Devices</td>
                        <td>{ranked.devices.worstSpec}</td>
                        <td className="num">{`${(ranked.devices.worstPct * 100).toFixed(ranked.devices.worstPct < 0.01 ? 2 : 1)} %`}</td>
                      </tr>
                    )}
                    {ranked.rows.map((r) => (
                      <tr key={r.net} data-net-impact={r.net} title={`C ${formatParasitic(r.c + r.cc, "F")}, R ${formatParasitic(r.r, "Ω")}`} onClick={() => layoutActions.probe(r.net, null)}>
                        <td>{r.net}</td>
                        <td>{r.worstSpec ?? "—"}</td>
                        <td className="num">{r.worstSpec ? `${(r.worstPct * 100).toFixed(r.worstPct < 0.01 ? 2 : 1)} %` : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <SpecBudgetSection />
            <div className="si-sec">
              <details className="si-disc" open={!!(cmp || pre || post)}>
                <summary><Icon name="right" size={12} />Pre- vs post-layout capture</summary>
                <div className="si-actions">
                  <button className="ghost small" onClick={() => layoutActions.captureMetrics("pre")}>Capture pre-layout{pre ? ` (${Object.keys(pre).length})` : ""}</button>
                  <button className="ghost small" onClick={() => layoutActions.captureMetrics("post")}>Capture post-layout{post ? ` (${Object.keys(post).length})` : ""}</button>
                  {(pre || post) && <button className="link small" onClick={() => layoutActions.setMetrics(null, null)}>Clear</button>}
                </div>
                {cmp && (
                  <>
                    <p className="small">{cmp.summary}</p>
                    <table className="si-table">
                      <thead><tr><th>Measurement</th><th className="num">Pre</th><th className="num">Post</th><th className="num">%</th></tr></thead>
                      <tbody>
                        {cmp.rows.map((r) => (
                          <tr key={r.name} className={r.worse ? "warn" : ""} title={`Δ ${formatValue(r.delta, unitByName.get(r.name) ?? "", 3)}`}><td>{r.name}</td><td className="num">{formatValue(r.pre, unitByName.get(r.name) ?? "")}</td><td className="num">{formatValue(r.post, unitByName.get(r.name) ?? "")}</td><td className="num">{Number.isFinite(r.pct) ? `${r.pct >= 0 ? "+" : ""}${r.pct.toFixed(1)}` : "—"}</td></tr>
                        ))}
                      </tbody>
                    </table>
                  </>
                )}
              </details>
            </div>
          </>
        )}
        {pexTab === "power" && <HeatSection />}
        {pexTab === "rf" && (layout && pdk ? <div className="si-sec"><RfEmSection layout={layout} pdk={pdk} /></div> : null)}
      </div>
      {pexTab === "extract" && (
        <div className="si-foot">
          <button className="ghost small" data-layout="simulate-parasitics" disabled={!hasParasitics || busy} title={hasParasitics ? "Run the specs on the netlist with these parasitics" : "Extract or import the parasitics first"} onClick={() => (pexTools.setPexTab("impact"), void layoutActions.runSpecsPostLayout(usePexTools.getState().mode))}>{busy ? "Running…" : "Run specs with parasitics"}</button>
          <span className="spacer" />
          {fromFile ? (
            <button className="primary small" data-layout="import-pex" onClick={() => void layoutActions.importPexSpice()}>Import…</button>
          ) : (
            <button className="primary small" data-layout="extract" onClick={() => pexTools.extract()}>Extract</button>
          )}
        </div>
      )}
      {pexTab === "impact" && (
        <div className="si-foot">
          <button className="ghost small" data-layout="rank-nets" disabled={busy || !!ranked?.running} title="Find the nets whose parasitics alone move the specs most" onClick={() => void layoutActions.rankPexNets()}>Rank nets</button>
          <span className="spacer" />
          <button className="primary small" data-layout="post-specs" disabled={busy || !!ranked?.running} onClick={() => void pexTools.runSpecsPostLayoutCorners()}><Icon name="play" size={11} />{busy ? "Running…" : "Run specs"}</button>
        </div>
      )}
    </div>
  );
}

/** The Export tab: the cell, the format, whether sign-off is clean, and the layer map. */
export function ExportPanel({ layout }: { layout: LayoutCell; onBack?: () => void }) {
  const pdk = usePdk();
  const clean = useSignoffClean(layout);
  const [format, setFormat] = useState<"gds" | "oasis">("gds");
  // What is written: each layout layer's mask in this PDK (by role: ties can have their own layer).
  const rows = useMemo(() => {
    const m = new Map<string, { layer: LayerName; name: string; gds: string; n: number; written: boolean }>();
    for (const s of layout.shapes) {
      const mask = pdk?.layout ? maskLayer(pdk, s.layer, s.role) : null;
      const row = pdk?.layout
        ? mask
          ? { name: mask.name, gds: `${mask.gds[0]}/${mask.gds[1]}`, written: true }
          : { name: "not a mask in this PDK", gds: "—", written: false }
        : { name: "generic", gds: `${LAYER[s.layer].gds.layer}/${LAYER[s.layer].gds.datatype}`, written: true };
      const k = `${s.layer}|${row.name}`;
      const cur = m.get(k);
      if (cur) cur.n++;
      else m.set(k, { layer: s.layer, ...row, n: 1 });
    }
    return [...m.values()];
  }, [layout, pdk]);
  const derivedLayers = pdk?.layout?.derived ?? [];
  const w = (layout.bbox.x2 - layout.bbox.x1) / 1000, h = (layout.bbox.y2 - layout.bbox.y1) / 1000;
  const FORMATS = [["gds", "GDSII", ".gds"], ["oasis", "OASIS", ".oas"]] as const;
  return (
    <div className="si-pane" data-layout="export">
      <div className="si-scroll">
        <div className="si-sec">
          <div className="si-target" title={`${w.toFixed(2)} × ${h.toFixed(2)} µm, ${layout.shapes.length} shapes, ${layout.pins.length} pins`}>
            <Icon name="layers" size={15} /><b>{layout.name}</b><span className="si-res">{w.toFixed(1)} × {h.toFixed(1)} µm</span>
          </div>
          <div className="si-fmts" role="radiogroup" aria-label="Format">
            {FORMATS.map(([id, label, ext]) => (
              <label key={id} className="si-fmt">
                <input type="radio" name="layout-export-format" checked={format === id} onChange={() => setFormat(id)} />
                <span className="radio" aria-hidden="true" />
                <b>{label}</b><span className="ext">{ext}</span>
              </label>
            ))}
          </div>
          {!clean && (
            <div className="si-note warn" data-layout="signoff-summary">
              <Icon name="drc" size={14} />
              <span className="si-note-text">Sign-off isn't clean yet.</span>
              <button className="link small" onClick={() => layoutActions.openDrawer("drc")}>Open Verify</button>
            </div>
          )}
        </div>
        <div className="si-sec">
          <details className="si-disc">
            <summary><Icon name="right" size={12} />Layer map <span className="si-n">{rows.length}</span></summary>
            <table className="si-table" data-layout="layer-map">
              <thead><tr><th>Layer</th><th>Mask layer</th><th className="num">GDS</th><th className="num">Shapes</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.layer}|${r.name}`} className={r.written ? "" : "warn"}><td><i className="si-swatch" style={{ background: LAYER[r.layer].color }} /> {LAYER[r.layer].label}</td><td>{r.name}</td><td className="num">{r.gds}</td><td className="num">{r.n}</td></tr>
                ))}
                {derivedLayers.map((d) => <tr key={d.name}><td>derived</td><td>{d.name}</td><td className="num">{d.gds[0]}/{d.gds[1]}</td><td className="num">—</td></tr>)}
              </tbody>
            </table>
            {!pdk?.layout && <p className="small">Generic layer numbers: this PDK has no layer map.</p>}
          </details>
        </div>
      </div>
      <div className="si-foot">
        <span className="spacer" />
        {format === "gds" ? (
          <button className="primary small" data-layout="export-gds" onClick={() => void layoutActions.downloadGds()}>Export GDSII…</button>
        ) : (
          <button className="primary small" data-layout="export-oasis" onClick={() => void layoutActions.downloadOasis()}>Export OASIS…</button>
        )}
      </div>
    </div>
  );
}
