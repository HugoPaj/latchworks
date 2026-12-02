// Editor panel sizes and which panel, if any, fills the work area. Sizes persist per machine.

import { useRef } from "react";
import { create } from "zustand";

export type PanelId = "browser" | "sheet" | "results";

const read = (key: string, fallback: number) => {
  try {
    const v = Number(localStorage.getItem(`latchworks.panel.${key}`));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  } catch {
    return fallback;
  }
};
const write = (key: string, v: number) => {
  try {
    localStorage.setItem(`latchworks.panel.${key}`, String(Math.round(v)));
  } catch {}
};

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(`latchworks.pref.${key}`) === "on";
  } catch {
    return false;
  }
}

export const BROWSER_MIN = 180;
export const INSPECTOR_MIN = 220;
export const INSPECTOR_MAX = 460;
export const RESULTS_MIN = 120;

export const usePanels = create<{ max: PanelId | null; browserWidth: number; inspectorWidth: number; resultsHeight: number; props: boolean; hints: boolean }>(() => ({
  // The line over the sheet explaining the tool in hand. Off unless asked for in Preferences;
  // the guided tour shows it regardless.
  hints: readFlag("toolHints"),
  max: null,
  // The properties of the selection are shown when asked for (double-click or Q), not on every click.
  props: false,
  browserWidth: read("browserWidth", 248),
  inspectorWidth: read("inspectorWidth", 292),
  resultsHeight: read("resultsHeight", 320),
}));

export const panelActions = {
  toggleMax(id: PanelId) {
    usePanels.setState((s) => ({ max: s.max === id ? null : id }));
  },
  showProps(open: boolean) {
    if (usePanels.getState().props !== open) usePanels.setState({ props: open });
  },
  setHints(on: boolean) {
    usePanels.setState({ hints: on });
    try {
      if (on) localStorage.setItem("latchworks.pref.toolHints", "on");
      else localStorage.removeItem("latchworks.pref.toolHints");
    } catch {}
  },
  restore() {
    usePanels.setState({ max: null });
  },
  setBrowserWidth(w: number) {
    const v = Math.max(BROWSER_MIN, Math.min(window.innerWidth * 0.5, w));
    usePanels.setState({ browserWidth: v });
    write("browserWidth", v);
  },
  setInspectorWidth(w: number) {
    const v = Math.max(INSPECTOR_MIN, Math.min(INSPECTOR_MAX, w));
    usePanels.setState({ inspectorWidth: v });
    write("inspectorWidth", v);
  },
  setResultsHeight(h: number) {
    const v = Math.max(RESULTS_MIN, Math.min(window.innerHeight - 260, h));
    usePanels.setState({ resultsHeight: v });
    write("resultsHeight", v);
  },
};

/** Pointer handlers for a splitter. The value follows the pointer from where the drag began. */
export function useDrag(axis: "x" | "y", start: () => number, apply: (v: number) => void, invert = false) {
  const origin = useRef<{ p: number; v: number } | null>(null);
  const end = () => {
    origin.current = null;
    document.body.classList.remove("resizing-x", "resizing-y");
  };
  return {
    onPointerDown(e: React.PointerEvent) {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
      origin.current = { p: axis === "x" ? e.clientX : e.clientY, v: start() };
      e.currentTarget.setPointerCapture(e.pointerId);
      document.body.classList.add(axis === "x" ? "resizing-x" : "resizing-y");
    },
    onPointerMove(e: React.PointerEvent) {
      if (!origin.current) return;
      const d = (axis === "x" ? e.clientX : e.clientY) - origin.current.p;
      apply(origin.current.v + (invert ? -d : d));
    },
    onPointerUp: end,
    onPointerCancel: end,
  };
}
