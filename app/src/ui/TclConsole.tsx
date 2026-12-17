// The Tcl console, docked under the layout canvas (Ctrl+J, panel toggles, Layout → Edit → Run
// script): one transcript with a command line along its bottom edge, as in Magic's console or
// Cadence's CIW. It runs Tcl with Magic's layout commands (core/tcl-magic.ts) on the open cell's
// layout; each run that changes the layout is one undo step. Scripts are run, not edited: Run
// script picks a .tcl with its inputs, puts them in the console's in-memory folder and sources it.
// Each file a run writes is a transcript row with Save; the Files menu lists the whole folder.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { tclConsole } from "../desktop-lifecycle.ts";
import { backend } from "../bridge.ts";
import { layoutActions } from "../model/layout-store.ts";
import { actions, useApp } from "../store.ts";
import { addToFolder, cancelConsoleRun, listPluginScripts, pickFiles, runConsoleScript, runPluginScript, runScriptFromFile, setConsoleFocus, tclRunning } from "./tcl-console-run.ts";
import type { PluginScript } from "../bridge.ts";
import { scriptGroups } from "../model/plugins-view.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Icon } from "./Icon.tsx";
import "./tcl-console.css";

// The console's folder, history and transcript belong to the open project (desktop-lifecycle.ts
// keeps one set per project, switched by the project actions); they stay while it is hidden.
// Running a script is ui/tcl-console-run.ts (in a worker, one run at a time).
export { resetTclConsole, setTclConsoleProject } from "../desktop-lifecycle.ts";
export { runConsoleScript, runScriptFromFile } from "./tcl-console-run.ts";
const session = () => tclConsole.current();
const emit = () => tclConsole.emit();

/** Whether braces, brackets and quotes balance, so Enter runs the command rather than continuing it. */
export function tclComplete(src: string): boolean {
  let brace = 0, bracket = 0, quote = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") { if (i === src.length - 1) return false; i++; continue; }
    if (quote) { if (c === '"') quote = false; else if (c === "[") bracket++; else if (c === "]") bracket--; continue; }
    if (c === "{") brace++;
    else if (c === "}") brace--;
    else if (brace === 0 && c === '"') quote = true;
    else if (brace === 0 && c === "[") bracket++;
    else if (brace === 0 && c === "]") bracket--;
  }
  return brace <= 0 && bracket <= 0 && !quote;
}

async function saveFile(path: string) {
  const data = session().fs.files.get(path.replace(/^\/+/, ""));
  if (data === undefined) return;
  const name = path.split("/").pop() || path;
  if (await (await backend()).saveFile(name, data, useApp.getState().dir ?? undefined)) actions.toast(`Saved ${name}.`);
}

