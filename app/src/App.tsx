import { useEffect, useLayoutEffect, useRef } from "react";
import { Editor } from "./screens/Editor.tsx";
import { Welcome } from "./screens/Welcome.tsx";
import { FolderPicker } from "./ui/FolderPicker.tsx";
import { PanelBoundary } from "./ui/ErrorBoundary.tsx";
import { RecoveryPrompt } from "./ui/RecoveryPrompt.tsx";
import { UpdatePrompt } from "./ui/UpdatePrompt.tsx";
import { startUpdates } from "./update-store.ts";
import { actions, projectTabs, useApp } from "./store.ts";
import { startWindowBus } from "./window-bus.ts";
import { installDesktopLifecycle, openLaunchProject } from "./desktop-lifecycle.ts";
import "./ui/ergonomics.css";

export function App() {
  const project = useApp((s) => s.project);
  const theme = useApp((s) => s.theme);
  const toast = useApp((s) => s.toast);
  const backstage = useApp((s) => s.backstage);
  // After the PDKs are listed, a project folder given on the command line opens.
  useEffect(() => void actions.boot().then(openLaunchProject), []);
  // Plug-ins an app update left behind are off: said once (ui/Plugins.tsx).
  useEffect(() => void import("./ui/Plugins.tsx").then((m) => m.startPluginsCheck()).catch(() => {}), []);
  // The close guard (save, then ask about running jobs or a live session), the browser's leave
  // warning, and dropped project folders, GDS/OASIS and xschem files.
  useEffect(() => installDesktopLifecycle(), []);
  // Updates: on start and once a day, in the main window of the desktop app (update-store.ts).
  useEffect(() => {
    let stop: (() => void) | null = null;
    let gone = false;
    void startUpdates().then((off) => (gone ? off() : (stop = off)));
    return () => {
      gone = true;
      stop?.();
    };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  // Other Latchworks windows learn which projects this one shows, and can hand it one.
  useEffect(() => {
    let off: (() => void) | null = null;
    let gone = false;
    void startWindowBus({
      describe: () => ({ title: document.title, projects: projectTabs.store.getState().tabs.map((t) => ({ dir: t.dir, name: t.name })) }),
      subscribe: (fn) => projectTabs.store.subscribe(fn),
      adopt: (dir) => actions.openProject(dir),
      focus: () => void focusThisWindow(),
    }).then((stop) => (gone ? stop() : (off = stop)));
    return () => {
      gone = true;
      off?.();
    };
  }, []);
  // The window's title names the project it shows (the OS window list, Alt+Tab).
  useEffect(() => {
    document.title = project ? `${project.name} — Latchworks` : "Latchworks";
  }, [project?.name]);
  return (
    <>
      {project && <Editor />}
      {(!project || backstage) && <PanelBoundary panel="start" label="start screen"><Welcome /></PanelBoundary>}
      <PanelBoundary panel="folder-picker" label="folder picker"><FolderPicker /></PanelBoundary>
      <PanelBoundary panel="recovery" label="crash recovery" className="panel-crash-float"><RecoveryPrompt /></PanelBoundary>
      <PanelBoundary panel="update" label="update prompt" className="panel-crash-float"><UpdatePrompt /></PanelBoundary>
      {toast && <Toast text={toast} />}
    </>
  );
}

/** Brings this window to the front (another window handed it a project). */
async function focusThisWindow() {
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setFocus();
      return;
    } catch {
      /* fall through */
    }
  }
  window.focus();
}

// The drawing areas a toast sits on: the layout canvas and the schematic sheet. The toast goes to
// the bottom of the largest one in view, centred on it, so it never covers a status bar, the
// results or the console; with none in view it stays at the window's bottom centre.
const TOAST_ANCHORS = ".si-canvas, .sheet-wrap";

function Toast({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      let best: DOMRect | null = null;
      for (const a of document.querySelectorAll<HTMLElement>(TOAST_ANCHORS)) {
        const r = a.getBoundingClientRect();
        if (r.width < 200 || r.height < 120) continue;
        if (!best || r.width * r.height > best.width * best.height) best = r;
      }
      el.style.left = best ? `${Math.round(best.left + best.width / 2)}px` : "";
      el.style.bottom = best ? `${Math.round(window.innerHeight - best.bottom + 16)}px` : "";
    };
    // Follow the area while the toast is up (a panel opening or a splitter moving changes it),
    // only when something changes: the anchors resizing, the window resizing, or the anchors
    // themselves coming and going. Each burst of changes places it once, on the next frame.
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => ((frame = 0), place(), watchAnchors()));
    };
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    let watched: HTMLElement[] = [];
    const watchAnchors = () => {
      if (!sizes) return;
      const now = [...document.querySelectorAll<HTMLElement>(TOAST_ANCHORS)];
      if (now.length === watched.length && now.every((a, i) => a === watched[i])) return;
      sizes.disconnect();
      for (const a of now) sizes.observe(a);
      watched = now;
    };
    const tree = typeof MutationObserver === "undefined" ? null : new MutationObserver(schedule);
    tree?.observe(document.getElementById("root") ?? document.body, { childList: true, subtree: true });
    window.addEventListener("resize", schedule);
    place();
    watchAnchors();
    return () => {
      cancelAnimationFrame(frame);
      sizes?.disconnect();
      tree?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [text]);
  return <div ref={ref} className="toast" role="status">{text}</div>;
}
