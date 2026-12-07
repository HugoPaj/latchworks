// The digital workspace's worker: runs the RTL-to-GDS flow and its precheck off the main thread,
// so the window stays responsive and Cancel can stop it (digital-worker.ts sends each run).

import { serveJobs } from "./job-worker.ts";
import { computeDigitalFlow, type DigitalFlowRequest } from "./digital-flow-job.ts";

serveJobs<DigitalFlowRequest, ReturnType<typeof computeDigitalFlow>>(self as unknown as Parameters<typeof serveJobs>[0], computeDigitalFlow);
