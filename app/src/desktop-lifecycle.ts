// The window's life around the open project: what closing it would lose (the close guard), a
// project folder given on the command line, files dropped on the window, and the Tcl console's
// state kept per project.
//
// The pure parts (closeGuardReason, classifyDrops, consoleSessions) are shared with the tests;
// installDesktopLifecycle wires them into the running app (Tauri or a browser with the dev
// backend). The store is imported lazily, so the project actions can import this file.

import { createTclFolder, type TclFolder } from "./model/tcl-folder.ts";

// ---------- the close guard ----------

export interface CloseGuardInput {
  hasProject: boolean;
  /** The project has a folder on this computer (a live-session guest has none). */
  hasDir: boolean;
  saveState: "saved" | "saving" | "unsaved" | "error";
  /** The labels of jobs that wait or run (Jobs tab). */
  activeJobLabels: readonly string[];
  simRunning: boolean;
  /** The folder, named in the message when changes could not be written to it. */
  dir?: string | null;
}

/**
 * Why closing the window now would lose something, in plain words with what to do; null when it
 * can close. Unsaved changes are flushed before this is asked, so they only count when that failed.
 */
export function closeGuardReason(s: CloseGuardInput): string | null {
  if (!s.hasProject) return null;
  const reasons: string[] = [];
  if (s.hasDir && s.saveState !== "saved") {
    reasons.push(`The latest changes could not be written to ${s.dir ?? "the project folder"}. They are kept for crash recovery and offered when the project opens again; keep the window open to retry saving.`);
  }
  if (!s.hasDir) {
    reasons.push("This project came from a live session and has no folder on this computer. Keep the window open and use Save a copy to keep your own copy.");
  }
  const jobs = s.activeJobLabels;
  if (jobs.length) {
    const shown = jobs.slice(0, 3).join(", ");
    reasons.push(`${jobs.length === 1 ? "A job is" : `${jobs.length} jobs are`} still running (${shown}${jobs.length > 3 ? ", …" : ""}). Closing stops ${jobs.length === 1 ? "it" : "them"}.`);
  } else if (s.simRunning) {
    reasons.push("A simulation is still running. Closing stops it.");
  }
  return reasons.length ? reasons.join("\n\n") : null;
}

/** Resolves with the promise's value, or `fallback` when it takes longer than `ms` or fails. */
export async function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------- dropped files ----------

