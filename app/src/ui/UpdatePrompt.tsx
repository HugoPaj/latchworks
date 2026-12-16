// The update prompt (docs/ecosystem-plan.md, G2): "Latchworks X is ready" with the release notes,
// Restart now, Later and Skip this version; a .deb or .rpm install is told where to download
// instead. Help → Updates holds the settings (UpdatesBody). Logic in model/updates.ts and
// update-store.ts.

import { useEffect, useState } from "react";
import { updatePromptView, updatesOffText, type OpenProject, type UpdateChannel } from "../model/updates.ts";
import { checkForUpdates, openProjects, openReleasePage, restartToUpdate, setUpdateSettings, skipUpdate, updateLater, useUpdates } from "../update-store.ts";
import { Dialog } from "./Dialog.tsx";
import { Icon } from "./Icon.tsx";
import { Select } from "./Select.tsx";
import { Switch } from "./Switch.tsx";

export function UpdatePrompt() {
  const prompt = useUpdates((s) => s.prompt);
  const offer = useUpdates((s) => s.offer);
  const info = useUpdates((s) => s.info);
  const busy = useUpdates((s) => s.busy);
  const error = useUpdates((s) => s.error);
  const [projects, setProjects] = useState<OpenProject[]>([]);
  useEffect(() => {
    if (prompt) void openProjects().then(setProjects).catch(() => setProjects([]));
  }, [prompt]);
  if (!prompt || !offer || !info) return null;
  const view = updatePromptView(offer, info, projects);
  return (
    // Later is the way out (no ×, which would do the same); Escape is Later too.
    <Dialog ariaLabel={view.title} className="update-dialog" closeOnBackdrop={false} onKeyDown={(e) => e.key === "Escape" && updateLater()}>
      <div className="dialog-head">
        <h2>{view.title}</h2>
      </div>
      <div className="update-body">
        {view.notice && <p>{view.notice}</p>}
        {view.pinned && (
          <div className="note warn" data-update-pinned>
            <Icon name="help" size={14} />
            <span className="note-text">{view.pinned}</span>
          </div>
        )}
        {view.notes ? <pre className="update-notes" aria-label="Release notes">{view.notes}</pre> : null}
        {error && <p className="save-error" role="alert">{error}</p>}
      </div>
      <div className="dialog-foot">
        <span className="spacer" />
        <button className="ghost" disabled={busy} onClick={skipUpdate}>Skip this version</button>
        <button className="ghost" disabled={busy} onClick={updateLater}>Later</button>
        {view.mode === "ready" ? (
          <button className="primary" disabled={busy} onClick={() => void restartToUpdate()}>Restart now</button>
        ) : (
          <button className="primary" onClick={() => void openReleasePage()}>Open release page</button>
        )}
      </div>
    </Dialog>
  );
}

const STATUS: Record<string, string> = {
  checking: "Checking…",
  downloading: "Downloading…",
  none: "Up to date",
};

/** Help → Updates: on or off, the channel, and Check now. */
export function UpdatesBody() {
  const info = useUpdates((s) => s.info);
  const settings = useUpdates((s) => s.settings);
  const phase = useUpdates((s) => s.phase);
  const offer = useUpdates((s) => s.offer);
  const busy = useUpdates((s) => s.busy);
  const error = useUpdates((s) => s.error);
  const off = updatesOffText(info, settings);
  const usable = !!info?.enabled;
  const status = phase === "ready" || phase === "notice" ? `Latchworks ${offer?.version} is available` : STATUS[phase] ?? null;
  return (
    <>
      <div className="set-rows">
        <div className="set-row">
          <span className="set-label">Version</span>
          <span className="set-value">{info?.version ?? (typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev")}</span>
        </div>
        <Switch label="Check for updates" title="Checks when Latchworks starts and once a day, and downloads in the background." checked={settings.on} disabled={!usable} onChange={(on) => setUpdateSettings({ on })} />
        <div className="set-row">
          <span className="set-label">Channel</span>
          <span className="set-value">
            <Select value={settings.channel} disabled={!usable} aria-label="Update channel" title="Stable: releases only. Latest: every build, release candidates included." onChange={(e) => setUpdateSettings({ channel: e.target.value as UpdateChannel, skipped: null })}>
              <option value="stable">Stable</option>
              <option value="latest">Latest</option>
            </Select>
          </span>
        </div>
      </div>
      {off && (
        <div className="note">
          <Icon name="help" size={14} />
          <span className="note-text">{off}</span>
        </div>
      )}
      {error && <p className="save-error" role="alert">{error}</p>}
      <div className="dialog-foot">
        {status && <span className="muted small" data-update-status>{status}</span>}
        <span className="spacer" />
        <button className="primary" disabled={!usable || !settings.on || busy} title={!usable ? off ?? undefined : !settings.on ? "Turn on Check for updates first." : undefined} onClick={() => void checkForUpdates(true)}>Check now</button>
      </div>
    </>
  );
}
