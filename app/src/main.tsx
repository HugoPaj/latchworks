import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { collab, startAgentLink, useCollab } from "./collab/session.ts";
import { layoutActions, useLayout } from "./model/layout-store.ts";
import { useLayoutXl } from "./model/layout-xl-store.ts";
import { actions, useApp } from "./store.ts";
import { opActions, opView, useOp } from "./opstate.ts";
import { AppBoundary } from "./ui/ErrorBoundary.tsx";
import { injectPanelCrash } from "./ui/panel-error.ts";
import { startRecoveryJournal, useRecovery } from "./recovery-journal.ts";
import * as specsRun from "./specs-run.ts";
import { useDigitalRun } from "./ui/digital-bridge.ts";
import "./styles.css";

document.documentElement.dataset.theme = useApp.getState().theme;
// Exposed for automated UI tests. Tests reach modules through here rather than import("/src/…"): a dev server
// that has hot-reloaded serves the app's copy with a ?t= suffix, and a plain import would load a second, empty one.
(window as unknown as { latchworks: unknown }).latchworks = { useApp, actions, useCollab, collab, useOp, opActions, opView, useLayout, layoutActions, useLayoutXl, crashPanel: injectPanelCrash, useRecovery, specs: specsRun, useDigitalRun };
createRoot(document.getElementById("root")!).render(<StrictMode><AppBoundary save={actions.flushSave}><App /></AppBoundary></StrictMode>);
// Unsaved changes survive a crash of the window (recovery-journal.ts).
startRecoveryJournal();
// AI agents on this computer can attach to the open project (collab/agent-link.ts).
void startAgentLink().catch((e) => console.warn("AI agents on this computer cannot connect:", e));

// Desktop self-check (see smoke.ts); does nothing unless the app was started for it.
if ("__TAURI_INTERNALS__" in window) {
  void (async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const config = await invoke<{ dir: string; mode: string } | null>("smoke_config");
    if (!config) return;
    let report: unknown;
    try {
      await actions.boot();
      const { runSmoke, runAgentSmoke } = await import("./smoke.ts");
      const result = config.mode === "agent" ? await runAgentSmoke(config.dir) : await runSmoke(config.dir);
      report = { ...result, bootError: useApp.getState().bootError, userAgent: navigator.userAgent };
    } catch (e) {
      report = { ok: false, error: String(e) };
    }
    await invoke("smoke_done", { report: JSON.stringify(report, null, 2) });
  })();
}
