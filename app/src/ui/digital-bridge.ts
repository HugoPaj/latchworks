// Lets the ribbon drive the Digital workspace, and keeps the last flow run while the workspace is
// closed: switching Digital -> Schematic -> Digital shows the same layout, precheck and log. The
// RTL, shuttle and clock are saved in the project (`Project.digital`).

import { create } from "zustand";
import type { DigitalFlowResult, PrecheckResult } from "../../../core/digital-flow.ts";
import type { RunPhysicalToolResult } from "../bridge.ts";

export interface DigitalTemplateChoice {
  id: string;
  name: string;
  die: string;
  offered: boolean;
  notes: string;
}

export const useDigitalFlow = create<{
  busy: boolean;
  hasResult: boolean;
  templateId: string;
  templateName: string;
  dieText: string;
  clockMHz: number;
  templates: DigitalTemplateChoice[];
  leftOpen: boolean;
  rightOpen: boolean;
  run: (() => void) | null;
  /** Stops the run in flight. */
  cancel: (() => void) | null;
  download: (() => void) | null;
  netlist: (() => void) | null;
  pickTemplate: ((id: string) => void) | null;
  setClockMHz: ((mhz: number) => void) | null;
  setLeftOpen: ((open: boolean) => void) | null;
  setRightOpen: ((open: boolean) => void) | null;
}>(() => ({
  busy: false,
  hasResult: false,
  templateId: "",
  templateName: "Shuttle",
  dieText: "",
  clockMHz: 50,
  templates: [],
  leftOpen: true,
  rightOpen: true,
  run: null,
  cancel: null,
  download: null,
  netlist: null,
  pickTemplate: null,
  setClockMHz: null,
  setLeftOpen: null,
  setRightOpen: null,
}));

export type DigitalRightTab = "summary" | "precheck" | "tools";

/** The last run of the digital flow and how its results are shown; not saved. */
export interface DigitalRunState {
  result: DigitalFlowResult | null;
  precheck: PrecheckResult | null;
  error: string | null;
  rightTab: DigitalRightTab;
  nativeResult: RunPhysicalToolResult | null;
}

const emptyRun = (): DigitalRunState => ({ result: null, precheck: null, error: null, rightTab: "summary", nativeResult: null });

export const useDigitalRun = create<DigitalRunState>(emptyRun);

/** Forgets the last run; called when a project closes. */
export function resetDigitalState() {
  useDigitalRun.setState(emptyRun(), true);
}
