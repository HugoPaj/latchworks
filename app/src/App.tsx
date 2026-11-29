import { useEffect } from "react";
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
      {toast && <div className="toast" role="status">{toast}</div>}
    </>
  );
}
