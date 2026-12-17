// PDK package: types and loader. See docs/pdk-package-format.md.
// Nothing outside a package may name a specific PDK, device or model file.

import type { LayerName } from "./layout-types.ts";
import type { PdkSymbolSource } from "./model/pdk-symbol.ts";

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
  /**
   * Values the models exist at that the package does not offer, and why (in plain words):
   * a width whose generated layout breaks a foundry rule, say. They are not in `choices`;
   * a part that has one is reported with this reason and the values it may take.
   */
  withheld?: { values: number[]; reason: string };
}

/** What a device is. It decides the symbol and which checks apply, never the models. */
export type DeviceKind = "nmos" | "pmos" | "resistor" | "capacitor" | "inductor" | "diode" | "npn" | "pnp";

export type PinRole =
  | "drain" | "gate" | "source" | "bulk"
  | "plus" | "minus"
  | "anode" | "cathode"
  | "collector" | "base" | "emitter" | "substrate"
  /** An inductor's centre tap (a three-port, centre-tapped coil). */
  | "centretap";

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
  /** Hierarchical fallback when `terminals` cannot be probed inside a subcircuit. */
  hierCurrent?: { param?: string; sign?: number; perM?: boolean };
  /**
   * Quantities read from one copy of a device netlisted as `multiplierCopies`, which the
   * readout multiplies by m to give the device's total (currents, conductances).
   */
  perCopy?: string[];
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
  /**
   * When the models exist only at some combinations of two parameters' `choices` (a binned
   * model without a fit between its bins): the parameters and every combination they come in,
   * and optionally why. Any other combination is refused (`sizePairProblem` in
   * core/device-offer.ts), even when each value alone is one of the choices.
   */
  sizePairs?: PdkSizePairs;
  /** SPICE line template. {name}, {pin.<pin>}, or {<expression over params>}. */
  spice: string;
  /**
   * The models ignore `m` on the device's subcircuit (IHP's HBTs fix their transistor's m=1
   * and read `m` only to scale mismatch), so the netlist writes m parallel copies with m=1:
   * `X<name>`, `X<name>__2`, ... The operating point reads the first and scales `op.perCopy`.
   */
  multiplierCopies?: boolean;
  /**
   * The line for LVS netlists, when the PDK's extraction names or sizes the device otherwise
   * than the simulation line does (same placeholders as `spice`).
   */
  lvs?: string;
  /**
   * Voltage limits. Transistors give vgsMax and vdsMax; other devices give vMax. A bipolar with a
   * substrate pin may give vSubMax, its isolation junction's reverse rating (collector, or base,
   * to substrate); it defaults to the package's highest supply maximum.
   */
  ratings: { vgsMax?: number; vdsMax?: number; vMax?: number; vSubMax?: number };
  /**
   * Transistors: Pelgrom threshold mismatch AVt in mV·µm, measured from the foundry's mismatch
   * models by `node tools/measure-avt.ts` (core/mismatch-avt.ts), which says how in `measured`.
   * The mismatch contribution analysis estimates it from the oxide when left out.
   */
  mismatch?: { avt: number; measured?: string };
  /**
   * Noise of the device for phase noise from a transient (core/device-noise.ts), measured from
   * the package's own models with ngspice `.noise` by `node tools/measure-noise.ts`, which says
   * how in `measured`. Left out, a transistor gets a generic long-channel estimate and says so.
   */
  noise?: PdkDeviceNoise;
  /**
   * Capacitors: capacitance against size, measured from the package's own models with an
   * ngspice AC analysis by `node tools/measure-capacitance.ts`, which says how in `measured`.
   * Sizing a capacitor to a value (core/passive-size.ts) needs it.
   */
  capacitance?: PdkCapacitance;
  /** Model sets (keys of simulator.ngspice.modelSets) a netlist needs when it uses this device. */
  models?: string[];
  /** Text shown beside the symbol, with {param} placeholders, e.g. "{w}/{l}". */
  display?: string;
  /**
   * The package's symbol for the device: a key of `Pdk.symbols` (a `symbols/<name>.json` or
   * `.sym` file beside pdk.json). Left out, the device is drawn from its `kind`.
   */
  symbol?: string;
  /** How to read the operating point; devices without it are not annotated. */
  op?: PdkOp;
  /**
   * Set when the models this package installs cannot simulate the device yet (a compact model
   * it does not compile): why, and what to do. The design checks report it before a run.
   */
  simNote?: string;
}

/**
 * A capacitor's capacitance against its size (`PdkDevice.capacitance`), measured from its models
 * at zero bias (`node tools/measure-capacitance.ts`): C = (areaFfPerUm2·w·l +
 * perimFfPerUm·2(w + l) + fixedFf)·m fF, w and l in µm, the other parameters at their defaults.
 */
export interface PdkCapacitance {
  /** fF per µm² of w·l. */
  areaFfPerUm2: number;
  /** fF per µm of the perimeter 2(w + l) (fringe). */
  perimFfPerUm: number;
  /** fF per instance whatever its size (terminals, edges the fit cannot split); left out when zero. */
  fixedFf?: number;
  /** False when the models do not multiply the capacitance by m (sizing then keeps m = 1). */
  multiplier?: false;
  /**
   * Set when the capacitance depends on the bias (a MOS varactor): C at the ends of a sweep
   * of the plus pin against the minus pin, relative to C at zero bias.
   */
  tuning?: { vMin: number; vMax: number; ratioAtVMin: number; ratioAtVMax: number };
  celsius: number;
  measured: string;
}

/** The combinations two device parameters are modelled at (`PdkDevice.sizePairs`). */
export interface PdkSizePairs {
  /** The two parameter names, e.g. ["w", "l"]. */
  params: [string, string];
  /** Every modelled combination, in the order of `params`. */
  pairs: [number, number][];
  /** Why only these combinations, in a sentence (for example, which model file defines them). */
  reason?: string;
}

/** Model files that are only read when a device that needs them is in the circuit. */
export interface PdkModelSet {
  /** Other sets that must be read first. */
  requires?: string[];
  /** Netlist lines for every corner. "{models}" is the folder of the installed model files. */
  lines?: string[];
  /** Extra netlist lines per corner id. */
  corners?: Record<string, string[]>;
  /**
   * The set's statistical models per Monte Carlo mode, when the foundry ships them. A mode left
   * out reads the set's normal lines (at the corner the run uses).
   */
  monteCarlo?: Partial<Record<MonteCarloMode, PdkStatLines>>;
}

/**
 * What a Monte Carlo run varies: "process" draws one global (wafer-to-wafer) variation per run
 * that moves every device together; "mismatch" gives every device its own local variation;
 * "both" does both, as a real die sees them.
 */
export type MonteCarloMode = "both" | "mismatch" | "process";
export const MONTE_CARLO_MODES: readonly MonteCarloMode[] = ["both", "mismatch", "process"];
export const MONTE_CARLO_MODE_LABELS: Record<MonteCarloMode, string> = {
  both: "Process and mismatch",
  mismatch: "Mismatch only",
  process: "Process only",
};

/**
 * Model lines for one Monte Carlo mode. With `lines` or `corners` the normal lines are left out
 * (`lines: []` reads nothing); without either, the normal lines are read with `replace` applied.
 */
export interface PdkStatLines {
  /** Lines for every corner. */
  lines?: string[];
  /** Lines per corner id, after `lines`. A mode with these keeps the run's corner. */
  corners?: Record<string, string[]>;
  /** Text replacements, applied to the lines read. */
  replace?: [string, string][];
}

/** One Monte Carlo mode of a package: its base model lines and what it switches on per device. */
export interface PdkMonteCarloMode extends PdkStatLines {
  /** What varies, in a few words, for the settings and the run's header. */
  varies: string;
  /** What to know before using the mode (a limit of the foundry's models), shown with the settings. */
  note?: string;
  /**
   * Text added to the instance line of these devices (by device id), for models that switch a
   * device's own mismatch on per instance (such as `mm_ok=1`).
   */
  deviceParams?: Record<string, string>;
}

