// PDK tools: move the open project to another installed PDK (with a preview of every
// device, supply and corner change, undoable), and check a custom pdk.json before
// installing it, starting from ready-made templates if wanted.

import { useMemo, useState } from "react";
import { COMMUNITY_PDK_PRESETS, migrateProjectPdk, presetJson, validateCustomPdk, type MigrationEntry } from "../../../core/pdk-migrate.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { backend } from "../bridge.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { Select } from "./Select.tsx";

type Tab = "migrate" | "custom";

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

  const ok = result && !("error" in result) ? result : null;
  // Resized devices first, so what needs a look is in view without scrolling.
  const rank = { error: 0, warning: 1, info: 2 } as const;
  const devices = ok ? ok.report.filter((e) => e.kind === "device").sort((a, b) => rank[a.severity] - rank[b.severity]) : [];
  const sources = ok ? ok.report.filter((e) => e.kind === "source") : [];
  // The same supply can be reported once per testbench; show each change once, with a count.
  const others: { e: MigrationEntry; name: string; n: number }[] = [];
  for (const e of ok ? ok.report.filter((x) => x.kind !== "device" && x.kind !== "source") : []) {
    const name = e.kind === "corner" ? "Corner" : `${e.cell && project.cells.length > 1 ? `${e.cell}/` : ""}${e.part}`;
    const same = others.find((o) => o.name === name && o.e.from === e.from && o.e.to === e.to && o.e.changes.join() === e.changes.join());
    if (same) same.n++;
    else others.push({ e, name, n: 1 });
  }
  // The device table already shows each resize; the review list keeps only what it does not.
  const review = ok ? ok.warnings.filter((w) => !devices.some((e) => e.changes.length && w.startsWith(`${e.cell}/${e.part}:`))) : [];
  const flagged = devices.filter((e) => e.severity !== "info").length;
  const fromSupply = from.supplies[from.defaultSupply].nominal;
  const toSupply = target!.pdk.supplies[target!.pdk.defaultSupply].nominal;

  return (
    <div className="mig">
      <section className="np-card">
        <h3>Process</h3>
        <div className="np-body">
          <div className="mig-route">
            <label className="field">
              <span className="field-label">From</span>
              <span className="field-input"><input value={`${from.manifest.name} (${from.manifest.node})`} disabled /></span>
            </label>
            <span className="mig-arrow" aria-hidden>→</span>
            <label className="field">
              <span className="field-label">To</span>
              <span className="field-input">
                <Select value={target!.pdk.id} onChange={(e) => setToId(e.target.value)} data-migrate="to">
                  {targets.map((t) => (
                    <option key={t.pdk.id} value={t.pdk.id}>{t.pdk.manifest.name} ({t.pdk.manifest.node}){t.installed ? "" : " — models not installed"}</option>
                  ))}
                </Select>
              </span>
            </label>
          </div>
          <div className="mig-options">
            <label><input type="checkbox" checked={scaleVoltages} onChange={(e) => setScale(e.target.checked)} /> Scale fixed source voltages with the core supply <span className="muted">({fromSupply} V → {toSupply} V)</span></label>
            <label><input type="checkbox" checked={preserveAspectRatio} onChange={(e) => setAspect(e.target.checked)} /> Keep W/L of transistors whose length changes</label>
          </div>
          {!target!.installed && <p className="field-note bad">The models of {target!.pdk.manifest.name} are not installed yet; the project can be migrated but not simulated until they are.</p>}
        </div>
      </section>

      {result && "error" in result && <p className="form-error">{result.error}</p>}
      {ok && (
        <>
          <section className="np-card">
            <h3>Devices <span className="mig-count">{devices.length}{flagged ? ` · ${flagged} resized` : ""}</span></h3>
            <div className="np-body flush">
              {devices.length ? (
                <div className="mig-scroll">
                  <table className="mig-table">
                    <thead><tr><th>Part</th><th>Device</th><th>Note</th></tr></thead>
                    <tbody>
                      {devices.map((e) => (
                        <tr key={`${e.cell}/${e.part}`} className={e.severity}>
                          <td className="name">{project.cells.length > 1 ? `${e.cell}/` : ""}{e.part}</td>
                          <td className="mono">{e.from} <span className="muted">→</span> {e.to}</td>
                          <td className="note">{e.changes.length ? e.changes.join("; ") : <span className="muted">Same size</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted small mig-none">No PDK devices: only ideal parts, which stay as they are.</p>
              )}
            </div>
          </section>

          {(others.length > 0 || sources.length > 0) && (
            <section className="np-card">
              <h3>Supplies and corner</h3>
              <div className="np-body flush">
                <table className="mig-table">
                  <tbody>
                    {others.map(({ e, name, n }, i) => (
                      <tr key={i} className={e.severity}>
                        <td className="name">{name}{n > 1 && <span className="muted"> ×{n}</span>}</td>
                        <td className="mid">{e.from} <span className="muted">→</span> {e.to}</td>
                        <td className="note">{e.changes.join("; ")}</td>
                      </tr>
                    ))}
                    {sources.length > 0 && (
                      <tr>
                        <td className="name">Sources</td>
                        <td colSpan={2}>{sources.length} rescaled <span className="muted">({[...new Set(sources.map((s) => s.part))].join(", ")})</span></td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {review.length > 0 && (
            <div className="notice mig-review">
              <b>Review after migrating</b>
              <ul>{review.map((w) => <li key={w}>{w}</li>)}</ul>
            </div>
          )}
        </>
      )}
      <div className="dialog-foot">
        <button className="ghost" onClick={props.close}>Cancel</button>
        <button className="primary" disabled={!ok} onClick={migrate}>Migrate to {target!.pdk.manifest.name}</button>
      </div>
    </div>
  );
}

function CustomTab(props: { close: () => void }) {
  const [text, setText] = useState("");
  const [checked, setChecked] = useState<{ ok: true; pdk: Pdk } | { ok: false; errors: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "err"; message: string } | null>(null);
  const dir = useApp((s) => s.dir);
  const pdks = useApp((s) => s.pdks);
  const activePdkId = useApp((s) => s.project?.pdk.id ?? null);
  const customPdks = pdks.filter((p) => p.custom);

  const refreshPdks = async () => {
    const list = await (await backend()).listPdks();
    useApp.setState({ pdks: list });
  };

  const validate = (t = text) => {
    setStatus(null);
    setChecked(t.trim() ? validateCustomPdk(t) : null);
  };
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
  const install = async () => {
    if (!checked?.ok) return;
    setBusy(true);
    setStatus(null);
    try {
      const json = JSON.stringify(checked.pdk, null, 2) + "\n";
      const api = await backend();
      const saved = await api.saveCustomPdk(json);
      await refreshPdks();
      const msg = `Installed custom PDK "${saved.pdk.manifest.name}" (${saved.pdk.id}). It will persist across reloads.`;
      setStatus({ kind: "ok", message: msg });
      actions.toast(msg);
    } catch (e) {
      setStatus({ kind: "err", message: `Could not install custom PDK: ${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  };
  const exportCopy = async () => {
    if (!checked?.ok) return;
    const json = JSON.stringify(checked.pdk, null, 2) + "\n";
    if (await (await backend()).saveFile(`${checked.pdk.id}.pdk.json`, json, dir ?? undefined)) {
      actions.toast(`Downloaded ${checked.pdk.id}.pdk.json.`);
    }
  };
  const removeCustom = async (id: string, name: string) => {
    setDeletingId(id);
    setStatus(null);
    try {
      const api = await backend();
      const res = await api.deleteCustomPdk(id);
      await refreshPdks();
      const msg = res.deleted ? `Deleted custom PDK "${name}" (${id}).` : `Custom PDK "${id}" was already removed.`;
      setStatus({ kind: "ok", message: msg });
      actions.toast(msg);
    } catch (e) {
      setStatus({ kind: "err", message: `Could not delete custom PDK: ${(e as Error).message}` });
    } finally {
      setDeletingId(null);
    }
  };

  const pdk = checked?.ok ? checked.pdk : null;
  return (
    <div>
      {customPdks.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <h4 style={{ margin: "0 0 6px" }}>Installed custom PDKs ({customPdks.length})</h4>
          <table className="trace-table" style={{ width: "100%" }}>
            <thead>
              <tr><th>Name</th><th>ID</th><th>Node</th><th>Version</th><th /></tr>
            </thead>
            <tbody>
              {customPdks.map((item) => {
                const inUse = item.pdk.id === activePdkId;
                return (
                  <tr key={item.pdk.id}>
                    <td><b>{item.pdk.manifest.name}</b></td>
                    <td className="small"><code>{item.pdk.id}</code></td>
                    <td className="small">{item.pdk.manifest.node}</td>
                    <td className="small">{item.pdk.version}</td>
                    <td style={{ textAlign: "right" }}>
                      <button
                        className="ghost small"
                        disabled={inUse || deletingId === item.pdk.id}
                        title={inUse ? "Currently used by the open project" : `Remove ${item.pdk.manifest.name}`}
                        onClick={() => void removeCustom(item.pdk.id, item.pdk.manifest.name)}
                      >
                        {deletingId === item.pdk.id ? "Deleting…" : inUse ? "In use" : "Delete"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <p className="muted small" style={{ marginTop: 0 }}>
        Paste or open a <code>pdk.json</code> from a foundry, university or your own process. It is validated against the Latchworks package format and
        saved to your local custom PDKs directory so it survives reload. Or start from a template:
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
          <textarea className="points" rows={9} spellCheck={false} value={text} placeholder='{ "format": "latchworks.pdk/0", "id": "my-pdk", ... }' onChange={(e) => (setText(e.target.value), setChecked(null), setStatus(null))} />
        </span>
      </label>

      {status && (
        <p className={status.kind === "err" ? "form-error" : "small"} style={status.kind === "ok" ? { color: "#10b981", margin: "6px 0" } : undefined}>
          {status.message}
        </p>
      )}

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
        <button className="ghost" disabled={!pdk} onClick={() => void exportCopy()}>Download JSON</button>
        <button className="primary" disabled={!pdk || busy} onClick={() => void install()}>{busy ? "Installing…" : "Save / Install Custom PDK"}</button>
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
        <button role="tab" aria-selected={tab === "migrate"} className={tab === "migrate" ? "on" : ""} onClick={() => setTab("migrate")}>Migrate project</button>
        <button role="tab" aria-selected={tab === "custom"} className={tab === "custom" ? "on" : ""} onClick={() => setTab("custom")}>Import custom PDK</button>
      </div>
      {tab === "migrate" ? <MigrateTab close={close} /> : <CustomTab close={close} />}
    </div>
  );
}
