// The Tcl console (Layout → Edit → Script): runs Tcl with Magic's layout commands
// (core/tcl-magic.ts) on the open cell's layout. Each run that changes the layout is one undo
// step. Files the script reads and writes live in the console's own folder: Add file puts one
// there (a DEF for `def read`, a script for `source`), and every file a script writes is listed
// with a Save button that hands it to the backend's save dialog.

import { useRef, useState, useSyncExternalStore } from "react";
import { emptyCell, memoryFs, runMagicScript, type MagicRun } from "../../../core/tcl-magic.ts";
import { backend } from "../bridge.ts";
import { applyEdit, currentLayout, layoutActions } from "../model/layout-store.ts";
import { actions, derived, useApp } from "../store.ts";
import { Icon } from "./Icon.tsx";
import "./tcl-console.css";

type Line = { text: string; kind: "in" | "out" | "err" | "info" };

// One console per window: its folder, script and output stay while the dialog is closed.
const fs = memoryFs();
let script = "";
let lines: Line[] = [];
let rev = 0;
const listeners = new Set<() => void>();
const emit = () => {
  rev++;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));
const MAX_LINES = 2000;

function push(...more: Line[]) {
  lines = [...lines, ...more].slice(-MAX_LINES);
  emit();
}

/** Runs a script on the open cell's layout; a run that changed it is applied as one undo step. */
export function runConsoleScript(src: string, file?: string): MagicRun | null {
  const d = derived();
  const pdk = d?.env.pdk;
  if (!d || !pdk) {
    push({ text: "Open a cell first: the script works on its layout.", kind: "err" });
    return null;
  }
  const start = currentLayout();
  // Echo a typed command, as a shell does; a whole script is named, not repeated.
  const body = src.trim().split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
  push({ text: `% ${body.length === 1 ? body[0].trim() : file ? `source ${file}` : `script (${body.length} lines)`}`, kind: "in" });
  const run = runMagicScript(src, {
    pdk,
    cell: start ?? emptyCell(d.cell.name, pdk),
    fs,
    ...(file ? { file } : {}),
    maxSteps: 2_000_000,
  });
  for (const o of run.output) push({ text: o.text, kind: o.stream === "stderr" ? "err" : "out" });
  if (run.result) push({ text: run.result, kind: "out" });
  if (run.error) {
    push({ text: `${run.error.line !== undefined ? `Line ${run.error.line}: ` : ""}${run.error.message}`, kind: "err" });
    push({ text: `Fix ${run.error.line !== undefined ? `line ${run.error.line}` : "the script"}, then run it again.${run.changed ? " What ran before it is applied; Ctrl+Z undoes it." : ""}`, kind: "info" });
  }
  if (run.changed) {
    const ok = start ? applyEdit(() => run.cell, { select: "keep", onError: "toast" }) : (layoutActions.importLayout(run.cell), true);
    if (ok && !run.error) push({ text: `Applied to the layout of ${d.cell.name} as one step; Ctrl+Z undoes it.`, kind: "info" });
  }
  return run;
}

async function saveWritten(path: string) {
  const data = fs.files.get(path.replace(/^\/+/, ""));
  if (data === undefined) return;
  const name = path.split("/").pop() || path;
  if (await (await backend()).saveFile(name, data, useApp.getState().dir ?? undefined)) actions.toast(`Saved ${name}.`);
}

function pickFiles(accept: string, multiple: boolean, then: (files: File[]) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = accept;
  input.multiple = multiple;
  input.onchange = () => then([...(input.files ?? [])]);
  input.click();
}

/** The console: docked under the layout canvas (`docked`), or in its own dialog while the cell has no layout. */
export function TclConsoleBody({ docked = false }: { docked?: boolean }) {
  useSyncExternalStore(subscribe, () => rev);
  const [text, setText] = useState(script);
  const outRef = useRef<HTMLDivElement>(null);
  const files = [...fs.files.keys()].sort();
  const run = (src = text, file?: string) => {
    if (!src.trim()) return;
    runConsoleScript(src, file);
    requestAnimationFrame(() => outRef.current?.scrollTo({ top: outRef.current.scrollHeight }));
  };
  const openScript = () =>
    pickFiles(".tcl,.magic,.txt", false, ([f]) => {
      if (!f) return;
      void f.text().then((t) => {
        script = t;
        setText(t);
        fs.files.set(f.name, t);
        emit();
      });
    });
  const addFiles = () =>
    pickFiles("", true, (files) => {
      void Promise.all(files.map(async (f) => fs.files.set(f.name, /\.(gds|gds2|oas)$/i.test(f.name) ? new Uint8Array(await f.arrayBuffer()) : await f.text()))).then(() => {
        push({ text: `Added ${files.map((f) => f.name).join(", ")} to the console's folder.`, kind: "info" });
      });
    });
  const output = (
    <div className="tcl-out" ref={outRef} data-tcl="output" aria-live="polite">
      {lines.length ? lines.map((l, i) => <div key={i} className={`tcl-line ${l.kind}`}>{l.text}</div>) : <div className="tcl-line info">Type Tcl with Magic's layout commands (box, paint, label, port, def read, gds write, ...), then Run.</div>}
    </div>
  );
  const editor = (
    <textarea
      className="tcl-in"
      data-tcl="input"
      aria-label="Tcl script"
      spellCheck={false}
      wrap="off"
      value={text}
      rows={8}
      placeholder={"box 0 0 10um 2um\npaint met1"}
      onChange={(e) => {
        script = e.target.value;
        setText(e.target.value);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          run();
        }
        e.stopPropagation();
      }}
    />
  );
  const fileList = files.length > 0 && (
    <div className="tcl-files" aria-label="Console files">
      {files.map((p) => (
        <div key={p} className="tcl-file">
          <span className="tcl-file-name">{p}</span>
          <button className="ghost small" title={`Save ${p} to a folder`} onClick={() => void saveWritten(p)}>Save</button>
        </div>
      ))}
    </div>
  );
  const buttons = (
    <>
      <button className={docked ? "ghost small" : "ghost"} title="Open a .tcl file into the editor" onClick={openScript}><Icon name="folderOpen" size={14} /> Open script</button>
      <button className={docked ? "ghost small" : "ghost"} title="Put a DEF, GDS or other input in the console's folder" onClick={addFiles}>Add file</button>
      <button className={docked ? "ghost small" : "ghost"} disabled={!lines.length} title={lines.length ? "Clear the output" : "Nothing to clear"} onClick={() => { lines = []; emit(); }}>Clear</button>
      <span className="spacer" />
      <button className={docked ? "primary small" : "primary"} data-tcl="run" disabled={!text.trim()} title={text.trim() ? "Run (Ctrl+Enter)" : "Type a command first"} onClick={() => run()}>Run</button>
    </>
  );
  // Docked under the layout canvas: a header with the actions, then the script, its output and the folder side by side.
  if (docked)
    return (
      <div className="tcl-console docked" data-tcl="console">
        <div className="tcl-head">
          <b>Tcl console</b>
          {buttons}
          <button className="x" title="Hide the console" aria-label="Close console" onClick={() => layoutActions.setConsoleOpen(false)}>×</button>
        </div>
        <div className="tcl-body">
          {editor}
          {output}
          {fileList}
        </div>
      </div>
    );
  return (
    <div className="tcl-console" data-tcl="console">
      {output}
      {editor}
      {files.length > 0 && <div className="sec-h"><span>Files</span><span className="n">{files.length}</span></div>}
      {fileList}
      <div className="dialog-foot">{buttons}</div>
    </div>
  );
}