export function TclConsole() {
  useSyncExternalStore(tclConsole.subscribe, tclConsole.rev);
  const { fs, inputs, history, lines, key } = session();
  const [text, setText] = useState("");
  const [at, setAt] = useState<number | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const inRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    setConsoleFocus(() => inRef.current?.focus());
    inRef.current?.focus();
    return () => setConsoleFocus(null);
  }, []);
  // Follow the transcript to its end after each run.
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [lines]);
  // Another project's console: its history position starts over.
  useEffect(() => {
    setAt(null);
  }, [key]);
  // The command line grows with its text, up to about eight lines.
  useEffect(() => {
    const el = inRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
  }, [text]);

  const busy = tclRunning();
  const [scripts, setScripts] = useState<PluginScript[]>([]);
  useEffect(() => void listPluginScripts().then(setScripts), []);
  const run = () => {
    const src = text;
    // One run at a time: the command stays in the line until the running one ends.
    if (!src.trim() || busy) return;
    tclConsole.remember(src);
    setText("");
    setAt(null);
    void runConsoleScript(src);
  };
  const recall = (step: -1 | 1) => {
    if (!history.length) return;
    const next = at === null ? (step < 0 ? history.length - 1 : null) : at + step;
    if (next === null || next >= history.length) { setAt(null); setText(""); return; }
    const i = Math.max(0, next);
    setAt(i);
    setText(history[i]);
  };
  const outputs = [...fs.files.keys()].filter((p) => !inputs.has(p)).sort();
  const ins = [...fs.files.keys()].filter((p) => inputs.has(p)).sort();
  return (
    <div className="tcl-console" data-tcl="console">
      <div className="tcl-log" ref={logRef} role="log" aria-live="polite" data-tcl="output">
        {!lines.length && <div className="tcl-empty">Type a Tcl command below, or run a script with the folder button.</div>}
        {lines.map((l, i) => (
          <div key={i} className={`tcl-row ${l.kind}`}>
            {l.kind === "in" && <i className="tcl-prompt">%</i>}
            {l.kind === "err" && <Icon name="help" size={12} />}
            <span className="tcl-text">{l.text}</span>
            {l.file && <button className="link" title={`Save ${l.file} to a folder`} onClick={() => void saveFile(l.file!)}>Save</button>}
          </div>
        ))}
        {busy && (
          <div className="tcl-row busy" data-tcl="busy" role="status">
            <span className="tcl-spinner" aria-hidden />
            <span className="tcl-text">Running…</span>
            <button className="link" data-tcl="cancel" title="Stop the script; the layout and the folder stay as they were" onClick={cancelConsoleRun}>Cancel</button>
          </div>
        )}
      </div>
      <div className="tcl-cmd">
        <i className="tcl-prompt">%</i>
        <textarea
          ref={inRef}
          className="tcl-in"
          data-tcl="input"
          aria-label="Tcl command"
          placeholder="Tcl command"
          spellCheck={false}
          rows={1}
          value={text}
          onChange={(e) => { setText(e.target.value); setAt(null); }}
          onKeyDown={(e) => {
            // The panel toggles (Ctrl+B, Ctrl+J, Ctrl+Shift+B) still work from the command line; every
            // other key stays in it, so typing never triggers a layout shortcut.
            if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[bj]$/i.test(e.key)) return;
            e.stopPropagation();
            const el = e.currentTarget;
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey || (!e.shiftKey && tclComplete(text)))) {
              e.preventDefault();
              run();
            } else if (e.key === "ArrowUp" && !el.value.slice(0, el.selectionStart).includes("\n")) {
              e.preventDefault();
              recall(-1);
            } else if (e.key === "ArrowDown" && !el.value.slice(el.selectionEnd).includes("\n")) {
              e.preventDefault();
              recall(1);
            } else if (e.key === "Escape") {
              el.blur();
              (document.querySelector('[data-layout="workspace"]') as HTMLElement | null)?.focus();
            }
          }}
        />
        {fs.files.size > 0 && (
          <Dropdown className="ghost small tcl-files-btn" title="The console's folder" align="right" button={<>Files<span className="si-n">{fs.files.size}</span></>}>
            {(close) => (
              <div data-tcl="files">
                {outputs.map((p) => (
                  <button key={p} className="tcl-file" title={`Save ${p} to a folder`} onClick={() => { close(); void saveFile(p); }}>
                    <span className="tcl-file-name">{p}</span><span className="tcl-file-act">Save</span>
                  </button>
                ))}
                {outputs.length > 0 && ins.length > 0 && <hr />}
                {ins.map((p) => (
                  <div key={p} className="tcl-file input" title={`${p}: an input the script can read`}><span className="tcl-file-name">{p}</span></div>
                ))}
                <hr />
                {outputs.length > 1 && <button onClick={() => { close(); void (async () => { for (const p of outputs) await saveFile(p); })(); }}>Save all</button>}
                <button onClick={() => { close(); pickFiles("", (f) => void addToFolder(f)); }}>Add file</button>
              </div>
            )}
          </Dropdown>
        )}
        {scripts.length > 0 && (
          <Dropdown className="ghost small" title="Scripts your plug-ins provide" align="right" button={<>Plug-in scripts<span className="si-n">{scripts.length}</span></>}>
            {(close) => (
              <div data-tcl="plugin-scripts">
                {scriptGroups(scripts).map((g, i) => (
                  <div key={g.plugin}>
                    {i > 0 && <hr />}
                    <div className="tcl-file input" title={g.label}><span className="tcl-file-name">{g.label}</span></div>
                    {g.scripts.map((s) => (
                      <button key={s.rel} className="tcl-file" disabled={!!busy} title={`Run ${s.rel} from ${g.label}`} data-plugin-script={`${g.plugin}/${s.rel}`} onClick={() => { close(); void runPluginScript({ plugin: g.plugin, rel: s.rel, name: s.name }); }}>
                        <span className="tcl-file-name">{s.name}</span><span className="tcl-file-act">Run</span>
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </Dropdown>
        )}
        <button className="icon small" data-tcl="run-script" disabled={!!busy} title={busy ? "A script is running" : "Run a .tcl script: pick it with its input files"} onClick={runScriptFromFile}><Icon name="folderOpen" size={15} /></button>
        <button className="icon small" disabled={!lines.length} title={lines.length ? "Clear the output" : "Nothing to clear"} onClick={() => { session().lines = []; emit(); }}><Icon name="trash" size={15} /></button>
        <button className="x" title="Hide the console" aria-label="Hide the console" onClick={() => layoutActions.setConsoleOpen(false)}>×</button>
      </div>
    </div>
  );
}
