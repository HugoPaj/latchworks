// Offers unsaved changes an earlier run left behind (recovery-journal.ts): a dialog when their
// project is open, a card on the start screen otherwise. Nothing reaches the project folder
// until the user chooses.

import { useEffect, useState } from "react";
import { describeWhen } from "../model/recovery.ts";
import { discardRecovery, openForRecovery, recoverUnsaved, useRecovery } from "../recovery-journal.ts";
import { useApp } from "../store.ts";

function useNow(ms = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const exact = (t: number) => new Date(t).toLocaleString();

export function RecoveryPrompt() {
  const offer = useRecovery((s) => s.offer);
  const waiting = useRecovery((s) => s.waiting);
  const busy = useRecovery((s) => s.busy);
  const error = useRecovery((s) => s.error);
  const project = useApp((s) => s.project);
  const backstage = useApp((s) => s.backstage);
  const now = useNow();

  if (offer && project) {
    const s = offer.snapshot;
    return (
      <div className="scrim">
        <div className="dialog recovery-dialog" role="dialog" aria-label="Recover unsaved changes">
          <div className="dialog-head">
            <h2>Recover unsaved changes?</h2>
          </div>
          <div className="recovery-body">
            <p>
              Latchworks closed before some changes to <b>{s.name || project.name}</b> reached its folder. A recovery copy was written{" "}
              <b title={exact(s.writtenAt)}>{describeWhen(s.writtenAt, now)}</b> ({exact(s.writtenAt)}).
            </p>
            <p className="muted small recovery-dir">{s.dir}</p>
            {offer.folderChanged && <p>The folder has changed since then (another program, or a later save). Recovering merges these changes with what the folder holds now; where both changed the same value, the folder's wins.</p>}
            <p className="muted">Nothing is written to the project folder until you choose. Recovering is one step you can undo with Ctrl+Z; discarding deletes the recovery copy and keeps the project as it was saved.</p>
            {error && <p className="save-error" role="alert">{error}</p>}
          </div>
          <div className="dialog-foot recovery-actions">
            <button className="ghost" disabled={busy} onClick={() => void discardRecovery(s.dir)}>Discard</button>
            <button className="primary" disabled={busy} onClick={() => void recoverUnsaved()}>Recover unsaved changes</button>
          </div>
        </div>
      </div>
    );
  }

  if ((project && !backstage) || !waiting.length) return null;
  return (
    <aside className="recovery-card card" role="region" aria-label="Unsaved changes from an earlier run">
      <h3>Unsaved changes from an earlier run</h3>
      <p className="muted small">Latchworks closed before these changes reached their project folders. Open a project to review them and choose whether to recover them.</p>
      <ul>
        {waiting.map((s) => (
          <li key={s.dir}>
            <div className="recovery-what">
              <b>{s.name || "Untitled project"}</b>
              <span className="muted small" title={exact(s.writtenAt)}>{describeWhen(s.writtenAt, now)}</span>
              <span className="muted small recovery-dir">{s.dir}</span>
            </div>
            <div className="recovery-actions">
              <button className="ghost small" disabled={busy} onClick={() => void discardRecovery(s.dir)}>Discard</button>
              <button className="primary small" disabled={busy} onClick={() => void openForRecovery(s)}>Open and review</button>
            </div>
          </li>
        ))}
      </ul>
      {error && <p className="save-error small" role="alert">{error}</p>}
    </aside>
  );
}
