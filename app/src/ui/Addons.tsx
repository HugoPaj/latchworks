// On-demand add-ons (core/addons.ts): openEMS and Xyce, downloaded only when wanted. The
// dialog (Help → Add-ons) lists each with its licence, size and state and installs or removes it;
// `AddonInstallPrompt` is the inline offer where a feature needs one (Simulate → Harmonic balance,
// the PEX drawer's EM section). The backend downloads the pinned archive and refuses it unless
// its SHA-256 and size match the pin (src-tauri/src/addons.rs, core/addons-node.ts).

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { formatBytes, type AddonResult, type AddonStatus } from "../../../core/addons.ts";
import { backend } from "../bridge.ts";
import { actions, useApp } from "../store.ts";
import { Icon } from "./Icon.tsx";

// ---------- shared state: one status list, a revision bumped on every install or removal ----------

let rev = 0;
let statuses: AddonStatus[] | null = null;
let dir: string | null = null;
const busy = new Set<string>();
const listeners = new Set<() => void>();
const emit = () => {
  rev++;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));

/** A number that changes whenever an add-on is installed or removed (an effect dependency to detect again). */
export function useAddonsRevision(): number {
  return useSyncExternalStore(subscribe, () => rev);
}

async function refresh(): Promise<void> {
  try {
    const r = await (await backend()).addonsStatus();
    statuses = r.addons;
    dir = r.dir;
  } catch {
    statuses = [];
  }
  emit();
}

function useAddons(): AddonStatus[] | null {
  useSyncExternalStore(subscribe, () => rev);
  useEffect(() => {
    if (statuses === null) void refresh();
  }, []);
  return statuses;
}

async function run(id: string, what: "install" | "remove"): Promise<AddonResult> {
  busy.add(id);
  emit();
  const name = statuses?.find((s) => s.id === id)?.name ?? id;
  if (what === "install") actions.toast(`Downloading ${name}… it is checked against its pinned SHA-256 before anything is unpacked.`);
  let r: AddonResult;
  try {
    const b = await backend();
    r = what === "install" ? await b.installAddon(id) : await b.removeAddon(id);
  } catch (e) {
    r = { ok: false, message: e instanceof Error ? e.message : String(e), fix: "Try again." };
  }
  busy.delete(id);
  await refresh();
  actions.toast(r.fix && !r.ok ? `${r.message} ${r.fix}` : r.message);
  return r;
}

// ---------- the dialog ----------

const envOf = (id: string) => `LATCHWORKS_${id.toUpperCase()}`;

function sourceLabel(s: AddonStatus): string {
  if (!s.program) return "";
  if (s.source === "env") return `Using your own copy (${envOf(s.id)}): ${s.program}`;
  if (s.source === "addon") return `Using the add-on: ${s.program}`;
  if (s.source === "path") return `Using ${s.program} from PATH`;
  return s.program;
}

function Note(props: { tone: "warn" | "bad" | "good"; children: ReactNode; action?: ReactNode }) {
  return (
    <div className={`note ${props.tone}`}>
      <Icon name={props.tone === "good" ? "check" : "help"} size={14} />
      <span className="note-text">{props.children}</span>
      {props.action}
    </div>
  );
}

const ABOUT = "Large programs Latchworks does not ship in every download. Each is fetched from the Latchworks release and checked against the SHA-256 pinned in this build before it is unpacked. A copy you name with its variable, or one on PATH, is used when there is no add-on.";

export function AddonsBody() {
  const list = useAddons();
  if (list === null) return <p className="muted small">Looking for add-ons…</p>;
  if (!list.length) return <Note tone="warn">This build cannot install add-ons. Install openEMS or Xyce yourself and set LATCHWORKS_OPENEMS or LATCHWORKS_XYCE to the program.</Note>;
  return (
    <div className="addons" data-addons="dialog">
      <div className="sec-h" style={{ marginTop: 0 }}>
        <span title={ABOUT}>Programs</span>
        <span className="n">{list.length}</span>
        <span className="spacer" />
        {dir && <span className="addon-dir" title={`Installed in ${dir}`}>{`\u200e${dir}\u200e`}</span>}
      </div>
      <div className="addon-list">
        {list.map((s) => {
          const working = busy.has(s.id);
          const status = s.installed ? `Installed ${s.installedVersion ?? s.version}` : s.program ? "Found" : s.available ? null : "Not published";
          return (
            <div key={s.id} className="addon-row" data-addon={s.id}>
              <div className="addon-main">
                <div className="addon-title">
                  <b title={s.description}>{s.name}</b>
                  <span className="addon-meta">{s.version} · {s.license}</span>
                  {status && <span className={`to-st ${s.installed || s.program ? "good" : "warn"}`}>{status}</span>}
                </div>
                <div className="addon-caps">
                  {s.capabilities.map((c) => <span key={c} className="tag">{c}</span>)}
                  <a className="link" href={s.homepage} target="_blank" rel="noreferrer" title={s.homepage}>Website</a>
                </div>
                {s.program && <div className="addon-program" data-addon-program title={sourceLabel(s)}>{sourceLabel(s)}</div>}
                {s.problem && !s.installed && <Note tone="warn"><span data-addon-problem>{s.problem} {s.fix}</span></Note>}
              </div>
              <div className="addon-actions">
                {s.installed ? (
                  <>
                    <button className="ghost small" disabled={working || !s.available} onClick={() => void run(s.id, "install")}>Reinstall</button>
                    <button className="ghost small" disabled={working} data-addon-remove onClick={() => void run(s.id, "remove")}>Remove</button>
                  </>
                ) : s.available ? (
                  <button className="primary small" disabled={working} data-addon-install onClick={() => void run(s.id, "install")}>
                    {working ? "Installing…" : `Install · ${formatBytes(s.size)}`}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------- the inline offer ----------

/** Offers an add-on where a feature needs it; renders nothing once its program is found. */
export function AddonInstallPrompt({ id, why, onInstalled }: { id: string; why: string; onInstalled?: () => void }) {
  const list = useAddons();
  const [result, setResult] = useState<AddonResult | null>(null);
  const s = list?.find((a) => a.id === id);
  if (!s || s.program) return null;
  const install = async () => {
    const r = await run(id, "install");
    setResult(r);
    if (r.ok) onInstalled?.();
  };
  return (
    <div className="note warn addon-prompt" data-addon-prompt={id}>
      <Icon name="help" size={14} />
      <span className="note-text" title={s.available ? `${s.name} ${s.version}, ${s.license}, ${formatBytes(s.size)}. Or set ${envOf(id)} to your own copy.` : undefined}>
        {s.name} is needed {why}.{" "}
        {s.available ? `Install the add-on, or set ${envOf(id)} to your own copy.` : `${s.problem ?? ""} ${s.fix ?? ""}`}
        {result && !result.ok && <> {result.message} {result.fix}</>}
      </span>
      <button className="ghost small" onClick={() => useApp.setState({ modal: "addons" })}>Add-ons…</button>
      {s.available && (
        <button className="primary small" disabled={busy.has(id)} onClick={() => void install()}>
          {busy.has(id) ? "Installing…" : `Install ${s.name}`}
        </button>
      )}
    </div>
  );
}
