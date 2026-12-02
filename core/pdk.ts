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
  /**
   * Values the models exist at that the package does not offer, and why (in plain words):
   * a width whose generated layout breaks a foundry rule, say. They are not in `choices`;
   * a part that has one is reported with this reason and the values it may take.
   */
  withheld?: { values: number[]; reason: string };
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
  /**
   * The line for LVS netlists, when the PDK's extraction names or sizes the device otherwise
   * than the simulation line does (same placeholders as `spice`).
   */
  lvs?: string;
  /** Voltage limits. Transistors give vgsMax and vdsMax; other devices give vMax. */
  ratings: { vgsMax?: number; vdsMax?: number; vMax?: number };
  /**
   * Transistors: Pelgrom threshold mismatch AVt in mV·µm, measured from the foundry's mismatch
   * models by `node tools/measure-avt.ts` (core/mismatch-avt.ts), which says how in `measured`.
   * The mismatch contribution analysis estimates it from the oxide when left out.
   */
  mismatch?: { avt: number; measured?: string };
  /** Model sets (keys of simulator.ngspice.modelSets) a netlist needs when it uses this device. */
  models?: string[];
  /** Text shown beside the symbol, with {param} placeholders, e.g. "{w}/{l}". */
  display?: string;
  /** How to read the operating point; devices without it are not annotated. */
  op?: PdkOp;
  /**
   * Set when the models this package installs cannot simulate the device yet (a compact model
   * it does not compile): why, and what to do. The design checks report it before a run.
   */
  simNote?: string;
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
  subset?: { from: string; to: string; structures: string[]; sha256?: string }[];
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
   * Drawn `grow` nm past the device's transistor or junction diffusion ("active", the
   * default; one box per junction for a diode), past each resistor body ("body"), past each
   * resistor body with its contacted heads ("unit"), past each contacted head of a resistor
   * but not into its body ("heads": a high-resistance poly's implant), or past all of its diffusion, ties, well
   * and poly ("cell"). `grow` may be negative. With "body",
   * `across` (nm) replaces `grow` across the resistor's width, so a block can overhang the
   * poly sideways while its ends stay on the body's ends.
   */
  layers?: { name: string; gds: [number, number]; grow: number; around?: "active" | "cell" | "body" | "unit" | "heads"; across?: number }[];
  /** N-well enclosure of this device's diffusion in nm, when it needs more than the rule for ordinary devices. */
  well?: number;
  /** Spacing from this device's N-well to any other N-well in nm, when it needs more than the rule (a high-voltage well). */
  wellSpacing?: number;
  /**
   * A junction diode drawn as the foundry's device: diffusion on `terminal` (n+ for a cathode,
   * p+ for an anode) whose other side is the substrate (`"substrate"`: a substrate tie beside
   * it carries the anode) or an N-well (`"well"`: the well around the junction, with a well
   * tie, carries the cathode). Without it a diode is drawn as a placeholder.
   */
  junction?: { terminal: "anode" | "cathode"; other: "substrate" | "well" };
  /** Resistors: the least distance from the body's end to a contact in the head, nm (when the foundry asks for more than the contact rules give). */
  contactGap?: number;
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
   * Without it a capacitor is drawn as a placeholder.
   */
  mim?: { bottom: string; top: string; via: string; bottomEnclosure: number; viaEnclosure: number; clearance: number; viaPitch?: number; minSide?: number };
  /**
   * Lay the device out as this fixed foundry cell (a key of `layout.cells`) instead of
   * generating it. Each of its multiplier copies is one placement of the cell.
   */
  cell?: string;
  /**
   * `-rd` variables the KLayout LVS deck needs to compare this device (GF180MCU's
   * `{ "poly_res": "2k" }`): for a process option the deck extracts one value of per run.
   * A layout whose devices ask for different values of one variable cannot be compared in one run.
   */
  lvsVariables?: Record<string, string>;
  /** The generated cell is meant to pass the PDK's own DRC and LVS decks. */
  signoff?: boolean;
  /** Why the package does not mark this device `signoff` (which deck fails, and on what). */
  signoffNote?: string;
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
}