/** The package's Monte Carlo setup (simulator.ngspice.monteCarlo). */
export interface PdkMonteCarlo {
  /** What varies (packages with a single statistical mode, and the summary of the others). */
  varies: string;
  /** Single-mode packages: lines that replace the corner's (the run is then not tied to the corner). */
  lines?: string[];
  /** Single-mode packages: text replacements on the lines used. */
  replace?: [string, string][];
  /** The modes the models offer. Without it, the lines above are the package's only mode. */
  modes?: Partial<Record<MonteCarloMode, PdkMonteCarloMode>>;
  /** The mode a run uses when its settings name none ("both" when left out and offered). */
  defaultMode?: MonteCarloMode;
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
  /**
   * Text edits made to a downloaded file after its checksum is verified, for a deck that
   * needs a small portability fix (each `find` must occur in the file, or setup fails).
   */
  patches?: { file: string; find: string; replace: string; why: string }[];
  /**
   * After the download: copy only these GDS structures (each with every structure it places,
   * byte for byte) from a large GDS file into a small one, then delete the large file. Paths
   * are below `dest`. Keeps the install and the app bundle small. `sha256` pins the result
   * (the cut is deterministic): setup checks it, and every reader checks the file against it,
   * also after unpacking the compressed copy the desktop app ships.
   */
  subset?: { from: string; to: string; structures: string[]; sha256?: string; also?: string[] }[];
}

/** The engines a package may draw PCells with (docs/pdk-package-format.md, PCells). */
export const PCELL_ENGINES = ["klayout-python"] as const;

/**
 * A foundry PCell library the package installs (`sources`) and draws devices with
 * (docs/pdk-package-format.md, PCells). `engine` "klayout-python": Python with KLayout's `klayout`
 * module imports `import` (after `init()` when given) with `paths` first on `sys.path`; the import
 * registers the library under its name (and `technology`, when the library is bound to one).
 */
export interface PdkPcellLibrary {
  engine: "klayout-python";
  /** Folders below the installed tech folder put first on Python's path. */
  paths: string[];
  /** The Python package that registers the library when imported. */
  import: string;
  /** A function of that package to call after the import, when the import alone registers nothing. */
  init?: string;
  /** The KLayout technology the library is bound to (IHP's `sg13g2`), set on the layout it draws into. */
  technology?: string;
  /** What is installed (the upstream commits), recorded with every cell it draws. */
  version: string;
  /** Environment variables the library reads, set when not already set. */
  env?: Record<string, string>;
  /** What the library is, for messages ("IHP sg13g2_pycell_lib"). */
  label?: string;
}

/**
 * A device drawn by a foundry PCell (`layout.devices.<id>.pcell`). `params` are the PCell's own,
 * with `{name}` standing for the instance's value of the device parameter `name` (`"{w}u"` gives
 * the string "0.5u"; a template that is exactly `"{w}"` gives the number). `pins` names, for each
 * device pin, the PCell's terminal it is (the PCell's pin shapes carry their terminal's name); a
 * substrate or bulk pin left out gets a tie beside the cell.
 */
