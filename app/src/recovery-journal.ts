// Crash recovery, app side: keeps a snapshot of unsaved changes in the backend's recovery
// store, clears it once they reach the project folder, and offers what an earlier run left
// behind when its project opens again. The decisions are pure (model/recovery.ts); this file
// only wires them to the store and the backend.

import { create } from "zustand";
import { backend } from "./bridge.ts";
import { mergeProjects } from "./collab/agent-link.ts";
import { samePath } from "./collab/paths.ts";
import { fromFiles, toFiles } from "./model/files.ts";
import { syncLayoutsFromProject } from "./model/layout-store.ts";
import {
  JOURNAL_DELAY_MS,
  journalAction,
  makeSnapshot,
  parseSnapshot,
  recoveredFiles,
  recoveryKey,
  recoveryOffer,
  sameFiles,
  type ProjectFiles,
  type RecoveryOffer,
  type RecoverySnapshot,
} from "./model/recovery.ts";
import { actions, savedProject, useApp } from "./store.ts";

type Offer = Extract<RecoveryOffer, { kind: "offer" }>;

interface RecoveryState {
  /** Snapshots an earlier run left behind, listed on the start screen. */
  waiting: RecoverySnapshot[];
  /** What can be recovered for the open project, waiting for the user to choose. */
  offer: Offer | null;
  busy: boolean;
  error: string | null;
}

export const useRecovery = create<RecoveryState>(() => ({ waiting: [], offer: null, busy: false, error: null }));

/** What this window last wrote as a snapshot. */
let journaled: { dir: string; files: ProjectFiles } | null = null;
/** A folder whose earlier snapshot is being looked at: the journal leaves it alone meanwhile. */
let checking: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let warned = false;

const merge = (b: ProjectFiles, o: ProjectFiles, t: ProjectFiles) => toFiles(mergeProjects(fromFiles(b), fromFiles(o), fromFiles(t)));

async function stored(): Promise<RecoverySnapshot[]> {
  const texts = await (await backend()).listRecovery();
  return texts.map(parseSnapshot).filter((s): s is RecoverySnapshot => !!s).sort((a, b) => b.writtenAt - a.writtenAt);
}

/** Lists what earlier runs left behind (start screen). */
export async function refreshWaiting() {
  try {
    useRecovery.setState({ waiting: await stored() });
  } catch (e) {
    console.warn("Could not read the crash-recovery copies:", e);
  }
}

async function act() {
  const s = useApp.getState();
  const dir = s.dir;
  const files = s.project ? toFiles(s.project) : null;
  const offerPending = !!dir && (checking === dir || (!!useRecovery.getState().offer && samePath(useRecovery.getState().offer!.snapshot.dir, dir)));
  const action = journalAction({ dir, saveState: s.saveState, files, journaled: journaled && dir && samePath(journaled.dir, dir) ? journaled.files : null, offerPending });
  if (action === "none" || !dir) return;
  try {
    const b = await backend();
    if (action === "clear") {
      await b.clearRecovery(recoveryKey(dir));
      journaled = null;
      return;
    }
    const saved = savedProject();
    const base = saved && samePath(saved.dir, dir) ? toFiles(saved.project) : null;
    const snap = makeSnapshot(dir, { name: s.project!.name, pdk: s.project!.pdk.id }, files!, base, Date.now());
    await b.writeRecovery(recoveryKey(dir), JSON.stringify(snap));
    journaled = { dir, files: files! };
  } catch (e) {
    console.warn("Could not keep a crash-recovery copy:", e);
    if (!warned) {
      warned = true;
      actions.toast(`Could not keep a recovery copy of unsaved changes (${(e as Error).message ?? e}). Saving to the project folder still works; check that your home folder is writable.`);
    }
  }
}

function schedule() {
  if (timer) clearTimeout(timer);
  // Saved: clear at once. Unsaved: wait, autosave usually gets there first.
  timer = setTimeout(() => void act(), useApp.getState().saveState === "saved" ? 0 : JOURNAL_DELAY_MS);
}

/** A project opened (or was created) in `dir`: offer what an earlier run left behind for it. */
async function checkOpened(dir: string) {
  checking = dir;
  try {
    const key = recoveryKey(dir);
    const snap = (await stored()).find((x) => recoveryKey(x.dir) === key && samePath(x.dir, dir)) ?? null;
    if (!snap) return;
    const disk = await (await backend()).readProject(dir);
    const offer = recoveryOffer(snap, disk);
    if (useApp.getState().dir !== dir) return;
    if (offer.kind === "none") {
      // Its changes reached the folder after all: nothing to offer.
      await (await backend()).clearRecovery(key);
      return;
    }
    useRecovery.setState({ offer, error: null });
  } catch (e) {
    console.warn("Could not check for unsaved changes from an earlier run:", e);
  } finally {
    if (checking === dir) checking = null;
    useRecovery.setState((r) => ({ waiting: r.waiting.filter((w) => !samePath(w.dir, dir)) }));
  }
}

