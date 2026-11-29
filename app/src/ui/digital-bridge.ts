// Lets the ribbon drive the Digital workspace, whose flow state lives in its component.

import { create } from "zustand";

export const useDigitalFlow = create<{
  busy: boolean;
  hasResult: boolean;
  run: (() => void) | null;
  download: (() => void) | null;
  netlist: (() => void) | null;
}>(() => ({ busy: false, hasResult: false, run: null, download: null, netlist: null }));