export interface PdkDevicePcell {
  engine: "klayout-python";
  /** A key of `layout.pcellLibraries`. */
  library: string;
  /** The PCell's name in the library. */
  cell: string;
  params: Record<string, string | number | boolean>;
  pins: Record<string, string>;
  /** Clearance (nm) other shapes keep from the cell per layout layer; by default the layer's spacing. */
  keepout?: Record<string, number>;
  /** Why the cell may not be turned a quarter (its decks measure it along its own axes). */
  upright?: string;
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
  /** Leave inner shapes of this kind out ("tap": a contact on a tie, held to a tie rule of its own). */
  except?: "tap";
  /** Only inner shapes that overlap this layout layer (a contact on poly, a contact on diffusion). */
  where?: string;
  /**
   * An inner shape inside this marker layer with none of the outer layers over it at all is
   * exempt: the foundry's own exception (an unimplanted Schottky anode under its marker). One
   * partly covered is still checked.
   */
  bareIn?: string;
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

/**
 * Spacing between shapes of two different layers (nm), measured as the Euclidean distance between
 * shapes that neither touch nor overlap: field poly to diffusion, a poly contact to diffusion,
 * an N-well to N+ diffusion outside it.
 */
export interface PdkLayerSpacingRule {
  a: string;
  b: string;
  value: number;
  /** Only `a` shapes that overlap this layer (a contact on poly). */
  aOn?: string;
  /** Only `b` diffusion of this type (n: outside any P+ implant; p: inside one). */
  bType?: "n" | "p";
  /** Only `b` shapes outside this layer (diffusion outside the N-well). */
  bOutside?: string;
  note: string;
}

/**
 * A larger spacing next to a wide wire: to any shape of `layer` from one wider than `width` in both
 * directions (nm); with `runLength`, only where the two run side by side for more than that (nm).
 */
export interface PdkWideSpacingRule {
  layer: string;
  width: number;
  value: number;
  runLength?: number;
  note: string;
}

/**
 * Process antenna limit for one layer: the ratio of the layer's conductor connected to a gate
 * (before a diffusion connects to it) to that gate's area. "area": drawn area; "sidewall": the
 * perimeter times the layer's thickness (`thicknessUm`, else the stackup's). `cumulative`: the
 * layers from metal 1 up to this one are summed.
 */
export interface PdkAntennaRule {
  layer: string;
  ratio: number;
  mode?: "area" | "sidewall";
  thicknessUm?: number;
  cumulative?: boolean;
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
   * Drawn `grow` nm past the device's transistor or junction diffusion ("active", the
   * default; one box per junction for a diode), past each resistor body ("body"), past each
   * resistor body with its contacted heads ("unit"), past each contacted head of a resistor
   * but not into its body ("heads": a high-resistance poly's implant), past each gate (poly over
   * the device's diffusion, ties included: "gate", a varactor's threshold implant), past the
   * device's own N-well ("well"; with a negative `grow`, a buried layer inside it), past its drawn
   * diode or bipolar marker ("marker"), or past all of its diffusion, ties, well
   * and poly ("cell"). `grow` may be negative. With "body",
   * `across` (nm) replaces `grow` across the resistor's width, so a block can overhang the
   * poly sideways while its ends stay on the body's ends. `min` (nm) widens a box narrower than
   * that about its centre (a mask with a least width larger than the device, such as a poly resistor's implant).
   * `merge` (nm): boxes of this mask (from any device) closer than that are joined across the gap
   * where they face each other (the mask's own spacing rule, a thick-oxide marker's say).
   * "island": one box per island of the device's diffusion (a native marker that may hold one
   * potential only). `clear` (nm): other diffusion keeps this far outside the box (the mask's
   * spacing to unrelated diffusion), so the generator draws the device's tie as a guard ring that far out.
   */
  layers?: { name: string; gds: [number, number]; grow: number; around?: "active" | "island" | "cell" | "body" | "unit" | "heads" | "gate" | "well" | "marker"; across?: number; min?: number; merge?: number; clear?: number }[];
  /** N-well enclosure of this device's diffusion in nm, when it needs more than the rule for ordinary devices. */
  well?: number;
  /** Spacing from this device's N-well to any other N-well in nm, when it needs more than the rule (a high-voltage well). */
  wellSpacing?: number;
  /**
   * A junction diode drawn as the foundry's device: diffusion on `terminal` (n+ for a cathode,
   * p+ for an anode) whose other side is the substrate (`"substrate"`: a substrate tie beside
   * it carries the anode) or an N-well (`"well"`: the well around the junction, with a well
   * tie, carries the cathode). `"wellBeside"` (an anode): an N-well diode whose deck marks a
   * p+ diffusion and an N-well beside it as one device: the p+ (w × l, the area the deck
   * measures) and an N-well of the same size beside it, its n+ tie carrying the cathode.
   * Without it a diode is drawn as a placeholder.
   */
  junction?: { terminal: "anode" | "cathode"; other: "substrate" | "well" | "wellBeside" };
  /**
   * A MOS varactor drawn as the foundry's device: one gate (the plus pin, `POLY`) across n+
   * diffusion drawn as a tie of its own N-well (the minus pin; the tie mask, the n implant),
   * contacted on both sides `contactGap` nm from the gate, the gate contacted on a poly head
   * above the diffusion, the N-well reaching `wellPastPoly` nm past all of the gate's poly (head
   * included), and a substrate tie beside the well (the substrate pin) at least `tieGap` nm
   * from it. w is the gate's width along the diffusion, l its length.
   */
  mosVaractor?: { contactGap: number; wellPastPoly: number; tieGap?: number };
  /**
   * A Schottky diode (a diode): the cathode an n+ diffusion of w x l, the anode an unimplanted
   * diffusion of the same size beside it at least `anodeGap` nm away, both contacted and under
   * one diode marker (written to the foundry's mask with a `layers` entry around "marker"; so is
   * the deep well, grown `wellEnclosure` nm past the marker). A substrate-tie ring `ringGap` nm
   * outside that well, on the circuit's ground, surrounds it.
   */
  schottky?: { anodeGap?: number; wellEnclosure: number; ringGap: number };
  /**
   * A differential MOS varactor: `nx` plus and `nx` minus gate fingers, l wide, interleaved
   * `fingerSpacing` nm apart on one n+ diffusion in an N-well (the bulk pin), drawn as two poly
   * combs so each plate is one piece of poly: the plus fingers rise from a contacted bar below the
   * diffusion, the minus fingers hang from one above it. The varactor's core (a buried layer the
   * package writes around the well with a `layers` entry grown -(wellEnclosure + coreInset)) ends
   * `coreInset` nm inside the diffusion; each finger runs w into it and stops `endGap` nm (or a
   * contact and its gaps, if more) short of its far edge, where well contacts stand between the
   * other plate's fingers. A column of well contacts `contactGap` nm from the outer fingers stands
   * on each side, the N-well reaches `wellEnclosure` nm past the diffusion, and a substrate tie
   * `tieGap` nm from the well carries the substrate pin.
   */
  varactorPair?: { fingerSpacing: number; endGap: number; contactGap: number; wellEnclosure: number; tieGap: number; coreInset: number };
  /**
   * Sign-off checks that cannot compare this device, by check ("lvs-netgen"), each with why (the
   * deck's own extraction of it, quoted). The check leaves the device out of the schematic it
   * compares, and its report says so with this reason: the check still compares everything else,
   * and the device is compared by the other LVS checks.
   */
  uncompared?: Record<string, string>;
  /**
   * A text the foundry's decks recognise the device by (a varactor's recognition text), written on
   * this mask on the middle of its diffusion's left edge (marking the diffusion without naming a
   * net); an inductor's (`spiral`) goes on the middle of its marker.
   */
  text?: { text: string; gds: [number, number] };
  /** Resistors: the least distance from the body's end to a contact in the head, nm (when the foundry asks for more than the contact rules give). */
  contactGap?: number;
  /**
   * Resistors whose body is diffusion (not poly): body and contacted heads on `implant`; with
   * `well` the resistor sits in an N-well whose tie is its substrate pin. `contactGap` spaces
   * the head's contacts from the body. With `layer: "NWELL"` the body is the N-well itself (a
   * well resistor), each end a well tie on `implant`.
   */
  diffusionBody?: { implant: "NIMP" | "PIMP"; well?: boolean; layer?: "DIFF" | "NWELL" };
  /**
   * Resistors whose heads hold the foundry's slot contacts (a high-resistance poly): each head
   * is the body's width and `length` + `enclosure` long, and holds `layer` cuts `width` ×
   * `length` (nm) running along the body from the body's end outward, `spacing` apart across
   * the head and kept `enclosure` inside it. Metal 1 covers the head and reaches `enclosure`
   * over the body. Without it a resistor head holds one square contact.
   */
  contactSlot?: { layer: string; width: number; length: number; spacing: number; enclosure: number };
  /**
   * The least distance to the tie's diffusion, nm, when the foundry asks for more than the
   * diffusion rules give: from a resistor's head to its substrate tie (a layer around the heads
   * needs room), or from a junction diode's diffusion to the tie of its other terminal.
   */
  tieGap?: number;
  /**
   * A metal-insulator-metal capacitor drawn as the foundry's device: the bottom plate on
   * layout layer `bottom`, the top plate on the `MIM` layer (the package maps it to the
   * foundry's plate mask), reached from `top` through `via` cuts that sit on the plate. Every
   * distance is nm. `bottomEnclosure`: bottom plate past the top plate; `viaEnclosure`: top
   * plate past each cut; `clearance`: from the bottom plate to other metal on its layer (where
   * the top plate's connection goes down). `viaPitch` spaces the cuts (cut + spacing when absent).
   * `plate` writes the top plate to another mask than the `MIM` layer's (a second MIM layer
   * between higher metals). Without it a capacitor is drawn as a placeholder.
   */
  mim?: { bottom: string; top: string; via: string; bottomEnclosure: number; viaEnclosure: number; clearance: number; viaPitch?: number; minSide?: number; plate?: { name: string; gds: [number, number] } };
  /**
   * An inductor drawn as the foundry's spiral (`core/layout-inductor.ts`): an octagonal coil on
   * the package's two top metals (`spiralInductorCell`; "symmetric": a differential coil whose
   * turns cross on the metal below, its two ports side by side; "single": a spiral with an
   * underpass), its params `w` (wire width), `s` (space between turns), `d` (inner diameter
   * across the flats) and `nr` (turns), all µm but `nr`. The coil lies under the `IND` marker
   * layer, drawn `markerMargin` nm past the coil; its leads run `lead` nm past the coil and
   * cross the marker's edge, so the metal outside it carries the ports. Extraction, the
   * built-in LVS and the foundry decks recognise the device by that marker; inside it the coil's
   * metal is not a wire. `ports` names each pin's port (written on the marker's text layer
   * where its lead crosses the marker's edge, under a box on the marker's pin layer reaching
   * `portReach` nm to each side of the edge): IHP's "LA" and "LB". The simulation model is the
   * RF extraction of the drawn coil with its skin effect fitted about `modelGhz` (default 5);
   * the device's `spice` line calls it as `{spiral}`. A device with a `centretap` pin is drawn
   * with the coil's centre tap as a third port; `portsInside` draws the ports from the innermost
   * turn on the crossing metal and the tap from the outermost turn on the winding metal (IHP's
   * "inductor3": its decks look for "LA" and "LB" on the crossing metal and "LC" on the winding).
   */
  spiral?: { topology: "symmetric" | "single"; markerMargin: number; lead: number; portReach: number; ports?: Record<string, string>; modelGhz?: number; portsInside?: boolean };
  /**
   * By check ("drc-magic"): rules whose findings inside the device's marker (`layer`, by default
   * an inductor's `IND`; a MIM capacitor's `MIM`) do not count, with why: the foundry's own deck
   * exempts the marked area from them, and a deck that does not (Magic's) still reports them
   * there. They are listed apart.
   */
  markerExempt?: Record<string, { rules: string[]; why: string; layer?: string }>;
  /**
   * Lay the device out as this fixed foundry cell (a key of `layout.cells`) instead of
   * generating it. Each of its multiplier copies is one placement of the cell.
   */
  cell?: string;
  /**
   * Lay the device out with the foundry's own PCell (`core/pcell.ts`), when a Python with
   * KLayout's module is found: each multiplier copy is one placement of the cell the PCell draws
   * at the instance's parameters, placed as a fixed foundry cell. Without the runtime, or when
   * the PCell fails, the generator draws the device itself and says why.
   */
  pcell?: PdkDevicePcell;
  /**
   * `-rd` variables the KLayout LVS deck needs to compare this device (GF180MCU's
   * `{ "poly_res": "2k" }`): for a process option the deck extracts one value of per run.
   * A layout whose devices ask for different values of one variable cannot be compared in one run.
   */
  lvsVariables?: Record<string, string>;
  /**
   * Transistors: draw each finger and each multiplier copy as its own one-finger strip, so no
   * poly joins two gates (a native NMOS whose marker forbids that). Not in a modgen or a
   * matched pair; dummies are not drawn.
   */
  splitFingers?: boolean;
  /** The generated cell is meant to pass the PDK's own DRC and LVS decks. */
  signoff?: boolean;
  /** Why the package does not mark this device `signoff` (which deck fails, and on what). */
  signoffNote?: string;
  /**
   * Values of a parameter at which a `signoff` device is drawn as the foundry draws it but a deck
   * still fails (`{ "w": { "values": [0.35], "note": "which deck, what it flags" } }`). An
   * instance with one of them is marked unproven: the sign-off coverage note and the tapeout
   * precheck name it with the note; every other value is signed off.
   */
  signoffExcept?: Record<string, { values: number[]; note: string }>;
  /**
   * Findings a deck reports inside each placement of the device's foundry cell (`cell`), by
   * check ("drc-magic"): the foundry's own, as it delivers the cell. The count is per placement
   * and `rules` names them; the device's sign-off note says so, and the real-deck tests hold
   * every run to exactly that many inside the cell and none outside it.
   */
  foundryFindings?: Record<string, { count: number; rules: string[] }>;
}

