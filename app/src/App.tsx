import { useEffect } from "react";
import { Editor } from "./screens/Editor.tsx";
import { Welcome } from "./screens/Welcome.tsx";
import { FolderPicker } from "./ui/FolderPicker.tsx";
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
      {(!project || backstage) && <Welcome />}
      <FolderPicker />
      {toast && <div className="toast" role="status">{toast}</div>}
    </>
  );
}
