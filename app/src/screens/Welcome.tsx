// Start screen, laid out like a desktop CAD backstage: a command rail on the left
// (New, Open, Join, help) and a Start page with new-project tiles, the recent projects
// table and the starter circuits. "New project" is a full page: starting point, process
// (PDK), name and folder.

import { useEffect, useMemo, useState } from "react";
import type { Pdk } from "../../../core/pdk.ts";
import { backend, type PdkInfo } from "../bridge.ts";
import { createTemplateCell, STARTER_TEMPLATES } from "../../../core/model/templates.ts";
import type { Cell } from "../../../core/model/types.ts";
import { defaultRelay } from "../collab/session.ts";
import type { SimulatorInfo } from "../bridge.ts";
import { panelActions, usePanels } from "../ui/panels.ts";
import { actions, forgetRecent, readPref, recents, useApp, writePref, type Recent } from "../store.ts";
import { CellThumb } from "../ui/CellThumb.tsx";
import { Logo } from "../ui/Logo.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Modals } from "../ui/Modals.tsx";
import { Select } from "../ui/Select.tsx";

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

  const browse = async () => {
    const picked = await (await backend()).pickFolder("Choose where to keep the project", base);
    if (picked) setBase(picked);
  };
  const thumb = chosen && pdk ? cells.get(chosen.id) : undefined;

  return (
    <div className={`bs-page new-project${props.tutorial ? " tour" : ""}`}>
      <header className="bs-head">
        <h1>{props.tutorial ? "Guided tour" : "New project"}</h1>
        <p className="muted">
          {props.tutorial
            ? "Build an inverter on an empty sheet and simulate it, with each step explained. About five minutes."
            : "Pick a starting point and the process your chip is made in."}
        </p>
      </header>

      <div className="np-layout">
        {!props.tutorial && (
          <section className="np-card np-start">
            <h3>Start from</h3>
            <div className="np-body">
              <div className="np-preview">
                <div className="thumb-frame">
                  {thumb && pdk ? <CellThumb cell={thumb} pdk={pdk} width={260} height={120} /> : <Icon name="sheet" size={26} />}
                </div>
                <p className="small muted">{chosen ? chosen.description : "One empty schematic called “main”. Add cells and test benches as you go."}</p>
              </div>
              <div className="np-list" role="listbox" aria-label="Start from">
                <button role="option" aria-selected={template === BLANK} className={`np-item${template === BLANK ? " on" : ""}`} onClick={() => pick(BLANK)}>
                  <Icon name="sheet" size={15} />
                  <span><b>Blank project</b></span>
                </button>
                {STARTER_TEMPLATES.map((t) => (
                  <button key={t.id} role="option" aria-selected={template === t.id} className={`np-item${template === t.id ? " on" : ""}`} onClick={() => pick(t.id)}>
                    <Icon name="schematic" size={15} />
                    <span><b>{t.name}</b></span>
                    <small>{t.category}</small>
                  </button>
                ))}
              </div>
            </div>
          </section>
        )}

        <div className="np-form">
          <section className="np-card">
            <h3>Process</h3>
            <div className="np-body flush">
              {pdks.length === 0 && <p className="muted pad">Loading the installed processes…</p>}
              <div className="pdk-table" role="radiogroup" aria-label="Process">
                {pdks.map(({ pdk: p, installed }) => {
                  const m = p.manifest;
                  const on = pdkId === p.id;
                  return (
                    <button key={p.id} role="radio" aria-checked={on} className={`pdk-card${on ? " on" : ""}`} disabled={!installed} onClick={() => setPdkId(p.id)}>
                      <span className="radio" aria-hidden />
                      <span className="pdk-main">
                        <span className="pdk-title">
                          <b>{m.name}</b>
                          {!installed ? <span className="tag">Not installed</span> : m.tapeout.possible ? <span className="tag">Manufacturable</span> : <span className="tag warn">Simulation only</span>}
                        </span>
                        <small>{m.foundry} · {m.node} · {p.supplies[p.defaultSupply].nominal} V core</small>
                        {on && <span className="pdk-summary">{m.summary}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="np-card">
            <h3>Project</h3>
            <div className="np-body new-form">
              <label className="field">
                <span className="field-label">Name</span>
                <span className="field-input"><input value={name} onChange={(e) => (setName(e.target.value), setNameTouched(true))} onKeyDown={(e) => e.key === "Enter" && ready && create()} /></span>
              </label>
              <label className="field grow">
                <span className="field-label">Location</span>
                <span className="np-location">
                  <Icon name="folder" size={15} />
                  <input value={base} onChange={(e) => setBase(e.target.value)} spellCheck={false} aria-label="Folder that will hold the project" />
                  <button type="button" onClick={() => void browse()}>Browse</button>
                </span>
                <span className="field-note" title={folder}>{folder ? <>Creates <b>{folder}</b></> : "Choose a folder for the project."}</span>
              </label>
            </div>
          </section>

          {error && <p className="form-error">{error}</p>}
          <div className="np-actions">
            <button className="ghost" onClick={props.onCancel}>Cancel</button>
            <button className="primary" disabled={!ready} onClick={create}>
              {busy ? "Creating…" : props.tutorial ? "Start the tutorial" : "Create project"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- Start page ----------

function RecentTable(props: { list: Recent[]; pdks: PdkInfo[]; current: string | null; open: (dir: string) => void; forget: (dir: string) => void }) {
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
  const pdk = preferredPdk(pdks);
  const cells = useTemplateCells(pdk);

  return (
    <div className="bs-page">
      <header className="bs-head start-head">
        <div>
          <h1>Start</h1>
          <p className="muted">Pick up where you left off, or start something new.</p>
        </div>
        <div className="start-actions">
          <button className="ghost" onClick={joinSession}><Icon name="share" size={15} /> Join session</button>
          <button className="ghost" onClick={props.onOpen}><Icon name="folder" size={15} /> Open</button>
          <button className="primary" onClick={() => props.onNew(BLANK)}><Icon name="plus" size={15} /> New project</button>
        </div>
      </header>
      {props.error && <p className="form-error">{props.error}</p>}

      <section className="bs-section">
        <h2>Recent</h2>
        {list.length === 0 ? (
          <div className="start-empty">
            <span className="tile-ico"><Icon name="folder" size={20} /></span>
            <span><b>No projects yet</b><small className="muted">Create one, open a project folder, or start from a circuit below.</small></span>
          </div>
        ) : (
          <RecentTable list={list} pdks={pdks} current={current} open={props.open} forget={(dir) => (forgetRecent(dir), setList(recents()))} />
        )}
      </section>

      <section className="bs-section">
        <div className="bs-section-head">
          <h2>Starter circuits</h2>
          {pdk && <span className="muted small">Sized for {pdk.manifest.name} and ready to simulate.</span>}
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
  const hints = usePanels((s) => s.hints);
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
        <h2>Editor</h2>
        <PrefRow label="Tool hints" note="A line over the sheet explaining the tool in hand: how to place, wire or probe. The guided tour always shows it.">
          <label className="check"><input type="checkbox" checked={hints} onChange={(e) => panelActions.setHints(e.target.checked)} /> Show hints while placing, wiring and probing</label>
        </PrefRow>
      </section>

      <section className="bs-section pref-group">
        <h2>New projects</h2>
        <PrefRow label="Default location" note="Where New project puts its folder. Leave empty for the system default.">
          <span className="field-input">
            <input value={dir} placeholder={fallbackDir} spellCheck={false} onChange={(e) => (setDir(e.target.value), writePref("projectsDir", e.target.value.trim()))} />
            <button className="ghost" onClick={async () => {
              const picked = await (await backend()).pickFolder("Default folder for new projects", dir || fallbackDir);
              if (picked) (setDir(picked), writePref("projectsDir", picked));
            }}>Browse…</button>
          </span>
        </PrefRow>
        <PrefRow label="Default process" note="Preselected in New project and used for the starter circuit previews.">
          <span className="field-input">
            <Select value={pdk} onChange={(e) => (setPdk(e.target.value), writePref("defaultPdk", e.target.value))}>
              <option value="">The one used last</option>
              {pdks.filter((p) => p.installed).map((p) => <option key={p.pdk.id} value={p.pdk.id}>{p.pdk.manifest.name} · {p.pdk.manifest.node}</option>)}
            </Select>
          </span>
        </PrefRow>
      </section>

      <section className="bs-section pref-group">
        <h2>Simulation</h2>
        <PrefRow label="Live simulation" note="Re-run the analyses after every change. Same as Simulate › Live in the ribbon.">
          <label className="check"><input type="checkbox" checked={autoRun} onChange={(e) => useApp.setState({ autoRun: e.target.checked })} /> Re-run after every change</label>
        </PrefRow>
        <PrefRow label="Simulator" note="Comes with Latchworks; nothing to install.">
          {sims === null ? <span className="muted">Looking for simulators…</span> : (
            <ul className="sim-list">
              {sims.filter((x) => x.id === "ngspice").map((x) => (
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

  return (
    <div className={`welcome${project ? " over" : ""}`}>
      <header className="titlebar start-bar">
        <span className="app-mark"><Logo size={20} /></span>
        <b className="app-name">Latchworks</b>
        {project && <span className="muted small">· {project.name}</span>}
        <span className="spacer" />
      </header>
      <div className="backstage">
        <nav className="bs-rail" aria-label="Start">
          {project && (
            <>
              <button className="bs-item bs-back" onClick={back} title={`Back to ${project.name}`}>
                <span><Icon name="back" size={14} /> Back to <b>{project.name}</b></span>
              </button>
              <hr />
            </>
          )}
          <button className={`bs-item${page.kind === "start" || isNew ? " on" : ""}`} onClick={() => setPage({ kind: "start" })}>Start</button>
          {project && <button className="bs-item" onClick={actions.closeProject}>Close project</button>}
          <hr />
          <button className={`bs-item${page.kind === "prefs" ? " on" : ""}`} onClick={() => setPage({ kind: "prefs" })}>Preferences</button>
          <button className={`bs-item${isTour ? " on" : ""}`} onClick={() => setPage({ kind: "new", template: null, tutorial: true })}>Guided tour</button>
          <button className="bs-item" onClick={() => useApp.setState({ modal: "about" })}>About and licences</button>
          <span className="spacer" />
          <div className="bs-version">Latchworks v{__APP_VERSION__}</div>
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
