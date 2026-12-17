// Project actions: booting, theme and toasts, creating, opening, saving and closing projects,
// and bringing in changes other programs made to the project folder.
// Composed into `actions` in store.ts; import them from there, never from this file.

import { backend } from "../bridge.ts";
import { describeEdit, mergeProjects } from "../collab/agent-link.ts";
import { samePath } from "../collab/paths.ts";
import { fromFiles, readProjectFiles, toFiles } from "../model/files.ts";
import { syncLayoutsFromProject } from "../model/layout-store.ts";
import { keepActiveTestbenches } from "../model/testbenches.ts";
import { createTemplateCell } from "../../../core/model/templates.ts";
import { defaultSim, uid, type Cell, type Project } from "../../../core/model/types.ts";
import { get, set, type BackstagePage, type WorkspaceId } from "./state.ts";
import { pdkOf } from "./derived.ts";
import { remember, rememberBackup, runtime, sameFiles, saveNow } from "./persistence.ts";
import { pinProblems, type RunningVersions } from "../../../core/version-pins.ts";
import { actions } from "../store.ts";
import { consoleProjectKey, tclConsole } from "../desktop-lifecycle.ts";
import { flushSession, startSession } from "./project-session.ts";
import { missingPdkMessage } from "../../../core/plugins.ts";
import { projectTabs } from "./project-tabs-window.ts";

export const projectActions = {
  async boot() {
    try {
      set({ pdks: await (await backend()).listPdks(), bootError: null });
    } catch (e) {
      set({ bootError: (e as Error).message });
    }
  },

  setWorkspace(workspace: WorkspaceId) {
    set({ workspace });
  },

  setTheme(theme: "light" | "dark") {
    try {
      localStorage.setItem("latchworks.theme", theme);
    } catch {}
    // Before any component redraws, so canvases read the new colours.
    document.documentElement.dataset.theme = theme;
    set({ theme });
  },

  toast(message: string | null) {
    set({ toast: message });
    if (message) setTimeout(() => get().toast === message && set({ toast: null }), 4500);
  },

  /** A new project in `dir`. `template` starts it from a starter circuit; `tutorial` from an empty "inverter" sheet with the guided tour. */
  async createProject(name: string, dir: string, pdkId: string, opts: { tutorial?: boolean; template?: string } = {}) {
    const tutorial = !!opts.tutorial;
    const info = get().pdks.find((p) => p.pdk.id === pdkId);
    if (!info) throw new Error("Pick a process (PDK) first.");
    const b = await backend();
    if (await b.readProject(dir)) throw new Error("That folder already contains a project. Choose another folder or open it instead.");
    const cell: Cell = opts.template && !tutorial ? createTemplateCell(opts.template, info.pdk) : { id: uid("c"), name: tutorial ? "inverter" : "main", parts: [], wires: [], sim: defaultSim() };
    const project: Project = {
      format: "latchworks.project/0",
      name,
      pdk: { id: info.pdk.id, version: info.pdk.version },
      corner: info.pdk.simulator.ngspice.defaultCorner,
      cells: [cell],
    };
    await b.writeProject(dir, toFiles(project));
    // The project shown so far stays open in its tab; the new one gets a tab of its own.
    if (!(await projectTabs.stashForNew())) return;
    remember(dir, project);
    startSession(project, dir, { tutorial, bottomTab: "checks" });
    if (opts.template && !tutorial) set((s) => ({ viewRequest: { n: s.viewRequest.n + 1 } }));
  },

  /**
   * Opens the project in `dir` in a tab of its own (the shown project stays open in its tab). A
   * project already open in a tab of this window is shown; the shown one is read again from its
   * folder after its unsaved edits are written.
   */
  async openProject(dir: string) {
    if (await projectTabs.showIfOpen(dir)) return;
    const cur = get();
    const same = !!cur.project && !!cur.dir && samePath(cur.dir, dir);
    // Reopening the same folder must flush unsaved edits before reading from disk.
    if (same && (runtime.saveTimer || cur.saveState !== "saved" || runtime.activeSave)) {
      if (runtime.saveTimer) {
        clearTimeout(runtime.saveTimer);
        runtime.saveTimer = null;
      }
      await saveNow();
    }
    const files = await (await backend()).readProject(dir);
    if (!files) throw new Error("That folder does not contain a Latchworks project (no project.json).");
    // An older format is migrated in memory; its first save keeps the old files (core/model/project-format.ts).
    const read = readProjectFiles(files);
    const project = read.project;
    if (!pdkOf(project)) throw new Error(await missingPdkText(project.pdk.id));
    // Another call may have opened this folder while we were reading it from disk.
    if (await projectTabs.showIfOpen(dir)) return;
    const now = get();
    const nowSame = !!now.project && !!now.dir && samePath(now.dir, dir);
    if (nowSame) {
      if (!(await flushSession())) return;
    } else if (!(await projectTabs.stashForNew())) return;
    remember(dir, project);
    rememberBackup(dir, read.backup, read.migration?.from);
    startSession(project, dir);
    pinsWarning(project);
  },

  /** Show a project received from a live session. It has no folder until a copy is saved. */
  async openShared(project: Project) {
    if (!pdkOf(project)) throw new Error(await missingPdkText(project.pdk.id));
    if (!(await projectTabs.stashForNew())) return;
    startSession(project, null);
  },

  /** Write the project into a folder of one's own and keep saving there. */
  async saveCopyTo(dir: string) {
    const project = get().project;
    if (!project) return;
    const b = await backend();
    if (await b.readProject(dir)) throw new Error("That folder already contains a project. Choose another folder.");
    await b.writeProject(dir, toFiles(project));
    remember(dir, project);
    runtime.onDisk = { dir, project };
    set({ dir, saveState: "saved" });
    // The console keeps its transcript and files under the project's new folder.
    tclConsole.moveTo(consoleProjectKey(dir, project.name));
  },

  /** Write the open project to its folder now; says in plain words what happened. */
  async flushSave(): Promise<string> {
    const { project, dir } = get();
    if (!project) return "No project is open, so there is nothing to save.";
    if (!dir) return "This project has no folder yet (it came from a live session). Reload the window and use Save a copy.";
    if (runtime.saveTimer) clearTimeout(runtime.saveTimer);
    runtime.saveTimer = null;
    await saveNow();
    return get().saveState === "saved" ? `Saved ${project.name} to ${dir}. You can reload the window now.` : `Could not save to ${dir}. Copy the error details; unsaved changes are offered for recovery when the project opens again.`;
  },

  /** Show the start screen over the open project; `null` goes back to the project. */
  showBackstage(page: BackstagePage | null = "start") {
    set({ backstage: page, modal: null });
  },

  /**
   * Closes the shown project's tab after writing its unsaved edits: the next tab's project is
   * shown, or the start screen when it was the last.
   */
  async closeProject(): Promise<void> {
    await projectTabs.closeActive();
  },

  /**
   * Another program (an AI agent working on the folder, git, an editor) changed the open
   * project's files: bring them in. Unsaved edits made here are merged with them, never
   * dropped; the update is one undo step.
   */
  async reloadFromDisk(changedDir?: string) {
    const epoch = runtime.projectEpoch;
    const { project, dir } = get();
    if (!project || !dir || (changedDir && !samePath(changedDir, dir))) return;
    let disk: Project;
    try {
      const files = await (await backend()).readProject(dir);
      if (!files) return;
      disk = fromFiles(files);
    } catch (e) {
      if (runtime.projectEpoch !== epoch) return;
      actions.toast(`The project folder changed, but it could not be read: ${(e as Error).message}`);
      return;
    }
    if (runtime.projectEpoch !== epoch) return;
    const now = get();
    if (now.dir !== dir || !now.project) return;
    const base = runtime.onDisk?.dir === dir ? runtime.onDisk.project : null;
    runtime.onDisk = { dir, project: disk };
    if (base && sameFiles(base, disk)) return;
    const ours = now.project;
    const unsaved = !base || !sameFiles(base, ours);
    // Each cell keeps showing the testbench it showed (that choice is not in the files).
    const next = keepActiveTestbenches(base && unsaved ? mergeProjects(base, ours, disk) : disk, ours);
    if (sameFiles(next, ours)) return;
    if (!next.cells.length) return;
    // Review mode (collab/session.ts) holds the change as a proposal instead of applying it.
    if (runtime.outsideChange?.({ ours, next, summary: describeEdit(ours, next) })) return;
    actions.editProject(() => next);
    syncLayoutsFromProject(next);
    if (!next.cells.some((c) => c.id === get().cellId)) set({ cellId: next.cells[0].id, selection: { parts: [], wires: [] } });
    actions.toast(`Updated from the project folder (changed outside the app): ${describeEdit(ours, next)}.${unsaved && base ? " Merged with your unsaved changes." : ""} Ctrl+Z undoes it.`);
  },
};

