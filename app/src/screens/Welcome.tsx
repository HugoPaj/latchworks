// Start screen: recent projects, open, and the new-project flow with the PDK picker.

import { useEffect, useState } from "react";
import { backend, canBrowseFolders } from "../bridge.ts";
import { actions, recents, useApp } from "../store.ts";
import { Icon } from "../ui/Icon.tsx";
import { Modals } from "../ui/Modals.tsx";

const INTENTS = [
  { id: "learning", label: "I'm learning", hint: "Tutorials and courses" },
  { id: "tapeout", label: "I want a real chip", hint: "Affordable manufacturing" },
  { id: "analog", label: "Analog or higher voltage", hint: "3.3 V and 5 V devices" },
];

function NewProject(props: { tutorial: boolean; onBack: () => void }) {
  const pdks = useApp((s) => s.pdks);
  const [intent, setIntent] = useState("learning");
  const [pdkId, setPdkId] = useState("");
  const [name, setName] = useState(props.tutorial ? "my-first-inverter" : "my-chip");
  const [base, setBase] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void backend().then((b) => b.defaultProjectsDir()).then(setBase);
  }, []);
  useEffect(() => {
    const match = pdks.find((p) => p.installed && p.pdk.manifest.intents?.includes(intent)) ?? pdks.find((p) => p.installed);
    if (match) setPdkId(match.pdk.id);
  }, [intent, pdks]);

  const sep = base.includes("\\") ? "\\" : "/";
  const folder = base ? `${base.replace(/[\\/]+$/, "")}${sep}${name.trim().replace(/[^A-Za-z0-9 _-]+/g, "_")}` : "";
  const create = async () => {
    setBusy(true);
    setError("");
    try {
      await actions.createProject(name.trim(), folder, pdkId, props.tutorial);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <div className="welcome-new">
      <button className="link" onClick={props.onBack}><Icon name="back" size={13} /> Back</button>
      <h1>{props.tutorial ? "Your first circuit" : "New project"}</h1>
      <p className="lead">
        {props.tutorial ? "You will build an inverter and simulate it. It takes about five minutes." : "Choose the manufacturing process your design targets."} A process design kit (PDK) describes one factory's transistors.
      </p>
      <div className="intents" role="group" aria-label="What do you want to do?">
        {INTENTS.map((i) => (
          <button key={i.id} className={`intent${intent === i.id ? " on" : ""}`} onClick={() => setIntent(i.id)}>
            <b>{i.label}</b>
            <span>{i.hint}</span>
          </button>
        ))}
      </div>
      <div className="pdk-cards">
        {pdks.map(({ pdk, installed }) => {
          const m = pdk.manifest;
          const fits = m.intents?.includes(intent);
          return (
            <button key={pdk.id} className={`pdk-card${pdkId === pdk.id ? " on" : ""}${fits ? " fits" : ""}`} disabled={!installed} onClick={() => setPdkId(pdk.id)}>
              <div className="pdk-top">
                <h3>{m.name}</h3>
                {fits && <span className="tag accent">Good match</span>}
              </div>
              <p className="pdk-node">{m.foundry} · {m.node} · {pdk.supplies[pdk.defaultSupply].nominal} V</p>
              <p>{m.summary}</p>
              <ul>{m.goodFor.map((g) => <li key={g}>{g}</li>)}</ul>
              <p className={`tapeout ${m.tapeout.possible ? "yes" : "no"}`}>
                <b>{m.tapeout.possible ? "Can be manufactured." : "Teaching only: cannot be manufactured."}</b> {m.tapeout.possible && m.tapeout.shuttles.map((s) => s.name).join(", ")}
              </p>
              {!installed && <p className="muted small">Not installed.</p>}
            </button>
          );
        })}
      </div>
      <div className="new-form">
        <label className="field">
          <span className="field-label">Project name</span>
          <span className="field-input"><input value={name} onChange={(e) => setName(e.target.value)} /></span>
        </label>
        <label className="field grow">
          <span className="field-label">Saved in</span>
          <span className="field-input">
            <input value={base} onChange={(e) => setBase(e.target.value)} spellCheck={false} />
            {canBrowseFolders && (
              <button className="ghost" onClick={async () => {
                const picked = await (await backend()).pickFolder("Choose where to keep the project", base);
                if (picked) setBase(picked);
              }}>Browse…</button>
            )}
          </span>
          <span className="field-note">A normal folder: {folder || "…"}</span>
        </label>
        <button className="primary big" disabled={busy || !pdkId || !name.trim() || !base} onClick={create}>
          {props.tutorial ? "Start the tutorial" : "Create project"}
        </button>
      </div>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

export function Welcome() {
  const [mode, setMode] = useState<"home" | "new" | "tutorial">("home");
  const [error, setError] = useState("");
  const [path, setPath] = useState("");
  const bootError = useApp((s) => s.bootError);
  const theme = useApp((s) => s.theme);
  const list = recents();

  const open = async (dir: string) => {
    setError("");
    try {
      await actions.openProject(dir);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const browse = async () => {
    const dir = await (await backend()).pickFolder("Open a Latchworks project folder");
    if (dir) await open(dir);
  };

  if (mode !== "home") return <div className="welcome"><NewProject tutorial={mode === "tutorial"} onBack={() => setMode("home")} /></div>;
  return (
    <div className="welcome">
      <div className="welcome-home">
        <div className="brand">
          <div className="logo" aria-hidden>
            <svg viewBox="0 0 32 32" width="40" height="40"><rect x="1" y="1" width="30" height="30" rx="8" fill="var(--accent)" /><path d="M8 16h5m0-6v12m3-12v12m0-9h4v-5m-4 11h4v5" stroke="#fff" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </div>
          <div>
            <h1>Latchworks</h1>
            <p className="lead">Integrated-circuit design for open-source PDKs. Schematic, checks, simulation and waveforms in one place.</p>
          </div>
          <button className="icon theme" title="Switch theme" onClick={() => actions.setTheme(theme === "dark" ? "light" : "dark")}><Icon name={theme === "dark" ? "sun" : "moon"} /></button>
        </div>
        {bootError && <p className="form-error">Latchworks could not start its engine: {bootError}</p>}
        <div className="start-cards">
          <button className="start primary-card" onClick={() => setMode("new")}>
            <b>New project</b>
            <span>Pick a process and start a design.</span>
          </button>
          {canBrowseFolders ? (
            <button className="start" onClick={browse}>
              <b>Open a project</b>
              <span>Choose a project folder on this computer.</span>
            </button>
          ) : (
            <div className="start">
              <b>Open a project</b>
              <span className="field-input"><input placeholder="Folder path" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === "Enter" && path && open(path)} /><button className="ghost" disabled={!path} onClick={() => open(path)}>Open</button></span>
            </div>
          )}
          <button className="start" onClick={() => setMode("tutorial")}>
            <b>Take the guided tour</b>
            <span>New here? Build and simulate an inverter in five minutes.</span>
          </button>
          <button className="start" onClick={() => useApp.setState({ modal: "share" })}>
            <b>Join a live session</b>
            <span>Edit a project together with someone who sent you a link.</span>
          </button>
        </div>
        {error && <p className="form-error">{error}</p>}
        {list.length > 0 && (
          <section className="recents">
            <h4>Recent</h4>
            {list.map((r) => (
              <button key={r.dir} className="recent" onClick={() => open(r.dir)}>
                <b>{r.name}</b>
                <span className="tag">{r.pdk}</span>
                <span className="muted path">{r.dir}</span>
              </button>
            ))}
          </section>
        )}
        <p className="welcome-foot"><button className="link" onClick={() => useApp.setState({ modal: "about" })}>About and licences</button></p>
      </div>
      <Modals />
    </div>
  );
}
