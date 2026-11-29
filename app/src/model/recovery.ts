// Crash recovery: while a project has changes its folder does not hold yet, a snapshot is
// kept outside the folder (the backend's recovery store), so a crash of the window loses
// nothing. Pure: when to write or clear a snapshot, whether one is worth offering when the
// project opens again, and what "Recover" gives. The app side is ../recovery-journal.ts.
//
// The project folder is never written from here: recovering is an ordinary, undoable edit
// that the user chooses, and autosave then writes it like any other.

import { normalizePath } from "../collab/paths.ts";

export const RECOVERY_FORMAT = "latchworks.recovery/0";

/** Wait this long after the last change before writing a snapshot (autosave usually wins). */
export const JOURNAL_DELAY_MS = 1500;

export type ProjectFiles = Record<string, string>;

export interface RecoverySnapshot {
  format: typeof RECOVERY_FORMAT;
  /** The project folder. */
  dir: string;
  name: string;
  pdk: string;
  /** When the snapshot was written (ms since 1970). */
  writtenAt: number;
  /** The folder's files the unsaved changes were made on (null when unknown). */
  base: ProjectFiles | null;
  /** The project as it was in the window. */
  files: ProjectFiles;
}

/** A short, file-name-safe key for a project folder (FNV-1a, 64 bits, hex). */
export function recoveryKey(dir: string): string {
  const s = normalizePath(dir);
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export const sameFiles = (a: ProjectFiles | null | undefined, b: ProjectFiles | null | undefined): boolean => {
  if (!a || !b) return a === b;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

export function makeSnapshot(dir: string, meta: { name: string; pdk: string }, files: ProjectFiles, base: ProjectFiles | null, now: number): RecoverySnapshot {
  return { format: RECOVERY_FORMAT, dir, name: meta.name, pdk: meta.pdk, writtenAt: now, base, files };
}

/** A stored snapshot, or null when the text is not one (damaged, another format). */
export function parseSnapshot(text: string): RecoverySnapshot | null {
  try {
    const s = JSON.parse(text) as RecoverySnapshot;
    if (s?.format !== RECOVERY_FORMAT || typeof s.dir !== "string" || typeof s.writtenAt !== "number" || !s.files || typeof s.files["project.json"] !== "string") return null;
    return { ...s, name: String(s.name ?? ""), pdk: String(s.pdk ?? ""), base: s.base ?? null };
  } catch {
    return null;
  }
}

export interface JournalState {
  /** The open project's folder; null on the start screen or for a live session joined without one. */
  dir: string | null;
  saveState: "saved" | "saving" | "unsaved" | "error";
  /** The project's files as the window has them. */
  files: ProjectFiles | null;
  /** What this window last wrote as a snapshot for `dir` (null: none). */
  journaled: ProjectFiles | null;
  /** A snapshot for `dir` from an earlier run is waiting for the user to choose; leave it alone. */
  offerPending: boolean;
}

/**
 * What to do with the recovery store now: write a snapshot of unsaved changes, clear the one
 * this window wrote once they are saved, or nothing. A live session joined without a folder
 * is never journaled (the session holds the design); a snapshot from an earlier run is never
 * touched until the user chooses.
 */
export function journalAction(s: JournalState): "write" | "clear" | "none" {
  if (!s.dir || !s.files || s.offerPending) return "none";
  if (s.saveState === "saved") return s.journaled ? "clear" : "none";
  if (sameFiles(s.files, s.journaled)) return "none";
  return "write";
}

export type RecoveryOffer =
  | { kind: "none"; why: "saved" | "unreadable" }
  | {
      kind: "offer";
      snapshot: RecoverySnapshot;
      /** The folder changed after the snapshot's changes were made (another program, a later save). */
      folderChanged: boolean;
      /** The folder no longer holds the project. */
      folderMissing: boolean;
    };

/** Is there anything to recover, given what the folder holds now? */
export function recoveryOffer(snapshot: RecoverySnapshot | null, disk: ProjectFiles | null): RecoveryOffer {
  if (!snapshot) return { kind: "none", why: "unreadable" };
  if (disk && sameFiles(snapshot.files, disk)) return { kind: "none", why: "saved" };
  return { kind: "offer", snapshot, folderChanged: !!disk && !!snapshot.base && !sameFiles(snapshot.base, disk), folderMissing: !disk };
}

/**
 * What "Recover unsaved changes" puts in the window: the snapshot, or, when the folder changed
 * since, the snapshot's changes merged onto the folder (three-way, so neither side is lost).
 */
export function recoveredFiles(offer: Extract<RecoveryOffer, { kind: "offer" }>, disk: ProjectFiles | null, merge: (base: ProjectFiles, ours: ProjectFiles, theirs: ProjectFiles) => ProjectFiles): ProjectFiles {
  const { snapshot } = offer;
  if (disk && snapshot.base && offer.folderChanged) return merge(snapshot.base, snapshot.files, disk);
  return snapshot.files;
}

/** "5 minutes ago", "yesterday at 14:02": when a snapshot was written, for the prompt. */
export function describeWhen(writtenAt: number, now: number, timeOf: (t: number) => string = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }), dateOf: (t: number) => string = (t) => new Date(t).toLocaleDateString()): string {
  const s = Math.max(0, Math.round((now - writtenAt) / 1000));
  if (s < 60) return "less than a minute ago";
  if (s < 3600) return `${Math.round(s / 60)} minute${Math.round(s / 60) === 1 ? "" : "s"} ago`;
  const day = (t: number) => Math.floor((t - new Date(t).getTimezoneOffset() * 60000) / 86400000);
  const d = day(now) - day(writtenAt);
  if (d === 0) return `today at ${timeOf(writtenAt)}`;
  if (d === 1) return `yesterday at ${timeOf(writtenAt)}`;
  return `${dateOf(writtenAt)} at ${timeOf(writtenAt)}`;
}
