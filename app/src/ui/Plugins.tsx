// Help → Plug-ins (core/plugins.ts; docs/plugins.md): what is installed (the bundled PDKs and
// sign-off tools among them), each marketplace's plug-ins to install or update, adding and
// removing marketplaces, and the add-ons (ui/Addons.tsx) on their own tab. The backends install
// (core/plugins-node.ts; the desktop app through its bundled CLI, src-tauri/src/plugins.rs); what
// the rows say is app/src/model/plugins-view.ts. `startPluginsCheck` tells once, at start, which
// installed plug-ins are off after an update.

import { useEffect, useState, useSyncExternalStore } from "react";
import type { PluginResult, PluginsReport } from "../../../core/plugins.ts";
import { backend, type PluginAction } from "../bridge.ts";
import { addMarketplaceNote, browseRows, installedRows, offNotice, type Tone } from "../model/plugins-view.ts";
import { actions } from "../store.ts";
import { AddonsBody } from "./Addons.tsx";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";

// ---------- shared state ----------

let rev = 0;
let report: PluginsReport | null = null;
let loading = false;
let busy: string | null = null;
const listeners = new Set<() => void>();
const emit = () => {
  rev++;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));

async function load(refresh: boolean): Promise<void> {
  loading = true;
  emit();
  try {
    report = await (await backend()).pluginsStatus(refresh);
  } catch (e) {
    actions.toast(`Could not read the plug-ins: ${e instanceof Error ? e.message : String(e)}`);
  }
  loading = false;
  emit();
}

function usePlugins(): { report: PluginsReport | null; loading: boolean; busy: string | null } {
  useSyncExternalStore(subscribe, () => rev);
  useEffect(() => {
    // Opened: the marketplaces as last read at once, then fetched again.
    if (report === null && !loading) void load(false).then(() => load(true));
  }, []);
  return { report, loading, busy };
}

async function act(action: PluginAction, arg: string, marketplace?: string): Promise<PluginResult[]> {
  busy = `${action}:${arg}`;
  emit();
  let rs: PluginResult[];
  try {
    rs = await (await backend()).pluginAction(action, arg, marketplace);
  } catch (e) {
    rs = [{ ok: false, message: e instanceof Error ? e.message : String(e), fix: "Try again." }];
  }
  busy = null;
  await load(false);
  const bad = rs.find((r) => !r.ok);
  const r = bad ?? rs[rs.length - 1];
  if (r) actions.toast(r.fix && (!r.ok || r.unreviewed) ? `${r.message} ${r.fix}` : r.message);
  // A PDK installed or removed changes the list of packages a project can use.
  if (rs.some((x) => x.ok) && action !== "add-marketplace" && action !== "remove-marketplace") void actions.boot();
  return rs;
}

// ---------- the dialog ----------

const toneClass: Record<Tone, string> = { good: "good", warn: "warn", bad: "bad", muted: "" };

function Tags({ tags }: { tags: string[] }) {
  if (!tags.length) return null;
  return <div className="addon-caps">{tags.map((t) => <span key={t} className="tag">{t}</span>)}</div>;
}

function InstalledTab({ r }: { r: PluginsReport }) {
  const rows = installedRows(r);
  return (
    <div className="addon-list" data-plugins="installed">
      {rows.map((p) => (
        <div key={p.id} className="addon-row" data-plugin={p.id}>
          <div className="addon-main">
            <div className="addon-title">
              <b title={p.title}>{p.name}</b>
              <span className="addon-meta">{p.meta}</span>
              <span className={`to-st ${toneClass[p.tone]}`}>{p.state}</span>
            </div>
            <Tags tags={p.tags} />
            {p.problem && (
              <div className="note warn" data-plugin-problem>
                <Icon name="help" size={14} />
                <span className="note-text">{p.problem}</span>
              </div>
            )}
          </div>
          <div className="addon-actions">
            {p.update && <button className="primary small" disabled={!!busy} data-plugin-update onClick={() => void act("update", p.id)}>Update to {p.update}</button>}
            {p.canRemove && <button className="ghost small" disabled={!!busy} data-plugin-remove onClick={() => void act("remove", p.id)}>Remove</button>}
          </div>
        </div>
      ))}
    </div>
  );
}

