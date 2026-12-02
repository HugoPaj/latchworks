// On-demand add-ons (core/addons.ts): openEMS and Xyce, downloaded only when wanted. The
// dialog (Help → Add-ons) lists each with its licence, size and state and installs or removes it;
// `AddonInstallPrompt` is the inline offer where a feature needs one (Simulate → Harmonic balance,
// the PEX drawer's EM section). The backend downloads the pinned archive and refuses it unless
// its SHA-256 and size match the pin (src-tauri/src/addons.rs, core/addons-node.ts).

import { useEffect, useState, useSyncExternalStore } from "react";
import { formatBytes, type AddonResult, type AddonStatus } from "../../../core/addons.ts";
import { backend } from "../bridge.ts";
import { actions, useApp } from "../store.ts";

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

export function AddonsBody() {
  const list = useAddons();
  if (list === null) return <p className="muted small">Looking for add-ons…</p>;
  if (!list.length) return <p className="notice">This build cannot install add-ons. Install openEMS or Xyce yourself and set LATCHWORKS_OPENEMS or LATCHWORKS_XYCE to the program.</p>;
  return (
    <div className="addons" data-addons="dialog" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p className="muted small">Large programs Latchworks does not ship in every download. Each is fetched from the Latchworks release, checked against the SHA-256 pinned in this build, and installed{dir ? ` in ${dir}` : ""}. A copy you name with its variable, or one on PATH, is used when there is no add-on.</p>
      {list.map((s) => (
        <div key={s.id} className="si-card" data-addon={s.id}>
          <div className="si-card-head">
            <span>{s.name} <span className="muted small">{s.installed ? `installed ${s.installedVersion ?? s.version}` : s.version}</span></span>
            <span className="muted small">{s.license}</span>
          </div>
          <p className="small" style={{ margin: "4px 0" }}>{s.description}</p>
          <div className="muted small">
            Adds: {s.capabilities.join(", ")} · <a href={s.homepage} target="_blank" rel="noreferrer">{s.homepage.replace(/^https:\/\//, "")}</a>
          </div>
          {s.program && <div className="muted small" data-addon-program>{sourceLabel(s)}</div>}
          {s.problem && !s.installed && <p className="notice small" data-addon-problem>{s.problem} {s.fix}</p>}
          <div className="si-bar">
            {s.installed ? (
              <>
                <button className="ghost small" disabled={busy.has(s.id) || !s.available} onClick={() => void run(s.id, "install")}>Reinstall</button>
                <button className="ghost small" disabled={busy.has(s.id)} data-addon-remove onClick={() => void run(s.id, "remove")}>Remove</button>
              </>
            ) : (
              <button className="primary small" disabled={busy.has(s.id) || !s.available} data-addon-install onClick={() => void run(s.id, "install")}>
                {busy.has(s.id) ? "Installing…" : s.available ? `Install (${formatBytes(s.size)})` : "Not available"}
              </button>
            )}
          </div>
        </div>
      ))}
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
    <div className="notice" data-addon-prompt={id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <span>
        {s.name} is not installed here; it is needed {why}.{" "}
        {s.available ? `Install the ${s.name} add-on (${formatBytes(s.size)}, ${s.license}), or set ${envOf(id)} to your own copy.` : `${s.problem ?? ""} ${s.fix ?? ""}`}
      </span>
      {result && !result.ok && <span className="small">{result.message} {result.fix}</span>}
      <span style={{ display: "flex", gap: 6 }}>
        {s.available && (
          <button className="primary small" disabled={busy.has(id)} onClick={() => void install()}>
            {busy.has(id) ? "Installing…" : `Install ${s.name}`}
          </button>
        )}
        <button className="ghost small" onClick={() => useApp.setState({ modal: "addons" })}>Add-ons…</button>
      </span>
    </div>
  );
}
