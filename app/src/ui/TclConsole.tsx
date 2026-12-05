// The Tcl console, docked under the layout canvas (Ctrl+J, panel toggles, Layout → Edit → Run
// script): one transcript with a command line along its bottom edge, as in Magic's console or
// Cadence's CIW. It runs Tcl with Magic's layout commands (core/tcl-magic.ts) on the open cell's
// layout; each run that changes the layout is one undo step. Scripts are run, not edited: Run
// script picks a .tcl with its inputs, puts them in the console's in-memory folder and sources it.
// Each file a run writes is a transcript row with Save; the Files menu lists the whole folder.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { emptyCell, memoryFs, runMagicScript, type MagicRun } from "../../../core/tcl-magic.ts";
import { backend } from "../bridge.ts";
import { applyEdit, currentLayout, layoutActions } from "../model/layout-store.ts";
import { actions, derived, useApp } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Icon } from "./Icon.tsx";
import "./tcl-console.css";

type Line = { text: string; kind: "in" | "out" | "err"; file?: string };

// One console per window: its folder, history and transcript stay while it is hidden.
const fs = memoryFs();
const inputs = new Set<string>();
const history: string[] = [];
let lines: Line[] = [];
let rev = 0;
const listeners = new Set<() => void>();
const emit = () => {
  rev++;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));
const MAX_LINES = 2000;
/** Set by the console while it is mounted: focuses its command line. */
let focusInput: (() => void) | null = null;

function push(...more: Line[]) {
  lines = [...lines, ...more].slice(-MAX_LINES);
  emit();
}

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

/** Runs Tcl on the open cell's layout; a run that changed it is applied as one undo step. */
export function runConsoleScript(src: string): MagicRun | null {
  const body = src.trim().split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
  const first = (body[0] ?? src.trim().split("\n")[0] ?? "").trim();
  push({ text: body.length <= 1 ? first : `${first}  … ${body.length} lines`, kind: "in" });
  const d = derived();
  const pdk = d?.env.pdk;
  if (!d || !pdk) {
    push({ text: "Open a cell first: the console works on its layout.", kind: "err" });
    return null;
  }
  const start = currentLayout();
  const run = runMagicScript(src, { pdk, cell: start ?? emptyCell(d.cell.name, pdk), fs, maxSteps: 2_000_000 });
  const written = new Set(run.written.map((w) => w.path.replace(/^\/+/, "")));
  for (const o of run.output) {
    const file = /^Wrote (\S+)/.exec(o.text)?.[1]?.replace(/^\/+/, "");
    push({ text: o.text, kind: o.stream === "stderr" ? "err" : "out", ...(file && written.has(file) ? { file } : {}) });
  }
  if (run.result) push({ text: run.result, kind: "out" });
  if (run.error) {
    const at = run.error.line !== undefined ? `line ${run.error.line}` : "the script";
    push({ text: `${run.error.line !== undefined ? `Line ${run.error.line}: ` : ""}${run.error.message}`, kind: "err" });
    push({ text: `Fix ${at}, then run it again.${run.changed ? " What ran before it is applied; Ctrl+Z undoes it." : ""}`, kind: "err" });
  }
  if (run.changed) {
    if (start) applyEdit(() => run.cell, { select: "keep", onError: "toast" });
    else layoutActions.importLayout(run.cell);
  }
  return run;
}

async function saveFile(path: string) {
  const data = fs.files.get(path.replace(/^\/+/, ""));
  if (data === undefined) return;
  const name = path.split("/").pop() || path;
  if (await (await backend()).saveFile(name, data, useApp.getState().dir ?? undefined)) actions.toast(`Saved ${name}.`);
}

function pickFiles(accept: string, then: (files: File[]) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = accept;
  input.multiple = true;
  input.onchange = () => then([...(input.files ?? [])]);
  input.click();
}

async function addToFolder(files: File[]) {
  await Promise.all(files.map(async (f) => {
    fs.files.set(f.name, /\.(gds|gds2|oas)$/i.test(f.name) ? new Uint8Array(await f.arrayBuffer()) : await f.text());
    inputs.add(f.name);
  }));
  emit();
}

/** Picks a .tcl script with its input files (a DEF, ...), puts them in the folder and sources the script. */
export function runScriptFromFile() {
  layoutActions.setConsoleOpen(true);
  pickFiles("", (files) => {
    if (!files.length) return;
    void addToFolder(files).then(() => {
      const script = files.find((f) => /\.(tcl|magic)$/i.test(f.name));
      if (!script) {
        push({ text: `None of ${files.map((f) => f.name).join(", ")} is a .tcl script. Pick the script with its input files.`, kind: "err" });
        return;
      }
      const cmd = `source ${/\s/.test(script.name) ? `{${script.name}}` : script.name}`;
      if (history[history.length - 1] !== cmd) history.push(cmd);
      runConsoleScript(cmd);
      focusInput?.();
    });
  });
}

export function TclConsole() {
  useSyncExternalStore(subscribe, () => rev);
  const [text, setText] = useState("");
  const [at, setAt] = useState<number | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const inRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    focusInput = () => inRef.current?.focus();
    inRef.current?.focus();
    return () => { focusInput = null; };
  }, []);
  // Follow the transcript to its end after each run.
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [rev]);
  // The command line grows with its text, up to about eight lines.
  useEffect(() => {
    const el = inRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
  }, [text]);

  const run = () => {
    const src = text;
    if (!src.trim()) return;
    if (history[history.length - 1] !== src) history.push(src);
    setText("");
    setAt(null);
    runConsoleScript(src);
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
        <button className="icon small" data-tcl="run-script" title="Run a .tcl script: pick it with its input files" onClick={runScriptFromFile}><Icon name="folderOpen" size={15} /></button>
        <button className="icon small" disabled={!lines.length} title={lines.length ? "Clear the output" : "Nothing to clear"} onClick={() => { lines = []; emit(); }}><Icon name="trash" size={15} /></button>
        <button className="x" title="Hide the console" aria-label="Hide the console" onClick={() => layoutActions.setConsoleOpen(false)}>×</button>
      </div>
    </div>
  );
}