/**
 * The foundry's I/O pad library, placed as a ring of fixed cells around a core
 * (`core/pad-ring.ts`). Every cell named here is a key of `layout.cells`, drawn the way it sits
 * on the bottom edge of the die: its bond edge at y = 0, its core edge at y = `depth`. The other
 * sides are the same cell turned (east 90°, north 180°, west 270°). Distances are nm.
 * See docs/pdk-package-format.md.
 */
export interface PdkPadRing {
  /** The library's name ("sg13g2_io"), for messages and the netlist. */
  library: string;
  label?: string;
  /** Height of every ring cell from its bond edge to its core edge; the corner cells are `depth` square. */
  depth: number;
  /** Ring cells start on multiples of this along a side (the library's site); every side is a multiple of it. */
  site: number;
  /** The corner cell, as drawn for the lower-left corner (its bond edges at x = 0 and y = 0). */
  corner: string;
  /** Filler cells that close the gaps between pads (by abutment of the ring's supply rails), any order. */
  fillers: string[];
  /** The pad kinds the library offers, by id ("analog", "input", "vdd", ...). */
  kinds: Record<string, PdkPadKind>;
  /**
   * The supply rails every ring cell carries and joins by abutment, by pin name, with what each is:
   * "core-supply" and "core-ground" are the core's own supply and ground; "io-supply" and
   * "io-ground" are the pad ring's own (`net` names them in the chip).
   */
  rails: Record<string, { role: "core-supply" | "core-ground" | "io-supply" | "io-ground"; net?: string }>;
  /** Pad kinds a chip must have at least one of (the ring's supplies). */
  required?: string[];
  /**
   * The pad cells' subcircuits for LVS, below the installed tech folder (the foundry's CDL):
   * written into the schematic netlist the decks compare, as the foundry's flow does.
   */
  netlist?: string;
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
  /** Fixed foundry cells by id (bipolars, I/O pads, seal rings), placed as the foundry drew them. */
  cells?: Record<string, PdkFoundryCell>;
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
  lvsBlackBox?: { lef?: string; cells: string[]; fromPins?: string[] };
  /** The foundry's I/O pad library, for a pad ring around a core (`core/pad-ring.ts`). */
  padRing?: PdkPadRing;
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
    layers: Record<string, { jmax?: number; cutMax?: number }>;
    /** Temperature the limits hold at (°C), for the report. */
    temperature?: number;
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
}

/** One layer's density window rule and the fill the foundry allows on it. */
export interface PdkDensityRule {
  /** Least and most covered share of every window (0..1). */
  min?: number;
  max?: number;
  /** Window side and step, nm (the foundry deck's window; the step defaults to half the window). */
  window: number;
  step?: number;
  /** Rule name in the foundry's manual ("M1.j"), for the messages. */
  rule?: string;
  /**
   * Dummy fill on this layer, written on the foundry's fill mask (`name`, `gds`): `size` × `height`
   * (square without it), `spacing` between fill shapes, `keepout` from drawn shapes on this layer,
   * `keepoutLayers` from drawn shapes on other layout layers (their fill is no obstacle), `edge` from the chip edge (nm).
   */
  fill?: {
    size: number; height?: number; spacing: number; keepout: number; edge?: number; gds: [number, number]; name: string; keepoutLayers?: Record<string, number>;
    /** Draw this fill over each fill shape of layer `over` (poly fill over active fill) instead of on its own grid: a `height` stripe across it `overhang` nm past both ends, or without `height` covering it whole, `overhang` past every side. */
    over?: string;
    overhang?: number;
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
      /**
       * Turns on the device-mismatch models in a Monte Carlo netlist, for measuring AVt
       * (core/mismatch-avt.ts), when the Monte Carlo mode above leaves them off: text
       * replacements applied to the whole netlist (model lines and device lines).
       */
      mismatch?: { replace: [string, string][] };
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
