// The Tcl console's worker: runs a script with Magic's layout commands off the main thread, so a
// long script never freezes the window and Cancel can stop it (tcl-worker.ts sends each run).

import { serveJobs } from "./job-worker.ts";
import { computeTclRun } from "./tcl-run-job.ts";
import type { TclRunAnswer, TclRunRequest } from "./tcl-folder.ts";

serveJobs<TclRunRequest, TclRunAnswer>(self as unknown as Parameters<typeof serveJobs>[0], computeTclRun);
