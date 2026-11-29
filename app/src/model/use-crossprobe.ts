// React binding for the cross-probe store; kept separate so crossprobe.ts stays React-free
// and can be imported by the CLI, MCP server and unit tests.

import { useSyncExternalStore } from "react";
import { type CrossProbeState, getCrossProbeState, subscribeCrossProbe } from "./crossprobe.ts";

/** React hook subscribing to live cross-probe highlights and split-view state. */
export function useCrossProbe(): CrossProbeState {
  return useSyncExternalStore(subscribeCrossProbe, getCrossProbeState, getCrossProbeState);
}