function BrowseTab({ r }: { r: PluginsReport }) {
  const [name, setName] = useState(r.marketplaces[0]?.name ?? "");
  const [adding, setAdding] = useState(false);
  const [source, setSource] = useState("");
  const m = r.marketplaces.find((x) => x.name === name) ?? r.marketplaces[0];
  const note = addMarketplaceNote(source);
  const add = async () => {
    const rs = await act("add-marketplace", source.trim());
    if (rs[0]?.ok) {
      setAdding(false);
      setSource("");
      const added = (rs[0] as PluginResult & { marketplace?: string }).marketplace;
      if (added) setName(added);
    }
  };
  return (
    <div data-plugins="browse">
      <div className="sec-h" style={{ marginTop: 0 }}>
        <span>Marketplace</span>
        {r.marketplaces.length > 0 && (
          <Select value={m?.name ?? ""} aria-label="Marketplace" data-plugins-market onChange={(e) => setName(String(e.target.value))}>
            {r.marketplaces.map((x) => <option key={x.name} value={x.name}>{x.name}</option>)}
          </Select>
        )}
        {m && !m.official && <span className="to-st warn" title="Not reviewed by the Latchworks maintainers. Install only what you trust.">Not reviewed</span>}
        <span className="spacer" />
        <button className="ghost small" title="Read the marketplaces again" disabled={loading || !!busy} onClick={() => void load(true)}>{loading ? "Reading…" : "Refresh"}</button>
        {m && <button className="ghost small" disabled={!!busy} title={`Stop listing ${m.name}; installed plug-ins stay`} onClick={() => void act("remove-marketplace", m.name)}>Remove</button>}
        <button className="ghost small" data-plugins-add-market onClick={() => setAdding((a) => !a)}>Add marketplace…</button>
      </div>
      {adding && (
        <div className="plugins-add" data-plugins-add>
          <input type="text" value={source} autoFocus placeholder="https://github.com/owner/repo or a folder" aria-label="Marketplace address" onChange={(e) => setSource(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && source.trim()) void add(); if (e.key === "Escape") { e.stopPropagation(); setAdding(false); } }} />
          <button className="primary small" disabled={!source.trim() || !!busy} onClick={() => void add()}>Add</button>
          {note && (
            <div className="note warn" data-plugins-unreviewed>
              <Icon name="help" size={14} />
              <span className="note-text">{note}</span>
            </div>
          )}
        </div>
      )}
      {!m ? (
        <p className="si-none"><Icon name="help" size={14} /> No marketplace is added.</p>
      ) : (
        <>
          {m.problem && (
            <div className="note warn" data-plugins-market-problem>
              <Icon name="help" size={14} />
              <span className="note-text">{m.problem} {m.fix}</span>
            </div>
          )}
          {m.plugins.length ? (
            <div className="addon-list" data-plugins-market-list={m.name}>
              {browseRows(m).map((p) => (
                <div key={p.id} className="addon-row" data-plugin-offer={p.id}>
                  <div className="addon-main">
                    <div className="addon-title">
                      <b title={p.title || undefined}>{p.name}</b>
                      <span className="addon-meta">{p.meta}</span>
                      {p.state && <span className="to-st good">{p.state}</span>}
                    </div>
                    <Tags tags={p.tags} />
                  </div>
                  <div className="addon-actions">
                    {p.action && (
                      <button className={p.action === "install" ? "primary small" : "ghost small"} disabled={!!busy} data-plugin-install={p.id} onClick={() => void act(p.action!, p.id, m.name)}>
                        {busy === `${p.action}:${p.id}` ? (p.action === "install" ? "Installing…" : "Updating…") : p.action === "install" ? "Install" : "Update"}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            !m.problem && <p className="si-none"><Icon name="help" size={14} /> {loading ? "Reading the marketplace…" : "This marketplace lists no plug-ins."}</p>
          )}
        </>
      )}
    </div>
  );
}

export function PluginsBody({ initialTab }: { initialTab?: "installed" | "browse" | "addons" }) {
  const { report: r } = usePlugins();
  const [tab, setTab] = useState<"installed" | "browse" | "addons">(initialTab ?? "installed");
  const off = r?.installed.filter((p) => !p.enabled).length ?? 0;
  const updates = r ? installedRows(r).filter((p) => p.update).length : 0;
  return (
    <div className="addons plugins" data-plugins="dialog">
      <div className="seg" role="tablist" aria-label="Plug-ins" style={{ marginBottom: 14, width: "fit-content" }}>
        <button role="tab" className={tab === "installed" ? "on" : ""} onClick={() => setTab("installed")}>
          Installed{off + updates ? <span className="si-tab-n" title={`${off} off, ${updates} with an update`}>{off + updates}</span> : null}
        </button>
        <button role="tab" className={tab === "browse" ? "on" : ""} data-plugins-tab="browse" onClick={() => setTab("browse")}>Marketplaces</button>
        <button role="tab" className={tab === "addons" ? "on" : ""} data-plugins-tab="addons" onClick={() => setTab("addons")}>Add-ons</button>
      </div>
      {tab === "addons" ? <AddonsBody /> : !r ? <p className="muted small">Looking for plug-ins…</p> : tab === "installed" ? <InstalledTab r={r} /> : <BrowseTab r={r} />}
    </div>
  );
}

// ---------- at start ----------

const SEEN_KEY = "latchworks.plugins.offNotice";

/** Once per app version and set of off plug-ins: a toast naming what an update turned off. */
export async function startPluginsCheck(): Promise<void> {
  let r: PluginsReport;
  try {
    r = await (await backend()).pluginsStatus(false);
  } catch {
    return;
  }
  let seen: string | null = null;
  try {
    seen = localStorage.getItem(SEEN_KEY);
  } catch {}
  const n = offNotice(r, seen);
  if (!n) return;
  try {
    localStorage.setItem(SEEN_KEY, n.key);
  } catch {}
  report = r;
  emit();
  actions.toast(n.text);
}