/**
 * A fixed foundry cell (a bipolar, an I/O pad, a seal ring): the foundry's GDS structure is
 * placed as it is, never redrawn. Everything the tools need to know about it is declared here;
 * the GDS itself is read only when a layout is exported. Distances are nm, in the structure's
 * own coordinates. See docs/pdk-package-format.md.
 */
export interface PdkFoundryCell {
  /** GDS file below the installed `tech` folder (setup puts it there), and the structure in it. */
  file: string;
  structure: string;
  label?: string;
  /** The structure's extent: [x1, y1, x2, y2]. */
  bbox: [number, number, number, number];
  /**
   * Where each terminal can be reached: a rectangle of the foundry's own metal on a layout
   * layer, large enough for a via with its enclosure. Pin names are the device's pin names
   * (or, for a pad, the pad's terminals). A device pin left out (the substrate) is reached
   * beside the cell. `substrate: true` marks a terminal that is the substrate itself (a
   * vertical PNP's collector), which the built-in LVS then joins to the substrate.
   */
  pins: { name: string; layer: string; box: [number, number, number, number]; substrate?: boolean }[];
  /**
   * Layout layer -> clearance, nm: nothing else may be drawn on that layer within this distance
   * of `bbox`, except a via landing on a pin. `{ clearance, box }` measures it from `box`
   * instead, for a layer the cell uses only in part of its area.
   */
  keepout: Record<string, number | { clearance: number; box: [number, number, number, number] }>;
  /** The PDK device this cell is (LVS sees one device of that model). Absent for pads and rings. */
  device?: string;
  /**
   * Why the cell may not be turned a quarter (90° or 270°), when a foundry deck reads it by
   * orientation (a bipolar's emitter length measured along the cell's own vertical axis, say).
   * Its placements may still be turned a half or mirrored; a quarter turn is refused with this.
   */
  upright?: string;
  /**
   * The device parameters the foundry drew this cell with (`{ "le": 1 }`). An instance with
   * other values (the multiplier aside) is drawn as a placeholder, and the app says so.
   */
  params?: Record<string, number>;
  /**
   * What a foundry deck reports inside this cell as the foundry delivers it, per check
   * ("drc-magic", "lvs-klayout"), recorded exactly so a run can be held to it: `findings` are DRC
   * findings by rule and box in the cell's own coordinates (nm), `devices` are KLayout LVS device
   * differences whose layout device lies in the cell, by device class and the compared parameter
   * values on each side. A placement passes only when the run finds exactly these there (each
   * finding once, at its box; each device with these values) and nothing else. Findings that
   * depend on what abuts the cell (merged substrate ties, edge effects) are recorded as they come
   * out beside the neighbours `note` names; another arrangement that changes them fails.
   */
  foundryFindings?: Record<string, PdkRecordedFindings>;
}

/** Findings a foundry deck reports inside a fixed foundry cell (`PdkFoundryCell.foundryFindings`). */
export interface PdkRecordedFindings {
  findings?: { rule: string; box: [number, number, number, number] }[];
  devices?: { device: string; layout: Record<string, number>; schematic: Record<string, number> }[];
  /** Where these were recorded (the deck, the arrangement) and why they are the foundry's own. */
  note: string;
}

/**
 * A shuttle's user area for an analog core (Tiny Tapeout's analog tile, a harness's user
 * project area): its outline and the pins the shuttle wires to, as its template file declares
 * them. Distances are nm, in the area's own coordinates (its lower left corner at 0, 0).
 * See docs/pdk-package-format.md.
 */
export interface PdkHarness {
  label: string;
  /** Precheck template ids (`SHUTTLE_TEMPLATES` in core/digital-flow.ts) this area is for. */
  shuttles: string[];
  /**
   * The template file the frame is copied from: below the installed tech folder, and where it came
   * from (pinned in sources.lock.json). `snap` (nm) rounds the template's coordinates to that grid
   * before the frame is compared with it, for a template whose numbers are a rounding step off
   * the shuttle's own layout.
   */
  source: { file: string; url: string; snap?: number };
  /** The area's outline: [x1, y1, x2, y2]. */
  die: [number, number, number, number];
  /** Every pin of the template: name, layout layer, rectangle and direction. A name may repeat (one pin at several places); a pin may reach past the outline. */
  pins: { name: string; layer: string; box: [number, number, number, number]; direction: "input" | "output" | "inout" }[];
  /**
   * The supply and ground nets: those the template names without geometry (DEF SPECIALNETS), or
   * names of frame pins (a shuttle that hands the supplies over on pins of the frame; the core's
   * supply is then wired to that pin).
   */
  power: { net: string; use: "power" | "ground" }[];
  /** Pins meant for analog signals (a prefix: "ua["); the rest are the digital interface. */
  analogPrefix?: string;
  /** Routing from the core to the pins: one layer per direction, wire width, spacing and the margin around the core (nm). */
  route: { horizontal: string; vertical: string; width: number; spacing: number; margin: number };
  /** The shuttle's own rules the generator does not check, in plain words, each with where it is written. */
  requirements: string[];
  /**
   * The supply stripes the shuttle takes power from: one vertical stripe per supply in `power`,
   * on `layout layer` `layer`, `width` wide (the shuttle accepts no less than `minWidth`), its ends
   * `inset` from the area's bottom and top edges (the shuttle accepts no more than `reach`),
   * `spacing` apart. Placing draws them beside the core and wires each to the core's supply pin.
   */
  stripes?: { layer: string; width: number; minWidth: number; inset: number; reach: number; spacing: number; source: string };
  /** Frame pins the shuttle wants tied to a supply when the design leaves them unwired (name prefixes), and that supply. */
  tie?: { net: string; pins: string[]; source: string };
  /** How many analog pins a design may wire: the first ones, in order and without gaps. Left out, any may be wired. */
  analogUsable?: number;
  /** Layout layers a design in the area may not draw on (the shuttle's own power grid uses them). */
  forbiddenLayers?: string[];
  /** The top cell's name when the shuttle fixes it (it places the area by that name). */
  top?: string;
  /** What the shuttle's project repository takes, written by `harnessSubmission` (`core/harness-submission.ts`). */
  submission?: PdkHarnessSubmission;
  /**
   * The shuttle's own empty layout of the area, which its precheck compares with the design outside
   * the outline (an XOR): the file (below the installed tech folder, pinned like `source`), how far
   * past the outline it draws the metal of each frame pin that ends on the outline (`reach`, nm), and
   * the pin shapes it draws that the template leaves out (`pins`: on other layers), and where the file
 * comes from (`source`). Placing draws
   * both, so the layout is the empty one there; setup holds the package to the file
   * (`emptyLayoutProblems` in core/harness.ts).
   */
  emptyLayout?: { file: string; url: string; reach: number; pins: PdkHarness["pins"]; source: string };
}

/**
 * The files a shuttle's project repository takes for a harnessed design. Paths and texts may use
 * `{top}` (the top cell's name), `{title}`, `{author}`, `{description}`, `{analogPins}` (how many
 * analog pins are wired), `{clockHz}` (the clock's frequency in Hz when `clockPin` is wired, else 0)
 * and `{pin:<frame pin>|<another>}` (what the design uses the first of those pins it wires for, ""
 * when none); values are escaped for a double-quoted YAML string.
 */
