// Start screen, laid out like a desktop CAD backstage: a command rail on the left
// (New, Open, Join, help) and a Start page with new-project tiles, the recent projects
// table and the starter circuits. "New project" is a full page: starting point, process
// (PDK), name and folder.

import { useEffect, useMemo, useState } from "react";
import type { Pdk } from "../../../core/pdk.ts";
import { backend, canBrowseFolders, type PdkInfo } from "../bridge.ts";
import { createTemplateCell, STARTER_TEMPLATES } from "../model/templates.ts";
import type { Cell } from "../model/types.ts";
import { defaultRelay } from "../collab/session.ts";
import type { SimulatorInfo } from "../bridge.ts";
import { actions, forgetRecent, readPref, recents, useApp, writePref, type Recent } from "../store.ts";
import { CellThumb } from "../ui/CellThumb.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Modals } from "../ui/Modals.tsx";

type Page = { kind: "start" } | { kind: "new"; template: string | null; tutorial: boolean } | { kind: "prefs" };

const LAST_PDK = "latchworks.lastPdk";
const BLANK = null;

function lastPdk(): string {
  try {
    return localStorage.getItem(LAST_PDK) ?? "";
  } catch {
    return "";
  }
}

/** The process to preselect: the default from Preferences, else the one used last, else the first installed one. */
function preferredPdk(pdks: PdkInfo[]): Pdk | undefined {
  const installed = pdks.filter((p) => p.installed);
  return (installed.find((p) => p.pdk.id === readPref("defaultPdk")) ?? installed.find((p) => p.pdk.id === lastPdk()) ?? installed[0])?.pdk;
}

/** Every starter circuit built for `pdk`, for the previews. A template that cannot be built is left out. */
function useTemplateCells(pdk: Pdk | undefined): Map<string, Cell> {
  return useMemo(() => {
    const out = new Map<string, Cell>();
    if (!pdk) return out;
    for (const t of STARTER_TEMPLATES) {
      try {
        out.set(t.id, createTemplateCell(t.id, pdk));
      } catch {}
    }
    return out;
  }, [pdk]);
}