export interface DropPlan {
  /** A project folder (a dropped folder, or the folder of a dropped project.json). */
  project: string | null;
  /** GDSII or OASIS files: imported as the open cell's layout. */
  gds: string[];
  /** xschem schematics and symbols: imported as cells. */
  xschem: string[];
  /** Anything else, named in the message. */
  other: string[];
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;
const parentOf = (p: string) => {
  const clean = p.replace(/[\\/]+$/, "");
  const i = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return i <= 0 ? (i === 0 ? clean.slice(0, 1) : ".") : clean.slice(0, i);
};

export const isGdsName = (name: string) => /\.(gds|gds2|gdsii|oas|oasis)$/i.test(name);
export const isXschemName = (name: string) => /\.(sch|sym)$/i.test(name);

/**
 * What to do with the dropped paths. A name without an extension is taken as a folder (the
 * desktop drop gives paths only); opening it says so when it holds no project.
 */
export function classifyDrops(paths: readonly string[]): DropPlan {
  const plan: DropPlan = { project: null, gds: [], xschem: [], other: [] };
  for (const p of paths) {
    const name = baseName(p);
    if (/^project\.json$/i.test(name)) plan.project ??= parentOf(p);
    else if (isGdsName(name)) plan.gds.push(p);
    else if (isXschemName(name)) plan.xschem.push(p);
    else if (!/\.[A-Za-z0-9]{1,6}$/.test(name)) plan.project ??= p.replace(/[\\/]+$/, "");
    else plan.other.push(p);
  }
  return plan;
}

// ---------- the Tcl console, per project ----------

export type ConsoleLine = { text: string; kind: "in" | "out" | "err"; file?: string };

export interface ConsoleSession {
  /** The project it belongs to: its folder, or its name for a project without one; "" with none open. */
  key: string;
  fs: TclFolder;
  /** Files the user added (inputs), as opposed to files scripts wrote. */
  inputs: Set<string>;
  history: string[];
  lines: ConsoleLine[];
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const CONSOLE_HISTORY_CAP = 100;
const historyKey = (key: string) => `latchworks.tclHistory:${key}`;

function browserStorage(): KeyValueStore | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The key a project's console state is kept under. */
export const consoleProjectKey = (dir: string | null | undefined, name: string | null | undefined) => dir || name || "";

/**
 * The console's folder, transcript and history, one set per project, so commands and files never
 * leak from one project into the next. Each project's history is also kept on this computer
 * (the last `cap` commands); a store that throws (private window) only loses that.
 */
export function createConsoleSessions(store: KeyValueStore | null = browserStorage(), cap = CONSOLE_HISTORY_CAP) {
  const sessions = new Map<string, ConsoleSession>();
  const listeners = new Set<() => void>();
  let current = open("");
  let rev = 0;

  function readHistory(key: string): string[] {
    if (!key || !store) return [];
    try {
      const v: unknown = JSON.parse(store.getItem(historyKey(key)) ?? "[]");
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(-cap) : [];
    } catch {
      return [];
    }
  }
  function open(key: string): ConsoleSession {
    let s = sessions.get(key);
    if (!s) {
      s = { key, fs: createTclFolder(), inputs: new Set(), history: readHistory(key), lines: [] };
      sessions.set(key, s);
    }
    return s;
  }
  function emit() {
    rev++;
    for (const l of listeners) l();
  }

  return {
    current: () => current,
    rev: () => rev,
    emit,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    /** Switches to the project's console (its own folder, transcript and history). */
    setProject(key: string | null) {
      const next = open(key ?? "");
      if (next === current) return;
      current = next;
      emit();
    },
    /**
     * The current console now belongs to `key` (a project saved into a folder): its folder and
     * transcript move with it, and its history joins what that key already had.
     */
    moveTo(key: string) {
      if (current.key === key) return;
      const saved = readHistory(key);
      sessions.delete(current.key);
      current = { ...current, key, history: [...saved, ...current.history].slice(-cap) };
      sessions.set(key, current);
      if (key && store && current.history.length) {
        try {
          store.setItem(historyKey(key), JSON.stringify(current.history));
        } catch {}
      }
      emit();
    },
    /** Forgets every project's folder and transcript (the saved histories stay) and shows an empty console. */
    reset() {
      sessions.clear();
      current = open("");
      emit();
    },
    /** Adds a command to the current project's history (not twice in a row) and stores it. */
    remember(cmd: string) {
      const h = current.history;
      if (!cmd.trim() || h[h.length - 1] === cmd) return;
      h.push(cmd);
      if (h.length > cap) h.splice(0, h.length - cap);
      if (!current.key || !store) return;
      try {
        store.setItem(historyKey(current.key), JSON.stringify(h));
      } catch {
        /* private window: the history lasts while the window is open */
      }
    },
  };
}

export type ConsoleSessions = ReturnType<typeof createConsoleSessions>;

/** The window's console sessions (ui/TclConsole.tsx shows the current one). */
export const tclConsole: ConsoleSessions = createConsoleSessions();

/** Shows the console of the project with this key (`consoleProjectKey`); null for none. */
export const setTclConsoleProject = (key: string | null) => tclConsole.setProject(key);
/** Empties the console when the project closes. */
export const resetTclConsole = () => tclConsole.reset();

// ---------- the running app ----------

const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let launchStarted = false;

/**
 * Opens the project the window was started with, once, after boot: the `?project=<folder>` of a
 * window opened for a project (a tab torn off into a window of its own), else the folder given on
 * the command line (`latchworks <folder>`).
 */
export async function openLaunchProject(): Promise<void> {
  if (launchStarted) return;
  launchStarted = true;
  const [{ takeLaunchProject, projectFromUrl }, { actions }] = await Promise.all([import("./bridge.ts"), import("./store.ts")]);
  let dir: string | null = typeof window !== "undefined" ? projectFromUrl(window.location.search) : null;
  try {
    dir ??= await takeLaunchProject();
  } catch {
    return;
  }
  if (!dir) return;
  try {
    await actions.openProject(dir);
  } catch (e) {
    actions.toast(`Could not open ${dir}: ${(e as Error).message}`);
  }
}

/**
 * The shown project's guard input, with the other tabs' projects folded in: one whose last save
 * failed, or one from a live session without a folder, keeps the window open too.
 */
export function guardWithOtherTabs(base: CloseGuardInput, tabs: readonly { dir: string | null; saveState: CloseGuardInput["saveState"]; name: string }[], activeDir: string | null): CloseGuardInput {
  const others = tabs.filter((t) => !(t.dir && activeDir && t.dir === activeDir));
  const failed = others.find((t) => t.dir && t.saveState !== "saved");
  const noDir = others.find((t) => !t.dir);
  if (!base.hasProject && others.length) base = { ...base, hasProject: true, hasDir: true, saveState: "saved" };
  if (failed && base.saveState === "saved") base = { ...base, saveState: "error", dir: failed.dir };
  if (noDir && base.hasDir) base = { ...base, hasDir: false };
  return base;
}

async function guardInput(): Promise<CloseGuardInput> {
  const [{ useApp, projectTabs }, { useJobs }, { isActive }] = await Promise.all([import("./store.ts"), import("./jobs-store.ts"), import("./model/jobs.ts")]);
  const s = useApp.getState();
  return guardWithOtherTabs({
    hasProject: !!s.project,
    hasDir: !!s.dir,
    dir: s.dir,
    saveState: s.saveState,
    activeJobLabels: useJobs.getState().jobs.filter(isActive).map((j) => j.label),
    simRunning: s.sim.status === "running",
  }, projectTabs.store.getState().tabs.filter((t) => t.id !== projectTabs.store.getState().activeTabId), s.dir);
}

/** Writes unsaved changes to the project folder, giving up after a while so closing never hangs. */
async function flushBeforeClose(): Promise<void> {
  const { useApp, actions } = await import("./store.ts");
  const s = useApp.getState();
  if (!s.project || !s.dir || s.saveState === "saved") return;
  await settleWithin(actions.flushSave(), 8000, "");
}

/** Saves, then says what quitting now would lose (null when nothing): Restart now on an update asks it. */
export async function quitReason(): Promise<string | null> {
  await flushBeforeClose();
  return closeGuardReason(await guardInput());
}

/** Does what the dropped files ask:open a project, import GDS/OASIS as the layout, import xschem cells. */
export async function handleDrop(paths: readonly string[], read: (path: string) => Promise<Uint8Array | null>): Promise<void> {
  const { useApp, actions, derived } = await import("./store.ts");
  const plan = classifyDrops(paths);
  if (plan.project) {
    try {
      await actions.openProject(plan.project);
    } catch (e) {
      actions.toast(`${(e as Error).message} Drop a Latchworks project folder or its project.json.`);
    }
    return;
  }
  if (!useApp.getState().project && (plan.gds.length || plan.xschem.length)) {
    actions.toast("Open or create a project first, then drop the file on it again.");
    return;
  }
  if (plan.gds.length) {
    const path = plan.gds[0];
    const bytes = await read(path).catch(() => null);
    if (!bytes) return actions.toast(`Could not read ${baseName(path)}. Use Layout → Import GDS instead.`);
    const { openGdsFile } = await import("./ui/GdsImport.tsx");
    actions.setWorkspace("layout");
    openGdsFile(baseName(path), bytes);
    return;
  }
  if (plan.xschem.length) {
    const d = derived();
    if (!d) return actions.toast("Open a cell first, then drop the xschem files again.");
    const bundle: Record<string, string> = {};
    for (const p of plan.xschem) {
      const bytes = await read(p).catch(() => null);
      if (bytes) bundle[baseName(p)] = new TextDecoder().decode(bytes);
    }
    if (!Object.keys(bundle).some(isXschemName)) return actions.toast("Could not read the dropped xschem files. Use File → Import xschem instead.");
    try {
      const { importXschem } = await import("../../core/model/xschem.ts");
      const res = importXschem(bundle, d.env.pdk);
      actions.importCells(res.cells);
      if (res.warnings.length) actions.toast(res.warnings[0]);
    } catch (e) {
      actions.toast(`Could not import the xschem files: ${(e as Error).message}`);
    }
    return;
  }
  if (plan.other.length) actions.toast(`Latchworks opens project folders, GDS/OASIS and xschem files; ${baseName(plan.other[0])} is none of these.`);
}

/**
 * Installs the close guard, the browser's leave warning and the drop handlers. Returns a function
 * that removes them.
 */
export function installDesktopLifecycle(): () => void {
  if (typeof window === "undefined") return () => {};
  const cleanups: (() => void)[] = [];
  let disposed = false;
  // A listener that arrives after removal (React's StrictMode mounts twice) is removed at once.
  const keep = (off: () => void) => (disposed ? off() : cleanups.push(off));
  const body = () => document.body;
  const setDropping = (on: boolean) => body()?.classList.toggle("lw-drop-target", on);

  if (isTauri()) {
    let closing = false;
    void (async () => {
      const [{ getCurrentWindow }, { getCurrentWebview }, { readDroppedFile }] = await Promise.all([import("@tauri-apps/api/window"), import("@tauri-apps/api/webview"), import("./bridge.ts")]);
      const win = getCurrentWindow();
      const offClose = await win.onCloseRequested(async (event) => {
        // The window closes only from here, after saving and asking.
        event.preventDefault();
        if (closing) return;
        closing = true;
        try {
          await flushBeforeClose();
          const reason = closeGuardReason(await guardInput());
          if (reason) {
            const { ask } = await import("@tauri-apps/plugin-dialog");
            const ok = await ask(reason, { title: "Close Latchworks?", kind: "warning", okLabel: "Close anyway", cancelLabel: "Keep open" }).catch(() => window.confirm(`${reason}\n\nClose anyway?`));
            if (!ok) return;
          }
          await win.destroy();
        } catch (e) {
          const { actions } = await import("./store.ts");
          actions.toast(`The window could not close: ${(e as Error).message}`);
        } finally {
          closing = false;
        }
      });
      keep(offClose);
      const offDrop = await getCurrentWebview().onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === "enter" || p.type === "over") setDropping(true);
        else if (p.type === "leave") setDropping(false);
        else if (p.type === "drop") {
          setDropping(false);
          void handleDrop(p.paths, readDroppedFile);
        }
      });
      keep(offDrop);
    })().catch(() => {});
  } else {
    // A browser (the dev backend): warn before leaving with unsaved work or running jobs.
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const app = appSnapshot();
      if (!app) return;
      if (!closeGuardReason(app)) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    cleanups.push(() => window.removeEventListener("beforeunload", onBeforeUnload));
    // The browser gives File objects, not paths: read them here.
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDropping(true);
    };
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDropping(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDropping(false);
      const files = [...(e.dataTransfer?.files ?? [])];
      const byName = new Map(files.map((f) => [f.name, f]));
      // A folder dropped into a browser has no path to open.
      const folders = files.filter((f) => /^project\.json$/i.test(f.name) || (!f.type && !/\.[A-Za-z0-9]{1,6}$/.test(f.name)));
      if (folders.length) {
        void import("./store.ts").then(({ actions }) => actions.toast("A browser cannot open a dropped project: use Open project and pick its folder."));
        return;
      }
      void handleDrop(
        files.filter((f) => !folders.includes(f)).map((f) => f.name),
        async (name) => {
          const f = byName.get(name);
          return f ? new Uint8Array(await f.arrayBuffer()) : null;
        },
      );
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    cleanups.push(() => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    });
    void import("./store.ts").then((m) => (storeRef = m));
    void import("./jobs-store.ts").then((m) => (jobsRef = m));
  }
  return () => {
    disposed = true;
    for (const c of cleanups.splice(0)) c();
    setDropping(false);
  };
}

// beforeunload must answer synchronously: the store modules, once loaded.
let storeRef: typeof import("./store.ts") | null = null;
let jobsRef: typeof import("./jobs-store.ts") | null = null;
function appSnapshot(): CloseGuardInput | null {
  if (!storeRef) return null;
  const s = storeRef.useApp.getState();
  const jobs = jobsRef?.useJobs.getState().jobs ?? [];
  const tabs = storeRef.projectTabs.store.getState();
  return guardWithOtherTabs({
    hasProject: !!s.project,
    hasDir: !!s.dir,
    dir: s.dir,
    saveState: s.saveState,
    activeJobLabels: jobs.filter((j) => j.status === "queued" || j.status === "running").map((j) => j.label),
    simRunning: s.sim.status === "running",
  }, tabs.tabs.filter((t) => t.id !== tabs.activeTabId), s.dir);
}
