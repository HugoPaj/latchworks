// The Share dialog: host or join a live session, the people in it, and saving a copy of a
// session joined from elsewhere. Loaded when it opens (ui/Modals.tsx).

import { useEffect, useState } from "react";
import { backend, hostLocalRelay } from "../bridge.ts";
import { actions, useApp } from "../store.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/Icon.tsx";
import { Avatar, STATUS } from "./Share.tsx";
import { collab, defaultRelay, parseLink, useCollab } from "./session.ts";

function Shell(props: { title: string; children: React.ReactNode }) {
  const close = () => useApp.setState({ modal: null });
  return (
    <Dialog title={props.title} className="share-dialog" onClose={close}>
      {props.children}
    </Dialog>
  );
}

function NameField({ name, setName }: { name: string; setName: (v: string) => void }) {
  return (
    <label className="field">
      <span className="field-label">Your name, as others will see it</span>
      <span className="field-input"><input value={name} maxLength={40} placeholder="Your name" aria-label="Your name" onChange={(e) => setName(e.target.value)} /></span>
    </label>
  );
}

function JoinForm({ name }: { name: string }) {
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const join = async () => {
    setBusy(true);
    setError("");
    try {
      await collab.join(link, name);
      useApp.setState({ modal: null });
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <>
      <label className="field">
        <span className="field-label">Session link</span>
        <span className="field-input">
          <input value={link} spellCheck={false} placeholder="ws://192.168.1.20:5245#room.key" aria-label="Session link" onChange={(e) => (setLink(e.target.value), setError(""))} onKeyDown={(e) => e.key === "Enter" && parseLink(link) && !busy && void join()} />
          <button className="primary small" disabled={!parseLink(link) || busy} onClick={() => void join()}>{busy ? "Joining…" : "Join"}</button>
        </span>
        {error && <span className="field-note bad">{error}</span>}
      </label>
    </>
  );
}

function SaveCopy() {
  const project = useApp((s) => s.project);
  const [dir, setDir] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    void backend().then((b) => b.defaultProjectsDir()).then((base) => {
      const sep = base.includes("\\") ? "\\" : "/";
      const suggested = `${base.replace(/[\\/]+$/, "")}${sep}${(project?.name ?? "shared").replace(/[^A-Za-z0-9 _-]+/g, "_")}`;
      // Only a suggestion: never replace what has been typed meanwhile.
      setDir((typed) => typed || suggested);
    });
  }, []);
  const save = async () => {
    setError("");
    try {
      await actions.saveCopyTo(dir);
      actions.toast("Saved. Changes from everyone are now kept in that folder too.");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <label className="field">
      <span className="field-label">Keep a copy on this computer</span>
      <span className="field-input">
        <input value={dir} spellCheck={false} aria-label="Folder for your copy" onChange={(e) => setDir(e.target.value)} />
        <button className="ghost" onClick={async () => {
          const picked = await (await backend()).pickFolder("Choose a folder for your copy", dir);
          if (picked) setDir(picked);
        }}>Browse…</button>
        <button className="ghost" disabled={!dir} onClick={() => void save()}>Save a copy</button>
      </span>
      <span className={`field-note${error ? " bad" : ""}`}>{error || "You joined someone else's session, so nothing is saved here yet. A copy is an ordinary project folder."}</span>
    </label>
  );
}

export function ShareDialog() {
  const status = useCollab((s) => s.status);
  const link = useCollab((s) => s.link);
  const peers = useCollab((s) => s.peers);
  const me = useCollab((s) => s.me);
  const following = useCollab((s) => s.following);
  const joining = useCollab((s) => s.joining);
  const project = useApp((s) => s.project);
  const dir = useApp((s) => s.dir);
  const [name, setNameState] = useState(me.name === "Guest" ? "" : me.name);
  const [relay, setRelay] = useState(defaultRelay);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [hosting, setHosting] = useState(false);
  const setName = (v: string) => {
    setNameState(v);
    collab.setName(v.trim());
  };

  if (status === "off" || status === "local" || joining) {
    const start = (url = relay) => {
      setError("");
      try {
        collab.start(url, name.trim());
      } catch (e) {
        setError((e as Error).message);
      }
    };
    const host = async () => {
      setHosting(true);
      setError("");
      try {
        const url = await hostLocalRelay();
        setRelay(url);
        start(url);
      } catch (e) {
        setError((e as Error).message);
      }
      setHosting(false);
    };
    return (
      <Shell title={project ? "Edit together" : "Join a live session"}>
        <NameField name={name} setName={setName} />
        {project && (
          <>
            <div className="dialog-foot left">
              <button className="primary" disabled={hosting} title="People on your network join with the link it gives you. Windows may ask to let Latchworks through the firewall." onClick={() => void host()}>{hosting ? "Starting…" : "Host a session from this computer"}</button>
            </div>
            <details>
              <summary className="small">Use another relay (for people outside your network)</summary>
              <label className="field" title="The relay passes edits between people. Anyone can run one: see the relay folder of the Latchworks source.">
                <span className="field-label">Relay address</span>
                <span className="field-input">
                  <input value={relay} spellCheck={false} placeholder="wss://relay.your-lab.org" aria-label="Relay address" onChange={(e) => (setRelay(e.target.value), setError(""))} />
                  <button className="ghost" disabled={!relay.trim()} onClick={() => start()}>Start a session</button>
                </span>
              </label>
            </details>
            {error && <p className="field-note bad">{error}</p>}
            <h4>Or join someone else's</h4>
          </>
        )}
        <JoinForm name={name.trim()} />
      </Shell>
    );
  }

  const cells = project?.cells ?? [];
  const where = (cell: string) => cells.find((c) => c.id === cell)?.name ?? "";
  const copy = () => void navigator.clipboard?.writeText(link).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)));
  return (
    <Shell title="Live session">
      <p className={`share-status ${status}`}><span className="live-dot" aria-hidden /> {STATUS[status]}</p>
      <label className="field">
        <span className="field-label">Link to give to others</span>
        <span className="field-input">
          <input readOnly value={link} spellCheck={false} aria-label="Session link" onFocus={(e) => e.target.select()} />
          <button className="ghost" onClick={copy}>{copied ? "Copied" : "Copy link"}</button>
        </span>
      </label>
      <div className="note warn"><Icon name="help" size={14} /><span className="note-text">Anyone with this link can open and change the project while the session runs. Share it only with people you trust.</span></div>
      <NameField name={name} setName={setName} />
      <h4>People</h4>
      <ul className="people-list" title="Undo and redo take back only your own changes. Simulations run on your own computer; results are not shared.">
        <li>
          <Avatar name={me.name} color={me.color} />
          <b>{me.name}</b> <span className="muted">you</span>
        </li>
        {peers.map((p) => (
          <li key={p.id}>
            <Avatar name={p.name} color={p.color} />
            <b>{p.name}</b>
            {where(p.cell) && <span className="muted">in “{where(p.cell)}”</span>}
            <span className="spacer" />
            <button className={`ghost small${following === p.id ? " on" : ""}`} aria-pressed={following === p.id} onClick={() => collab.follow(following === p.id ? null : p.id)}>{following === p.id ? "Following" : "Follow"}</button>
          </li>
        ))}
        {peers.length === 0 && <li className="muted">Nobody else has joined yet.</li>}
      </ul>
      {!dir && <SaveCopy />}
      <div className="dialog-foot">
        <button className="ghost danger" onClick={() => (collab.leave(), useApp.setState({ modal: null }))}>Leave the session</button>
        <button className="primary" onClick={() => useApp.setState({ modal: null })}>Done</button>
      </div>
    </Shell>
  );
}