/** The window left a project: once its changes are in the folder, its snapshot goes. */
async function checkClosed(dir: string) {
  const mine = journaled;
  if (!mine || !samePath(mine.dir, dir)) return;
  // closeProject() saves on its way out; give it a moment, then compare with the folder.
  await new Promise((r) => setTimeout(r, JOURNAL_DELAY_MS));
  try {
    const disk = await (await backend()).readProject(dir);
    if (disk && sameFiles(disk, mine.files)) {
      await (await backend()).clearRecovery(recoveryKey(dir));
      if (journaled === mine) journaled = null;
    }
  } catch (e) {
    console.warn("Could not tidy the crash-recovery copy:", e);
  }
}

/** Puts the recovered changes in the window, as one undoable edit; autosave then writes them. */
export async function recoverUnsaved() {
  const offer = useRecovery.getState().offer;
  const dir = useApp.getState().dir;
  if (!offer || !dir) return;
  useRecovery.setState({ busy: true, error: null });
  try {
    const b = await backend();
    const disk = await b.readProject(dir);
    const now = recoveryOffer(offer.snapshot, disk);
    if (now.kind === "offer") {
      const next = fromFiles(recoveredFiles(now, disk, merge));
      const before = useApp.getState().project;
      actions.editProject(() => next);
      syncLayoutsFromProject(next);
      if (!next.cells.some((c) => c.id === useApp.getState().cellId)) useApp.setState({ cellId: next.cells[0].id, selection: { parts: [], wires: [] } });
      actions.toast(`Recovered the unsaved changes to ${next.name}${before && now.folderChanged ? ", merged with what the folder holds now" : ""}. Ctrl+Z undoes it.`);
    } else actions.toast("Those changes are already in the project folder; nothing to recover.");
    await b.clearRecovery(recoveryKey(dir));
    useRecovery.setState({ offer: null, busy: false });
  } catch (e) {
    useRecovery.setState({ busy: false, error: `Could not recover: ${(e as Error).message ?? e}. The recovery copy is kept; try again, or discard it.` });
  }
}

/** Deletes the recovery copy for `dir` (the open project's offer, or one listed on the start screen). */
export async function discardRecovery(dir: string) {
  useRecovery.setState({ busy: true, error: null });
  try {
    await (await backend()).clearRecovery(recoveryKey(dir));
    useRecovery.setState((r) => ({ busy: false, offer: r.offer && samePath(r.offer.snapshot.dir, dir) ? null : r.offer, waiting: r.waiting.filter((w) => !samePath(w.dir, dir)) }));
  } catch (e) {
    useRecovery.setState({ busy: false, error: `Could not discard: ${(e as Error).message ?? e}. Try again.` });
  }
}

/** A snapshot whose folder no longer holds the project: write it back there, then open it. */
export async function restoreToFolder(snap: RecoverySnapshot) {
  useRecovery.setState({ busy: true, error: null });
  try {
    const b = await backend();
    if (await b.readProject(snap.dir)) {
      await actions.openProject(snap.dir);
    } else {
      await b.writeProject(snap.dir, snap.files);
      await b.clearRecovery(recoveryKey(snap.dir));
      await actions.openProject(snap.dir);
      actions.toast(`Restored ${snap.name} into ${snap.dir}.`);
    }
    useRecovery.setState((r) => ({ busy: false, waiting: r.waiting.filter((w) => !samePath(w.dir, snap.dir)) }));
  } catch (e) {
    useRecovery.setState({ busy: false, error: `Could not restore into ${snap.dir}: ${(e as Error).message ?? e}. Check the folder, then try again.` });
  }
}

/** Opens a listed project so its unsaved changes can be reviewed and recovered. */
export async function openForRecovery(snap: RecoverySnapshot) {
  useRecovery.setState({ busy: true, error: null });
  try {
    if (!(await (await backend()).readProject(snap.dir))) return void (await restoreToFolder(snap));
    await actions.openProject(snap.dir);
    useRecovery.setState({ busy: false });
  } catch (e) {
    useRecovery.setState({ busy: false, error: `Could not open ${snap.dir}: ${(e as Error).message ?? e}.` });
  }
}

let started = false;

/** Starts the journal: call once when the window starts. */
export function startRecoveryJournal() {
  if (started) return;
  started = true;
  void refreshWaiting();
  useApp.subscribe((s, prev) => {
    if (s.dir !== prev.dir) {
      if (prev.dir) void checkClosed(prev.dir);
      if (s.dir) void checkOpened(s.dir);
      if (!s.dir) {
        useRecovery.setState({ offer: null });
        // Back on the start screen: list what is still unsaved once the closing save had its turn.
        setTimeout(() => void refreshWaiting(), 2 * JOURNAL_DELAY_MS + 200);
      }
    }
    if (s.project !== prev.project || s.saveState !== prev.saveState || s.dir !== prev.dir) schedule();
  });
}