export interface PdkHarnessSubmission {
  /** The top cell's name starts with this, and holds only letters, digits and "_" (left out when the harness fixes the name, `top`). */
  topPrefix?: string;
  /**
   * Repository paths of the layout (GDSII), its abstract (LEF), the Verilog black box, the project
   * description, the documentation, and the schematic netlist the shuttle's LVS compares the layout
   * with (`spice`: a `.subckt` of the top cell with every frame pin as a port, in `ports` order).
   */
  files: { gds: string; lef: string; verilog: string; info?: string; doc?: string; spice?: string };
  /** Direction of the supply ports in the Verilog black box. */
  supplyDirection: "input" | "inout";
  /**
   * The order of the black box's and the netlist's ports, by bus or pin name (a bus's bits from the
   * highest down), as the shuttle's own empty wrapper lists them; left out, the frame's order.
   */
  ports?: string[];
  /** A Verilog macro the black box puts the supply ports under (`ifdef`), as the shuttle's wrapper does. */
  powerGuard?: string;
  /**
   * Pins the submission can configure, by name prefix: wiring any other frame pin is a problem
   * (Caravel's digital GPIO controls need a mode and drivers the bundle does not write).
   */
  wirable?: string[];
  /**
   * The pads' modes for `{gpio:<n>}` in `text` (pad number n): `wired` when the design wires one of
   * the frame pins `pads[n]` lists, else `unwired`. Two of one pad's pins wired to different nets is
   * a problem (the pad joins them).
   */
  gpio?: { wired: string; unwired: string; pads: Record<string, string[]> };
  /** More files the repository takes: path -> lines, with the placeholders above and `{gpio:<n>}`. */
  text?: Record<string, string[]>;
  /** The frame's clock pin, whose frequency `{clockHz}` gives when the design wires it. */
  clockPin?: string;
  /** The project description file's lines (`files.info`), with the placeholders above. */
  info?: string[];
  /** The documentation file's lines (`files.doc`): also `{pinTable}` (the wired pins), `{howToTest}` and `{externalHardware}`. */
  doc?: string[];
  /** Where the format is defined. */
  source: string;
}

/**
 * The foundry's I/O pad library, placed as a ring of fixed cells around a core
 * (`core/pad-ring.ts`). Every cell named here is a key of `layout.cells`, drawn the way it sits
 * on the bottom edge of the die: its bond edge at y = 0, its core edge up (or, with
 * `coreEdge: "bottom"`, the way it sits on the top edge: its core edge at y = 0, its bond edge
 * up). The other sides are the same cell turned (east 90°, north 180°, west 270°). Cells of
 * different heights are lined up at their bond edge. Distances are nm.
 * See docs/pdk-package-format.md.
 */
export interface PdkPadRing {
  /** The library's name ("sg13g2_io"), for messages and the netlist. */
  library: string;
  label?: string;
  /**
   * How far the ring reaches in from its bond edge: the height of its deepest cell (and of
   * anything a cell draws past its core edge). The core and its wiring stay inside that.
   */
  depth: number;
  /**
   * Which edge of the cells as drawn faces the core: "top" (the default; the bond edge is at
   * y = 0) or "bottom" (the core edge is at y = 0 and the bond edge at the top, and the corner
   * is drawn for the upper-right corner of the die).
   */
  coreEdge?: "top" | "bottom";
  /** Ring cells start on multiples of this along a side (the library's site); every side is a multiple of it. */
  site: number;
  /**
   * The corner cell, as drawn for the lower-left corner (its bond edges at x = 0 and y = 0; the
   * upper-right corner with `coreEdge: "bottom"`). It need not be square: its width lies along
   * the side that starts at it, its height along the side that ends at it.
   */
  corner: string;
  /** Filler cells that close the gaps between pads (by abutment of the ring's supply rails), any order. */
  fillers: string[];
  /**
   * Ring cells every ring gets one of, placed among the fillers: cells that join rails inside
   * themselves (a slice that ties one rail to another), without a bond pad or a terminal.
   */
  links?: string[];
  /**
   * Filler (nm, rounded up to the site) the generator keeps on both sides of every pad and link
   * cell: between two of them and between one and a corner. For a library whose pads draw past
   * their own outline into the cell beside them (a strap onto the neighbour's rails), which is
   * only clean over a filler. Absent: pads may abut.
   */
  padGap?: number;
  /** The pad kinds the library offers, by id ("analog", "input", "vdd", ...). */
  kinds: Record<string, PdkPadKind>;
  /**
   * The supply rails every ring cell carries and joins by abutment, by pin name, with what each is:
   * "core-supply" and "core-ground" are the core's own supply and ground; "io-supply" and
   * "io-ground" are the pad ring's own (`net` names them in the chip); "bus" is any other net
   * the ring carries round (an analog test bus, a quiet supply the pads make themselves). Two
   * rails with one net are one net in the chip (a `links` cell joins them).
   */
  rails: Record<string, { role: "core-supply" | "core-ground" | "io-supply" | "io-ground" | "bus"; net?: string }>;
  /** Pad kinds a chip must have at least one of (the ring's supplies). */
  required?: string[];
  /**
   * The signal pad kind that brings a further core supply or ground domain in on its own pad,
   * wired straight to that domain's core pin (the ring's core rails carry one supply and one
   * ground). Left out, the library's analog signal pad.
   */
  domainPad?: string;
  /**
   * The pad cells' subcircuits for LVS, below the installed tech folder (the foundry's CDL):
   * written into the schematic netlist the decks compare, as the foundry's flow does.
   */
  netlist?: string;
  /** More netlist files read with `netlist` (a library that keeps its cells' subcircuits in several). */
  netlists?: string[];
  /**
   * The netlist's substrate net (a name its subcircuits use without a port, like "sub!"): it is
   * made a port of every subcircuit that needs it and tied to the core's ground, which the
   * core's own substrate taps join to the substrate in the layout.
   */
  substrate?: string;
  /** Variables for the KLayout LVS deck that replace the package's own for a chip with this ring (the foundry cells need tap extraction, for example). */
  lvsVariables?: Record<string, string>;
  /** Keep the ring this far from the die edge (it holds the bond pads and the seal ring). */
  edge: number;
  /**
   * The bond pad drawn on each pad's bond edge, from the package's rules: a `width` × `height`
   * rectangle at `x`, `y` in the pad cell's own coordinates (its lower-left corner), drawn on each
   * `layers` entry (GDS layer and datatype; `box` a part of it in the bond pad's own coordinates,
   * `grow` nm outward, negative inward: the pad opening); `conductor` is the layout layer of its
   * metal, `pin` the pad's pin it lands on, and `label` the GDS text layer of the chip's terminal.
   * Left out, the pad cells carry their own bond pad: the chip's terminal is then the cell's
   * `bond` pin (its rectangle in `layout.cells.<id>.pins`).
   */
  bondpad?: { width: number; height: number; x: number; y: number; layers: { gds: [number, number]; box?: [number, number, number, number]; grow?: number }[]; pin: string; label?: [number, number]; conductor: string };
  /**
   * How the generator wires the core to the pads: wires parallel to a side's edge run on
   * `horizontal` for the south and north sides and `vertical` for east and west (and the other
   * way across), `width` wide and `spacing` apart. Both layers must be above every metal of the core.
   */
  route: { horizontal: string; vertical: string; width: number; spacing: number; margin: number };
}

/** One pad kind of a pad library. */
export interface PdkPadKind {
  /** Key of `layout.cells`. */
  cell: string;
  label: string;
  /** "signal": carries one of the core's nets; the others tie the ring's rails to the outside. */
  role: "signal" | "core-supply" | "core-ground" | "io-supply" | "io-ground";
  /** The cell's subcircuit pins, in order (as the netlist declares them). */
  ports: string[];
  /** The pin on the bond pad: the chip's terminal. */
  bond: string;
  /** Pins on the core edge that the core's nets reach, the first one the pad's own net (`role: "signal"`). */
  core?: string[];
  /** A pin the generator ties the core's supply or ground to (a landing on the rail at the core edge). */
  tie?: string;
  /**
   * A supply or ground pad whose bond pad is a pin of its own (not the rail's): the rail it
   * feeds inside the cell. The chip's terminal then carries that rail's net.
   */
  rail?: string;
}

/**
 * A seal ring drawn from the package's rules around the die (`core/pad-ring.ts`), the way the
 * foundry's own generator draws it: bands `width` wide along the four die edges whose corners
 * turn in a staircase of `steps` square steps (all rectangles, no 45° edges). From the die edge:
 * `edge` of empty margin, the passivation band, `metalGap`, then one band on every `metals`
 * layer with a line of cuts (each `cuts` layer, as wide as its cut) `cutInset` inside it.
 * `boundary` marks the sealed die (the whole die). Distances are nm.
 */
