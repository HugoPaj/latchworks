// PDK tools: move the open project to another installed PDK (with a preview of every
// device, supply and corner change, undoable), and check a custom pdk.json before
// installing it, starting from ready-made templates if wanted.

import { useMemo, useState } from "react";
import { COMMUNITY_PDK_PRESETS, migrateProjectPdk, presetJson, validateCustomPdk, type MigrationEntry } from "../../../core/pdk-migrate.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { backend } from "../bridge.ts";
import { actions, pdkOf, useApp } from "../store.ts";

type Tab = "migrate" | "custom";

const SEVERITY_STYLE: Record<MigrationEntry["severity"], React.CSSProperties> = {
  info: {},
  warning: { color: "var(--warn)" },
  error: { color: "var(--error)", fontWeight: 600 },
};

function MigrateTab(props: { close: () => void }) {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const from = pdkOf(project, pdks);
  const targets = pdks.filter((p) => p.pdk.id !== from?.id);
  const [toId, setToId] = useState(targets[0]?.pdk.id ?? "");
  const [scaleVoltages, setScale] = useState(true);
  const [preserveAspectRatio, setAspect] = useState(true);
  const target = targets.find((p) => p.pdk.id === toId) ?? targets[0];

  const result = useMemo(() => {
    if (!project || !from || !target) return null;
    try {
      return migrateProjectPdk(project, from, target.pdk, { scaleVoltages, preserveAspectRatio });
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [project, from, target, scaleVoltages, preserveAspectRatio]);

  if (!project || !from) return <p className="muted">Open a project first.</p>;
  if (!targets.length) return <p className="muted">Only {from.manifest.name} is installed. Install another PDK package to migrate to it.</p>;

  const migrate = () => {
    if (!result || "error" in result) return;
    actions.editProject(() => result.project);
    actions.toast(`Project moved to ${target!.pdk.manifest.name}. Undo (Ctrl+Z) brings it back.`);
    props.close();
  };

  const devices = result && !("error" in result) ? result.report.filter((e) => e.kind === "device") : [];
  const others = result && !("error" in result) ? result.report.filter((e) => e.kind !== "device" && e.kind !== "source") : [];
  const sources = result && !("error" in result) ? result.report.filter((e) => e.kind === "source") : [];

  return (
    <div>
      <p className="muted small" style={{ marginTop: 0 }}>
        Every device moves to the closest device of the same kind and supply domain in the target PDK. Sizes are clamped to its limits; minimum-length
        transistors stay minimum length.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0 12px" }}>
        <label className="field">
          <span className="field-label">From</span>
          <span className="field-input"><input value={`${from.manifest.name} (${from.manifest.node})`} disabled /></span>
        </label>
        <label className="field">
          <span className="field-label">To</span>
          <span className="field-input">
            <select value={target!.pdk.id} onChange={(e) => setToId(e.target.value)}>
              {targets.map((t) => (
                <option key={t.pdk.id} value={t.pdk.id}>{t.pdk.manifest.name} ({t.pdk.manifest.node}){t.installed ? "" : " — models not installed"}</option>
              ))}
            </select>
          </span>
        </label>
      </div>
      <label className="small" style={{ display: "flex", gap: 6, alignItems: "center", margin: "4px 0" }}>
        <input type="checkbox" checked={scaleVoltages} onChange={(e) => setScale(e.target.checked)} />
        Scale fixed source voltages with the core supply ({from.supplies[from.defaultSupply].nominal} V → {target!.pdk.supplies[target!.pdk.defaultSupply].nominal} V)
      </label>
      <label className="small" style={{ display: "flex", gap: 6, alignItems: "center", margin: "4px 0" }}>
        <input type="checkbox" checked={preserveAspectRatio} onChange={(e) => setAspect(e.target.checked)} />
        Keep W/L of transistors whose length changes
      </label>
      {!target!.installed && <p className="field-note bad">The models of {target!.pdk.manifest.name} are not installed yet; the project can be migrated but not simulated until they are.</p>}

      {result && "error" in result && <p className="form-error">{result.error}</p>}
      {result && !("error" in result) && (
        <>
          <h4>Devices ({devices.length})</h4>
          {devices.length ? (
            <div style={{ maxHeight: 220, overflowY: "auto" }}>
              <table className="trace-table" style={{ width: "100%" }}>
                <thead>
                  <tr><th>Part</th><th>From</th><th>To</th><th>Changes</th></tr>
                </thead>
                <tbody>
                  {devices.map((e) => (
                    <tr key={`${e.cell}/${e.part}`} style={SEVERITY_STYLE[e.severity]}>
                      <td>{project.cells.length > 1 ? `${e.cell}/` : ""}{e.part}</td>
                      <td>{e.from}</td>
                      <td>{e.to}</td>
                      <td className="small">{e.changes.join("; ") || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted small">No PDK devices: only ideal parts, which stay as they are.</p>
          )}
          <h4>Supplies, corner and settings</h4>
          <table className="trace-table" style={{ width: "100%" }}>
            <tbody>
              {others.map((e, i) => (
                <tr key={i} style={SEVERITY_STYLE[e.severity]}>
                  <td>{e.kind === "corner" ? "Corner" : `${e.cell ? `${e.cell}/` : ""}${e.part}`}</td>
                  <td>{e.from}</td>
                  <td>{e.to}</td>
                  <td className="small">{e.changes.join("; ")}</td>
                </tr>
              ))}
              {sources.length > 0 && (
                <tr>
                  <td>Sources</td>
                  <td colSpan={3} className="small">{sources.length} source{sources.length === 1 ? "" : "s"} rescaled ({[...new Set(sources.map((s) => s.part))].join(", ")})</td>
                </tr>
              )}
            </tbody>
          </table>
          {result.warnings.length > 0 && (
            <>
              <h4>Review after migrating</h4>
              <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
                {result.warnings.map((w) => <li key={w}>{w}</li>)}
              </ul>
            </>
          )}
        </>
      )}
      <div className="dialog-foot">
        <button className="ghost" onClick={props.close}>Cancel</button>
        <button className="primary" disabled={!result || "error" in result} onClick={migrate}>Migrate project</button>
      </div>
    </div>
  );
}

function CustomTab(props: { close: () => void }) {
  const [text, setText] = useState("");
  const [checked, setChecked] = useState<{ ok: true; pdk: Pdk } | { ok: false; errors: string[] } | null>(null);
  const dir = useApp((s) => s.dir);

  const validate = (t = text) => setChecked(t.trim() ? validateCustomPdk(t) : null);
  const loadPreset = (id: string) => {
    const t = presetJson(id);
    setText(t);
    validate(t);
  };
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const t = await file.text();
    setText(t);
    validate(t);
  };
  const save = async () => {
    if (!checked?.ok) return;
    const json = JSON.stringify(checked.pdk, null, 2) + "\n";
    if (await (await backend()).saveFile(`${checked.pdk.id}.pdk.json`, json, dir ?? undefined)) actions.toast("pdk.json saved. Put it in pdks/<id>/pdk.json and run setup to install its models.");
  };

  const pdk = checked?.ok ? checked.pdk : null;
  return (
    <div>
      <p className="muted small" style={{ marginTop: 0 }}>
        Paste or open a <code>pdk.json</code> from a foundry, university or your own process. It is checked against the Latchworks package format before it can be
        installed. Or start from a template:
      </p>
      <div className="row" style={{ flexWrap: "wrap", margin: "8px 0" }}>
        {Object.values(COMMUNITY_PDK_PRESETS).map((p) => (
          <button key={p.id} className="ghost small" onClick={() => loadPreset(p.id)} title={p.manifest.summary}>
            {p.manifest.name}
          </button>
        ))}
        <label className="ghost small" style={{ cursor: "pointer", padding: "5px 8px", border: "1px solid var(--line)", borderRadius: 7 }}>
          Open file…
          <input type="file" accept=".json,application/json" style={{ display: "none" }} onChange={(e) => void onFile(e.target.files?.[0])} />
        </label>
      </div>
      <label className="field">
        <span className="field-label">pdk.json</span>
        <span className="field-input">
          <textarea className="points" rows={9} spellCheck={false} value={text} placeholder='{ "format": "latchworks.pdk/0", "id": "my-pdk", ... }' onChange={(e) => (setText(e.target.value), setChecked(null))} />
        </span>
      </label>

      {checked && !checked.ok && (
        <div>
          <p className="form-error">{checked.errors.length} problem{checked.errors.length === 1 ? "" : "s"} found:</p>
          <ul className="small" style={{ margin: 0, paddingLeft: 18, maxHeight: 160, overflowY: "auto", color: "var(--error)" }}>
            {checked.errors.map((e) => <li key={e}>{e}</li>)}
          </ul>
        </div>
      )}
      {pdk && (
        <div>
          <p style={{ margin: "8px 0 4px" }}>
            <b>{pdk.manifest.name}</b> <span className="muted">— {pdk.manifest.node}, {pdk.manifest.foundry}</span>
          </p>
          <p className="muted small" style={{ margin: "0 0 6px" }}>{pdk.manifest.summary}</p>
          <h4>Supplies</h4>
          <table className="trace-table" style={{ width: "100%" }}>
            <tbody>
              {Object.entries(pdk.supplies).map(([k, s]) => (
                <tr key={k}><td>{k}{k === pdk.defaultSupply ? " (default)" : ""}</td><td>{s.label}</td><td>{s.nominal} V nominal, {s.max} V max</td></tr>
              ))}
            </tbody>
          </table>
          <h4>Devices ({pdk.devices.length})</h4>
          <div style={{ maxHeight: 180, overflowY: "auto" }}>
            <table className="trace-table" style={{ width: "100%" }}>
              <thead><tr><th>Device</th><th>Kind</th><th>Supply</th><th>Sizes</th></tr></thead>
              <tbody>
                {pdk.devices.map((d) => (
                  <tr key={d.id}>
                    <td title={d.description}>{d.label}<div className="muted small">{d.id}</div></td>
                    <td>{d.kind}</td>
                    <td>{d.supply}</td>
                    <td className="small">
                      {Object.entries(d.params)
                        .map(([k, p]) => `${k}: ${p.choices ? p.choices.join("/") : `${p.min ?? "?"}–${p.max ?? "?"}`}${p.unit ? ` ${p.unit === "um" ? "µm" : p.unit}` : ""}`)
                        .join(", ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">Corners: {Object.values(pdk.simulator.ngspice.corners).map((c) => c.label).join(", ")} · Tape-out: {pdk.manifest.tapeout.possible ? "possible" : "no"}</p>
        </div>
      )}
      <div className="dialog-foot">
        <button className="ghost" onClick={props.close}>Close</button>
        <button className="ghost" disabled={!text.trim()} onClick={() => validate()}>Validate</button>
        <button className="primary" disabled={!pdk} onClick={() => void save()}>Save pdk.json</button>
      </div>
    </div>
  );
}

export function PdkToolsBody(props: { initialTab?: Tab; onClose?: () => void } = {}) {
  const [tab, setTab] = useState<Tab>(props.initialTab ?? "migrate");
  const close = () => (props.onClose ? props.onClose() : useApp.setState({ modal: null }));
  return (
    <div className="pdk-tools">
      <div className="seg" role="tablist" style={{ marginBottom: 12, width: "fit-content" }}>
        <button role="tab" aria-selected={tab === "migrate"} className={tab === "migrate" ? "on" : ""} onClick={() => setTab("migrate")}>Migrate project PDK</button>
        <button role="tab" aria-selected={tab === "custom"} className={tab === "custom" ? "on" : ""} onClick={() => setTab("custom")}>Custom PDK import</button>
      </div>
      {tab === "migrate" ? <MigrateTab close={close} /> : <CustomTab close={close} />}
    </div>
  );
}
