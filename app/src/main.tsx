import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { collab, useCollab } from "./collab/session.ts";
import { actions, useApp } from "./store.ts";
import { opActions, opView, useOp } from "./opstate.ts";
import "./styles.css";

document.documentElement.dataset.theme = useApp.getState().theme;
// Exposed for automated UI tests.
(window as unknown as { latchworks: unknown }).latchworks = { useApp, actions, useCollab, collab, useOp, opActions, opView };
createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);

// Desktop self-check (see smoke.ts); does nothing unless the app was started for it.
if ("__TAURI_INTERNALS__" in window) {
  void (async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const dir = await invoke<string | null>("smoke_config");
    if (!dir) return;
    let report: unknown;
    try {
      await actions.boot();
      const { runSmoke } = await import("./smoke.ts");
      report = { ...(await runSmoke(dir)), bootError: useApp.getState().bootError, userAgent: navigator.userAgent };
    } catch (e) {
      report = { ok: false, error: String(e) };
    }
    await invoke("smoke_done", { report: JSON.stringify(report, null, 2) });
  })();
}
