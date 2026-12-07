// What a Tcl console run carries (tcl-run-job.ts runs it): the request and answer shapes, and the
// console folder's copy out and merge back. No Tcl here, so the main thread can import it
// without loading the interpreter.

import type { MagicRun } from "../../../core/tcl-magic.ts";
import type { LayoutCell } from "../../../core/layout.ts";
import type { Pdk } from "../../../core/pdk.ts";

export type TclFileData = string | Uint8Array;

export interface TclRunRequest {
  src: string;
  pdk: Pdk;
  /** The open cell's layout; an empty cell named `cellName` when it has none yet. */
  cell?: LayoutCell;
  cellName: string;
  /** The folder's files (path, contents) and folders when the run starts. */
  files: [string, TclFileData][];
  dirs: string[];
  maxSteps: number;
}

export interface TclRunAnswer {
  run: MagicRun;
  /** Files the run wrote or replaced. */
  changed: [string, TclFileData][];
  /** Files that were there and are gone. */
  removed: string[];
  /** Folders the run made. */
  madeDirs: string[];
}

/** The console's in-memory folder (core/tcl-magic.ts `memoryFs`), as far as a run needs it. */
export interface TclFolder {
  files: Map<string, TclFileData>;
  dirs: Set<string>;
}

/** An empty in-memory console folder (without loading the Tcl interpreter). */
export const createTclFolder = (): TclFolder => ({ files: new Map(), dirs: new Set([""]) });

/** The folder as a request carries it. */
export const folderSnapshot = (fs: TclFolder): Pick<TclRunRequest, "files" | "dirs"> => ({ files: [...fs.files], dirs: [...fs.dirs] });

/** Applies a run's changes to the console's folder (the one the run started from). */
export function mergeTclFolder(fs: TclFolder, answer: Pick<TclRunAnswer, "changed" | "removed" | "madeDirs">) {
  for (const d of answer.madeDirs) fs.dirs.add(d);
  for (const [p, v] of answer.changed) fs.files.set(p, v);
  for (const p of answer.removed) fs.files.delete(p);
}
