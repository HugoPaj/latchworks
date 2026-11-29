// PDK package: types and loader. See docs/pdk-package-format.md.
// Nothing outside a package may name a specific PDK, device or model file.

export interface PdkParam {
  label: string;
  unit: string;
  default: number;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  /** When the models only exist at certain values, the allowed ones (shown as a list). */
  choices?: number[];
}

/** What a device is. It decides the symbol and which checks apply, never the models. */
export type DeviceKind = "nmos" | "pmos" | "resistor" | "capacitor" | "diode" | "npn" | "pnp";

export type PinRole =
  | "drain" | "gate" | "source" | "bulk"
  | "plus" | "minus"
  | "anode" | "cathode"
  | "collector" | "base" | "emitter" | "substrate";

/**
 * How a device's operating point is read after a run. See docs/pdk-package-format.md.
 */
export interface PdkOp {
  /**
   * The simulator element that reports the device's values. "{x}" is the device's own
   * subcircuit instance ("xm1", or "xb1.xm1" inside a block); "{element}" is the device
   * itself when its netlist line is a plain SPICE element.
   */
  element?: string;
  /**
   * For devices made of several elements: alias -> element template. A parameter of one
   * of them is written "<alias>_<parameter>", e.g. "d1_id".
   */
  elements?: Record<string, string>;
  /** Device pin -> port name of the device's subcircuit, to measure the current into that pin. */
  terminals?: Record<string, string>;
  /**
   * Quantity -> expression, in display order. Names are parameters of `element` (or
   * "<alias>_<parameter>" with `elements`), "v_<pin>" (voltage on a pin) or "i_<pin>"
   * (current into a pin listed in `terminals`).
   */
  values: Record<string, string>;
  /** Units for quantities whose key does not follow the naming convention. */
  units?: Record<string, string>;
}

export interface PdkDevice {
  id: string;
  kind: DeviceKind;
  label: string;
  description: string;
  /** Supply domain this device belongs to; key of Pdk.supplies. */
  supply: string;
  pins: { name: string; role: PinRole }[];
  params: Record<string, PdkParam>;
  /** SPICE line template. {name}, {pin.<pin>}, or {<expression over params>}. */
  spice: string;
  /** Voltage limits. Transistors give vgsMax and vdsMax; other devices give vMax. */
  ratings: { vgsMax?: number; vdsMax?: number; vMax?: number };
  /** Model sets (keys of simulator.ngspice.modelSets) a netlist needs when it uses this device. */
  models?: string[];
  /** Text shown beside the symbol, with {param} placeholders, e.g. "{w}/{l}". */
  display?: string;
  /** How to read the operating point; devices without it are not annotated. */
  op?: PdkOp;
}

/** Model files that are only read when a device that needs them is in the circuit. */
export interface PdkModelSet {
  /** Other sets that must be read first. */
  requires?: string[];
  /** Netlist lines for every corner. "{models}" is the folder of the installed model files. */
  lines?: string[];
  /** Extra netlist lines per corner id. */
  corners?: Record<string, string[]>;
}

export interface PdkPlugin {
  id: string;
  kind: "osdi";
  /** Path below the package's src dir, compiled per platform by the setup tool. */
  source: string;
  compilerArgs: string[];
}

export interface PdkSource {
  type: "tar.zst" | "files";
  url?: string;
  baseUrl?: string;
  files?: string[];
  include?: string[];
  dest: string;
}

