// The document: what gets saved in the project folder.

import type { LayoutCell, LayoutConstraint } from "../layout.ts";
import type { MonteCarloMode } from "../pdk.ts";
import type { ProjectMacroRecord } from "../digital-macro.ts";
import type { DrcWaiver } from "../drc-waivers.ts";

/** A voltage: a number, or "the PDK's supply" (so a circuit survives a PDK change). */
export type Volt = number | { supply: string };

export type Wave =
  | { type: "dc"; v: Volt }
  | { type: "pulse"; v1: Volt; v2: Volt; delay: number; rise: number; fall: number; width: number; period: number }
  /** offset + amplitude * sin(2 pi freq (t - delay) + phase), decaying by `damping` per second; phase in degrees. */
  | { type: "sine"; offset: Volt; amplitude: number; freq: number; delay: number; damping: number; phase: number }
  /** Piecewise linear: [time, value] points in rising time order. */
  | { type: "pwl"; points: [number, number][] };

export type PartKind =
  | "device"
  | "vsource"
  | "isource"
  | "res"
  | "cap"
  | "ind"
  | "vcvs"
  | "vccs"
  | "ccvs"
  | "cccs"
  | "bsource"
  | "vswitch"
  | "iprobe"
  | "port"
  | "opamp"
  | "tline"
  | "balun"
  | "sparam"
  | "mutual"
  | "verilog"
  | "extsubckt"
  | "gnd"
  | "vdd"
  | "pin"
  | "label"
  | "noconn"
  | "block";

export type PinDir = "in" | "out" | "inout" | "power" | "ground";

/** Parts that end up in the netlist (everything except ground, supply, pins, labels and no-connects). */
export const isElectrical = (kind: PartKind): boolean =>
  kind !== "gnd" && kind !== "vdd" && kind !== "pin" && kind !== "label" && kind !== "noconn";
/**
 * Parts that may be marked off chip (testbench only: layout, LVS and tapeout leave them out): any
 * electrical part but a PDK device (it is the chip) and a mutual coupling (no instance of its own).
 * A block or a SPICE subcircuit may be a testbench's driver or a package model.
 */
export const canBeOffChip = (kind: PartKind): boolean => isElectrical(kind) && kind !== "device" && kind !== "mutual";
export const isSource = (kind: PartKind): boolean => kind === "vsource" || kind === "isource";
export const isPassive = (kind: PartKind): boolean => kind === "res" || kind === "cap" || kind === "ind";
export const isControlled = (kind: PartKind): boolean => kind === "vcvs" || kind === "vccs" || kind === "ccvs" || kind === "cccs";

