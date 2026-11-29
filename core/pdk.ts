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

/** One mask layer of the PDK: its own name and its GDS numbers. */
export interface PdkMaskLayer {
  /** The PDK's name for the layer ("li1", "Metal1"), shown beside the generic one. */
  name: string;
  /** GDS layer and datatype of drawn shapes. */
  gds: [number, number];
  /** GDS layer and datatype of pin shapes; pins are left out when absent. */
  pin?: [number, number];
  /** GDS layer and texttype of labels; `gds` is used when absent. */
  label?: [number, number];
}

/** "The inner layer must sit this far inside the outer layers", in nm. */
export interface PdkEnclosureRule {
  inner: string;
  /** Enclosed by the union of these layers. */
  outer: string[];
  /** Needed on every side. */
  value: number;
  /** Needed on two opposite sides (the larger "end" enclosure of a cut), when the PDK asks for one. */
  ends?: number;
  /** Only inner shapes of this kind ("pmos": diffusion under a PMOS gate; "tap": well and substrate ties, and the contacts on them). */
  only?: "pmos" | "tap";
  /** Only inner shapes that overlap this layout layer (a contact on poly, a contact on diffusion). */
  where?: string;
  note: string;
}

/**
 * Latch-up: how far transistor diffusion may be from a tie, in nm. "well": P-diffusion in an
 * N-well to an N-well tap in the same well; "substrate": N-diffusion outside wells to a
 * substrate tap. Measured from the tie's contacts, as a square reach (the way Magic grows it).
 */
export interface PdkTapDistanceRule {
  tie: "well" | "substrate";
  value: number;
  /** Only these device ids (the rule for higher-voltage devices); a rule without it covers the rest. */
  devices?: string[];
  note: string;
}

/** A mask layer the exporter draws around shapes of a layout layer (for example the nitride cut over poly contacts). */
export interface PdkDerivedLayer {
  name: string;
  gds: [number, number];
  /** Layout layer whose shapes it follows. */
  from: string;
  /** Only shapes that overlap this layout layer. */
  over?: string;
  /** How far it reaches past each shape, nm. */
  grow: number;
  /** Shapes closer than this are drawn as one, nm. */
  merge?: number;
}

/** Extra mask layers one device needs (threshold implants, thick-oxide markers). */
export interface PdkDeviceLayout {
  /**
   * Drawn `grow` nm past the device's transistor diffusion ("active", the default) or past
   * all of its diffusion, ties, well and poly ("cell").
   */
  layers?: { name: string; gds: [number, number]; grow: number; around?: "active" | "cell" }[];
  /** N-well enclosure of this device's diffusion in nm, when it needs more than the rule for ordinary devices. */
  well?: number;
  /** Spacing from this device's N-well to any other N-well in nm, when it needs more than the rule (a high-voltage well). */
  wellSpacing?: number;
  /** The generated cell is meant to pass the PDK's own DRC and LVS decks. */
  signoff?: boolean;
}

/** Wire parasitics of one layout layer. */
export interface PdkLayerParasitics {
  /** Sheet resistance, ohm per square. */
  sheetRes?: number;
  /** Capacitance to the substrate, aF per um^2. */
  areaCap?: number;
  /** Edge capacitance to the substrate, aF per um of edge. */
  fringeCap?: number;
  /** Capacitance to a neighbour on the same layer at minimum spacing, aF per um of parallel run. */
  couplingCap?: number;
  /** Cut layers: resistance of one cut, ohm. */
  cutRes?: number;
}

/** How one sign-off tool is run for this PDK. Paths are below the installed `tech` folder. */
export interface PdkSignoffTool {
  /** Start-up file (Magic's .magicrc, Netgen's setup file) or rule deck (KLayout). */
  file: string;
  /** Environment variables for the run; "{tech}" is the installed tech folder. */
  env?: Record<string, string>;
  /** KLayout: `-rd name=value` variables; "{gds}", "{report}", "{cell}" and "{tech}" are filled in. */
  variables?: Record<string, string>;
  /** Magic: the DRC style to check with. */
  style?: string;
}

export interface PdkLayout {
  /** Manufacturing grid in nm: every exported coordinate is a multiple of it. */
  grid: number;
  /** Routing unit in nm: generated cells put wires, pads and gaps on multiples of it. */
  unit: number;
  /** Layout layer (NWELL, DIFF, POLY, ...) -> mask layer. Layers left out are not exported. */
  layers: Record<string, PdkMaskLayer>;
  /** Mask layer for well and substrate ties, when the PDK draws them apart from transistor diffusion. */
  tap?: PdkMaskLayer;
  /** Design rules in nm (area in nm^2), keyed by layout layer. */
  rules: {
    width: Record<string, number>;
    spacing: Record<string, number>;
    /** Cut layers whose cuts must be exactly this size. */
    cut?: Record<string, number>;
    enclosure: PdkEnclosureRule[];
    area?: Record<string, number>;
    /** Latch-up: the farthest transistor diffusion may be from a well or substrate tie. */
    tapDistance?: PdkTapDistanceRule[];
  };
  derived?: PdkDerivedLayer[];
  /** Per device id. */
  devices?: Record<string, PdkDeviceLayout>;
  parasitics?: {
    layers: Record<string, PdkLayerParasitics>;
    /** Junction capacitance of drawn diffusion, aF per um^2. */
    junctionCap?: number;
    /** Where the numbers come from, for the report. */
    source?: string;
  };
  /** The PDK's own decks, run by Magic, KLayout and Netgen when they are installed. */
  signoff?: {
    magic?: PdkSignoffTool;
    klayout?: PdkSignoffTool;
    netgen?: PdkSignoffTool;
  };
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
  /** Physical layout: mask layers, design rules, parasitics and sign-off decks. Optional. */
  layout?: PdkLayout;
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
