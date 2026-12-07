// Reactive Virtuoso XL-style cross-probing store connecting Schematic, Layout and Waveforms.
// Standalone pub/sub module with zero dependency on store.ts.

export interface CrossProbeState {
  highlightedDevices: Set<string>;
  highlightedNets: Set<string>;
  splitLayout: boolean;
  /** The pane of the split view the user last worked in: Undo and Redo act on it. */
  activePane: "schematic" | "layout";
}

type Listener = () => void;
type ProbeListener = (signal: string) => void;

let state: CrossProbeState = {
  highlightedDevices: new Set(),
  highlightedNets: new Set(),
  splitLayout: false,
  activePane: "schematic",
};

const listeners = new Set<Listener>();
const probeListeners = new Set<ProbeListener>();

function emit() {
  for (const cb of listeners) cb();
}

export function getCrossProbeState(): CrossProbeState {
  return state;
}

export function subscribeCrossProbe(cb: Listener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** Highlights a device by reference name (e.g. "M1"). Pass `null` to clear device highlights. */
export function highlightDevice(device: string | null, additive = false): void {
  const nextDevs = additive ? new Set(state.highlightedDevices) : new Set<string>();
  if (device && device.trim()) nextDevs.add(device.trim());
  state = {
    ...state,
    highlightedDevices: nextDevs,
    highlightedNets: additive ? state.highlightedNets : new Set<string>(),
  };
  emit();
}

/** Highlights a net by name (e.g. "out"). Pass `null` to clear net highlights. */
export function highlightNet(net: string | null, additive = false): void {
  const nextNets = additive ? new Set(state.highlightedNets) : new Set<string>();
  if (net && net.trim()) nextNets.add(net.trim());
  state = {
    ...state,
    highlightedNets: nextNets,
    highlightedDevices: additive ? state.highlightedDevices : new Set<string>(),
  };
  emit();
}

/** Highlights both a net and a device simultaneously (e.g. selecting a device terminal shape in layout). */
export function highlightNetAndDevice(net: string | null, device: string | null): void {
  const nextNets = new Set<string>();
  const nextDevs = new Set<string>();
  if (net && net.trim()) nextNets.add(net.trim());
  if (device && device.trim()) nextDevs.add(device.trim());
  state = { ...state, highlightedNets: nextNets, highlightedDevices: nextDevs };
  emit();
}

/** Clears all highlighted devices and nets. */
export function clearHighlight(): void {
  if (state.highlightedDevices.size === 0 && state.highlightedNets.size === 0) return;
  state = { ...state, highlightedDevices: new Set(), highlightedNets: new Set() };
  emit();
}

/** Toggles (or explicitly sets) side-by-side Schematic + Layout split view. */
export function toggleSplitLayout(on?: boolean): boolean {
  const next = typeof on === "boolean" ? on : !state.splitLayout;
  if (next === state.splitLayout) return next;
  state = { ...state, splitLayout: next };
  emit();
  return next;
}

/** Records which pane of the split view the user works in (a click or focus there). */
export function setActivePane(pane: "schematic" | "layout"): void {
  if (state.activePane === pane) return;
  state = { ...state, activePane: pane };
  emit();
}

/**
 * The simulator's name for a net seen inside descended blocks: the instance path of the
 * hierarchy stack in front (`x1.x2.net`), lower case. A placed layout sub-cell's private net
 * (`X1/mid`) becomes `x1.mid`. At the top level the name is returned as it is.
 */
export function hierarchicalNetName(stack: readonly { instanceName: string }[], net: string): string {
  const local = net.replace(/\//g, ".");
  if (!stack.length) return local === net ? net : local.toLowerCase();
  const prefix = stack.map((f) => `x${f.instanceName.toLowerCase()}`).join(".");
  return `${prefix}.${local.toLowerCase()}`;
}

/** Requests plotting a signal (e.g. "v(out)" or "i(xm1:1)") in the Waveform viewer. */
export function requestPlotSignal(signal: string): void {
  const clean = signal.trim();
  if (!clean) return;
  for (const cb of probeListeners) cb(clean);
}

/** Alias for `requestPlotSignal`. */
export const probeSignal = requestPlotSignal;

/** Subscribes to cross-probed signal plot requests from Schematic or Layout. */
export function onProbeSignal(cb: ProbeListener): () => void {
  probeListeners.add(cb);
  return () => {
    probeListeners.delete(cb);
  };
}

/** Case-insensitive lookup for whether a device name is currently highlighted. */
export function isDeviceHighlighted(s: CrossProbeState, name: string | null | undefined): boolean {
  if (!name || s.highlightedDevices.size === 0) return false;
  if (s.highlightedDevices.has(name)) return true;
  const low = name.toLowerCase();
  for (const d of s.highlightedDevices) if (d.toLowerCase() === low) return true;
  return false;
}

/** Case-insensitive lookup for whether a net name is currently highlighted. */
export function isNetHighlighted(s: CrossProbeState, name: string | null | undefined): boolean {
  if (!name || s.highlightedNets.size === 0) return false;
  if (s.highlightedNets.has(name)) return true;
  const low = name.toLowerCase();
  for (const n of s.highlightedNets) if (n.toLowerCase() === low) return true;
  return false;
}

/**
 * Parses a waveform trace variable (e.g. `"v(out)"`, `"out"`, `"i(M1:d)"`, `"i(xm1:1)"`, `"i(vvdd)"`, `"i(@r1[i])"`)
 * into the corresponding schematic/layout net or device reference for cross-highlighting.
 */
export function parseTraceTarget(raw: string): { net?: string; device?: string } {
  const s = raw.trim();
  if (!s || s.startsWith("=")) return {};
  const vm = /^v\(([^)]+)\)$/i.exec(s);
  if (vm) {
    const net = vm[1].trim();
    return net ? { net } : {};
  }
  const im = /^i\(([^)]+)\)$/i.exec(s);
  if (im) {
    let inner = im[1].trim();
    const atBracket = /^@([a-z0-9_]+)\[.*\]$/i.exec(inner);
    if (atBracket) {
      let dev = atBracket[1];
      // Strip doubled SPICE passive prefix (e.g. `@rr1[i]` -> `r1`, `@cc_load[i]` -> `c_load`).
      if (/^([rcl])\1/i.test(dev)) dev = dev.slice(1);
      return { device: dev };
    }
    const colon = inner.indexOf(":");
    if (colon > 0) inner = inner.slice(0, colon);
    // Strip SPICE subckt prefix `x` (`xm1` -> `m1`) or doubled `vv` voltage-source prefix (`vv1` -> `v1`, `vvdd` -> `vdd`).
    if (/^x[a-z]/i.test(inner) || /^vv/i.test(inner)) inner = inner.slice(1);
    return inner ? { device: inner } : {};
  }
  const bareAt = /^@([a-z0-9_]+)\[.*\]$/i.exec(s);
  if (bareAt) {
    let dev = bareAt[1];
    if (/^([rcl])\1/i.test(dev)) dev = dev.slice(1);
    return { device: dev };
  }
  // Bare net name (as stored in store.traces, e.g. "out" or "in")
  if (/^[a-z0-9_.\[\]<>-]+$/i.test(s) && !/^s_\d+_\d+$/i.test(s) && s !== "loop_gain") {
    return { net: s };
  }
  return {};
}