export interface Part {
  id: string;
  kind: PartKind;
  /** Position of the symbol origin, in grid pixels. */
  x: number;
  y: number;
  rot: 0 | 1 | 2 | 3;
  flip: boolean;
  /** Reference name (M1, V1, X1, or iterated Xbuf<3:0>) or, for pins and labels, the net/bus name. */
  name: string;
  /** device: PDK device id. */
  device?: string;
  params?: Record<string, number>;
  /** Parameter expressions overriding numeric params, e.g. { w: "2*wn", l: "l_min" }. */
  paramExprs?: Record<string, string>;
  /** vsource, isource, port (for a current source the levels are amperes) */
  wave?: Wave;
  /**
   * vsource, isource with a DC wave: the level as an expression of design variables, e.g. "vcm"
   * or "vdd_nom/2". The wave's `v` keeps the number it evaluates to (expr-literals.ts).
   */
  dcExpr?: string;
  /** vsource, isource, port: small-signal stimulus for AC analysis; phase in degrees. */
  ac?: { mag: number; phase: number };
  /** res (ohm), cap (farad), ind (henry) */
  value?: number;
  /** Passive value expression referencing design variables, e.g. "c_load" or "2*r_bias". */
  valueExpr?: string;
  /** vcvs/vccs/ccvs/cccs/opamp gain. */
  gain?: number;
  /** opamp gain-bandwidth product in Hz, and optional output clamp rails. */
  gbw?: number;
  vhigh?: Volt;
  vlow?: Volt;
  /** bsource: voltage or current, and SPICE expression. */
  behavKind?: "voltage" | "current";
  expr?: string;
  /** vswitch parameters. */
  vt?: number;
  vh?: number;
  ron?: number;
  roff?: number;
  /** port: 1-based port number; port & tline: characteristic impedance Z0 in ohms. */
  portNum?: number;
  z0?: number;
  /**
   * port: a complex source / load impedance Z0 + j·x0 (ohms at `freq`, or at the first HB tone),
   * drawn as a series inductor (x0 > 0) or capacitor (x0 < 0) behind the port's resistance.
   * `gamma` instead gives the impedance as a reflection coefficient against `z0` (load-pull).
   */
  x0?: number;
  gamma?: { mag: number; angleDeg: number };
  /**
   * port: available RF power in dBm into a matched load at `freq` (Hz), phase in degrees; it
   * replaces the waveform's time-varying part with a sine of open-circuit peak voltage
   * sqrt(8·Z0·P). `power2Dbm` at `freq2` adds a second tone for two-tone (IMD3 / IP3) tests.
   */
  powerDbm?: number;
  freq?: number;
  phase?: number;
  power2Dbm?: number;
  freq2?: number;
  /** sparam: raw Touchstone (.sNp) text and the file name it came from. */
  touchstone?: string;
  touchstoneName?: string;
  /** sparam: number of ports (p1..pN), 2 when left out. */
  ports?: number;
  /** sparam: rational-fit poles per decade (default 3). */
  sparamFitOrder?: number;
  /** sparam: clamp a fit that ripples slightly above passivity (default true). */
  enforcePassivity?: boolean;
  /** mutual: reference names of the two coupled inductors and the coupling coefficient k (-1..1). */
  l1?: string;
  l2?: string;
  k?: number;
  /** tline: propagation delay in seconds. */
  td?: number;
  /** balun: turns ratio (V_diff / V_se). */
  ratio?: number;
  /** verilog: Verilog module source code and logic supply voltage. */
  verilog?: string;
  vdd?: Volt;
  /** vdd: key of the PDK supply; localSupply keeps it local to a subcircuit instead of global. */
  supply?: string;
  localSupply?: boolean;
  /** pin direction: in, out, inout, power, or ground. */
  dir?: PinDir;
  /** block: id of the cell it instantiates. */
  cell?: string;
  /** block / extsubckt: per-instance parameter overrides (e.g. { w: "2", m: "4" }). */
  blockParams?: Record<string, string>;
  /** block: active view id ("schematic" when omitted, or one of child.views[].id). */
  view?: string;
  /** extsubckt: id of the imported ExternalSubckt in project.libraries. */
  subcktId?: string;
  /**
   * Testbench only, not on the chip (a load, an external part): the layout, LVS and the
   * tapeout precheck do not ask for it. For parts with no PDK device (ideal R, C, L, sources...).
   */
  offChip?: boolean;
}