export interface Pdk {
  format: string;
  id: string;
  version: string;
  manifest: {
    name: string;
    foundry: string;
    node: string;
    licence: string;
    upstream: string;
    /** Credits the licences of the bundled models ask for; shown in the About dialog. */
    acknowledgements?: string[];
    summary: string;
    goodFor: string[];
    /** Which of the picker's questions this PDK answers: "learning", "tapeout", "analog". */
    intents?: string[];
    tapeout: { possible: boolean; note: string; shuttles: { name: string; url: string }[] };
  };
  /** `min` is optional: the lowest voltage the supply is specified for (specs run at it; 10 % under nominal when left out). */
  supplies: Record<string, { label: string; nominal: number; max: number; min?: number }>;
  defaultSupply: string;
  /** Which device a generic "nmos"/"pmos" resolves to. */
  defaultDevices: Record<string, string>;
  devices: PdkDevice[];
  simulator: {
    ngspice: {
      minVersion: number;
      /** Commands run before the netlist is parsed (written to .spiceinit). */
      init: string[];
      plugins: PdkPlugin[];
      corners: Record<string, { label: string; lines: string[] }>;
      /** Optional: model files read only by the circuits that use them. See PdkDevice.models. */
      modelSets?: Record<string, PdkModelSet>;
      defaultCorner: string;
      temperature: { default: number; min: number; max: number };
      /**
       * How to switch the models to statistical (Monte Carlo) mode; absent when the
       * bundled models cannot do it. `lines` replace the corner's lines (the run is then
       * not tied to the selected corner); `replace` is applied to whichever lines are used.
       */
      monteCarlo?: { varies: string; lines?: string[]; replace?: [string, string][] };
    };
  };
  /** Optional mapping used by the xschem exporter. */
  xschem?: {
    cornerCode: string;
    /**
     * Per device id: the symbol, its attribute text ({expression} over the parameters, or
     * {net.<pin>} for the net on a pin), and where the symbol's pins are when they are not
     * in the usual place for that kind of device.
     */
    devices: Record<string, { symbol: string; attrs: string; pins?: Record<string, [number, number]> }>;
  };
  rules: {
    bulk: Record<string, { mustConnectTo: "ground" | "supply"; fix: string }>;
  };
  sources: PdkSource[];
}

/** The highest voltage a device is rated for across any two of its pins. */
export function ratedVoltage(dev: PdkDevice): number {
  return Math.max(dev.ratings.vgsMax ?? 0, dev.ratings.vdsMax ?? 0, dev.ratings.vMax ?? 0);
}

export const isMos = (dev: PdkDevice | undefined): boolean => dev?.kind === "nmos" || dev?.kind === "pmos";

/** Text for a device's key values, from its `display` template (or W/L when it has both). */
export function deviceSummary(dev: PdkDevice, params: Record<string, number> | undefined): string {
  const value = (k: string) => String(params?.[k] ?? dev.params[k]?.default ?? "");
  if (dev.display) return dev.display.replace(/\{(\w+)\}/g, (_, k: string) => value(k));
  return dev.params.w && dev.params.l ? `${value("w")}/${value("l")}` : "";
}

/** Netlist lines of the model sets the given devices need, each set once, dependencies first. */
export function modelSetLines(pdk: Pdk, deviceIds: Iterable<string>, corner: string): string[] {
  const sets = pdk.simulator.ngspice.modelSets ?? {};
  const done = new Set<string>();
  const lines: string[] = [];
  const add = (name: string, trail: string[]) => {
    if (done.has(name)) return;
    const set = sets[name];
    if (!set) throw new Error(`PDK "${pdk.id}" has no model set "${name}"`);
    if (trail.includes(name)) throw new Error(`PDK "${pdk.id}": model set "${name}" requires itself`);
    for (const r of set.requires ?? []) add(r, [...trail, name]);
    done.add(name);
    lines.push(...(set.lines ?? []), ...(set.corners?.[corner] ?? []));
  };
  for (const id of deviceIds) for (const name of findDevice(pdk, id).models ?? []) add(name, []);
  return lines;
}

export function findDevice(pdk: Pdk, ref: string): PdkDevice {
  const id = pdk.defaultDevices[ref] ?? ref;
  const dev = pdk.devices.find((d) => d.id === id);
  if (!dev) throw new Error(`PDK "${pdk.id}" has no device "${ref}"`);
  return dev;
}
