// Running Tcl in the layout's console (ui/TclConsole.tsx shows it): the script runs in the Tcl
// worker (model/tcl-worker.ts) on a copy of the open cell's layout and of the console's folder;
// when it ends, the files it wrote join the folder and a run that changed the layout is applied
// as one undo step. One run at a time; Cancel stops it and changes nothing. Kept apart from the
// console's UI so the ribbon's Run script does not load the layout workspace.

import type { MagicRun } from "../../../core/tcl-magic.ts";
import { tclConsole, type ConsoleLine, type ConsoleSession } from "../desktop-lifecycle.ts";
import { applyEdit, currentLayout, layoutActions } from "../model/layout-store.ts";
import { cancelTclRun, folderSnapshot, isCancelled, mergeTclFolder, runTclJob } from "../model/tcl-worker.ts";
import { derived } from "../store.ts";
import { backend, type PluginScript } from "../bridge.ts";

const MAX_LINES = 2000;
/** How many Tcl commands a console run may execute before it stops (a runaway loop). */
export const CONSOLE_MAX_STEPS = 2_000_000;

const session = () => tclConsole.current();

function pushTo(s: ConsoleSession, ...more: ConsoleLine[]) {
  s.lines = [...s.lines, ...more].slice(-MAX_LINES);
  tclConsole.emit();
}

/** Adds lines to the open project's transcript. */
export const pushConsole = (...more: ConsoleLine[]) => pushTo(session(), ...more);

/** The run in flight: its first line, for the busy row, and the console it belongs to. */
let running: { label: string; session: ConsoleSession } | null = null;
/** What the console's busy row says; null when nothing runs. */
export const tclRunning = (): { label: string } | null => running;

// Another project's console (or the project closing) stops the run: its result has nowhere to go.
tclConsole.subscribe(() => {
  if (running && session() !== running.session) cancelTclRun();
});

/** Set by the console while it is mounted: focuses its command line. */
let focusInput: (() => void) | null = null;
export const setConsoleFocus = (fn: (() => void) | null) => void (focusInput = fn);

/** Stops the script that is running; the layout and the folder stay as they were. */
export function cancelConsoleRun() {
  if (running) cancelTclRun();
}

/**
 * Runs Tcl on the open cell's layout, off the main thread; a run that changed it is applied as
 * one undo step. Resolves to the run, or null when nothing ran (no cell, another run in flight,
 * cancelled).
 */
export async function runConsoleScript(src: string): Promise<MagicRun | null> {
  const s = session();
  if (running) {
    pushTo(s, { text: "A script is still running. Wait for it, or cancel it first.", kind: "err" });
    return null;
  }
  const body = src.trim().split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
  const first = (body[0] ?? src.trim().split("\n")[0] ?? "").trim();
  pushTo(s, { text: body.length <= 1 ? first : `${first}  … ${body.length} lines`, kind: "in" });
  const d = derived();
  const pdk = d?.env.pdk;
  if (!d || !pdk) {
    pushTo(s, { text: "Open a cell first: the console works on its layout.", kind: "err" });
    return null;
  }
  const cellId = d.cell.id;
  const start = currentLayout();
  running = { label: first, session: s };
  tclConsole.emit();
  let run: MagicRun;
  try {
    const answer = await runTclJob({ src, pdk, ...(start ? { cell: start } : {}), cellName: d.cell.name, ...folderSnapshot(s.fs), maxSteps: CONSOLE_MAX_STEPS }).promise;
    run = answer.run;
    mergeTclFolder(s.fs, answer);
  } catch (e) {
    pushTo(s, isCancelled(e)
      ? { text: "Cancelled. The layout and the console's folder are as they were.", kind: "err" }
      : { text: `The script could not run: ${(e as Error).message}. Run it again; if it keeps failing, reopen the project.`, kind: "err" });
    return null;
  } finally {
    running = null;
    tclConsole.emit();
  }
  // The layout first, so it is in place when the transcript says what the script drew.
  const sameCell = session() === s && derived()?.cell.id === cellId;
  const unchanged = sameCell && currentLayout() === start;
  if (run.changed) {
    if (!unchanged) {
      pushTo(s, { text: "The layout changed while the script ran, so its edits were not applied. Run it again.", kind: "err" });
    } else if (start) applyEdit(() => run.cell, { select: "keep", onError: "toast" });
    else layoutActions.importLayout(run.cell);
  }
  const written = new Set(run.written.map((w) => w.path.replace(/^\/+/, "")));
  const lines: ConsoleLine[] = [];
  for (const o of run.output) {
    const file = /^Wrote (\S+)/.exec(o.text)?.[1]?.replace(/^\/+/, "");
    lines.push({ text: o.text, kind: o.stream === "stderr" ? "err" : "out", ...(file && written.has(file) ? { file } : {}) });
  }
  if (run.result) lines.push({ text: run.result, kind: "out" });
  if (run.error) {
    const at = run.error.line !== undefined ? `line ${run.error.line}` : "the script";
    lines.push({ text: `${run.error.line !== undefined ? `Line ${run.error.line}: ` : ""}${run.error.message}`, kind: "err" });
    lines.push({ text: `Fix ${at}, then run it again.${run.changed && unchanged ? " What ran before it is applied; Ctrl+Z undoes it." : ""}`, kind: "err" });
  }
  if (lines.length) pushTo(s, ...lines);
  return run;
}