export interface Wire {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** A frequency range: `points` per decade or octave, or in total for "lin". */
export interface FrequencyRange {
  scale: "dec" | "oct" | "lin";
  points: number;
  start: number;
  stop: number;
}

/** One stepped quantity of a parameter sweep: what it steps and over which values. */
export interface SweepAxis {
  target: string;
  start: number;
  stop: number;
  count: number;
  scale: "lin" | "log";
}

/** What a DC sweep steps: the name of a source ("V1", or "supply_<key>" for a supply), or "temp". */
export interface DcRange {
  source: string;
  start: number;
  stop: number;
  step: number;
}

/** Simulator settings; a missing entry keeps the simulator's default. */
export interface SimOptionSettings {
  reltol?: number;
  abstol?: number;
  vntol?: number;
  gmin?: number;
  method?: "trap" | "gear";
  /** Largest time step of the transient analysis, in seconds. */
  maxStep?: number;
  /** Convergence aids (ngspice names; see SimOptions in core/netlist.ts for what each does). */
  itl1?: number;
  itl2?: number;
  itl4?: number;
  cshunt?: number;
  gshunt?: number;
  rshunt?: number;
  gminsteps?: number;
  srcsteps?: number;
  noopiter?: boolean;
  trtol?: number;
}

export interface SimSettings {
  tran: boolean;
  stop: number;
  step: number;
  /** Transient: start from .ic initial conditions instead of solving DC operating point. */
  uic?: boolean;
  /**
   * Transient: every DC source (the automatic supplies, a supply source of the cell's own, bias
   * and load sources) starts at 0 and reaches its level after this many seconds (a power-up, to
   * test start-up); the operating point, DC, AC and noise keep the level.
   */
  rampSupplies?: number;
  op: boolean;
  /** DC sweep of a source or of temperature, optionally nested in a second sweep. */
  dc?: { on: boolean; second?: { on: boolean } & DcRange } & DcRange;
  /** Small-signal frequency response; `input` is the source that gets the 1 V stimulus. */
  ac?: { on: boolean; input: string } & FrequencyRange;
  /** Noise at net `output`, referred to source `input`. */
  /** Noise at net `output` (against net `reference`, ground when left out), referred to source `input`. */
  noise?: { on: boolean; output: string; reference?: string; input: string } & FrequencyRange;
  /** Loop stability (Tian-Middlebrook) around an `iprobe` part. */
  stb?: { on: boolean; probe: string } & FrequencyRange;
  /** RF S-parameters (.sp) between RF `port` parts. */
  sp?: { on: boolean; doNoise?: boolean } & FrequencyRange;
  /**
   * Periodic steady state by harmonic balance, on an engine that has it (Xyce). `f1` is the
   * fundamental; a second tone `f2` makes it a two-tone run (a mixer's LO and RF).
   * Sinusoidal sources at these frequencies drive the circuit.
   */
  hb?: {
    on: boolean;
    f1: number;
    f2?: number;
    harmonics: number;
    /** Autonomous (oscillator) harmonic balance: f1 is only the first guess of the oscillation frequency. */
    oscillator?: boolean;
    /** Oscillator mode: a net of the oscillator (Xyce pins its phase there). */
    oscNode?: string;
    /**
     * Kept so older projects load: HB phase noise, which no engine has (Xyce has no `.HBNOISE`).
     * Never netlisted; `simProblems` asks to turn it off and use `pnoise` (Transient → Phase noise).
     */
    noise?: { on: boolean; output: string; input?: string; sideband?: number; scale: "dec" | "oct" | "lin"; points: number; start: number; stop: number };
  };
  /**
   * Poles and zeros (.pz) of the transfer from net `input` to net `output`: voltage gain
   * ("vol") or transimpedance from a current into `input` ("cur"). Engines with `poleZero`.
   */
  pz?: {
    on: boolean;
    input: string;
    output: string;
    transfer: "vol" | "cur";
    /** The nets the input and output are taken against (ground when left out). */
    inputRef?: string;
    outputRef?: string;
    /** Poles and zeros (default), poles only or zeros only. */
    find?: "pz" | "pol" | "zer";
  };
  /**
   * Transient noise: white noise of `density` (V/√Hz, or A/√Hz on a current source) up to
   * `fmax` on DC source `source` during the transient run. Engines with `transientNoise`.
   */
  tranNoise?: { on: boolean; source: string; density: number; fmax: number };
  /**
   * Oscillator phase noise, on engines with transient noise (ngspice). It rides on the
   * transient: every resistor (ideal or the package's, at any depth) gets its thermal noise
   * 4kT/R, and every transistor its own thermal / shot and 1/f noise following its current
   * through the cycle (core/device-noise.ts), all times `scale` in amplitude (taken off again
   * afterwards); `extraDensity` A/√Hz more goes between `output` and `ref` (ground). The phase
   * of v(output) − v(ref) after `settle` seconds, band-pass filtered around f0, gives L(Δf), the
   * frequency and the jitter (core/rf-phase-noise.ts). It is the only phase-noise path: no
   * engine has HB noise.
   */
  pnoise?: {
    on: boolean;
    output: string;
    ref?: string;
    /** Start-up time left out of the analysis, seconds (default: a fifth of the run). */
    settle?: number;
    /** Amplitude scale of the injected noise (default 1). */
    scale?: number;
    /** Noise bandwidth, Hz (default: a quarter of 1 / the time step). Keep it above 2·f0. */
    fmax?: number;
    extraDensity?: number;
    /** Transistors' own noise (default true); false leaves only the resistors and `extraDensity`. */
    devices?: boolean;
    /** The transistors' 1/f noise (default true). */
    flicker?: boolean;
    /** Band-pass the output around f0 before reading its phase (default true). */
    filter?: boolean;
    /** Offsets to report, Hz (default 100 kHz, 1 MHz, 10 MHz). */
    offsets?: number[];
  };
  /**
   * Load-pull: one transient per load reflection Γ_L on the port `port` (drawn as its
   * equivalent R + L/C at `f0`), driven by the RF port `input` (default: the other port with a
   * power). "polar" steps `rings` circles of `spokes` points out to `magMax` around `center`;
   * "list" takes `points`. Supplies' currents give drain efficiency and PAE (core/rf-loadpull.ts).
   */
  loadPull?: {
    on: boolean;
    port: string;
    input?: string;
    f0: number;
    grid: "polar" | "list";
    magMax?: number;
    rings?: number;
    spokes?: number;
    center?: { mag: number; angleDeg: number };
    points?: { mag: number; angleDeg: number }[];
  };
  /**
   * Repeats every analysis while stepping one quantity: "temp", a source name (its DC
   * value) or "<part>.<parameter>" for a device parameter. `second` nests it in an outer sweep
   * of another quantity: every value of the outer sweep repeats the whole inner sweep, so the
   * runs are count × second.count (at most MAX_RUNS).
   */
  sweep?: { on: boolean; target: string; start: number; stop: number; count: number; scale: "lin" | "log"; second?: SweepAxis & { on: boolean } };
  /**
   * Repeats every analysis with random manufacturing variation. `mode` picks what varies:
   * "both" (process and device mismatch), "mismatch" or "process"; left out, the PDK's default
   * (`monteCarlo.defaultMode`, else "both").
   */
  mc?: { on: boolean; runs: number; seed: number; mode?: MonteCarloMode };
  /** Temperature in °C; the PDK's default when left out. */
  temperature?: number;
  /** Save top-level device pin currents for probing. */
  pinCurrents?: boolean;
  /** Initial conditions (.ic v(net)=value). */
  ic?: { net: string; value: number }[];
  /** Node bias hints (.nodeset v(net)=value). */
  nodeset?: { net: string; value: number }[];
  /** Extra hierarchical internal nets (e.g. "x1.mid") to save for probing. */
  probeNets?: string[];
  options?: SimOptionSettings;
}

/** Which end of each supply's allowed range a run uses. */
export type SupplyLevel = "min" | "nom" | "max";

/**
 * A saved measurement: one figure read from one analysis, optionally with limits, which
 * make it a spec. See model/specs.ts for the kinds and how each is computed.
 */
export interface Measurement {
  id: string;
  name: string;
  analysis: "tran" | "dc" | "ac" | "noise" | "op" | "stb" | "sp" | "hb";
  /** Key of a kind in model/specs.ts, e.g. "rise", "delay", "bandwidth", "expr". */
  kind: string;
  /** A net name, or a literal variable such as "i(vv1)" or "i(V1)" (a source named as drawn); for current and power, a source name. */
  signal?: string;
  /** Delay: the signal that starts the clock. */
  reference?: string;
  /** Window on the x axis (seconds, hertz or the swept value); the whole run when left out. */
  from?: number;
  to?: number;
  /** Where to read a value (x), the level a crossing is taken at, or the settling tolerance in percent. */
  at?: number;
  edge?: "rise" | "fall" | "either";
  refEdge?: "rise" | "fall" | "either";
  /** Which occurrence of the edge, counted from 1. */
  nth?: number;
  /** Calculator expression over other measurements (by name) and signals. */
  expr?: string;
  /** Unit of an expression's result. */
  unit?: string;
  /** Limits, in the measurement's unit. With none set it is reported but never fails. */
  min?: number;
  max?: number;
  target?: number;
}

/** The conditions a spec run covers; every combination is simulated. */
export interface SpecMatrix {
  /** Corner ids; every corner of the PDK when left out. */
  corners?: string[];
  /** °C; the PDK's default temperature when left out. */
  temperatures?: number[];
  supplies?: SupplyLevel[];
  /** Also step through the cell's parameter sweep at each condition. */
  sweep?: boolean;
  /** Monte Carlo runs at each condition; 0 or absent for none. */
  mc?: number;
  /** What the Monte Carlo runs vary; the cell's Monte Carlo setting (else the PDK's default) when left out. */
  mcMode?: MonteCarloMode;
}

export interface SpecSettings {
  measurements: Measurement[];
  matrix: SpecMatrix;
}

/** Vector primitive inside a custom block symbol. */
export type SymbolShape =
  | { type: "line"; x1: number; y1: number; x2: number; y2: number }
  | { type: "rect"; x: number; y: number; w: number; h: number }
  | { type: "polygon"; points: [number, number][] }
  | { type: "circle"; cx: number; cy: number; r: number }
  | { type: "text"; x: number; y: number; text: string };

export type SymbolPreset = "rect" | "opamp" | "buffer" | "inverter" | "mux" | "circle";

/** Custom schematic symbol for a cell when placed as a block. */
export interface CustomSymbol {
  preset?: SymbolPreset;
  /** Half-width and half-height of the symbol body (on the 10 px grid). */
  halfW: number;
  halfH: number;
  /** Custom pin positions (overrides automatic layout for matching port names). */
  pins: { name: string; x: number; y: number }[];
  /** Custom vector shapes drawn instead of the default box when present. */
  shapes: SymbolShape[];
}

/** Alternate simulation view of a cell (Hierarchy Editor / Multi-View). */
export interface CellView {
  id: string;
  name: string;
  kind: "behavioral" | "extracted" | "spice";
  /** Verilog RTL (when kind === "behavioral") or SPICE .subckt text (when kind === "extracted" | "spice"). */
  code: string;
  /** Optional explicit subcircuit name inside `code` (defaults to the first `.subckt`). */
  subckt?: string;
  /** An extracted view: the fingerprint of the layout it was extracted from (`layoutGeometryHash`), so a block on it after the layout changed is flagged. */
  layoutHash?: string;
}

/** Imported external SPICE `.subckt` library entry (stdcells, third-party models, custom IP). */
export interface ExternalSubckt {
  id: string;
  name: string;
  ports: string[];
  params?: Record<string, string>;
  /** Full `.subckt ... .ends` SPICE text. */
  raw: string;
  /** Optional source filename or library tag. */
  source?: string;
}

export interface Cell {
  id: string;
  name: string;
  parts: Part[];
  wires: Wire[];
  sim: SimSettings;
  /** Saved measurements and the conditions they are checked at. */
  specs?: SpecSettings;
  /** Sheet-level design variables / block default parameters (name -> expression, e.g. "2*wn"). */
  params?: Record<string, string>;
  /** Custom symbol used when this cell is instantiated as a block. */
  symbol?: CustomSymbol;
  /** Alternate views (behavioral Verilog, post-layout PEX extracted SPICE, etc.). */
  views?: CellView[];
  /** Name of the testbench whose analyses and specs are in `sim` / `specs` ("default" when left out): this user's view, never saved or shared. See model/testbenches.ts. */
  testbench?: string;
  /** Every testbench of the cell in its fixed order (the active one's entry is refreshed from `sim` / `specs`); left out for a cell with one called "default". */
  testbenches?: Testbench[];
  /** The active testbench's view configuration (core/model/view-config.ts): which view each block is simulated with. */
  viewConfig?: Record<string, string>;
  /** Physical layout of this cell (when generated, drawn, or imported). */
  layout?: LayoutCell;
  /** Layout intent: matched groups (modgens), symmetry, net and per-device constraints (core/layout-constraints.ts). */
  layoutConstraints?: LayoutConstraint[];
  /** DRC findings accepted as they are (core/drc-waivers.ts): left out of the counts, listed apart. */
  drcWaivers?: DrcWaiver[];
}

/** A named set of analyses and specs of a cell (model/testbenches.ts). */
export interface Testbench {
  name: string;
  sim: SimSettings;
  specs?: SpecSettings;
  /** Which view each block is simulated with (core/model/view-config.ts); left out when it sets nothing. */
  viewConfig?: Record<string, string>;
}

export interface Project {
  format: "latchworks.project/0";
  name: string;
  pdk: { id: string; version: string };
  corner: string;
  /** What is written beside the devices after an operating-point run; nothing when left out. */
  annotate?: "off" | "region" | "key" | "all";
  /** Project-wide design variables (.param), inherited by every cell. */
  params?: Record<string, string>;
  /** Imported external SPICE .subckt library definitions. */
  libraries?: ExternalSubckt[];
  cells: Cell[];
  /** Review comments pinned to a device, a net or a place in a layout (model/comments.ts). */
  comments?: Comment[];
  /** The digital workspace's RTL and settings; left out until it is used. */
  digital?: DigitalSettings;
  /**
   * The project's hardened or imported macros by cell name: each one's manifest (content hash,
   * toolchain, ports, size, sign-off) and its placement abstract. Only this lightweight record is
   * saved in project.json and carried by a live session; the files (GDS, LEF, CDL, Liberty) stay
   * in `macros/<cell>/` and are matched to it by hash (core/digital-macro.ts `evaluateMacroSyncState`).
   */
  macros?: Record<string, ProjectMacroEntry>;
  /**
   * The versions work on this project must reproduce with (core/version-pins.ts): a run on others
   * warns, naming what differs. Set by "Tapeout freeze" (`cli pins --freeze`, MCP `pin_versions`);
   * the PDK's own version is `pdk.version`.
   */
  pins?: ProjectPins;
}

/** Versions a project is pinned to; each left out is not pinned. */
export interface ProjectPins {
  /** The Latchworks version or a range of them: `0.3.23`, `>=0.3.23 <0.4.0`, `^0.3.23`, `~0.3.23`. */
  app?: string;
  /** Simulator engine (ngspice, xyce, vacask) to the version it reports. */
  simulators?: Record<string, string>;
  /** Sign-off and EM program (magic, klayout, netgen, fasthenry, openems) to its version. */
  tools?: Record<string, string>;
  /** When the pins were set from what was installed (ISO time). */
  frozenAt?: string;
}

/** A macro as the project and the shared document hold it (manifest and placement abstract): never its GDS or its routing. */
export type ProjectMacroEntry = ProjectMacroRecord;

/** What the digital workspace keeps in the project: the template it started from, the RTL and the clock. */
export interface DigitalSettings {
  templateId?: string;
  /** The RTL of a project saved before `files` (one Verilog text, in project.json). */
  source?: string;
  clockMHz?: number;
  /**
   * The RTL and constraints as files, plain name → text ("ctr.v", "defs.vh", "constraints.sdc"),
   * saved as <project>/rtl/<name> rather than in project.json. Wins over `source` when set.
   */
  files?: Record<string, string>;
  /** The file open in the editor. */
  activeFile?: string;
  /** The top module; detected from the files when left out. */
  top?: string;
}

/** Where a review comment is pinned. Layout coordinates are in nanometres, as in core/layout.ts. */
export type CommentAnchor =
  | { kind: "part"; cell: string; part: string }
  | { kind: "net"; cell: string; net: string }
  | { kind: "layout"; cell: string; x: number; y: number; layer?: string };

export interface Comment {
  id: string;
  anchor: CommentAnchor;
  author: string;
  text: string;
  /** ISO date. */
  at: string;
  resolved?: boolean;
  /** A reply: the id of the comment it answers (same anchor). Kept as its own entry so two people answering at once both keep theirs. */
  replyTo?: string;
}

export const GRID = 10;
export const snap = (v: number) => Math.round(v / GRID) * GRID;

export const defaultSim = (): SimSettings => ({ tran: true, stop: 40e-9, step: 10e-12, op: false });

let counter = 0;
export function uid(prefix: string): string {
  counter++;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/** Net names are lower-case identifiers so they survive SPICE unchanged. */
export function cleanName(s: string): string {
  return s.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

/** Like cleanName, but preserves bus/vector syntax (`data[7:0]`, `a[3:0],b[1:0]`, `4*vdd`). */
export function cleanNetName(s: string): string {
  const t = s.trim().replace(/\s+/g, "").toLowerCase().replace(/</g, "[").replace(/>/g, "]");
  if (/[[\],*:]/.test(t)) return t.replace(/[^a-z0-9_[\]:,*()]+/g, "");
  return cleanName(s);
}