export interface PdkSealRing {
  label?: string;
  /** Margin from the die edge to the passivation band. */
  edge: number;
  /** Width of every band, and the size of a corner step. */
  width: number;
  /** Steps of the corner staircase, and how far from the band's corner it reaches along an edge. */
  steps: number;
  cornerLength: number;
  passivation: [number, number];
  /** From the passivation band's inner edge to the metal bands. */
  metalGap: number;
  /** Layers drawn as the metal band (diffusion, implant, the seal marker and every metal). */
  metals: [number, number][];
  /** Cut layers drawn as a line inside the metal band, with the line's width (the cut size). */
  cuts: { gds: [number, number]; width: number }[];
  /** From the metal band's outer edge to the cut lines, and the small jog between the corner's cut runs. */
  cutInset: number;
  cutJog: number;
  /** The layer that marks the sealed die, drawn over the whole die. */
  boundary: [number, number];
}

/** One conducting layer of the BEOL stackup. */
export interface PdkStackupLayer {
  /** Height of the layer's bottom above the substrate surface, µm. */
  zUm: number;
  thicknessUm: number;
  /** Conductivity, S/m. */
  conductivitySm: number;
}

/** The process stackup the RF and EM tools model (`PdkLayout.stackup`). */
export interface PdkStackup {
  substrate: { thicknessUm: number; er: number; resistivityOhmCm: number };
  /** Nominal permittivity of the BEOL dielectric. */
  oxideEr: number;
  /** Passivation over the top metal. */
  passivation?: { thicknessUm: number; er: number };
  /** Per layout layer (MET1 ... TOPMETAL2). */
  layers: Record<string, PdkStackupLayer>;
  /** Where the numbers come from, for the reports. */
  source?: string;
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
  /** Sidewall offset, um: at a gap g the coupling is couplingCap * (s_min + offset) / (g + offset) (Magic's `sidewall`); 1/g without one. */
  couplingOffset?: number;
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
  /**
   * KLayout LVS: the SPICE element letter the deck's schematic reader expects, per device
   * kind, in place of the subcircuit call ("X") the simulation netlist uses
   * (`{ "nmos": "M", "pmos": "M" }`).
   */
  elements?: Partial<Record<DeviceKind, string>>;
  /**
   * The same per model name, for subcircuit calls in a foundry netlist the reader would
   * otherwise drop (`{ "ptap1": "R" }`: the pad cells' substrate taps).
   */
  models?: Record<string, string>;
  /**
   * KLayout LVS of a chip: the substrate and well tie devices of the foundry's ring cells
   * (`["ptap1", "ntap1"]`). Where ring cells abut, the deck extracts their ties as one merged
   * device whose perimeter (and, slightly, area) is not the CDL's per-cell value, and how they
   * merge depends on the ring. A difference in such a device inside a ring cell passes when a
   * schematic tie of the same class has its area within 1 %, whatever the ring's arrangement.
   */
  mergedTies?: string[];
  /**
   * KLayout: variables that replace those of `variables` when the layout keeps standard cells or
   * hardened macros whole for transistor-level LVS (`hierarchicalLvsStructures`): a deck's
   * hierarchical run mode, so the foundry cells' own pin labels stay in their cells instead of
   * naming the top cell's nets (which a strict port check then flags).
   */
  hierarchicalVariables?: Record<string, string>;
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
    /** Spacing between two layers (field poly to diffusion, poly contact to diffusion, N-well to N+ diffusion). */
    layerSpacing?: PdkLayerSpacingRule[];
    /** Spacing to wide wires. */
    wideSpacing?: PdkWideSpacingRule[];
    /** Process antenna limits per layer. Without them the built-in check uses an area ratio of 400 on every metal. */
    antenna?: PdkAntennaRule[];
  };
  derived?: PdkDerivedLayer[];
  /** Per device id. */
  devices?: Record<string, PdkDeviceLayout>;
  /** Fixed foundry cells by id (bipolars, I/O pads, seal rings), placed as the foundry drew them. */
  cells?: Record<string, PdkFoundryCell>;
  /** The foundry's PCell libraries, by the name the library registers (`SG13_dev`), that devices' `pcell` draw with. */
  pcellLibraries?: Record<string, PdkPcellLibrary>;
  /**
   * Foundry cells that Magic/Netgen sign-off LVS compares as closed boxes (`core/signoff.ts`):
   * `lef` is the foundry's LEF of them under the installed tech folder (`cells/...`), read as
   * abstract views; `cells` are keys of `cells`. A layout that places one of them is extracted
   * with the abstracts, and each placement is checked for being there, of its kind and wired
   * to the right nets; what is inside it is the foundry's. `fromPins` are more keys of `cells`
   * compared the same way when the foundry ships no LEF of them: their abstract is written from
   * the pins the package declares for the cell (`cells.<id>.pins`), and on the schematic side a
   * device laid out as such a cell becomes an instance of the same-named box on those pins.
   */
  lvsBlackBox?: {
    lef?: string;
    cells: string[];
    fromPins?: string[];
    /**
     * Why Magic does not look inside the `cells`: for a library Magic's rules do not describe
     * from the inside (its own flow never opens those cells). Magic DRC then reads the ones it
     * finds in a layout as the LEF's abstract views (pins, nothing inside), and the Magic antenna
     * check, which needs their diodes and so reads them in full, leaves out what it reports
     * inside them. Each report says so with this sentence. Another DRC deck of the package checks
     * their geometry.
     */
    magicOpaque?: string;
    /**
     * Why Magic DRC reads the `cells` flattened into the top cell: for a library whose hierarchy
     * Magic misreads (a contact area split between two cells that abut or overlap breaks Magic's
     * rule that a contact may not abut or partly overlap another cell's, though the geometry is
     * whole). Each placed one, with every structure under it, is flattened as Magic reads the GDS
     * (`gds flatglob`), so the check sees the cells' real geometry in one piece and holds what it
     * finds inside them to what the package records (`cells.<id>.foundryFindings`). Each report
     * says so with this sentence. Not used with `magicOpaque`.
     */
    magicFlatten?: string;
  };
  /** The foundry's I/O pad library, for a pad ring around a core (`core/pad-ring.ts`). */
  padRing?: PdkPadRing;
  /**
   * Shuttle harnesses a core is placed in when the shuttle provides the pads (`core/harness.ts`):
   * the user area's outline and pin frame, copied from the shuttle's own template file, which
   * setup downloads (pinned in the package's sources.lock.json) and checks the frame against.
   */
  harnesses?: Record<string, PdkHarness>;
  /** The seal ring, drawn from the package's rules around the die. */
  sealRing?: PdkSealRing;
  /** Why the package has no pad ring or seal ring, and what to do instead (shown by the command). */
  chipNotes?: { padRing?: string; sealRing?: string };
  /**
   * The BEOL stackup for RF/EM work (`core/pex-rf.ts`, `core/em-extract.ts`): substrate, the
   * dielectric, and per conducting layout layer its height above the substrate, thickness and
   * conductivity. Optional; the RF tools fall back to generic numbers without it.
   */
  stackup?: PdkStackup;
  parasitics?: {
    layers: Record<string, PdkLayerParasitics>;
    /** Capacitance between two layers where they overlap, aF per um^2, keyed "UPPER/LOWER" ("MET2/MET1"); derived from areaCap when left out. */
    overlapCap?: Record<string, number>;
    /** Side-by-side coupling reaches this far, um (Magic's `sidehalo`); 3 minimum spacings when left out. */
    couplingHalo?: number;
    /** Fringe from an edge to a plate of another layer outside it, aF per um of edge, keyed "EDGE/PLATE" (Magic's `sideoverlap`). */
    sideOverlapCap?: Record<string, number>;
    /** How far an edge's fringe spreads, um (the Magic deck's `sidehalo`): plates take it by distance, and the layer's neighbours shield it. Without it only a plate at the edge takes it. */
    fringeHalo?: number;
    /** Junction capacitance of drawn diffusion, aF per um^2. */
    junctionCap?: number;
    /** Where the numbers come from, for the report. */
    source?: string;
  };
  /**
   * Electromigration limits (core/em-check.ts), per layout layer: the largest DC current
   * density a wire may carry (`jmax`, mA per µm of width) and a contact or via one cut
   * (`cutMax`, mA per cut). Layers left out use conservative generic limits.
   */
  em?: {
    /** `imax`: mA a narrow line may carry whatever its width (the limit is the larger of jmax·w and it). */
    layers: Record<string, { jmax?: number; imax?: number; cutMax?: number }>;
    /** Temperature the limits hold at (°C); a check at another temperature derates them (Black's equation). Default 110. */
    temperature?: number;
    /** Activation energy of the metal's electromigration (eV) for the derating. Default 0.9 (Al-Cu). */
    activationEv?: number;
    /** Current exponent n of Black's equation for the derating. Default 2. */
    currentExponent?: number;
    /** Where the numbers come from, for the report. */
    source?: string;
  };
  /** The PDK's own decks, run by Magic, KLayout and Netgen when they are installed. */
  signoff?: {
    magic?: PdkSignoffTool;
    klayout?: PdkSignoffTool;
    netgen?: PdkSignoffTool;
    /** A KLayout LVS deck (extraction and comparison in KLayout). */
    klayoutLvs?: PdkSignoffTool;
    /** Magic's antenna check (`antennacheck`) with the `magic` start-up file; `env` adds to it. Its presence offers the check. */
    magicAntenna?: Partial<PdkSignoffTool>;
    /** A KLayout antenna deck (process antenna ratios). */
    klayoutAntenna?: PdkSignoffTool;
    /** A KLayout density deck (per-layer window density, a chip-level check). */
    klayoutDensity?: PdkSignoffTool;
  };
  /**
   * Metal, poly and active density limits per layout layer, and the dummy fill that brings a
   * layer into them (`core/density.ts`, `core/fill.ts`). Fractions 0..1, distances nm.
   */
  density?: Record<string, PdkDensityRule>;
  /**
   * The foundry's standard-cell library for the digital flow (`core/digital-stdcell.ts`): its
   * site, the pin-access and routing stack, the power grid, the tap/fill/tie cells and the files.
   * Absent: the package offers no foundry digital flow.
   */
  stdCells?: PdkStdCellConfig;
}

