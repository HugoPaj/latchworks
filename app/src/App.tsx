import { useEffect, useLayoutEffect, useRef } from "react";
import { Editor } from "./screens/Editor.tsx";
import { Welcome } from "./screens/Welcome.tsx";
import { FolderPicker } from "./ui/FolderPicker.tsx";
import { PanelBoundary } from "./ui/ErrorBoundary.tsx";
import { RecoveryPrompt } from "./ui/RecoveryPrompt.tsx";
import { actions, useApp } from "./store.ts";

export function App() {
  const project = useApp((s) => s.project);
  const theme = useApp((s) => s.theme);
  const toast = useApp((s) => s.toast);
  const backstage = useApp((s) => s.backstage);
  useEffect(() => void actions.boot(), []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  return (
    <>
      {project && <Editor />}
      {(!project || backstage) && <PanelBoundary panel="start" label="start screen"><Welcome /></PanelBoundary>}
      <PanelBoundary panel="folder-picker" label="folder picker"><FolderPicker /></PanelBoundary>
      <PanelBoundary panel="recovery" label="crash recovery" className="panel-crash-float"><RecoveryPrompt /></PanelBoundary>
      {toast && <Toast text={toast} />}
    </>
  );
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
    // Follow the area while the toast is up (a panel opening or a splitter moving changes it).
    let frame = 0;
    const follow = () => {
      place();
      frame = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(frame);
  }, [text]);
  return <div ref={ref} className="toast" role="status">{text}</div>;
}