/**
 * A project pinned to versions (core/version-pins.ts) that differ from what runs here: one toast
 * naming the first difference. The simulators and programs are asked for only when pinned.
 */
function pinsWarning(project: Project) {
  const pins = project.pins;
  if (!pins) return;
  const epoch = runtime.projectEpoch;
  void (async () => {
    const b = await backend();
    const running: RunningVersions = { app: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev", pdkVersion: pdkOf(project)?.version };
    if (pins.simulators) running.simulators = Object.fromEntries((await b.listSimulators().catch(() => [])).map((x) => [x.id, x.available ? (x.version ?? null) : null]));
    if (pins.tools) running.tools = Object.fromEntries(Object.values(await b.detectPhysicalTools().catch(() => ({}))).map((x) => [x.name, x.available ? x.version : null]));
    const problems = pinProblems(project, running);
    if (!problems.length || runtime.projectEpoch !== epoch) return;
    actions.toast(`${problems[0].title}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ""} ${problems[0].fix}`);
  })().catch(() => {});
}

/**
 * Why a project's PDK is missing and what to do (`missingPdkMessage` over the backends' plug-in
 * report: the plug-in that provides it, or one that is off), with Plug-ins opened to do it.
 */
async function missingPdkText(pdkId: string): Promise<string> {
  try {
    const r = await (await backend()).pluginsStatus(false);
    const m = missingPdkMessage(pdkId, r.marketplaces, r.installed);
    set({ modal: "plugins" });
    return `${m.message} ${m.fix}`;
  } catch {
    return `This project uses the PDK "${pdkId}", which is not installed. Install its plug-in in Help → Plug-ins.`;
  }
}
