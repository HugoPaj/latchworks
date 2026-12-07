// A Tcl console run as one job: the script, the open cell's layout and the console's in-memory
// folder go in; the run and what it did to the folder come out. Plain data both ways, so it runs
// the same in tcl.worker.ts and, without a worker, on the main thread (tcl-worker.ts loads it).

import { emptyCell, memoryFs, runMagicScript } from "../../../core/tcl-magic.ts";
import type { TclFileData, TclRunAnswer, TclRunRequest } from "./tcl-folder.ts";

/** Runs the script on its own copy of the folder and lists what changed in it. */
export function computeTclRun(req: TclRunRequest): TclRunAnswer {
  const fs = memoryFs(Object.fromEntries(req.files));
  for (const d of req.dirs) if (d) fs.mkdir(d);
  const before = new Map(fs.files);
  const dirsBefore = new Set(fs.dirs);
  const cell = req.cell ?? emptyCell(req.cellName, req.pdk);
  const run = runMagicScript(req.src, { pdk: req.pdk, cell, fs, maxSteps: req.maxSteps });
  // The folder's changes travel as a list, not the whole folder again.
  const changed: [string, TclFileData][] = [];
  for (const [p, v] of fs.files) if (before.get(p) !== v) changed.push([p, v]);
  const removed = [...before.keys()].filter((p) => !fs.files.has(p));
  const madeDirs = [...fs.dirs].filter((d) => !dirsBefore.has(d));
  return { run, changed, removed, madeDirs };
}