function ago(at: number): string {
  const s = (Date.now() - at) / 1000;
  if (s < 60) return "Just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 2 * 86400) return "Yesterday";
  return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function Logo({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden>
      <rect x="1" y="1" width="30" height="30" rx="8" fill="var(--mark)" />
      <path d="M8 16h5m0-6v12m3-12v12m0-9h4v-5m-4 11h4v5" stroke="var(--mark-ink)" strokeWidth="2.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ---------- New project ----------

function NewProject(props: { template: string | null; tutorial: boolean; onCancel: () => void }) {
  const pdks = useApp((s) => s.pdks);
  const [template, setTemplate] = useState<string | null>(props.template);
  const [pdkId, setPdkId] = useState("");
  const [name, setName] = useState(props.tutorial ? "my-first-inverter" : props.template ?? "my-chip");
  const [nameTouched, setNameTouched] = useState(false);
  const [base, setBase] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const pref = readPref("projectsDir");
    if (pref) setBase(pref);
    else void backend().then((b) => b.defaultProjectsDir()).then(setBase);
  }, []);
  useEffect(() => {
    if (!pdkId) setPdkId(preferredPdk(pdks)?.id ?? "");
  }, [pdks, pdkId]);

  const pdk = pdks.find((p) => p.pdk.id === pdkId)?.pdk;
  const cells = useTemplateCells(pdk);
  const chosen = STARTER_TEMPLATES.find((t) => t.id === template);

  const pick = (id: string | null) => {
    setTemplate(id);
    if (!nameTouched && !props.tutorial) setName(id ?? "my-chip");
  };

  const sep = base.includes("\\") ? "\\" : "/";
  const folder = base ? `${base.replace(/[\\/]+$/, "")}${sep}${name.trim().replace(/[^A-Za-z0-9 _-]+/g, "_")}` : "";
  const create = async () => {
    setBusy(true);
    setError("");
    try {
      await actions.createProject(name.trim(), folder, pdkId, { tutorial: props.tutorial, template: template ?? undefined });
      try {
        localStorage.setItem(LAST_PDK, pdkId);
      } catch {}
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  const ready = !busy && !!pdkId && !!name.trim() && !!base;

  return (
    <div className="bs-page new-project">
      <header className="bs-head">
        <h1>{props.tutorial ? "Guided tour" : "New project"}</h1>
        <p className="muted">
          {props.tutorial
            ? "Build an inverter on an empty sheet and simulate it, with each step explained. About five minutes."
            : "Choose a starting point and the process the design targets. The project is an ordinary folder you can put under version control."}
        </p>
      </header>

      <div className={`np-grid${props.tutorial ? " single" : ""}`}>
        {!props.tutorial && (
          <section className="np-col">
            <h4>Start from</h4>
            <div className="np-list" role="listbox" aria-label="Start from">
              <button role="option" aria-selected={template === BLANK} className={`np-item${template === BLANK ? " on" : ""}`} onClick={() => pick(BLANK)}>
                <Icon name="sheet" size={16} />
                <span><b>Blank project</b><small>One empty schematic</small></span>
              </button>
              <div className="np-group">Starter circuits</div>
              {STARTER_TEMPLATES.map((t) => (
                <button key={t.id} role="option" aria-selected={template === t.id} className={`np-item${template === t.id ? " on" : ""}`} onClick={() => pick(t.id)}>
                  <Icon name="schematic" size={16} />
                  <span><b>{t.name}</b><small>{t.category}</small></span>
                </button>
              ))}
            </div>
          </section>
        )}

        <section className="np-col">
          <h4>Process (PDK)</h4>
          {pdks.length === 0 && <p className="muted">Loading the installed processes…</p>}
          <div className="pdk-table" role="radiogroup" aria-label="Process">
            {pdks.map(({ pdk: p, installed }) => {
              const m = p.manifest;
              return (
                <button key={p.id} role="radio" aria-checked={pdkId === p.id} className={`pdk-card${pdkId === p.id ? " on" : ""}`} disabled={!installed} onClick={() => setPdkId(p.id)}>
                  <span className="radio" aria-hidden />
                  <span className="pdk-main">
                    <b>{m.name}</b>
                    <small>{m.foundry} · {m.node} · {p.supplies[p.defaultSupply].nominal} V core</small>
                  </span>
                  {!installed ? <span className="tag">Not installed</span> : m.tapeout.possible ? <span className="tag good">Manufacturable</span> : <span className="tag warn">Simulation only</span>}
                </button>
              );
            })}
          </div>
          {pdk && (
            <div className="pdk-detail">
              <p>{pdk.manifest.summary}</p>
              <ul className="chips">{pdk.manifest.goodFor.map((g) => <li key={g}>{g}</li>)}</ul>
              <p className="muted small">
                {pdk.manifest.tapeout.possible ? <>Shuttles: {pdk.manifest.tapeout.shuttles.map((s) => s.name).join(", ")}.</> : pdk.manifest.tapeout.note} Licence: {pdk.manifest.licence}.
              </p>
            </div>
          )}
        </section>

        {!props.tutorial && (
          <section className="np-col">
            <h4>Preview</h4>
            <div className="np-preview">
              {chosen && pdk && cells.get(chosen.id) ? (
                <>
                  <div className="thumb-frame big"><CellThumb cell={cells.get(chosen.id)!} pdk={pdk} width={300} height={190} /></div>
                  <b>{chosen.name}</b>
                  <p className="muted small">{chosen.description}</p>
                  <p className="small"><span className="muted">Set up for: </span>{chosen.analyses.join(", ")}</p>
                </>
              ) : (
                <>
                  <div className="thumb-frame big empty"><Icon name="sheet" size={28} /></div>
                  <b>Blank project</b>
                  <p className="muted small">Opens one empty schematic called “main”. Add more cells, testbenches and starter circuits from the File menu or the ribbon.</p>
                </>
              )}
            </div>
          </section>
        )}
      </div>

      <footer className="np-foot new-form">
        <label className="field">
          <span className="field-label">Project name</span>
          <span className="field-input"><input value={name} onChange={(e) => (setName(e.target.value), setNameTouched(true))} onKeyDown={(e) => e.key === "Enter" && ready && create()} /></span>
        </label>
        <label className="field grow">
          <span className="field-label">Location</span>
          <span className="field-input">
            <input value={base} onChange={(e) => setBase(e.target.value)} spellCheck={false} />
            {canBrowseFolders && (
              <button className="ghost" onClick={async () => {
                const picked = await (await backend()).pickFolder("Choose where to keep the project", base);
                if (picked) setBase(picked);
              }}>Browse…</button>
            )}
          </span>
          <span className="field-note" title={folder}>Creates {folder || "…"}</span>
        </label>
        <div className="np-actions">
          <button className="ghost" onClick={props.onCancel}>Cancel</button>
          <button className="primary" disabled={!ready} onClick={create}>
            {busy ? "Creating…" : props.tutorial ? "Start the tutorial" : "Create project"}
          </button>
        </div>
      </footer>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

// ---------- Start page ----------

function RecentTable(props: { list: Recent[]; pdks: PdkInfo[]; current: string | null; open: (dir: string) => void; forget: (dir: string) => void }) {
  if (props.list.length === 0) return <p className="muted bs-empty">Projects you create or open appear here.</p>;
  return (
    <div className="recent-table" role="table" aria-label="Recent projects">
      <div className="rt-row rt-head" role="row">
        <span role="columnheader">Name</span>
        <span role="columnheader">Process</span>
        <span role="columnheader">Location</span>
        <span role="columnheader">Opened</span>
        <span />
      </div>
      {props.list.map((r) => (
        <div key={r.dir} className="rt-row" role="row" tabIndex={0} onClick={() => props.open(r.dir)} onKeyDown={(e) => e.key === "Enter" && props.open(r.dir)}>
          <span className="rt-name"><Icon name="folder" size={15} /> <b>{r.name}</b>{r.dir === props.current && <span className="tag accent">Open</span>}</span>
          <span><span className="tag">{props.pdks.find((p) => p.pdk.id === r.pdk)?.pdk.manifest.name ?? r.pdk}</span></span>
          <span className="muted path" title={r.dir}>{`\u200e${r.dir}\u200e`}</span>
          <span className="muted">{r.at ? ago(r.at) : ""}</span>
          <button className="icon small rt-x" title="Remove from this list (the folder is kept)" aria-label={`Remove ${r.name} from recent projects`} onClick={(e) => (e.stopPropagation(), props.forget(r.dir))}>
            <Icon name="close" size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

function StartPage(props: { onNew: (template: string | null) => void; onOpen: () => void; open: (dir: string) => void; error: string }) {
  const pdks = useApp((s) => s.pdks);
  const [list, setList] = useState(recents);
  const current = useApp((s) => s.dir);
  const [path, setPath] = useState("");
  const pdk = preferredPdk(pdks);
  const cells = useTemplateCells(pdk);

  return (
    <div className="bs-page">
      <header className="bs-head">
        <h1>Start</h1>
        <p className="muted">Create a project, open a recent one, or start from a reference circuit.</p>
      </header>

      <section className="bs-section">
        <h2>New</h2>
        <div className="tiles">
          <button className="tile on" onClick={() => props.onNew(BLANK)}>
            <span className="tile-ico"><Icon name="sheet" size={22} /></span>
            <span><b>New project</b><small>Blank, on the process you choose</small></span>
            <kbd>Ctrl+N</kbd>
          </button>
          {canBrowseFolders ? (
            <button className="tile" onClick={props.onOpen}>
              <span className="tile-ico"><Icon name="folder" size={22} /></span>
              <span><b>Open…</b><small>A Latchworks project folder</small></span>
              <kbd>Ctrl+O</kbd>
            </button>
          ) : (
            <div className="tile">
              <span className="tile-ico"><Icon name="folder" size={22} /></span>
              <span className="grow">
                <b>Open</b>
                <span className="field-input"><input placeholder="Project folder path" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === "Enter" && path && props.open(path)} /><button className="ghost" disabled={!path} onClick={() => props.open(path)}>Open</button></span>
              </span>
            </div>
          )}
          <button className="tile" onClick={joinSession}>
            <span className="tile-ico"><Icon name="share" size={22} /></span>
            <span><b>Join live session…</b><small>Edit with someone who sent you a link</small></span>
          </button>
        </div>
        {props.error && <p className="form-error">{props.error}</p>}
      </section>

      <section className="bs-section">
        <h2>Recent</h2>
        <RecentTable list={list} pdks={pdks} current={current} open={props.open} forget={(dir) => (forgetRecent(dir), setList(recents()))} />
      </section>

      <section className="bs-section">
        <div className="bs-section-head">
          <h2>Starter circuits</h2>
          {pdk && <span className="muted small">Built for {pdk.manifest.name}. Pick one to start a project from it, sized for your process and ready to simulate.</span>}
        </div>
        <div className="samples">
          {STARTER_TEMPLATES.map((t) => (
            <button key={t.id} className="sample" onClick={() => props.onNew(t.id)}>
              <div className="thumb-frame">
                {pdk && cells.get(t.id) ? <CellThumb cell={cells.get(t.id)!} pdk={pdk} width={220} height={120} /> : <Icon name="schematic" size={26} />}
              </div>
              <span className="sample-meta">
                <b>{t.name}</b>
                <span className="tag">{t.category}</span>
              </span>
              <small>{t.description}</small>
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

// ---------- Preferences ----------

function PrefRow(props: { label: string; note?: string; children: React.ReactNode }) {
  return (
    <div className="pref-row">
      <div className="pref-label"><b>{props.label}</b>{props.note && <small>{props.note}</small>}</div>
      <div className="pref-control">{props.children}</div>
    </div>
  );
}

function Preferences() {
  const theme = useApp((s) => s.theme);
  const autoRun = useApp((s) => s.autoRun);
  const pdks = useApp((s) => s.pdks);
  const [dir, setDir] = useState(() => readPref("projectsDir"));
  const [fallbackDir, setFallbackDir] = useState("");
  const [pdk, setPdk] = useState(() => readPref("defaultPdk"));
  const [name, setName] = useState(() => localStorage.getItem("latchworks.collab.name") ?? "");
  const [relay, setRelay] = useState(defaultRelay);
  const [sims, setSims] = useState<SimulatorInfo[] | null>(null);
  const [cleared, setCleared] = useState(false);

  useEffect(() => {
    void backend().then(async (b) => {
      setFallbackDir(await b.defaultProjectsDir());
      setSims(await b.listSimulators().catch(() => []));
    });
  }, []);
  const save = (key: string, value: string) => {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch {}
  };

  return (
    <div className="bs-page prefs">
      <header className="bs-head">
        <h1>Preferences</h1>
        <p className="muted">Stored on this computer and applied straight away. Project settings (process corner, analyses, specs) live in each project.</p>
      </header>

      <section className="bs-section pref-group">
        <h2>Appearance</h2>
        <PrefRow label="Theme" note="The schematic, plots and layout follow it.">
          <div className="seg" role="radiogroup" aria-label="Theme">
            <button role="radio" aria-checked={theme === "light"} className={theme === "light" ? "on" : ""} onClick={() => actions.setTheme("light")}>Light</button>
            <button role="radio" aria-checked={theme === "dark"} className={theme === "dark" ? "on" : ""} onClick={() => actions.setTheme("dark")}>Dark</button>
          </div>
        </PrefRow>
      </section>

      <section className="bs-section pref-group">
        <h2>New projects</h2>
        <PrefRow label="Default location" note="Where New project puts its folder. Leave empty for the system default.">
          <span className="field-input">
            <input value={dir} placeholder={fallbackDir} spellCheck={false} onChange={(e) => (setDir(e.target.value), writePref("projectsDir", e.target.value.trim()))} />
            {canBrowseFolders && (
              <button className="ghost" onClick={async () => {
                const picked = await (await backend()).pickFolder("Default folder for new projects", dir || fallbackDir);
                if (picked) (setDir(picked), writePref("projectsDir", picked));
              }}>Browse…</button>
            )}
          </span>
        </PrefRow>
        <PrefRow label="Default process" note="Preselected in New project and used for the starter circuit previews.">
          <span className="field-input">
            <select value={pdk} onChange={(e) => (setPdk(e.target.value), writePref("defaultPdk", e.target.value))}>
              <option value="">The one used last</option>
              {pdks.filter((p) => p.installed).map((p) => <option key={p.pdk.id} value={p.pdk.id}>{p.pdk.manifest.name} · {p.pdk.manifest.node}</option>)}
            </select>
          </span>
        </PrefRow>
      </section>

      <section className="bs-section pref-group">
        <h2>Simulation</h2>
        <PrefRow label="Live simulation" note="Re-run the analyses after every change. Same as Simulate › Live in the ribbon.">
          <label className="check"><input type="checkbox" checked={autoRun} onChange={(e) => useApp.setState({ autoRun: e.target.checked })} /> Re-run after every change</label>
        </PrefRow>
        <PrefRow label="Simulators" note="Pick the engine per cell in Simulate › Setup.">
          {sims === null ? <span className="muted">Looking for simulators…</span> : (
            <ul className="sim-list">
              {sims.map((x) => (
                <li key={x.id}>
                  <span className={`live-dot${x.available ? " ok" : ""}`} />
                  <b>{x.label}</b>
                  <span className="muted" title={x.available ? x.command : x.install}>{x.available ? "Installed" : "Not installed"}{!x.available && x.install ? ` · ${x.install}` : ""}</span>
                </li>
              ))}
            </ul>
          )}
        </PrefRow>
      </section>

      <section className="bs-section pref-group">
        <h2>Live sessions</h2>
        <PrefRow label="Your name" note="Shown next to your pointer when you edit with others.">
          <span className="field-input"><input value={name} placeholder="Guest" onChange={(e) => (setName(e.target.value), save("latchworks.collab.name", e.target.value.trim()))} /></span>
        </PrefRow>
        <PrefRow label="Relay server" note="The relay that carries live sessions. Self-host one from relay/ in the repository.">
          <span className="field-input"><input value={relay} spellCheck={false} placeholder="wss://relay.example.org" onChange={(e) => (setRelay(e.target.value), save("latchworks.collab.relay", e.target.value.trim()))} /></span>
        </PrefRow>
      </section>

      <section className="bs-section pref-group">
        <h2>Privacy</h2>
        <PrefRow label="Recent projects" note="The list on the Start page. Project folders are not touched.">
          <button className="ghost" disabled={cleared} onClick={() => (localStorage.removeItem("latchworks.recent"), setCleared(true))}>{cleared ? "Cleared" : "Clear the list"}</button>
        </PrefRow>
      </section>
    </div>
  );
}

// ---------- Shell ----------

/** Joining a session replaces the open project, so close it first (it is already saved). */
function joinSession() {
  if (useApp.getState().project) actions.closeProject();
  useApp.setState({ modal: "share" });
}

export function Welcome() {
  const [page, setPage] = useState<Page>(() => {
    const b = useApp.getState().backstage;
    return b === "new" ? { kind: "new", template: null, tutorial: false } : b === "prefs" ? { kind: "prefs" } : { kind: "start" };
  });
  const [error, setError] = useState("");
  const bootError = useApp((s) => s.bootError);
  const theme = useApp((s) => s.theme);
  const modal = useApp((s) => s.modal);
  const pdks = useApp((s) => s.pdks);
  const project = useApp((s) => s.project);
  const currentDir = useApp((s) => s.dir);
  const back = () => actions.showBackstage(null);

  const open = async (dir: string) => {
    setError("");
    if (project && dir === currentDir) return back();
    try {
      await actions.openProject(dir);
    } catch (e) {
      setPage({ kind: "start" });
      setError((e as Error).message);
    }
  };
  const browse = async () => {
    if (!canBrowseFolders) return setPage({ kind: "start" });
    const dir = await (await backend()).pickFolder("Open a Latchworks project folder");
    if (dir) await open(dir);
  };
  const newProject = (template: string | null = BLANK) => setPage({ kind: "new", template, tutorial: false });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (useApp.getState().modal) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "n") (e.preventDefault(), newProject());
      else if (mod && e.key.toLowerCase() === "o") (e.preventDefault(), void browse());
      else if (mod && e.key === ",") (e.preventDefault(), setPage({ kind: "prefs" }));
      else if (e.key === "Escape") {
        if (project) back();
        else if (page.kind !== "start") setPage({ kind: "start" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const isNew = page.kind === "new" && !page.tutorial;
  const isTour = page.kind === "new" && page.tutorial;
  const installed = pdks.filter((p) => p.installed).length;

  return (
    <div className={`welcome${project ? " over" : ""}`}>
      <header className="titlebar start-bar">
        <span className="app-mark"><Logo size={20} /></span>
        <b className="app-name">Latchworks</b>
        {project && <span className="muted small">· {project.name}</span>}
        <span className="spacer" />
        <button className="icon" title="Keyboard shortcuts" aria-label="Keyboard shortcuts" onClick={() => useApp.setState({ modal: "shortcuts" })}><Icon name="keyboard" size={17} /></button>
        <button className="icon" title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} aria-label="Theme" onClick={() => actions.setTheme(theme === "dark" ? "light" : "dark")}><Icon name={theme === "dark" ? "sun" : "moon"} /></button>
        <button className="icon" title="About Latchworks" aria-label="About" onClick={() => useApp.setState({ modal: "about" })}><Icon name="help" /></button>
        <span className="tb-version">v{__APP_VERSION__}</span>
      </header>
      <div className="backstage">
        <nav className="bs-rail" aria-label="Start">
          {project && (
            <>
              <button className="bs-item bs-back" onClick={back} title={`Back to ${project.name}`}>
                <span><Icon name="back" size={14} /> Back to <b>{project.name}</b></span>
                <kbd>Esc</kbd>
              </button>
              <hr />
            </>
          )}
          <button className={`bs-item${page.kind === "start" ? " on" : ""}`} onClick={() => setPage({ kind: "start" })}>Start</button>
          <button className={`bs-item${isNew ? " on" : ""}`} onClick={() => newProject()}>New <kbd>Ctrl+N</kbd></button>
          <button className="bs-item" onClick={() => void browse()}>Open <kbd>Ctrl+O</kbd></button>
          <button className="bs-item" onClick={joinSession}>Join live session</button>
          {project && <button className="bs-item" onClick={actions.closeProject}>Close project</button>}
          <hr />
          <button className={`bs-item${page.kind === "prefs" ? " on" : ""}`} onClick={() => setPage({ kind: "prefs" })}>Preferences <kbd>Ctrl+,</kbd></button>
          <button className="bs-item" onClick={() => useApp.setState({ modal: "shortcuts" })}>Keyboard shortcuts</button>
          <button className={`bs-item${isTour ? " on" : ""}`} onClick={() => setPage({ kind: "new", template: null, tutorial: true })}>Guided tour</button>
          <button className="bs-item" onClick={() => useApp.setState({ modal: "about" })}>About and licences</button>
          <span className="spacer" />
          <div className={`bs-status${bootError ? " bad" : ""}`} title={bootError ?? undefined}>
            <span className="live-dot" />
            {bootError ? "Engine did not start" : pdks.length === 0 ? "Starting engine…" : `Engine ready · ${installed} ${installed === 1 ? "process" : "processes"}`}
          </div>
        </nav>
        <main className="bs-main">
          {bootError && <p className="form-error bs-banner">Latchworks could not start its simulation engine: {bootError}. Run <code>npm run setup</code> (or reinstall the app), then restart.</p>}
          {page.kind === "start" ? (
            <StartPage onNew={newProject} onOpen={() => void browse()} open={open} error={error} />
          ) : page.kind === "prefs" ? (
            <Preferences />
          ) : (
            <NewProject key={`${page.template}-${page.tutorial}`} template={page.template} tutorial={page.tutorial} onCancel={() => setPage({ kind: "start" })} />
          )}
        </main>
      </div>
      {/* With a project open, the editor underneath already shows the dialogs. */}
      {modal && !project && <Modals />}
    </div>
  );
}
