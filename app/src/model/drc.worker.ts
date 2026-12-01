import { runDrc, type Box, type DrcViolation, type LayoutCell } from "../../../core/layout.ts";

export interface DrcWorkerRequest {
  id: number;
  layout: LayoutCell;
  region?: Box;
}

export interface DrcWorkerResponse {
  id: number;
  violations: DrcViolation[];
  error?: string;
}

self.onmessage = (e: MessageEvent<DrcWorkerRequest>) => {
  const { id, layout, region } = e.data;
  try {
    const violations = region ? runDrc(layout, layout.rules, { region }) : runDrc(layout);
    const res: DrcWorkerResponse = { id, violations };
    self.postMessage(res);
  } catch (err) {
    const res: DrcWorkerResponse = { id, violations: [], error: (err as Error).message };
    self.postMessage(res);
  }
};
