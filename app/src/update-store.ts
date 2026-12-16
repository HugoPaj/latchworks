// Updates, app side (docs/ecosystem-plan.md, G2): checks on start and once a day, downloads in
// the background and shows the prompt (ui/UpdatePrompt.tsx) once the package is ready. The
// decisions are pure (model/updates.ts); the backend checks, verifies and installs
// (app/src-tauri/src/updater.rs). Only the main window checks; a browser has no updater.

import { create } from "zustand";
import {
  checkDue,
  DEFAULT_UPDATE_SETTINGS,
  FIRST_CHECK_DELAY_MS,
  readUpdateSettings,
  shouldOffer,
  UPDATE_SETTINGS_KEY,
  type OpenProject,
  type UpdateOffer,
  type UpdaterInfo,
  type UpdateSettings,
} from "./model/updates.ts";

type Phase = "idle" | "checking" | "downloading" | "ready" | "notice" | "none" | "error";

interface UpdateState {
  /** Null in a browser, or until the backend answered. */
  info: UpdaterInfo | null;
  settings: UpdateSettings;
  phase: Phase;
  offer: UpdateOffer | null;
  /** The prompt is shown (Later hides it until the next check). */
  prompt: boolean;
  error: string | null;
  busy: boolean;
}

const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function loadSettings(): UpdateSettings {
  try {
    return readUpdateSettings(localStorage.getItem(UPDATE_SETTINGS_KEY));
  } catch {
    return { ...DEFAULT_UPDATE_SETTINGS };
  }
}

export const useUpdates = create<UpdateState>(() => ({ info: null, settings: loadSettings(), phase: "idle", offer: null, prompt: false, error: null, busy: false }));

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/** Changes and keeps the settings; turning updates off drops a waiting prompt. */
export function setUpdateSettings(patch: Partial<UpdateSettings>) {
  const settings = { ...useUpdates.getState().settings, ...patch };
  try {
    localStorage.setItem(UPDATE_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* kept for this run */
  }
  useUpdates.setState({ settings, ...(settings.on ? {} : { prompt: false }) });
}

let started = false;
let timer: ReturnType<typeof setInterval> | null = null;

/** Asks the channel for a newer version and downloads it; `manual` shows the result even when none. */
export async function checkForUpdates(manual = false): Promise<void> {
  const s = useUpdates.getState();
  if (!s.info?.enabled || s.busy) return;
  useUpdates.setState({ busy: true, phase: "checking", error: null });
  try {
    const offer = await invoke<UpdateOffer | null>("check_update", { channel: s.settings.channel });
    setUpdateSettings({ lastCheck: Date.now() });
    const settings = useUpdates.getState().settings;
    if (!offer || (!manual && !shouldOffer(offer, settings))) {
      useUpdates.setState({ phase: "none", offer: null, prompt: false });
      return;
    }
    if (s.info.install !== "self") {
      useUpdates.setState({ phase: "notice", offer, prompt: true });
      return;
    }
    useUpdates.setState({ phase: "downloading", offer });
    await invoke("download_update");
    useUpdates.setState({ phase: "ready", prompt: true });
  } catch (e) {
    useUpdates.setState({ phase: "error", error: `Could not check for updates: ${String((e as Error)?.message ?? e)}. Check the connection, then try again.` });
  } finally {
    useUpdates.setState({ busy: false });
  }
}

/** Learns what this copy can do and starts the checks (on start, then once a day). Main window only. */
export async function startUpdates(): Promise<() => void> {
  if (!isTauri()) return () => {};
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const info = await invoke<UpdaterInfo>("updater_info");
    useUpdates.setState({ info });
    if (getCurrentWindow().label !== "main" || !info.enabled || timer) return () => {};
  } catch {
    return () => {};
  }
  const tick = () => {
    if (checkDue(useUpdates.getState().settings, Date.now(), started)) void checkForUpdates();
    started = true;
  };
  const first = setTimeout(tick, FIRST_CHECK_DELAY_MS);
  // Hourly: a day passes while the app stays open, or the computer wakes after one.
  timer = setInterval(tick, 60 * 60 * 1000);
  return () => {
    clearTimeout(first);
    if (timer) clearInterval(timer);
    timer = null;
  };
}

/** Later: the prompt goes until the next check. */
export function updateLater() {
  useUpdates.setState({ prompt: false });
}

/** Skip this version: never offered again; a newer one is. */
export function skipUpdate() {
  const offer = useUpdates.getState().offer;
  if (offer) setUpdateSettings({ skipped: offer.version });
  useUpdates.setState({ prompt: false });
}

/** Restart now: saves, asks about running jobs, then installs and starts the new version. */
export async function restartToUpdate(): Promise<void> {
  useUpdates.setState({ busy: true, error: null });
  try {
    const { quitReason } = await import("./desktop-lifecycle.ts");
    const reason = await quitReason();
    if (reason) {
      const { ask } = await import("@tauri-apps/plugin-dialog");
      const ok = await ask(reason, { title: "Restart Latchworks?", kind: "warning", okLabel: "Restart anyway", cancelLabel: "Keep open" }).catch(() => window.confirm(`${reason}\n\nRestart anyway?`));
      if (!ok) return;
    }
    await invoke("install_update");
  } catch (e) {
    useUpdates.setState({ error: `Could not install the update: ${String((e as Error)?.message ?? e)}. Try again, or download it from the release page.` });
  } finally {
    useUpdates.setState({ busy: false });
  }
}

/** Opens the offered release's page in the browser. */
export async function openReleasePage() {
  const offer = useUpdates.getState().offer;
  if (!offer) return;
  try {
    await invoke("open_release_page", { version: offer.version });
  } catch (e) {
    useUpdates.setState({ error: String((e as Error)?.message ?? e) });
  }
}

/** The projects open in this window (the shown one and its other tabs), for the pins the prompt names. */
export async function openProjects(): Promise<OpenProject[]> {
  const [{ useApp, projectTabs }] = await Promise.all([import("./store.ts")]);
  const out: OpenProject[] = [];
  const shown = useApp.getState().project;
  if (shown) out.push({ name: shown.name, pins: shown.pins });
  for (const snap of projectTabs.snapshots() as { app?: { project?: { name: string; pins?: OpenProject["pins"] } | null } }[]) {
    const p = snap.app?.project;
    if (p) out.push({ name: p.name, pins: p.pins });
  }
  return out;
}
