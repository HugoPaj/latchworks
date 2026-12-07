// Project actions: booting, theme and toasts, creating, opening, saving and closing projects,
// and bringing in changes other programs made to the project folder.
// Composed into `actions` in store.ts; import them from there, never from this file.

import { backend } from "../bridge.ts";
import { describeEdit, mergeProjects } from "../collab/agent-link.ts";
import { samePath } from "../collab/paths.ts";
import { fromFiles, toFiles } from "../model/files.ts";
import { hydrateLayouts, resetLayoutStore, syncLayoutsFromProject } from "../model/layout-store.ts";
import { resetLayoutViews, resetWaveViewStore } from "../model/wave-view-store.ts";
import { resetDigitalState } from "../ui/digital-bridge.ts";
import { keepActiveTestbenches } from "../model/testbenches.ts";
import { createTemplateCell } from "../../../core/model/templates.ts";
import { defaultSim, uid, type Cell, type Project } from "../../../core/model/types.ts";
import { emptySim, get, set, type BackstagePage, type WorkspaceId } from "./state.ts";
import { clearDerivedCache, pdkOf } from "./derived.ts";
import { remember, runtime, sameFiles, saveNow } from "./persistence.ts";
import { actions } from "../store.ts";
import { consoleProjectKey, resetTclConsole, setTclConsoleProject, tclConsole } from "../desktop-lifecycle.ts";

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
    await actions.closeProject();
    const cell: Cell = opts.template && !tutorial ? createTemplateCell(opts.template, info.pdk) : { id: uid("c"), name: tutorial ? "inverter" : "main", parts: [], wires: [], sim: defaultSim() };
    const project: Project = {
      format: "latchworks.project/0",
      name,
      pdk: { id: info.pdk.id, version: info.pdk.version },
      corner: info.pdk.simulator.ngspice.defaultCorner,
      cells: [cell],
    };
    await b.writeProject(dir, toFiles(project));
    remember(dir, project);
    runtime.onDisk = { dir, project };
    hydrateLayouts(project);
    resetWaveViewStore();
    set({ project, dir, cellId: cell.id, past: [], future: [], selection: { parts: [], wires: [] }, sim: emptySim, traces: [], tool: { type: "select" }, modal: null, tutorial, saveState: "saved", bottomTab: "checks" });
    setTclConsoleProject(consoleProjectKey(dir, project.name));
    if (opts.template && !tutorial) set((s) => ({ viewRequest: { n: s.viewRequest.n + 1 } }));
  },

  async openProject(dir: string) {
    // Reopening the same folder must flush unsaved edits before reading from disk.
    const cur = get();
    if (cur.project && cur.dir && samePath(cur.dir, dir) && (runtime.saveTimer || cur.saveState !== "saved" || runtime.activeSave)) {
      if (runtime.saveTimer) {
        clearTimeout(runtime.saveTimer);
        runtime.saveTimer = null;
      }
      await saveNow();
    }
    const files = await (await backend()).readProject(dir);
    if (!files) throw new Error("That folder does not contain a Latchworks project (no project.json).");
    const project = fromFiles(files);
    if (!pdkOf(project)) throw new Error(`This project uses the PDK "${project.pdk.id}", which is not installed.`);
    await actions.closeProject();
    remember(dir, project);
    runtime.onDisk = { dir, project };
    hydrateLayouts(project);
    resetWaveViewStore();
    set({ project, dir, cellId: project.cells[0].id, past: [], future: [], selection: { parts: [], wires: [] }, sim: emptySim, traces: [], tool: { type: "select" }, modal: null, tutorial: false, saveState: "saved" });
    setTclConsoleProject(consoleProjectKey(dir, project.name));
    set((s) => ({ viewRequest: { n: s.viewRequest.n + 1 } }));
  },

  /** Show a project received from a live session. It has no folder until a copy is saved. */
  async openShared(project: Project) {
    if (!pdkOf(project)) throw new Error(`This session uses the PDK "${project.pdk.id}", which is not installed here.`);
    await actions.closeProject();
    hydrateLayouts(project);
    resetWaveViewStore();
    set({ project, dir: null, cellId: project.cells[0].id, past: [], future: [], selection: { parts: [], wires: [] }, sim: emptySim, traces: [], tool: { type: "select" }, modal: null, tutorial: false, saveState: "saved" });
    setTclConsoleProject(consoleProjectKey(null, project.name));
    set((s) => ({ viewRequest: { n: s.viewRequest.n + 1 } }));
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

  async closeProject(): Promise<void> {
    const hadTimer = runtime.saveTimer !== null;
    if (runtime.saveTimer) {
      clearTimeout(runtime.saveTimer);
      runtime.saveTimer = null;
    }
    const epoch = runtime.projectEpoch;
    const closing = get();
    if (closing.project && closing.dir && (hadTimer || closing.saveState !== "saved" || runtime.activeSave)) {
      if (hadTimer || closing.saveState !== "saved") {
        await saveNow();
      } else if (runtime.activeSave) {
        await runtime.activeSave;
      }
      if (runtime.projectEpoch !== epoch) return;
    }
    if (runtime.saveTimer) {
      clearTimeout(runtime.saveTimer);
      runtime.saveTimer = null;
    }
    if (runtime.runTimer) {
      clearTimeout(runtime.runTimer);
      runtime.runTimer = null;
    }
    if (runtime.activeRun) {
      runtime.activeRun.cancel();
      runtime.activeRun = null;
    }
    runtime.projectEpoch++;
    runtime.onDisk = null;
    clearDerivedCache();
    runtime.loading.clear();
    resetLayoutStore();
    resetWaveViewStore();
    resetLayoutViews();
    resetDigitalState();
    set({
      project: null,
      dir: null,
      cellId: "",
      hierarchyStack: [],
      past: [],
      future: [],
      lastMerge: null,
      selection: { parts: [], wires: [] },
      tool: { type: "select" },
      tutorial: false,
      sim: emptySim,
      traces: [],
      modal: null,
      backstage: null,
      saveState: "saved",
    });
    resetTclConsole();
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
