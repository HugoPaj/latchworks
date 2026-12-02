// PDK tools: move the open project to another installed PDK (with a preview of every
// device, supply and corner change, undoable), and check a custom pdk.json before
// installing it, starting from ready-made templates if wanted.

import { useMemo, useState, type ReactNode } from "react";
import { COMMUNITY_PDK_PRESETS, migrateProjectPdk, presetJson, validateCustomPdk, type MigrationEntry } from "../../../core/pdk-migrate.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { backend } from "../bridge.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";
import { Switch } from "./Switch.tsx";

function Note(props: { tone: "warn" | "bad" | "good"; children: ReactNode }) {
  return <div className={`note ${props.tone}`}><Icon name={props.tone === "good" ? "check" : "help"} size={14} /><span className="note-text">{props.children}</span></div>;
}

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

  if (!project || !from) return <Note tone="warn">Open a project first, then move it to another PDK here.</Note>;
  if (!targets.length) return <Note tone="warn">Only {from.manifest.name} is installed. Install another PDK package to migrate to it.</Note>;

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
      <div className="set-rows">
        <div className="set-row">
          <span className="set-label">From</span>
          <span className="set-value">{from.manifest.name} ({from.manifest.node})</span>
        </div>
        <div className="set-row">
          <span className="set-label">To</span>
          <span className="set-value">
            <Select value={target!.pdk.id} onChange={(e) => setToId(e.target.value)} data-migrate="to" aria-label="Target PDK">
              {targets.map((t) => (
                <option key={t.pdk.id} value={t.pdk.id}>{t.pdk.manifest.name} ({t.pdk.manifest.node}){t.installed ? "" : " — models not installed"}</option>
              ))}
            </Select>
          </span>
        </div>
        <Switch label={`Scale fixed source voltages (${fromSupply} V → ${toSupply} V)`} title="Fixed source voltages scale with the core supply." checked={scaleVoltages} onChange={setScale} />
        <Switch label="Keep W/L when a length changes" title="Transistors whose length changes keep their W/L ratio." checked={preserveAspectRatio} onChange={setAspect} />
      </div>
      {!target!.installed && <Note tone="warn">The models of {target!.pdk.manifest.name} are not installed yet. Run setup to simulate after migrating.</Note>}
      {result && "error" in result && <Note tone="bad">{result.error}</Note>}
      {ok && (
        <>
          <div className="sec-h">
            Devices <span className="n">{devices.length}</span>
            {flagged > 0 && <span className="to-st warn">{flagged} resized</span>}
          </div>
          {devices.length ? (
            <div className="mig-scroll">
              <table className="data-table mig-table">
                <thead><tr><th>Part</th><th>Device</th><th>Change</th></tr></thead>
                <tbody>
                  {devices.map((e) => (
                    <tr key={`${e.cell}/${e.part}`} className={e.severity === "error" ? "bad" : e.severity === "warning" ? "warn" : ""}>
                      <td className="name">{project.cells.length > 1 ? `${e.cell}/` : ""}{e.part}</td>
                      <td className="map">{e.from} → {e.to}</td>
                      <td>{e.changes.length ? e.changes.join("; ") : "Same size"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Note tone="good">No PDK devices: only ideal parts, which stay as they are.</Note>
          )}

          {(others.length > 0 || sources.length > 0) && (
            <>
              <div className="sec-h">Supplies and corner</div>
              <table className="data-table mig-table">
                <tbody>
                  {others.map(({ e, name, n }, i) => (
                    <tr key={i} className={e.severity === "error" ? "bad" : e.severity === "warning" ? "warn" : ""}>
                      <td className="name">{name}{n > 1 ? ` ×${n}` : ""}</td>
                      <td className="map">{e.from} → {e.to}</td>
                      <td>{e.changes.join("; ")}</td>
                    </tr>
                  ))}
                  {sources.length > 0 && (
                    <tr>
                      <td className="name">Sources</td>
                      <td colSpan={2} title={[...new Set(sources.map((s) => s.part))].join(", ")}>{sources.length} rescaled</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </>
          )}

          {review.length > 0 && (
            <>
              <div className="sec-h">Review after migrating <span className="n">{review.length}</span></div>
              {review.map((w) => <Note key={w} tone="warn">{w}</Note>)}
            </>
          )}
        </>
      )}
      <div className="dialog-foot">
        <span className="spacer" />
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
  const unit = (u?: string) => (u ? ` ${u === "um" ? "µm" : u}` : "");
  return (
    <div className="mig">
      {customPdks.length > 0 && (
        <>
          <div className="sec-h" style={{ marginTop: 0 }}>Installed custom PDKs <span className="n">{customPdks.length}</span></div>
          <table className="data-table">
            <thead>
              <tr><th>Name</th><th>ID</th><th>Node</th><th>Version</th><th /></tr>
            </thead>
            <tbody>
              {customPdks.map((item) => {
                const inUse = item.pdk.id === activePdkId;
                return (
                  <tr key={item.pdk.id}>
                    <td><b>{item.pdk.manifest.name}</b></td>
                    <td>{item.pdk.id}</td>
                    <td>{item.pdk.manifest.node}</td>
                    <td>{item.pdk.version}</td>
                    <td className="num">
                      <button
                        className="ghost small"
                        disabled={inUse || deletingId === item.pdk.id}
                        title={inUse ? "The open project uses this PDK. Migrate it first to delete the PDK." : `Remove ${item.pdk.manifest.name}`}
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
        </>
      )}

      <div className="sec-h" style={customPdks.length ? undefined : { marginTop: 0 }}>
        <span title="Paste or open a pdk.json from a foundry, a university or your own process. It is checked against the Latchworks package format and saved in your custom PDKs folder, so it survives a reload.">pdk.json</span>
        <span className="spacer" />
        <Select value="" onChange={(e) => e.target.value && loadPreset(e.target.value)} aria-label="Start from a template" className="small">
          <option value="">Start from a template…</option>
          {Object.values(COMMUNITY_PDK_PRESETS).map((p) => (
            <option key={p.id} value={p.id}>{p.manifest.name}</option>
          ))}
        </Select>
        <label className="ghost small file-btn">
          Open file…
          <input type="file" accept=".json,application/json" onChange={(e) => void onFile(e.target.files?.[0])} />
        </label>
      </div>
      <textarea className="points" rows={9} spellCheck={false} value={text} aria-label="pdk.json" placeholder='{ "format": "latchworks.pdk/0", "id": "my-pdk", ... }' onChange={(e) => (setText(e.target.value), setChecked(null), setStatus(null))} style={{ width: "100%" }} />

      {status && <Note tone={status.kind === "err" ? "bad" : "good"}>{status.message}</Note>}

      {checked && !checked.ok && (
        <>
          <div className="sec-h">Problems <span className="n">{checked.errors.length}</span></div>
          <div className="mig-scroll" style={{ maxHeight: 160 }}>
            {checked.errors.map((e) => <Note key={e} tone="bad">{e}</Note>)}
          </div>
        </>
      )}
      {pdk && (
        <>
          <div className="sec-h"><span title={pdk.manifest.summary}>{pdk.manifest.name}</span></div>
          <div className="figures">
            <div className="figure"><span>Node</span><b>{pdk.manifest.node}</b></div>
            <div className="figure"><span>Foundry</span><b>{pdk.manifest.foundry}</b></div>
            <div className="figure"><span>Corners</span><b>{Object.values(pdk.simulator.ngspice.corners).map((c) => c.label).join(", ")}</b></div>
            <div className="figure"><span>Tapeout</span><b>{pdk.manifest.tapeout.possible ? "Possible" : "No"}</b></div>
          </div>
          <div className="sec-h">Supplies <span className="n">{Object.keys(pdk.supplies).length}</span></div>
          <table className="data-table">
            <thead><tr><th>Supply</th><th>Label</th><th className="num">Nominal</th><th className="num">Max</th></tr></thead>
            <tbody>
              {Object.entries(pdk.supplies).map(([k, s]) => (
                <tr key={k}><td>{k}{k === pdk.defaultSupply ? " (default)" : ""}</td><td>{s.label}</td><td className="num">{s.nominal} V</td><td className="num">{s.max} V</td></tr>
              ))}
            </tbody>
          </table>
          <div className="sec-h">Devices <span className="n">{pdk.devices.length}</span></div>
          <div className="mig-scroll" style={{ maxHeight: 200 }}>
            <table className="data-table">
              <thead><tr><th>Device</th><th>Kind</th><th>Supply</th><th>Sizes</th></tr></thead>
              <tbody>
                {pdk.devices.map((d) => (
                  <tr key={d.id}>
                    <td title={`${d.id}${d.description ? ` — ${d.description}` : ""}`}>{d.label}</td>
                    <td>{d.kind}</td>
                    <td>{d.supply}</td>
                    <td>
                      {Object.entries(d.params)
                        .map(([k, p]) => `${k}: ${p.choices ? p.choices.join("/") : `${p.min ?? "?"}–${p.max ?? "?"}`}${unit(p.unit)}`)
                        .join(", ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="dialog-foot">
        <button className="ghost" disabled={!pdk} onClick={() => void exportCopy()}>Download JSON</button>
        <span className="spacer" />
        <button className="ghost" disabled={!text.trim()} onClick={() => validate()}>Validate</button>
        <button className="primary" disabled={!pdk || busy} onClick={() => void install()}>{busy ? "Installing…" : "Install PDK"}</button>
      </div>
    </div>
  );
}

export function PdkToolsBody(props: { initialTab?: Tab; onClose?: () => void } = {}) {
  const [tab, setTab] = useState<Tab>(props.initialTab ?? "migrate");
  const close = () => (props.onClose ? props.onClose() : useApp.setState({ modal: null }));
  return (
    <div className="pdk-tools">
      <div className="seg" role="tablist" style={{ marginBottom: 14, width: "fit-content" }}>
        <button role="tab" aria-selected={tab === "migrate"} className={tab === "migrate" ? "on" : ""} onClick={() => setTab("migrate")}>Migrate project</button>
        <button role="tab" aria-selected={tab === "custom"} className={tab === "custom" ? "on" : ""} onClick={() => setTab("custom")}>Import custom PDK</button>
      </div>
      {tab === "migrate" ? <MigrateTab close={close} /> : <CustomTab close={close} />}
    </div>
  );
}