export function pickFiles(accept: string, then: (files: File[]) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = accept;
  input.multiple = true;
  input.onchange = () => then([...(input.files ?? [])]);
  input.click();
}

export async function addToFolder(files: File[]) {
  const s = session();
  await Promise.all(files.map(async (f) => {
    s.fs.files.set(f.name, /\.(gds|gds2|oas)$/i.test(f.name) ? new Uint8Array(await f.arrayBuffer()) : await f.text());
    s.inputs.add(f.name);
  }));
  tclConsole.emit();
}

/** The enabled plug-ins' scripts (read once; a plug-in installed since shows after a reload of the list). */
let pluginScriptList: PluginScript[] | null = null;
export async function listPluginScripts(again = false): Promise<PluginScript[]> {
  if (pluginScriptList && !again) return pluginScriptList;
  try {
    pluginScriptList = await (await backend()).pluginScripts();
  } catch {
    pluginScriptList = [];
  }
  return pluginScriptList;
}

/** Runs a plug-in's script: its text joins the console's folder under its file name and is sourced. */
export async function runPluginScript(s: Pick<PluginScript, "plugin" | "rel" | "name">): Promise<void> {
  layoutActions.setConsoleOpen(true);
  if (running) {
    pushConsole({ text: "A script is still running. Wait for it, or cancel it first.", kind: "err" });
    return;
  }
  let text: string;
  try {
    text = await (await backend()).readPluginScript(s.plugin, s.rel);
  } catch (e) {
    pushConsole({ text: `The plug-in's script ${s.name} could not be read: ${(e as Error).message}. Reinstall the plug-in in Help → Plug-ins.`, kind: "err" });
    return;
  }
  const file = s.rel.replace(/^.*\//, "");
  const con = session();
  con.fs.files.set(file, text);
  con.inputs.add(file);
  tclConsole.emit();
  const cmd = `source ${/\s/.test(file) ? `{${file}}` : file}`;
  tclConsole.remember(cmd);
  await runConsoleScript(cmd);
  focusInput?.();
}

/** Picks a .tcl script with its input files (a DEF, ...), puts them in the folder and sources the script. */
export function runScriptFromFile() {
  layoutActions.setConsoleOpen(true);
  if (running) {
    pushConsole({ text: "A script is still running. Wait for it, or cancel it first.", kind: "err" });
    return;
  }
  pickFiles("", (files) => {
    if (!files.length) return;
    void addToFolder(files).then(async () => {
      const script = files.find((f) => /\.(tcl|magic)$/i.test(f.name));
      if (!script) {
        pushConsole({ text: `None of ${files.map((f) => f.name).join(", ")} is a .tcl script. Pick the script with its input files.`, kind: "err" });
        return;
      }
      const cmd = `source ${/\s/.test(script.name) ? `{${script.name}}` : script.name}`;
      tclConsole.remember(cmd);
      await runConsoleScript(cmd);
      focusInput?.();
    });
  });
}