/** One routing layer of the standard-cell flow: preferred direction and track grid, nm. */
export interface PdkStdCellRouteLayer {
  layer: LayerName;
  direction: "H" | "V";
  pitch: number;
  width: number;
  /** First track's distance from the die origin (default half a pitch). */
  offset?: number;
}

/** A package's standard-cell library (`layout.stdCells`). Lengths in nm; files below the installed `tech` folder. */
export interface PdkStdCellConfig {
  libraryName: string;
  /**
   * The names LibreLane knows this library under (`core/librelane.ts`): `pdk` the PDK variant
   * (`sky130A`, `gf180mcuD`), `scl` the standard-cell library when it differs from `libraryName`.
   * Without it the LibreLane config export says to name the PDK by hand.
   */
  librelane?: { pdk: string; scl?: string };
  /** The placement site (LEF SITE): every cell is a whole number of sites wide and one site high. */
  site: { name: string; width: number; height: number };
  /** The bottom metal the cells' signal pins are drawn on (local interconnect or the lowest metal). */
  pinAccessLayer: LayerName;
  /** The cut from the pin-access layer up to the first routing layer. */
  accessViaLayer: LayerName;
  /** The first layer the detailed router sees. */
  firstRouteLayer: LayerName;
  routeLayers: PdkStdCellRouteLayer[];
  /** The highest layer a macro routes on unless asked otherwise. */
  defaultMaxRouteLayer: LayerName;
  powerGrid: {
    railLayer: LayerName;
    railWidth: number;
    strapLayers: LayerName[];
    strapWidth: number;
    strapPitch: number;
    vddName: string;
    vssName: string;
    /** The cells' bulk pins, tied to the supply and ground in Phase 1 (one ground domain). */
    bulkVddName?: string;
    bulkVssName?: string;
  };
  /** How rows are tied to the wells: tap cells every `tapPitchNm`, end caps with tie fillers, or cells that tie themselves. */
  tapPolicy: "periodic" | "endcap_and_filltie" | "self_tapped";
  /** The tap cell (`periodic`), or the tie filler placed between an end-capped row's ends (`endcap_and_filltie`). */
  tapCell?: string;
  /** The largest distance between two taps (or tie fillers, an end cap counting as one) along a row. */
  tapPitchNm?: number;
  endcapLeft?: string;
  endcapRight?: string;
  fillCells: string[];
  decapCells: string[];
  tieHiCell?: string;
  tieLoCell?: string;
  /** The tie cells' output pins, when a cell has more than one (one cell with both a high and a low output). */
  tieHiPort?: string;
  tieLoPort?: string;
  antennaDiodeCell?: string;
  delayCells: string[];
  clockBufferCells: string[];
  bufferCells: string[];
  /** How far another macro's N-well keeps from the macro's outline. */
  nwellHaloNm: number;
  /** Liberty file per timing corner. */
  corners: { ss: string; tt: string; ff: string };
  lef: { tech: string; cells: string };
  /** The cells' GDS, subset to the library's cells. */
  gds: string;
  /** The whole library's CDL (transistor-level subcircuits, for hierarchical LVS). */
  cdl: string;
  /** Cells qualified in row context with the foundry decks (Phase 0); the rest warn. */
  qualifiedCells: string[];
  /**
   * Cells LVS compares flat, opened into the cell that places them instead of kept whole: cells
   * whose only devices are well diodes (an antenna diode on the N-well and P-well), which a
   * hierarchical KLayout extraction puts where the wells' nets are formed, in the parent.
   */
  flatLvsCells?: string[];
  /** The `PinAccessTable.hash` the package's qualification produced. */
  pinAccessTableHash?: string;
  /**
   * Deep-N-well isolation of a macro's ground (`hardenDigitalBlock` with `isolateGround`): the
   * macro's P-well sits in a pocket over deep N-well sealed by an N-well ring, so its ground may
   * differ from the parent's. Absent: the package offers no isolated digital ground.
   */
  isolation?: PdkIsolationConfig;
}

/** How a package isolates a digital macro's P-well from the substrate (lengths nm). */
export interface PdkIsolationConfig {
  /** The deep N-well's GDS layer and datatype. */
  dnwellGds: [number, number];
  /** An isolated P-well marker (LVPWELL, PWELL in DNW), when the process draws one. */
  pwellGds?: [number, number];
  /** How far the deep N-well reaches past the macro's core outline. */
  dnwellEnclosureNm: number;
  /** Width of the N-well ring that seals the deep N-well's edge (grown to fit its tap ring when narrower). */
  nwellRingWidthNm: number;
  /** How far the N-well ring reaches inside the deep N-well's edge. */
  nwellRingOverlapNm: number;
  /** The net the N-well ring is tied to (default: the macro's supply). */
  tieNet?: string;
  /** Width of an optional substrate (P+) guard ring outside the N-well ring, tied to the parent's ground. */
  outerSubRingWidthNm?: number;
  /** The deep N-well's spacing to another block's N-well: the macro's N-well halo is grown to keep it. */
  dnwellSpacingNm?: number;
}

/** One layer's density window rule and the fill the foundry allows on it. */
export interface PdkDensityRule {
  /** Least and most covered share of every window (0..1). */
  min?: number;
  max?: number;
  /**
   * Window side and step, nm (the foundry deck's window; the step defaults to half the window).
   * Without a window the limits are global: the whole chip is one window.
   */
  window?: number;
  step?: number;
  /** Rule name in the foundry's manual ("M1.j"), for the messages. */
  rule?: string;
  /**
   * Dummy fill on this layer, written on the foundry's fill mask (`name`, `gds`): `size` × `height`
   * (square without it), `spacing` between fill shapes, `keepout` from drawn shapes on this layer,
   * `keepoutLayers` from drawn shapes on other layout layers (their fill is no obstacle), `keepoutMasks`
   * from the mask layers the package writes around devices (`layout.devices.<id>.layers` and `derived`,
   * by name: GF180MCU's poly fill 19.7 µm from RES_MK, DPF.8), `edge` from the chip edge (nm).
   */
  fill?: {
    size: number; height?: number; spacing: number; keepout: number; edge?: number; gds: [number, number]; name: string; keepoutLayers?: Record<string, number>; keepoutMasks?: Record<string, number>;
    /** Draw this fill over each fill shape of layer `over` (poly fill over active fill) instead of on its own grid: a `height` stripe across it `overhang` nm past both ends, or without `height` covering it whole, `overhang` past every side. */
    over?: string;
    overhang?: number;
    /** Clearance (nm) of this fill from the outline of each placed foundry device cell (a bipolar transistor: IHP's AFil.e, MFil.d, TM1Fil.d ...). */
    deviceCellKeepout?: number;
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
    /** The foundry's logo as an SVG document (text), shown beside the process in the picker. */
    logo?: string;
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
  /**
   * Device symbols by name (core/model/pdk-symbol.ts): given here, or as `symbols/<name>.json` or an
   * xschem `symbols/<name>.sym` beside pdk.json, which the loaders read in.
   */
  symbols?: Record<string, PdkSymbolSource>;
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
       * How to switch the models to statistical (Monte Carlo) mode; absent when the bundled
       * models cannot do it. See PdkMonteCarlo and the model sets' own `monteCarlo`.
       */
      monteCarlo?: PdkMonteCarlo;
      /**
       * Older single-mode packages only: turns on the device-mismatch models for measuring AVt
       * (core/mismatch-avt.ts) when their Monte Carlo lines leave them off: text replacements
       * applied to the whole netlist. A package with `monteCarlo.modes.mismatch` uses that.
       */
      mismatch?: { replace: [string, string][] };
    };
    /**
     * The other engines, when they cannot read this package's models: `unsupported` says why, and
     * a run on that engine is refused with it (`engineProblem` in core/simulators.ts).
     */
    engines?: Partial<Record<"xyce" | "vacask", { unsupported?: string }>>;
  };
  /** Optional mapping used by the xschem exporter. */
  xschem?: {
    cornerCode: string;
    /**
     * Per device id: the symbol, its attribute text ({expression} over the parameters, or
     * {net.<pin>} for the net on a pin), and where the symbol's pins are when they are not
     * in the usual place for that kind of device. `variants`: the library's other symbols of
     * the same device at a fixed size (`res_high_po_0p35.sym`: w 0.35), read on import.
     */
    devices: Record<string, { symbol: string; attrs: string; pins?: Record<string, [number, number]>; variants?: Record<string, Record<string, number>> }>;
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

/**
 * Parameter key carrying a transistor's finger count, if it has one. A package's `w` is the
 * total width of one instance across its fingers (each finger is w / fingers wide), which is
 * how the netlist templates, the layout generator and LVS read it.
 */
/** The names packages give a transistor's finger count. */
export const FINGER_KEYS: readonly string[] = ["nf", "ng", "fingers", "nfing"];
export const fingerKey = (dev: PdkDevice): string | undefined => FINGER_KEYS.find((k) => k in dev.params);

/** Text for a device's key values, from its `display` template (or W/L when it has both). */
export function deviceSummary(dev: PdkDevice, params: Record<string, number> | undefined): string {
  const value = (k: string) => String(params?.[k] ?? dev.params[k]?.default ?? "");
  if (dev.display) return dev.display.replace(/\{(\w+)\}/g, (_, k: string) => value(k));
  return dev.params.w && dev.params.l ? `${value("w")}/${value("l")}` : "";
}

/** The Monte Carlo modes a package offers, in menu order (none when it has no statistical models). */
export function monteCarloModes(pdk: Pdk): MonteCarloMode[] {
  const mc = pdk.simulator.ngspice.monteCarlo;
  if (!mc) return [];
  if (!mc.modes) return ["both"];
  return MONTE_CARLO_MODES.filter((m) => mc.modes![m]);
}

/** The mode a Monte Carlo run uses when its settings name none: the package's default, else "both". */
export function defaultMonteCarloMode(pdk: Pdk): MonteCarloMode {
  const mc = pdk.simulator.ngspice.monteCarlo;
  const offered = monteCarloModes(pdk);
  if (mc?.defaultMode && offered.includes(mc.defaultMode)) return mc.defaultMode;
  return offered.includes("both") || !offered.length ? "both" : offered[0];
}

/**
 * The package's setup for one Monte Carlo mode, or null when it does not offer that mode. A
 * single-mode package (no `modes`) answers every mode with its one setup.
 */
export function monteCarloMode(pdk: Pdk, mode: MonteCarloMode = defaultMonteCarloMode(pdk)): PdkMonteCarloMode | null {
  const mc = pdk.simulator.ngspice.monteCarlo;
  if (!mc) return null;
  if (!mc.modes) return { varies: mc.varies, ...(mc.lines ? { lines: mc.lines } : {}), ...(mc.replace ? { replace: mc.replace } : {}) };
  return mc.modes[mode] ?? null;
}

/** True when the lines keep the run's corner (they are the normal lines edited, or listed per corner). */
export const statKeepsCorner = (s: PdkStatLines): boolean => s.corners !== undefined || s.lines === undefined;

/** The lines a statistical variant reads at a corner, given the normal lines it stands in for. */
export function statLines(s: PdkStatLines, normal: string[], corner: string): string[] {
  const base = s.lines === undefined && s.corners === undefined ? normal : [...(s.lines ?? []), ...(s.corners?.[corner] ?? [])];
  return base.map((l) => (s.replace ?? []).reduce((t, [from, to]) => t.replaceAll(from, to), l));
}

/**
 * Netlist lines of the model sets the given devices need, each set once, dependencies first.
 * With a Monte Carlo mode, a set that has statistical models for it reads those instead.
 */
export function modelSetLines(pdk: Pdk, deviceIds: Iterable<string>, corner: string, monteCarlo?: MonteCarloMode): string[] {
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
    const normal = [...(set.lines ?? []), ...(set.corners?.[corner] ?? [])];
    const stat = monteCarlo ? set.monteCarlo?.[monteCarlo] : undefined;
    lines.push(...(stat ? statLines(stat, normal, corner) : normal));
  };
  for (const id of deviceIds) for (const name of findDevice(pdk, id).models ?? []) add(name, []);
  return lines;
}

/** The package with each device written as its `lvs` line, where it has one: how the PDK's extraction names it. */
export function lvsNaming(pdk: Pdk): Pdk {
  return pdk.devices.some((d) => d.lvs) ? { ...pdk, devices: pdk.devices.map((d) => (d.lvs ? { ...d, spice: d.lvs } : d)) } : pdk;
}

export function findDevice(pdk: Pdk, ref: string): PdkDevice {
  const id = pdk.defaultDevices[ref] ?? ref;
  const dev = pdk.devices.find((d) => d.id === id);
  if (!dev) throw new Error(`PDK "${pdk.id}" has no device "${ref}"`);
  return dev;
}

/**
 * A device's noise, measured from its models (`node tools/measure-noise.ts`). W and L in µm,
 * currents in A, densities one-sided in A²/Hz, at `celsius`.
 *
 * - `mos`: drain-current noise against the current per µm of width j = |Id|/(W·m), measured at
 *   several gate lengths (`lengths`, each at a sweep of Vgs): thermal S = W·m·th(j) and 1/f
 *   S = W·m·fl(j) / f^ef, read log-log between the measured points and lengths (both scale with
 *   width at a fixed length; below the lowest current thermal noise goes as j, 1/f as j²).
 * - `bjt`: collector and base shot noise are 2q|Ic| and 2q|Ib| (no data needed); base 1/f
 *   noise S = kf·|Ib|^af / f^ef.
 * - `resistor`: R = (rsh·l + rc) / (w − dw) / m, for its thermal noise 4kT/R; `widths` holds a
 *   width the one fit misses (models binned by width) as R = (rsh·l + rc) / w / m at that width.
 */
export type PdkDeviceNoise =
  | { kind: "mos"; lengths: PdkMosNoiseTable[]; ef?: number; /** Gate-oxide capacitance of the channel, F/µm² (from the models' Cgg in strong inversion). */ cox?: number; celsius: number; measured: string }
  | { kind: "bjt"; flicker?: { kf: number; af: number; ef: number }; rb?: number; celsius: number; measured: string }
  | { kind: "resistor"; resistance: PdkResistance; celsius: number; measured: string };

/** A resistor's measured R = (rsh·l + rc) / (w − dw) / m (Ω, l and w in µm), with any width that has a fit of its own. */
export interface PdkResistance {
  rsh: number;
  rc: number;
  dw: number;
  widths?: { w: number; rsh: number; rc: number }[];
}

/** One gate length of a MOSFET's measured noise: current per µm of width, and thermal and 1/f (at 1 Hz) density per µm. */
export interface PdkMosNoiseTable {
  l: number;
  j: number[];
  th: number[];
  fl?: number[];
}
