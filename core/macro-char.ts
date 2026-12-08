// Macro abstracts for digital and mixed-signal integration: LEF 5.8 abstracts (size, pins,
// obstructions) generated from a layout cell, and Synopsys Liberty (.lib) NLDM timing /
// power models, characterized either analytically (instant, browser-safe) or with real
// ngspice transient sweeps over input slew x output load. Both formats can be read back.
// Pure except `characterizeLibertyNgspice`, which loads the simulator only when called.

import type { Circuit, Instance, Subcircuit } from "./netlist.ts";
import { buildNetlist } from "./netlist.ts";
import type { Pdk, PdkDevice, PdkMaskLayer } from "./pdk.ts";
import { flattenLayout, refBoxOf, refNet, type LayerName, type LayoutCell, type LayoutPin } from "./layout.ts";

// =====================================================================================
// LEF 5.8
// =====================================================================================

export type LefDirection = "INPUT" | "OUTPUT" | "INOUT";
export type LefUse = "SIGNAL" | "POWER" | "GROUND" | "CLOCK" | "ANALOG";

export interface LefRect {
  layer: string;
  /** µm */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface LefPin {
  name: string;
  direction: LefDirection;
  use: LefUse;
  shape?: "ABUTMENT" | "RING" | "FEEDTHRU";
  ports: LefRect[];
}

export interface LefMacro {
  name: string;
  cellClass: string;
  foreign?: string;
  origin: { x: number; y: number };
  /** µm */
  size: { width: number; height: number };
  symmetry: string[];
  site?: string;
  pins: LefPin[];
  obs: LefRect[];
}

/** Routing / cut layer names of the open PDKs' technology LEFs (fallback when only a PDK id is passed). */
export const LEF_LAYER_NAMES: Record<string, Partial<Record<LayerName, string>>> = {
  sky130: {
    POLY: "poly", CONT: "licon1", MET1: "li1", VIA1: "mcon", MET2: "met1", VIA2: "via", MET3: "met2",
    VIA3: "via2", MET4: "met3", VIA4: "via3", MET5: "met4", TOPVIA1: "via4", TOPMETAL1: "met5",
  },
  gf180mcu: {
    POLY: "Poly2", CONT: "Contact", MET1: "Metal1", VIA1: "Via1", MET2: "Metal2", VIA2: "Via2", MET3: "Metal3",
    VIA3: "Via3", MET4: "Metal4", VIA4: "Via4", MET5: "Metal5",
  },
  "ihp-sg13g2": {
    POLY: "GatPoly", CONT: "Cont", MET1: "Metal1", VIA1: "Via1", MET2: "Metal2", VIA2: "Via2", MET3: "Metal3",
    VIA3: "Via3", MET4: "Metal4", VIA4: "Via4", MET5: "Metal5", TOPVIA1: "TopVia1", TOPMETAL1: "TopMetal1",
    TOPVIA2: "TopVia2", TOPMETAL2: "TopMetal2",
  },
};

export type LefLayerSource = string | Pick<Pdk, "id" | "layout"> | Record<string, Pick<PdkMaskLayer, "name">>;

const GENERIC_LEF_LAYERS: Partial<Record<LayerName, string>> = {
  POLY: "poly", CONT: "contact", MET1: "metal1", VIA1: "via1", MET2: "metal2", VIA2: "via2", MET3: "metal3",
  VIA3: "via3", MET4: "metal4", VIA4: "via4", MET5: "metal5", TOPVIA1: "topvia1", TOPMETAL1: "topmetal1",
  TOPVIA2: "topvia2", TOPMETAL2: "topmetal2",
};

/**
 * The technology-LEF name of a layout layer on a PDK: reads `pdk.layout.layers[layer].name`
 * when a `Pdk` or layer map is given, falling back to `LEF_LAYER_NAMES` or generic names when
 * only a PDK id string is passed.
 */
export function lefLayerName(pdkOrId: LefLayerSource, layer: LayerName, overrides?: Partial<Record<LayerName, string>>): string {
  const o = overrides?.[layer];
  if (o) return o;
  if (typeof pdkOrId === "string") {
    return LEF_LAYER_NAMES[pdkOrId]?.[layer] ?? GENERIC_LEF_LAYERS[layer] ?? layer.toLowerCase();
  }
  if (pdkOrId && "layout" in pdkOrId) {
    const pdk = pdkOrId as Pick<Pdk, "id" | "layout">;
    const fromPdk = pdk.layout?.layers?.[layer]?.name;
    if (fromPdk) return fromPdk;
    return LEF_LAYER_NAMES[pdk.id]?.[layer] ?? GENERIC_LEF_LAYERS[layer] ?? layer.toLowerCase();
  }
  const map = pdkOrId as Record<string, Pick<PdkMaskLayer, "name">>;
  return map?.[layer]?.name ?? GENERIC_LEF_LAYERS[layer] ?? layer.toLowerCase();
}

const POWER_RE = /^(vdd|vcc|vpwr|vpb|vccd\d*|vdda?\d*|avdd|dvdd|vdd[a-z0-9_]*|iovdd)$/i;
const GROUND_RE = /^(0|gnd|vss|vgnd|vnb|vssd\d*|vssa?\d*|avss|dvss|agnd|dgnd|iovss|vss[a-z0-9_]*)$/i;
const OUTPUT_RE = /^(out[a-z0-9_]*|y|z|q|qn|zn|x|o|uo_out.*|uio_out.*|uio_oe.*|vout.*|dout.*)$/i;
const CLOCK_RE = /^(clk|clock|ck|clk_[a-z0-9_]*)$/i;

export interface LefOptions {
  pdk?: Pick<Pdk, "id" | "layout">;
  cellClass?: "CORE" | "BLOCK";
  symmetry?: string[];
  site?: string;
  pinDirections?: Record<string, LefDirection>;
  powerNets?: string[];
  groundNets?: string[];
  /** Per-layer LEF names (otherwise the PDK's technology LEF names). */
  layerNames?: Partial<Record<LayerName, string>>;
  /** Leave out the obstruction section. */
  noObs?: boolean;
}

const um = (nm: number) => Number((nm / 1000).toFixed(4));
const f4 = (v: number) => {
  const s = v.toFixed(3);
  return s === "-0.000" ? "0.000" : s;
};

const METAL: LayerName[] = ["MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"];

/** Merges exactly duplicated rectangles and rectangles fully inside another on the same layer. */
function dedupeRects(rects: LefRect[]): LefRect[] {
  const out: LefRect[] = [];
  const key = new Set<string>();
  const sorted = rects.slice().sort((a, b) => (b.x2 - b.x1) * (b.y2 - b.y1) - (a.x2 - a.x1) * (a.y2 - a.y1));
  for (const r of sorted) {
    const k = `${r.layer}|${r.x1}|${r.y1}|${r.x2}|${r.y2}`;
    if (key.has(k)) continue;
    if (out.some((o) => o.layer === r.layer && r.x1 >= o.x1 && r.x2 <= o.x2 && r.y1 >= o.y1 && r.y2 <= o.y2)) continue;
    key.add(k);
    out.push(r);
  }
  return out;
}

/** Pin direction and use guessed from the name when not given. */
export function guessPin(name: string, opts: Pick<LefOptions, "pinDirections" | "powerNets" | "groundNets"> = {}): { direction: LefDirection; use: LefUse } {
  const isPower = opts.powerNets ? opts.powerNets.includes(name) : POWER_RE.test(name);
  const isGround = opts.groundNets ? opts.groundNets.includes(name) : GROUND_RE.test(name);
  const use: LefUse = isPower ? "POWER" : isGround ? "GROUND" : CLOCK_RE.test(name) ? "CLOCK" : "SIGNAL";
  const direction = opts.pinDirections?.[name] ?? (use === "POWER" || use === "GROUND" ? "INOUT" : OUTPUT_RE.test(name) ? "OUTPUT" : "INPUT");
  return { direction, use };
}

/** Collects pins from placed sub-cells, mapped into the parent's coordinates and net names. */
function collectSubcellPins(cell: LayoutCell, trail: string[] = []): LayoutPin[] {
  const out: LayoutPin[] = [];
  for (const ref of cell.refs ?? []) {
    const def = cell.library?.[ref.cell];
    if (!def || trail.includes(def.name) || trail.length > 32) continue;
    const childPins = [...def.pins, ...collectSubcellPins(def, [...trail, cell.name])];
    for (const p of childPins) {
      const mapped = refNet(def, ref, p.net);
      if (!mapped) continue;
      const box = refBoxOf(ref, p);
      out.push({ name: mapped, net: mapped, layer: p.layer, ...box });
    }
  }
  return out;
}

/** Builds the LEF macro of a layout cell (origin moved to the lower-left of the boundary). */
export function layoutToLefMacro(layout: LayoutCell, opts: LefOptions = {}): LefMacro {
  const flat = flattenLayout(layout);
  const bb = flat.bbox;
  const ox = bb.x1, oy = bb.y1;
  const layerSource: LefLayerSource = opts.pdk ?? flat.pdk;
  const rect = (layer: LayerName, b: { x1: number; y1: number; x2: number; y2: number }): LefRect => ({
    layer: lefLayerName(layerSource, layer, opts.layerNames),
    x1: um(b.x1 - ox),
    y1: um(b.y1 - oy),
    x2: um(b.x2 - ox),
    y2: um(b.y2 - oy),
  });
  const byName = new Map<string, LefPin>();
  const addPin = (p: LayoutPin) => {
    const name = p.name || p.net;
    if (!name) return;
    let pin = byName.get(name);
    if (!pin) {
      const g = guessPin(name, opts);
      pin = { name, direction: g.direction, use: g.use, ports: [] };
      if (g.use === "POWER" || g.use === "GROUND") pin.shape = "ABUTMENT";
      byName.set(name, pin);
    }
    pin.ports.push(rect(p.layer, p));
  };
  for (const p of flat.pins) addPin(p);
  if (layout.refs?.length) {
    const subPins = collectSubcellPins(layout);
    const portSet = new Set(layout.ports);
    const existing = new Set(byName.keys());
    for (const sp of subPins) {
      const allow = portSet.size ? portSet.has(sp.net) && !existing.has(sp.net) : flat.pins.length === 0;
      if (allow) addPin(sp);
    }
  }
  const pins = [...byName.values()];
  for (const p of pins) p.ports = dedupeRects(p.ports);
  const pinKeys = new Set(pins.flatMap((p) => p.ports.map((r) => `${r.layer}|${r.x1}|${r.y1}|${r.x2}|${r.y2}`)));
  const obs = opts.noObs
    ? []
    : dedupeRects(flat.shapes.filter((s) => METAL.includes(s.layer)).map((s) => rect(s.layer, s))).filter((r) => !pinKeys.has(`${r.layer}|${r.x1}|${r.y1}|${r.x2}|${r.y2}`));
  const cellClass = opts.cellClass ?? (flat.devices.length > 50 ? "BLOCK" : "CORE");
  return {
    name: flat.name.replace(/[^A-Za-z0-9_$]/g, "_") || "top",
    cellClass,
    foreign: flat.name.replace(/[^A-Za-z0-9_$]/g, "_") || "top",
    origin: { x: 0, y: 0 },
    size: { width: um(bb.x2 - bb.x1), height: um(bb.y2 - bb.y1) },
    symmetry: opts.symmetry ?? (cellClass === "CORE" ? ["X", "Y"] : ["X", "Y", "R90"]),
    ...(opts.site ? { site: opts.site } : {}),
    pins,
    obs,
  };
}

/** Writes LEF macros as a LEF 5.8 file. */
export function formatLef(macros: LefMacro[]): string {
  const L: string[] = ["VERSION 5.8 ;", 'BUSBITCHARS "[]" ;', 'DIVIDERCHAR "/" ;', "UNITS", "  DATABASE MICRONS 1000 ;", "END UNITS", ""];
  const rectLines = (rects: LefRect[], indent: string) => {
    const out: string[] = [];
    let layer = "";
    for (const r of rects.slice().sort((a, b) => a.layer.localeCompare(b.layer))) {
      if (r.layer !== layer) {
        layer = r.layer;
        out.push(`${indent}LAYER ${layer} ;`);
      }
      out.push(`${indent}  RECT ${f4(r.x1)} ${f4(r.y1)} ${f4(r.x2)} ${f4(r.y2)} ;`);
    }
    return out;
  };
  for (const m of macros) {
    L.push(`MACRO ${m.name}`);
    L.push(`  CLASS ${m.cellClass} ;`);
    if (m.foreign) L.push(`  FOREIGN ${m.foreign} 0 0 ;`);
    L.push(`  ORIGIN ${f4(m.origin.x)} ${f4(m.origin.y)} ;`);
    L.push(`  SIZE ${f4(m.size.width)} BY ${f4(m.size.height)} ;`);
    if (m.symmetry.length) L.push(`  SYMMETRY ${m.symmetry.join(" ")} ;`);
    if (m.site) L.push(`  SITE ${m.site} ;`);
    for (const p of m.pins) {
      L.push(`  PIN ${p.name}`);
      L.push(`    DIRECTION ${p.direction} ;`);
      L.push(`    USE ${p.use} ;`);
      if (p.shape) L.push(`    SHAPE ${p.shape} ;`);
      L.push("    PORT");
      L.push(...rectLines(p.ports, "      "));
      L.push("    END");
      L.push(`  END ${p.name}`);
    }
    if (m.obs.length) {
      L.push("  OBS");
      L.push(...rectLines(m.obs, "    "));
      L.push("  END");
    }
    L.push(`END ${m.name}`);
    L.push("");
  }
  L.push("END LIBRARY", "");
  return L.join("\n");
}

/** LEF 5.8 abstract of a layout cell. */
export function generateLef(layout: LayoutCell, opts: LefOptions = {}): string {
  return formatLef([layoutToLefMacro(layout, opts)]);
}

/** Reads the macros of a LEF file (size, class, symmetry, pins with their shapes, OBS). Same as `parseLefMacros`. */
export function parseLef(text: string): LefMacro[] {
  return parseLefMacros(text);
}

/**
 * Reads every MACRO of a LEF file, such as a foundry's standard-cell library: CLASS, FOREIGN,
 * ORIGIN, SIZE, SYMMETRY, SITE, each PIN (DIRECTION, USE, SHAPE, PORT rects) and the OBS rects.
 * Technology blocks (UNITS, SITE, LAYER, VIA, VIARULE, ...) are skipped. Pure.
 */
export function parseLefMacros(text: string): LefMacro[] {
  const clean = text.replace(/#[^\n]*/g, "");
  // Statements end with ";", block keywords (MACRO x, PIN x, PORT, OBS, END x) do not.
  const tokens = clean.match(/"[^"]*"|;|[^\s;]+/g) ?? [];
  let i = 0;
  const macros: LefMacro[] = [];
  const statement = (): string[] => {
    const out: string[] = [];
    while (i < tokens.length && tokens[i] !== ";") out.push(tokens[i++]);
    i++;
    return out;
  };
  const skipTo = (word: string) => {
    while (i < tokens.length && tokens[i].toUpperCase() !== word) i++;
  };
  const geometry = (into: LefRect[]) => {
    let layer = "";
    while (i < tokens.length) {
      const t = tokens[i].toUpperCase();
      if (t === "END") {
        i++;
        return;
      }
      if (t === "LAYER") {
        i++;
        layer = statement()[0] ?? "";
      } else if (t === "RECT") {
        i++;
        // "RECT [MASK n] x1 y1 x2 y2 ;": the last four numbers are the corners.
        const nums = statement().map(Number).filter((n) => Number.isFinite(n));
        const [a, b, c, d] = nums.slice(-4);
        into.push({ layer, x1: Math.min(a, c), y1: Math.min(b, d), x2: Math.max(a, c), y2: Math.max(b, d) });
      } else statement();
    }
  };
  while (i < tokens.length) {
    const t = tokens[i].toUpperCase();
    if (t === "MACRO") {
      const name = tokens[i + 1];
      i += 2;
      const m: LefMacro = { name, cellClass: "CORE", origin: { x: 0, y: 0 }, size: { width: 0, height: 0 }, symmetry: [], pins: [], obs: [] };
      while (i < tokens.length) {
        const k = tokens[i].toUpperCase();
        if (k === "END") {
          i += 2;
          break;
        }
        if (k === "PIN") {
          const pname = tokens[i + 1];
          i += 2;
          const pin: LefPin = { name: pname, direction: "INPUT", use: "SIGNAL", ports: [] };
          while (i < tokens.length) {
            const pk = tokens[i].toUpperCase();
            if (pk === "END") {
              i += 2;
              break;
            }
            if (pk === "PORT") {
              i++;
              geometry(pin.ports);
            } else if (pk === "DIRECTION") {
              i++;
              const d = statement()[0]?.toUpperCase();
              pin.direction = d === "OUTPUT" ? "OUTPUT" : d === "INOUT" ? "INOUT" : "INPUT";
            } else if (pk === "USE") {
              i++;
              pin.use = (statement()[0]?.toUpperCase() as LefUse) ?? "SIGNAL";
            } else if (pk === "SHAPE") {
              i++;
              pin.shape = statement()[0]?.toUpperCase() as LefPin["shape"];
            } else statement();
          }
          m.pins.push(pin);
        } else if (k === "OBS") {
          i++;
          geometry(m.obs);
        } else if (k === "CLASS") {
          i++;
          m.cellClass = statement().join(" ").toUpperCase();
        } else if (k === "FOREIGN") {
          i++;
          m.foreign = statement()[0];
        } else if (k === "ORIGIN") {
          i++;
          const s = statement().map(Number);
          m.origin = { x: s[0] ?? 0, y: s[1] ?? 0 };
        } else if (k === "SIZE") {
          i++;
          const s = statement();
          m.size = { width: Number(s[0]), height: Number(s[2]) };
        } else if (k === "SYMMETRY") {
          i++;
          m.symmetry = statement().map((x) => x.toUpperCase());
        } else if (k === "SITE") {
          i++;
          m.site = statement()[0];
        } else if (k === "PROPERTY" || k === "EEQ" || k === "LEQ" || k === "SOURCE" || k === "DENSITY") {
          i++;
          if (k === "DENSITY") {
            skipTo("END");
            i++;
          } else statement();
        } else statement();
      }
      macros.push(m);
    } else if (t === "UNITS" || t === "PROPERTYDEFINITIONS" || t === "SITE" || t === "LAYER" || t === "VIA" || t === "VIARULE" || t === "NONDEFAULTRULE") {
      // Skip a whole block: "<KW> [name] ... END [name]".
      const named = t !== "UNITS" && t !== "PROPERTYDEFINITIONS";
      const name = named ? tokens[i + 1] : t;
      i += named ? 2 : 1;
      while (i < tokens.length && !(tokens[i].toUpperCase() === "END" && (tokens[i + 1] === name || tokens[i + 1]?.toUpperCase() === name))) i++;
      i += 2;
    } else if (t === "END") {
      i += 2;
    } else statement();
  }
  return macros;
}

// =====================================================================================
// Liberty (.lib) NLDM
// =====================================================================================

export interface LibertyTable {
  /** Input transition (ns). */
  index1: number[];
  /** Output load (pF). */
  index2: number[];
  /** values[i1][i2] */
  values: number[][];
}

/**
 * A `lu_table_template` / `power_lut_template`. Tables read through `parseLiberty` are put in a
 * canonical axis order whatever the template's order: delay, transition and power tables
 * index1 = input transition, index2 = output load; constraint tables index1 = constrained pin
 * transition, index2 = related pin transition. A one-axis table keeps the other index empty.
 */
export interface LibertyTemplate {
  name: string;
  kind: "lu_table_template" | "power_lut_template";
  variable1?: string;
  variable2?: string;
  index1: number[];
  index2: number[];
}

/** Liberty `timing_type`s the reader knows (others are kept as written). */
export type LibertyTimingType =
  | "combinational" | "combinational_rise" | "combinational_fall"
  | "rising_edge" | "falling_edge" | "clear" | "preset"
  | "setup_rising" | "setup_falling" | "hold_rising" | "hold_falling"
  | "recovery_rising" | "recovery_falling" | "removal_rising" | "removal_falling"
  | "three_state_enable" | "three_state_disable" | "min_pulse_width" | "minimum_period"
  | "clock_gating_setup" | "clock_gating_hold";

export interface LibertyTiming {
  relatedPin: string;
  timingSense: "positive_unate" | "negative_unate" | "non_unate";
  timingType?: LibertyTimingType | (string & {});
  /** State condition (`when`), as written. */
  when?: string;
  /** ns */
  cellRise: LibertyTable;
  cellFall: LibertyTable;
  riseTransition: LibertyTable;
  fallTransition: LibertyTable;
  /** Setup / hold / recovery / removal tables (constrained pin rising / falling). */
  riseConstraint?: LibertyTable;
  fallConstraint?: LibertyTable;
}

export interface LibertyInternalPower {
  relatedPin?: string;
  when?: string;
  /** pJ per output rising / falling transition (internal energy, load energy excluded). */
  risePower: LibertyTable;
  fallPower: LibertyTable;
}

export interface LibertyPin {
  name: string;
  direction: "input" | "output" | "inout";
  /** pF */
  capacitance?: number;
  maxCapacitance?: number;
  maxTransition?: number;
  function?: string;
  /** "primary_power" / "primary_ground" for pg_pins. */
  pgType?: string;
  /** `clock : true` */
  clock?: boolean;
  /** `is_pad : true` */
  isPad?: boolean;
  /** `max_fanout` */
  maxFanout?: number;
  /** `clock_gate_clock_pin : true` (an integrated clock-gating cell's clock input). */
  clockGateClockPin?: boolean;
  /** `clock_gate_enable_pin : true` (the gating enable, checked against the clock pin). */
  clockGateEnablePin?: boolean;
  /** `clock_gate_out_pin : true` (the gated clock output). */
  clockGateOutPin?: boolean;
  /** `clock_gate_test_pin : true` */
  clockGateTestPin?: boolean;
  timing: LibertyTiming[];
  internalPower: LibertyInternalPower[];
}

/** An edge-triggered state element (`ff (IQ, IQN) { ... }`). */
export interface LibertyFf {
  /** Internal state variables (IQ, IQN). */
  vars: string[];
  clockedOn: string;
  nextState: string;
  clear?: string;
  preset?: string;
}

/** A level-sensitive state element (`latch (IQ, IQN) { ... }`). */
export interface LibertyLatch {
  vars: string[];
  enable: string;
  dataIn: string;
  clear?: string;
  preset?: string;
}

export interface LibertyCell {
  name: string;
  /** µm² */
  area: number;
  /** nW */
  leakagePower: number;
  pins: LibertyPin[];
  /** Power / ground pins (pg_pin groups). */
  pgPins?: { name: string; pgType: "primary_power" | "primary_ground"; voltageName: string }[];
  ff?: LibertyFf;
  latch?: LibertyLatch;
  /** `dont_use : true` */
  dontUse?: boolean;
  /** `clock_gating_integrated_cell`, as written (e.g. "latch_posedge"): an integrated clock-gating cell. */
  clockGatingIntegratedCell?: string;
}

export interface LibertyLibrary {
  name: string;
  technology?: string;
  /** How the timing/power tables were obtained ("ngspice" vs "analytical"). */
  characterization?: "analytical" | "ngspice";
  /** Nominal operating conditions. */
  nomVoltage: number;
  nomTemperature: number;
  nomProcess: number;
  timeUnit: string;
  voltageUnit: string;
  currentUnit: string;
  capacitiveLoadUnit: [number, string];
  leakagePowerUnit: string;
  pullingResistanceUnit: string;
  /** Measurement thresholds in percent of VDD. */
  thresholds: { inputRise: number; inputFall: number; outputRise: number; outputFall: number; slewLowerRise: number; slewUpperRise: number; slewLowerFall: number; slewUpperFall: number };
  templateName: string;
  powerTemplateName: string;
  /** Every `lu_table_template` / `power_lut_template` by name (reader only). */
  templates?: Record<string, LibertyTemplate>;
  /** `default_max_transition` (time units), when given. */
  defaultMaxTransition?: number;
  /** `default_max_capacitance` (capacitance units), when given. */
  defaultMaxCapacitance?: number;
  /** `default_max_fanout`, when given. */
  defaultMaxFanout?: number;
  cells: LibertyCell[];
  comment?: string;
}

const lnum = (v: number) => {
  if (!Number.isFinite(v)) return "0";
  const r = Number(v.toPrecision(6));
  return r.toString();
};
const quoteList = (xs: number[]) => `"${xs.map(lnum).join(", ")}"`;

function tableText(kind: string, template: string, t: LibertyTable, ind: string): string[] {
  const rows = t.values.map((r) => `${ind}    "${r.map(lnum).join(", ")}"`);
  return [
    `${ind}${kind} (${template}) {`,
    `${ind}  index_1 (${quoteList(t.index1)});`,
    `${ind}  index_2 (${quoteList(t.index2)});`,
    `${ind}  values ( \\`,
    rows.join(", \\\n") + ` \\`,
    `${ind}  );`,
    `${ind}}`,
  ];
}

/** Writes a Liberty library. */
export function generateLiberty(lib: LibertyLibrary): string {
  const first = lib.cells.flatMap((c) => c.pins).flatMap((p) => p.timing)[0]?.cellRise;
  const i1 = first?.index1 ?? [0.05, 0.2];
  const i2 = first?.index2 ?? [0.005, 0.025, 0.1];
  const L: string[] = [];
  if (lib.comment) L.push(`/* ${lib.comment.replace(/\*\//g, "* /")} */`);
  L.push(`library (${lib.name}) {`);
  if (lib.technology) L.push(`  technology (${lib.technology});`);
  L.push(
    `  delay_model : table_lookup;`,
    `  time_unit : "${lib.timeUnit}";`,
    `  voltage_unit : "${lib.voltageUnit}";`,
    `  current_unit : "${lib.currentUnit}";`,
    `  pulling_resistance_unit : "${lib.pullingResistanceUnit}";`,
    `  leakage_power_unit : "${lib.leakagePowerUnit}";`,
    `  capacitive_load_unit (${lnum(lib.capacitiveLoadUnit[0])}, ${lib.capacitiveLoadUnit[1]});`,
    `  nom_process : ${lnum(lib.nomProcess)};`,
    `  nom_temperature : ${lnum(lib.nomTemperature)};`,
    `  nom_voltage : ${lnum(lib.nomVoltage)};`,
    `  input_threshold_pct_rise : ${lnum(lib.thresholds.inputRise)};`,
    `  input_threshold_pct_fall : ${lnum(lib.thresholds.inputFall)};`,
    `  output_threshold_pct_rise : ${lnum(lib.thresholds.outputRise)};`,
    `  output_threshold_pct_fall : ${lnum(lib.thresholds.outputFall)};`,
    `  slew_lower_threshold_pct_rise : ${lnum(lib.thresholds.slewLowerRise)};`,
    `  slew_upper_threshold_pct_rise : ${lnum(lib.thresholds.slewUpperRise)};`,
    `  slew_lower_threshold_pct_fall : ${lnum(lib.thresholds.slewLowerFall)};`,
    `  slew_upper_threshold_pct_fall : ${lnum(lib.thresholds.slewUpperFall)};`,
    `  default_cell_leakage_power : 0;`,
    `  default_fanout_load : 1;`,
    `  default_inout_pin_cap : ${lnum(0.001)};`,
    `  default_input_pin_cap : ${lnum(0.001)};`,
    `  default_output_pin_cap : 0;`,
    `  voltage_map (VDD, ${lnum(lib.nomVoltage)});`,
    `  voltage_map (VSS, 0);`,
    `  operating_conditions (typical) {`,
    `    process : ${lnum(lib.nomProcess)};`,
    `    temperature : ${lnum(lib.nomTemperature)};`,
    `    voltage : ${lnum(lib.nomVoltage)};`,
    `  }`,
    `  default_operating_conditions : typical;`,
    `  lu_table_template (${lib.templateName}) {`,
    `    variable_1 : input_net_transition;`,
    `    variable_2 : total_output_net_capacitance;`,
    `    index_1 (${quoteList(i1)});`,
    `    index_2 (${quoteList(i2)});`,
    `  }`,
    `  power_lut_template (${lib.powerTemplateName}) {`,
    `    variable_1 : input_transition_time;`,
    `    variable_2 : total_output_net_capacitance;`,
    `    index_1 (${quoteList(i1)});`,
    `    index_2 (${quoteList(i2)});`,
    `  }`,
  );
  for (const c of lib.cells) {
    L.push(`  cell (${c.name}) {`, `    area : ${lnum(c.area)};`, `    cell_leakage_power : ${lnum(c.leakagePower)};`);
    for (const pg of c.pgPins ?? []) {
      L.push(`    pg_pin (${pg.name}) {`, `      pg_type : ${pg.pgType};`, `      voltage_name : ${pg.voltageName};`, `    }`);
    }
    for (const p of c.pins) {
      L.push(`    pin (${p.name}) {`, `      direction : ${p.direction};`);
      if (p.capacitance !== undefined) L.push(`      capacitance : ${lnum(p.capacitance)};`);
      if (p.maxCapacitance !== undefined) L.push(`      max_capacitance : ${lnum(p.maxCapacitance)};`);
      if (p.maxTransition !== undefined) L.push(`      max_transition : ${lnum(p.maxTransition)};`);
      if (p.function) L.push(`      function : "${p.function}";`);
      for (const ip of p.internalPower) {
        L.push(`      internal_power () {`);
        if (ip.relatedPin) L.push(`        related_pin : "${ip.relatedPin}";`);
        L.push(...tableText("rise_power", lib.powerTemplateName, ip.risePower, "        "));
        L.push(...tableText("fall_power", lib.powerTemplateName, ip.fallPower, "        "));
        L.push(`      }`);
      }
      for (const t of p.timing) {
        L.push(`      timing () {`, `        related_pin : "${t.relatedPin}";`, `        timing_sense : ${t.timingSense};`);
        if (t.timingType) L.push(`        timing_type : ${t.timingType};`);
        L.push(...tableText("cell_rise", lib.templateName, t.cellRise, "        "));
        L.push(...tableText("rise_transition", lib.templateName, t.riseTransition, "        "));
        L.push(...tableText("cell_fall", lib.templateName, t.cellFall, "        "));
        L.push(...tableText("fall_transition", lib.templateName, t.fallTransition, "        "));
        L.push(`      }`);
      }
      L.push(`    }`);
    }
    L.push(`  }`);
  }
  L.push(`}`, "");
  return L.join("\n");
}

// ---------- Liberty reader ----------

interface LGroup {
  type: string;
  args: string[];
  attrs: Map<string, string>;
  complex: Map<string, string[][]>;
  groups: LGroup[];
}

function libertyTokens(text: string): string[] {
  const t = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ").replace(/\\\r?\n/g, " ");
  return t.match(/"(?:[^"\\]|\\.)*"|[{}();:,]|[^\s{}();:,"]+/g) ?? [];
}

function parseGroups(tokens: string[]): LGroup[] {
  let i = 0;
  const unq = (s: string) => (s.startsWith('"') ? s.slice(1, -1) : s);
  const body = (g: LGroup) => {
    while (i < tokens.length && tokens[i] !== "}") {
      const name = tokens[i++];
      if (tokens[i] === ":") {
        i++;
        const vals: string[] = [];
        while (i < tokens.length && tokens[i] !== ";" && tokens[i] !== "}") vals.push(unq(tokens[i++]));
        if (tokens[i] === ";") i++;
        g.attrs.set(name, vals.join(" "));
      } else if (tokens[i] === "(") {
        i++;
        const args: string[] = [];
        while (i < tokens.length && tokens[i] !== ")") {
          if (tokens[i] !== ",") args.push(unq(tokens[i]));
          i++;
        }
        i++;
        if (tokens[i] === "{") {
          i++;
          const child: LGroup = { type: name, args, attrs: new Map(), complex: new Map(), groups: [] };
          body(child);
          i++;
          g.groups.push(child);
        } else {
          if (tokens[i] === ";") i++;
          const list = g.complex.get(name);
          if (list) list.push(args);
          else g.complex.set(name, [args]);
        }
      } else if (tokens[i] === ";") i++;
    }
  };
  const root: LGroup = { type: "root", args: [], attrs: new Map(), complex: new Map(), groups: [] };
  body(root);
  return root.groups;
}

const numList = (s: string) => s.split(/[\s,]+/).filter(Boolean).map(Number);
const listOf = (g: LGroup, k: string): number[] | undefined => (g.complex.get(k)?.[0] ? numList(g.complex.get(k)![0].join(",")) : undefined);

type TableKind = "delay" | "constraint";
/** The variable each canonical axis stands for, by table kind. */
const CANONICAL_SECOND: Record<TableKind, RegExp> = {
  delay: /^total_output_net_capacitance$|^output_net_(wire_)?cap|^equal_or_opposite_output_net_capacitance$/,
  constraint: /^related_pin_transition$/,
};
const CANONICAL_FIRST: Record<TableKind, RegExp> = {
  delay: /^input_(net_)?transition(_time)?$/,
  constraint: /^constrained_pin_transition$/,
};

function readTemplates(lib: LGroup): Record<string, LibertyTemplate> {
  const out: Record<string, LibertyTemplate> = {};
  for (const g of lib.groups) {
    if (g.type !== "lu_table_template" && g.type !== "power_lut_template") continue;
    const name = g.args[0];
    if (!name) continue;
    out[name] = {
      name,
      kind: g.type,
      ...(g.attrs.has("variable_1") ? { variable1: g.attrs.get("variable_1") } : {}),
      ...(g.attrs.has("variable_2") ? { variable2: g.attrs.get("variable_2") } : {}),
      index1: listOf(g, "index_1") ?? [],
      index2: listOf(g, "index_2") ?? [],
    };
  }
  return out;
}

/**
 * Reads one table group against the template it names (its own `index_*` win), and puts the axes
 * in the canonical order for its kind: a template whose variable_1 is the canonical second axis is
 * transposed, and a one-axis table over the second axis becomes one row.
 */
function readTable(g: LGroup | undefined, templates: Record<string, LibertyTemplate>, kind: TableKind = "delay"): LibertyTable {
  if (!g) return { index1: [], index2: [], values: [] };
  const tmpl = templates[g.args[0] ?? ""];
  const i1 = listOf(g, "index_1") ?? tmpl?.index1 ?? [];
  const i2 = listOf(g, "index_2") ?? tmpl?.index2 ?? [];
  const rows = (g.complex.get("values")?.[0] ?? []).map((r) => numList(r));
  const v1 = tmpl?.variable1 ?? "", v2 = tmpl?.variable2 ?? "";
  if (i2.length === 0 && i1.length > 0) {
    // One axis: the row of values lies along index_1.
    const flat = rows.flat();
    if (CANONICAL_SECOND[kind].test(v1)) return { index1: [], index2: i1, values: [flat] };
    return { index1: i1, index2: [], values: flat.map((v) => [v]) };
  }
  if (CANONICAL_SECOND[kind].test(v1) && (v2 === "" || CANONICAL_FIRST[kind].test(v2))) {
    const values = i2.map((_, j) => i1.map((__, i) => rows[i]?.[j] ?? 0));
    return { index1: i2, index2: i1, values };
  }
  return { index1: i1, index2: i2, values: rows };
}

const boolAttr = (g: LGroup, k: string) => (g.attrs.has(k) ? /^true$/i.test(g.attrs.get(k)!) : undefined);

/**
 * A Liberty library cut down to some of its cells: every library-level `cell (name) { … }` group
 * whose name is not in `keep` is left out, the rest of the text (header, templates, the kept cells)
 * byte for byte. Strings and comments are skipped while matching braces. Synthesis given the cut
 * file maps only onto the cells a package qualified, and timing reads it faster.
 */
export function subsetLiberty(text: string, keep: Iterable<string>): { text: string; kept: string[]; dropped: number } {
  const want = new Set(keep);
  const out: string[] = [];
  const kept: string[] = [];
  let dropped = 0;
  let depth = 0, from = 0, i = 0;
  const n = text.length;
  const isId = (c: string) => /[A-Za-z0-9_]/.test(c);
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < n && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (depth === 1 && c === "c" && text.startsWith("cell", i) && !isId(text[i - 1] ?? " ")) {
      const m = /^cell\s*\(\s*"?([^")\s]+)"?\s*\)\s*\{/.exec(text.slice(i, i + 400));
      if (m) {
        // the group's end: its matching brace
        let d = 0, j = i + m[0].length - 1;
        for (; j < n; j++) {
          const ch = text[j];
          if (ch === '"') {
            for (j++; j < n && text[j] !== '"'; j++) if (text[j] === "\\") j++;
            continue;
          }
          if (ch === "/" && text[j + 1] === "*") {
            const e = text.indexOf("*/", j + 2);
            j = (e < 0 ? n : e + 2) - 1;
            continue;
          }
          if (ch === "{") d++;
          else if (ch === "}" && --d === 0) break;
        }
        const end = Math.min(n, j + 1);
        if (want.has(m[1])) kept.push(m[1]);
        else {
          // drop the group with the indentation before it and the line break after it
          let s0 = i;
          while (s0 > from && (text[s0 - 1] === " " || text[s0 - 1] === "\t")) s0--;
          out.push(text.slice(from, s0));
          let e1 = end;
          if (text[e1] === "\r") e1++;
          if (text[e1] === "\n") e1++;
          from = e1;
          dropped++;
        }
        i = end;
        continue;
      }
    }
    i++;
  }
  out.push(text.slice(from));
  return { text: out.join(""), kept, dropped };
}

/** Reads a Liberty library (units, every template, cells, pins, sequential groups, timing, constraint and internal power tables). */
export function parseLiberty(text: string): LibertyLibrary {
  const groups = parseGroups(libertyTokens(text));
  const lib = groups.find((g) => g.type === "library");
  if (!lib) throw new Error("Not a Liberty file: no library group. Give the foundry's .lib (a text file starting with library (name) {).");
  const a = (k: string, d = "") => lib.attrs.get(k) ?? d;
  const n = (k: string, d = 0) => (lib.attrs.has(k) ? Number(lib.attrs.get(k)) : d);
  const templates = readTemplates(lib);
  const tmpl = lib.groups.find((g) => g.type === "lu_table_template");
  const ptmpl = lib.groups.find((g) => g.type === "power_lut_template");
  const clu = lib.complex.get("capacitive_load_unit")?.[0] ?? ["1", "pf"];
  const readPin = (p: LGroup, name: string): LibertyPin => {
    const opt = (k: string) => (p.attrs.has(k) ? Number(p.attrs.get(k)) : undefined);
    const clock = boolAttr(p, "clock"), isPad = boolAttr(p, "is_pad");
    const cgClk = boolAttr(p, "clock_gate_clock_pin"), cgEn = boolAttr(p, "clock_gate_enable_pin");
    const cgOut = boolAttr(p, "clock_gate_out_pin"), cgTest = boolAttr(p, "clock_gate_test_pin");
    return {
      name,
      direction: (p.attrs.get("direction") ?? "input") as LibertyPin["direction"],
      ...(opt("capacitance") !== undefined ? { capacitance: opt("capacitance") } : {}),
      ...(opt("max_capacitance") !== undefined ? { maxCapacitance: opt("max_capacitance") } : {}),
      ...(opt("max_transition") !== undefined ? { maxTransition: opt("max_transition") } : {}),
      ...(opt("max_fanout") !== undefined ? { maxFanout: opt("max_fanout") } : {}),
      ...(p.attrs.has("function") ? { function: p.attrs.get("function") } : {}),
      ...(clock !== undefined ? { clock } : {}),
      ...(isPad !== undefined ? { isPad } : {}),
      ...(cgClk !== undefined ? { clockGateClockPin: cgClk } : {}),
      ...(cgEn !== undefined ? { clockGateEnablePin: cgEn } : {}),
      ...(cgOut !== undefined ? { clockGateOutPin: cgOut } : {}),
      ...(cgTest !== undefined ? { clockGateTestPin: cgTest } : {}),
      timing: p.groups
        .filter((g) => g.type === "timing")
        .map((t): LibertyTiming => {
          const sub = (k: string) => t.groups.find((g) => g.type === k);
          const rc = sub("rise_constraint"), fc = sub("fall_constraint");
          return {
            relatedPin: t.attrs.get("related_pin") ?? "",
            timingSense: (t.attrs.get("timing_sense") ?? "non_unate") as LibertyTiming["timingSense"],
            ...(t.attrs.has("timing_type") ? { timingType: t.attrs.get("timing_type") } : {}),
            ...(t.attrs.has("when") ? { when: t.attrs.get("when") } : {}),
            cellRise: readTable(sub("cell_rise"), templates),
            cellFall: readTable(sub("cell_fall"), templates),
            riseTransition: readTable(sub("rise_transition"), templates),
            fallTransition: readTable(sub("fall_transition"), templates),
            ...(rc ? { riseConstraint: readTable(rc, templates, "constraint") } : {}),
            ...(fc ? { fallConstraint: readTable(fc, templates, "constraint") } : {}),
          };
        }),
      internalPower: p.groups
        .filter((g) => g.type === "internal_power")
        .map((ip) => ({
          ...(ip.attrs.has("related_pin") ? { relatedPin: ip.attrs.get("related_pin") } : {}),
          ...(ip.attrs.has("when") ? { when: ip.attrs.get("when") } : {}),
          risePower: readTable(ip.groups.find((g) => g.type === "rise_power") ?? ip.groups.find((g) => g.type === "power"), templates),
          fallPower: readTable(ip.groups.find((g) => g.type === "fall_power") ?? ip.groups.find((g) => g.type === "power"), templates),
        })),
    };
  };
  const cells: LibertyCell[] = lib.groups
    .filter((g) => g.type === "cell")
    .map((c) => {
      const ffg = c.groups.find((g) => g.type === "ff");
      const lg = c.groups.find((g) => g.type === "latch");
      const dontUse = boolAttr(c, "dont_use");
      const leakGroups = c.groups.filter((g) => g.type === "leakage_power" && g.attrs.has("value"));
      const leakage = c.attrs.has("cell_leakage_power")
        ? Number(c.attrs.get("cell_leakage_power"))
        : leakGroups.length
          ? leakGroups.reduce((s, g) => s + Number(g.attrs.get("value")), 0) / leakGroups.length
          : 0;
      const cell: LibertyCell = {
        name: c.args[0],
        area: Number(c.attrs.get("area") ?? 0),
        leakagePower: leakage,
        ...(c.groups.some((g) => g.type === "pg_pin")
          ? {
              pgPins: c.groups
                .filter((g) => g.type === "pg_pin")
                .map((g) => ({ name: g.args[0], pgType: (g.attrs.get("pg_type") ?? "primary_power") as "primary_power" | "primary_ground", voltageName: g.attrs.get("voltage_name") ?? "" })),
            }
          : {}),
        // An internal node (`direction : internal`, a clock gate's latch output) is no pin of an instance.
        pins: c.groups.filter((g) => g.type === "pin" && g.attrs.get("direction") !== "internal").flatMap((p) => p.args.map((name) => readPin(p, name))),
      };
      if (ffg) {
        cell.ff = {
          vars: ffg.args,
          clockedOn: ffg.attrs.get("clocked_on") ?? "",
          nextState: ffg.attrs.get("next_state") ?? "",
          ...(ffg.attrs.has("clear") ? { clear: ffg.attrs.get("clear") } : {}),
          ...(ffg.attrs.has("preset") ? { preset: ffg.attrs.get("preset") } : {}),
        };
      }
      if (lg) {
        cell.latch = {
          vars: lg.args,
          enable: lg.attrs.get("enable") ?? "",
          dataIn: lg.attrs.get("data_in") ?? "",
          ...(lg.attrs.has("clear") ? { clear: lg.attrs.get("clear") } : {}),
          ...(lg.attrs.has("preset") ? { preset: lg.attrs.get("preset") } : {}),
        };
      }
      if (dontUse !== undefined) cell.dontUse = dontUse;
      if (c.attrs.has("clock_gating_integrated_cell")) cell.clockGatingIntegratedCell = c.attrs.get("clock_gating_integrated_cell");
      return cell;
    });
  return {
    name: lib.args[0],
    ...(lib.complex.get("technology")?.[0]?.[0] ? { technology: lib.complex.get("technology")![0][0] } : {}),
    nomVoltage: n("nom_voltage"),
    nomTemperature: n("nom_temperature", 25),
    nomProcess: n("nom_process", 1),
    timeUnit: a("time_unit", "1ns"),
    voltageUnit: a("voltage_unit", "1V"),
    currentUnit: a("current_unit", "1mA"),
    capacitiveLoadUnit: [Number(clu[0]), clu[1]],
    leakagePowerUnit: a("leakage_power_unit", "1nW"),
    pullingResistanceUnit: a("pulling_resistance_unit", "1kohm"),
    thresholds: {
      inputRise: n("input_threshold_pct_rise", 50),
      inputFall: n("input_threshold_pct_fall", 50),
      outputRise: n("output_threshold_pct_rise", 50),
      outputFall: n("output_threshold_pct_fall", 50),
      slewLowerRise: n("slew_lower_threshold_pct_rise", 20),
      slewUpperRise: n("slew_upper_threshold_pct_rise", 80),
      slewLowerFall: n("slew_lower_threshold_pct_fall", 20),
      slewUpperFall: n("slew_upper_threshold_pct_fall", 80),
    },
    templateName: tmpl?.args[0] ?? "delay_template",
    powerTemplateName: ptmpl?.args[0] ?? "energy_template",
    templates,
    ...(lib.attrs.has("default_max_transition") ? { defaultMaxTransition: n("default_max_transition") } : {}),
    ...(lib.attrs.has("default_max_capacitance") ? { defaultMaxCapacitance: n("default_max_capacitance") } : {}),
    ...(lib.attrs.has("default_max_fanout") ? { defaultMaxFanout: n("default_max_fanout") } : {}),
    cells,
  };
}

/** A table lookup with where the query fell against the table's characterised range. */
export interface BoundedLookup {
  value: number;
  /** An input lay below the first index and was clamped to it (the table's own edge: safe). */
  clampedLow: boolean;
  /** An input lay above the last index: the value is the edge value, not an extrapolation, and is not trustworthy for sign-off. */
  outOfRangeHigh: boolean;
  xOutOfRange: boolean;
  yOutOfRange: boolean;
}

function axisPosition(xs: number[], x: number): { i: number; f: number; low: boolean; high: boolean } {
  if (xs.length < 2) return { i: 0, f: 0, low: xs.length === 1 && x < xs[0], high: xs.length === 1 && x > xs[0] };
  const lo = xs[0], hi = xs[xs.length - 1];
  if (x <= lo) return { i: 0, f: 0, low: x < lo, high: false };
  if (x >= hi) return { i: xs.length - 2, f: 1, low: false, high: x > hi };
  let i = 0;
  while (i < xs.length - 2 && x > xs[i + 1]) i++;
  const span = xs[i + 1] - xs[i];
  return { i, f: span > 0 ? (x - xs[i]) / span : 0, low: false, high: false };
}

/**
 * Bilinear lookup that never extrapolates: an input outside an axis is clamped to that axis's
 * edge, and the result says which way it fell (`outOfRangeHigh` for a value past the last index,
 * which the static timing refuses at sign-off). x is index1's quantity, y index2's.
 */
export function lookupTableBounded(t: LibertyTable, x: number, y: number): BoundedLookup {
  const a = axisPosition(t.index1, x), b = axisPosition(t.index2, y);
  const rows = t.values.length, cols = t.values[0]?.length ?? 0;
  const v = (i: number, j: number) => t.values[Math.min(i, rows - 1)]?.[Math.min(j, cols - 1)] ?? 0;
  const v00 = v(a.i, b.i), v01 = v(a.i, b.i + 1), v10 = v(a.i + 1, b.i), v11 = v(a.i + 1, b.i + 1);
  const value = v00 * (1 - a.f) * (1 - b.f) + v01 * (1 - a.f) * b.f + v10 * a.f * (1 - b.f) + v11 * a.f * b.f;
  return {
    value,
    clampedLow: a.low || b.low,
    outOfRangeHigh: a.high || b.high,
    xOutOfRange: a.low || a.high,
    yOutOfRange: b.low || b.high,
  };
}

/** Bilinear lookup in an NLDM table, clamped to the table's range (never extrapolated). Slew in ns, load in pF. */
export function lookupTable(t: LibertyTable, slew: number, load: number): number {
  return lookupTableBounded(t, slew, load).value;
}

// ---------- shared characterization setup ----------

export interface CharCellSpec {
  /** Liberty cell name. */
  cellName: string;
  inputs: string[];
  output: string;
  /** Liberty function of the output, e.g. "!A" (default: inverting of the inputs, AND-ed = NAND). */
  function?: string;
  timingSense?: "negative_unate" | "positive_unate";
  /** µm² */
  area?: number;
  power?: string;
  ground?: string;
}

function baseLibrary(name: string, pdk: Pdk, vdd: number, temperature: number, cells: LibertyCell[], comment: string): LibertyLibrary {
  return {
    name: name.replace(/[^A-Za-z0-9_]/g, "_"),
    technology: "cmos",
    nomVoltage: vdd,
    nomTemperature: temperature,
    nomProcess: 1,
    timeUnit: "1ns",
    voltageUnit: "1V",
    currentUnit: "1mA",
    capacitiveLoadUnit: [1, "pf"],
    leakagePowerUnit: "1nW",
    pullingResistanceUnit: "1kohm",
    thresholds: { inputRise: 50, inputFall: 50, outputRise: 50, outputFall: 50, slewLowerRise: 20, slewUpperRise: 80, slewLowerFall: 20, slewUpperFall: 80 },
    templateName: "delay_template",
    powerTemplateName: "energy_template",
    cells,
    comment: `${comment} | PDK ${pdk.id} ${pdk.version}`,
  };
}

function defaultFunction(inputs: string[], sense: "negative_unate" | "positive_unate"): string {
  const body = inputs.length === 1 ? inputs[0] : `(${inputs.join(" & ")})`;
  return sense === "negative_unate" ? `!${body}` : body;
}

function pgPins(power: string, ground: string): NonNullable<LibertyCell["pgPins"]> {
  return [
    { name: power, pgType: "primary_power", voltageName: "VDD" },
    { name: ground === "0" ? "VSS" : ground, pgType: "primary_ground", voltageName: "VSS" },
  ];
}

const DEFAULT_SLEWS = [0.05e-9, 0.2e-9];
const DEFAULT_LOADS = [5e-15, 25e-15, 100e-15];

const minLengthUm = (pdk: Pdk, kind: "nmos" | "pmos") => {
  const d = pdk.devices.find((x) => x.id === pdk.defaultDevices[kind]) ?? pdk.devices.find((x) => x.kind === kind);
  const p = d?.params.l;
  return p ? p.min ?? p.default : 0.15;
};

// ---------- analytical NLDM ----------

export interface AnalyticalCharOptions extends Partial<CharCellSpec> {
  pdk: Pdk;
  /** Layout to read device sizes, pins and area from. */
  layout?: LayoutCell;
  /** Total NMOS / PMOS width driving the output (µm). */
  wn?: number;
  wp?: number;
  /** Gate length (µm, default the PDK minimum). */
  l?: number;
  /** Transistors in series in the pull-down / pull-up path. */
  nStack?: number;
  pStack?: number;
  /** Input slews (s, 20-80 %) and output loads (F). */
  slews?: number[];
  loads?: number[];
  vdd?: number;
  temperature?: number;
  libraryName?: string;
}

/** Instant NLDM estimate from the PDK's supply and minimum length, the device sizes and the area. */
export function characterizeLibertyAnalytical(opts: AnalyticalCharOptions): LibertyLibrary {
  const pdk = opts.pdk;
  const vdd = opts.vdd ?? pdk.supplies[pdk.defaultSupply].nominal;
  const lmin = minLengthUm(pdk, "nmos");
  const L = opts.l ?? lmin;
  const devs = opts.layout?.devices ?? [];
  const nmos = devs.filter((d) => d.kind === "nmos");
  const pmos = devs.filter((d) => d.kind === "pmos");
  const wn = opts.wn ?? (nmos.length ? Math.max(...nmos.map((d) => d.w * d.m)) : 1);
  const wp = opts.wp ?? (pmos.length ? Math.max(...pmos.map((d) => d.w * d.m)) : 2);
  const layoutPins = opts.layout?.pins.map((p) => p.name) ?? [];
  const power = opts.power ?? layoutPins.find((p) => POWER_RE.test(p)) ?? "VDD";
  const ground = opts.ground ?? layoutPins.find((p) => GROUND_RE.test(p)) ?? "VSS";
  const signal = layoutPins.filter((p) => p !== power && p !== ground && !POWER_RE.test(p) && !GROUND_RE.test(p));
  const output = opts.output ?? signal.find((p) => OUTPUT_RE.test(p)) ?? "Y";
  const inputs = opts.inputs ?? (signal.filter((p) => p !== output).length ? signal.filter((p) => p !== output) : ["A"]);
  const sense = opts.timingSense ?? "negative_unate";
  const nStack = opts.nStack ?? (sense === "negative_unate" ? inputs.length : 1);
  const pStack = opts.pStack ?? 1;
  const area = opts.area ?? (opts.layout ? ((opts.layout.bbox.x2 - opts.layout.bbox.x1) / 1000) * ((opts.layout.bbox.y2 - opts.layout.bbox.y1) / 1000) : 1);

  // Saturation current per µm of width, scaled with length and supply (long-channel-ish).
  const vScale = Math.pow(vdd / 1.8, 1.2);
  const idn = 500e-6 * (lmin / L) * vScale; // A/µm
  const idp = 0.42 * idn;
  const rn = (0.75 * vdd) / (idn * wn) * nStack;
  const rp = (0.75 * vdd) / (idp * wp) * pStack;
  const cgPerUm = 1.0e-15 * (0.45 + 0.55 * (L / lmin)); // F per µm of gate width
  const cin = cgPerUm * (wn + wp);
  const cpar = 0.8e-15 * (wn + wp) * Math.max(1, inputs.length * 0.7);
  const slews = opts.slews ?? DEFAULT_SLEWS;
  const loads = opts.loads ?? DEFAULT_LOADS;
  const ns = (s: number) => s * 1e9;
  const table = (f: (slew: number, load: number) => number): LibertyTable => ({ index1: slews.map(ns), index2: loads.map((c) => c * 1e12), values: slews.map((s) => loads.map((c) => Number(f(s, c).toPrecision(6)))) });
  const tpd = (r: number) => (s: number, c: number) => ns(0.69 * r * (cpar + c) + 0.2 * s);
  const ttr = (r: number) => (s: number, c: number) => ns(1.386 * r * (cpar + c) + 0.1 * s);
  // The pull-up drives a rising output and the pull-down a falling one, whatever the sense.
  const outRiseR = rp;
  const outFallR = rn;
  // Internal energy: self-load switching plus short-circuit charge over the input edge.
  const isc = Math.min(idn * wn, idp * wp) * 0.15;
  const energy = (s: number) => (0.5 * cpar * vdd * vdd + isc * (s / 0.6) * vdd * 0.5) * 1e12; // pJ
  const leakNw = 1e-9 * (wn + wp) * 0.5 * vdd * 1e9;
  const pins: LibertyPin[] = [
    ...inputs.map((name): LibertyPin => ({ name, direction: "input", capacitance: Number((cin * 1e12).toPrecision(6)), timing: [], internalPower: [] })),
    {
      name: output,
      direction: "output",
      function: opts.function ?? defaultFunction(inputs, sense),
      maxCapacitance: Number((Math.max(...loads) * 1e12).toPrecision(6)),
      maxTransition: Number((ns(1.386 * Math.max(rn, rp) * (cpar + Math.max(...loads)) + 0.1 * Math.max(...slews)) * 1.5).toPrecision(6)),
      timing: inputs.map((rel) => ({
        relatedPin: rel,
        timingSense: sense,
        cellRise: table(tpd(outRiseR)),
        cellFall: table(tpd(outFallR)),
        riseTransition: table(ttr(outRiseR)),
        fallTransition: table(ttr(outFallR)),
      })),
      internalPower: inputs.map((rel) => ({ relatedPin: rel, risePower: table((s) => energy(s)), fallPower: table((s) => energy(s)) })),
    },
  ];
  const name = (opts.cellName ?? opts.layout?.name ?? "cell").replace(/[^A-Za-z0-9_]/g, "_");
  const cell: LibertyCell = { name, area: Number(area.toPrecision(6)), leakagePower: Number(leakNw.toPrecision(6)), pins, pgPins: pgPins(power, ground) };
  const lib = baseLibrary(opts.libraryName ?? `${name}_${pdk.id}_tt`, pdk, vdd, opts.temperature ?? pdk.simulator.ngspice.temperature.default, [cell], `Analytical NLDM estimate (not SPICE-characterized; Latchworks): Wn=${wn} µm, Wp=${wp} µm, L=${L} µm`);
  return { ...lib, characterization: "analytical" };
}

// ---------- ngspice NLDM ----------

const pinOf = (d: PdkDevice, role: string) => d.pins.find((p) => p.role === role)?.name;

/** A minimum-length inverter of the PDK's default devices: ports in, out, vdd; ground "0". */
export function pdkInverterCircuit(pdk: Pdk, opts: { wn?: number; wp?: number; l?: number; name?: string } = {}): Circuit {
  const dn = pdk.devices.find((d) => d.id === pdk.defaultDevices.nmos)!;
  const dp = pdk.devices.find((d) => d.id === pdk.defaultDevices.pmos)!;
  const params = (d: PdkDevice, w: number | undefined) => {
    const p: Record<string, number> = {};
    if (w !== undefined && d.params.w) p.w = Math.max(w, d.params.w.min ?? 0);
    if (opts.l !== undefined && d.params.l) p.l = Math.max(opts.l, d.params.l.min ?? 0);
    return p;
  };
  const mos = (id: string, d: PdkDevice, D: string, G: string, S: string, w?: number) => ({
    id,
    device: d.id,
    conn: { [pinOf(d, "drain")!]: D, [pinOf(d, "gate")!]: G, [pinOf(d, "source")!]: S, ...(pinOf(d, "bulk") ? { [pinOf(d, "bulk")!]: S } : {}) },
    params: params(d, w),
  });
  return {
    format: "latchworks.circuit/0",
    name: opts.name ?? "inv",
    ground: "0",
    instances: [mos("MP", dp, "out", "in", "vdd", opts.wp), mos("MN", dn, "out", "in", "0", opts.wn)],
    analyses: [],
  };
}

/** What a simulator run returns (core/ngspice.ts `SimResult` fits). */
export interface CharSimResult {
  plots: { name: string; variables: { name: string }[]; data: ArrayLike<number>[] }[];
  log?: string;
}

export interface NgspiceCharOptions extends Partial<CharCellSpec> {
  /** A loaded PDK package (core/pdk-node.ts `loadPdk`). */
  pdk: Pdk;
  /** The cell to characterize; a minimum-size PDK inverter when left out. */
  cell?: Circuit;
  /** Input slews (s, 20-80 %) and output loads (F). */
  slews?: number[];
  loads?: number[];
  vdd?: number;
  corner?: string;
  temperature?: number;
  /** Logic level of the inputs that are not switching (default: non-controlling for the sense). */
  sideInputs?: Record<string, 0 | 1>;
  layout?: LayoutCell;
  libraryName?: string;
  /** Runs a netlist; defaults to core/ngspice.ts `runNetlist`. */
  run?: (netlist: string) => CharSimResult | Promise<CharSimResult>;
}

export interface NgspiceCharResult {
  library: LibertyLibrary;
  liberty: string;
  netlist: string;
  seconds: number;
  /** Raw per-arc figures (SI units). */
  arcs: { input: string; slew: number; load: number; cellRise: number; cellFall: number; riseTransition: number; fallTransition: number; riseEnergy: number; fallEnergy: number }[];
  /** Input capacitance per pin (F). */
  inputCap: Record<string, number>;
  /** W */
  leakage: number;
}

function crossingsAt(t: ArrayLike<number>, v: ArrayLike<number>, level: number, dir: "rise" | "fall", from: number, to = Infinity): number | null {
  for (let k = 1; k < t.length; k++) {
    if (t[k] < from || t[k - 1] > to) continue;
    const a = v[k - 1] - level, b = v[k] - level;
    const hit = dir === "rise" ? a < 0 && b >= 0 : a > 0 && b <= 0;
    if (hit) {
      const f = a / (a - b);
      const tc = t[k - 1] + f * (t[k] - t[k - 1]);
      if (tc >= from && tc <= to) return tc;
    }
  }
  return null;
}

function integrate(t: ArrayLike<number>, y: ArrayLike<number>, from: number, to: number): number {
  let s = 0;
  for (let k = 1; k < t.length; k++) {
    const a = Math.max(t[k - 1], from), b = Math.min(t[k], to);
    if (b <= a) continue;
    const span = t[k] - t[k - 1];
    const ya = y[k - 1] + ((y[k] - y[k - 1]) * (a - t[k - 1])) / span;
    const yb = y[k - 1] + ((y[k] - y[k - 1]) * (b - t[k - 1])) / span;
    s += 0.5 * (ya + yb) * (b - a);
  }
  return s;
}

/**
 * Real NLDM characterization: one ngspice transient run holding a copy of the cell for every
 * (input, slew, load) point, each with its own supply so currents are separable. Measures
 * 50 % -> 50 % cell_rise / cell_fall, 20 % -> 80 % transitions, internal energy per output
 * transition (supply energy minus the C·V² delivered to the load), static leakage (both
 * input states) and input-pin capacitance from the charge drawn by the input source.
 * PDK-agnostic: only the PDK's default devices, supply and corner are used.
 */
export async function characterizeLibertyNgspice(opts: NgspiceCharOptions): Promise<NgspiceCharResult> {
  const pdk = opts.pdk;
  const vdd = opts.vdd ?? pdk.supplies[pdk.defaultSupply].nominal;
  const dut = opts.cell ?? pdkInverterCircuit(pdk);
  const inputs = opts.inputs ?? ["in"];
  const output = opts.output ?? "out";
  const power = opts.power ?? "vdd";
  const groundNet = opts.ground ?? dut.ground;
  const sense = opts.timingSense ?? "negative_unate";
  const slews = opts.slews ?? DEFAULT_SLEWS;
  const loads = opts.loads ?? DEFAULT_LOADS;
  const temperature = opts.temperature ?? pdk.simulator.ngspice.temperature.default;

  // The cell as a subcircuit: ports = inputs, output, power; ground is the global node 0.
  const mapNet = (n: string) => (n === groundNet || n === dut.ground ? "0" : n);
  const subInst = dut.instances
    .filter((i) => !("source" in i) && !("port" in i))
    .map((i) => {
      if ("block" in i) return { ...i, nets: i.nets.map(mapNet) };
      if ("conn" in i) return { ...i, conn: Object.fromEntries(Object.entries(i.conn).map(([k, v]) => [k, mapNet(v as string)])) } as Instance;
      return i;
    }) as Subcircuit["instances"];
  const subName = `char_${(opts.cellName ?? dut.name).replace(/[^A-Za-z0-9_]/g, "_")}`;
  const ports = [...inputs, output, power];
  const sub: Subcircuit = { name: subName, ports, instances: subInst };

  // Time base from a quick analytical estimate.
  const est = characterizeLibertyAnalytical({ pdk, vdd, inputs, output, slews, loads, timingSense: sense, wn: 1, wp: 2 });
  const tEst = Math.max(...est.cells[0].pins.find((p) => p.name === output)!.timing[0].cellRise.values.flat()) * 1e-9;
  const maxRamp = Math.max(...slews) / 0.6;
  const T = Math.max(2e-9, 12 * tEst + 4 * maxRamp);
  const t1 = 0.3 * T;
  const t2 = t1 + T;
  const tEnd = t2 + T;
  const step = Math.min(Math.min(...slews) / 0.6 / 20, T / 500);

  const instances: Instance[] = [];
  const points: { k: number; input: string; slew: number; load: number }[] = [];
  let k = 0;
  for (const input of inputs) {
    for (const slew of slews) {
      for (const load of loads) {
        const ramp = slew / 0.6;
        const nets = ports.map((p) => {
          if (p === input) return `a${k}`;
          if (p === output) return `y${k}`;
          if (p === power) return `vdd${k}`;
          const side = opts.sideInputs?.[p] ?? (sense === "negative_unate" ? 1 : 0);
          return side ? `vdd${k}` : "0";
        });
        instances.push({ id: `X${k}`, block: subName, nets });
        instances.push({ id: `S${k}`, source: "voltage", conn: { p: `vdd${k}`, n: "0" }, dc: vdd });
        instances.push({
          id: `I${k}`,
          source: "voltage",
          conn: { p: `a${k}`, n: "0" },
          pwl: [
            [0, 0],
            [t1, 0],
            [t1 + ramp, vdd],
            [t2, vdd],
            [t2 + ramp, 0],
            [tEnd, 0],
          ],
        });
        if (load > 0) instances.push({ id: `CL${k}`, passive: "c", conn: { p: `y${k}`, n: "0" }, value: load });
        points.push({ k, input, slew, load });
        k++;
      }
    }
  }
  const tb: Circuit = {
    format: "latchworks.circuit/0",
    name: `${subName}_nldm`,
    ground: "0",
    subcircuits: [...(dut.subcircuits ?? []), sub],
    ...(dut.rawSubckts ? { rawSubckts: dut.rawSubckts } : {}),
    instances,
    analyses: [{ type: "tran", step, stop: tEnd, maxStep: step }],
  };
  const netlist = buildNetlist(tb, pdk, { corner: opts.corner ?? pdk.simulator.ngspice.defaultCorner, temperature, save: "nets" });
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  let run = opts.run;
  if (!run) {
    // Loaded only here, by a computed specifier, so browser bundles never pull in the
    // Node-only simulator runner.
    const spec = "./ngspice.ts";
    const mod = (await import(/* @vite-ignore */ spec)) as { runNetlist: (source: string, pdk: Pdk) => CharSimResult };
    run = (n: string) => mod.runNetlist(n, pdk);
  }
  const res = await run(netlist);
  const seconds = ((typeof performance !== "undefined" ? performance.now() : Date.now()) - started) / 1000;
  const plot = res.plots.find((p) => /tran/i.test(p.name)) ?? res.plots[0];
  if (!plot) throw new Error("ngspice returned no transient results");
  const names = plot.variables.map((v) => v.name.toLowerCase());
  const vec = (...cands: string[]) => {
    for (const c of cands) {
      const i = names.indexOf(c.toLowerCase());
      if (i >= 0) return plot.data[i];
    }
    throw new Error(`Missing vector ${cands[0]} (have ${names.slice(0, 20).join(", ")}...)`);
  };
  const t = vec("time");
  const lo = 0.2 * vdd, hi = 0.8 * vdd, mid = 0.5 * vdd;

  const arcs: NgspiceCharResult["arcs"] = [];
  const capSamples: Record<string, number[]> = {};
  const leaks: number[] = [];
  for (const p of points) {
    const vin = vec(`v(a${p.k})`);
    const vout = vec(`v(y${p.k})`);
    const isup = vec(`i(vs${p.k})`, `vs${p.k}#branch`);
    const iin = vec(`i(vi${p.k})`, `vi${p.k}#branch`);
    const inRise = crossingsAt(t, vin, mid, "rise", t1 * 0.9)!;
    const inFall = crossingsAt(t, vin, mid, "fall", t2 * 0.99)!;
    // Edge 1: input rises at t1; edge 2: input falls at t2.
    const out1Dir = sense === "negative_unate" ? "fall" : "rise";
    const out2Dir = sense === "negative_unate" ? "rise" : "fall";
    const o1 = crossingsAt(t, vout, mid, out1Dir, inRise - 0.5 * maxRamp, t2);
    const o2 = crossingsAt(t, vout, mid, out2Dir, inFall - 0.5 * maxRamp, tEnd);
    if (o1 === null || o2 === null) throw new Error(`The output of ${opts.cellName ?? dut.name} did not switch (input ${p.input}, slew ${p.slew}, load ${p.load}). Check the side inputs and the timing sense.`);
    const tr = (dir: "rise" | "fall", from: number, to: number) => {
      const a = crossingsAt(t, vout, dir === "rise" ? lo : hi, dir, from, to);
      const b = crossingsAt(t, vout, dir === "rise" ? hi : lo, dir, from, to);
      return a !== null && b !== null ? b - a : NaN;
    };
    const d1 = o1 - inRise, d2 = o2 - inFall;
    const tr1 = tr(out1Dir, t1 - 0.1 * T, t2), tr2 = tr(out2Dir, t2 - 0.1 * T, tEnd);
    // Leakage in both static states (input low before t1, input high before t2).
    const avgI = (a: number, b: number) => integrate(t, isup, a, b) / (b - a);
    const leakLow = -avgI(0.5 * t1, 0.95 * t1);
    const leakHigh = -avgI(t2 - 0.35 * T, t2 - 0.05 * T);
    leaks.push(vdd * 0.5 * (Math.abs(leakLow) + Math.abs(leakHigh)));
    const win = 0.9 * T;
    const e1 = -vdd * integrate(t, isup, t1, t1 + win) - vdd * Math.abs(leakHigh) * win;
    const e2 = -vdd * integrate(t, isup, t2, t2 + win) - vdd * Math.abs(leakLow) * win;
    const cv2 = p.load * vdd * vdd;
    // Output rising draws C·V² from the supply (half stored, half dissipated in the pull-up).
    const eOut1 = out1Dir === "rise" ? e1 - cv2 : e1;
    const eOut2 = out2Dir === "rise" ? e2 - cv2 : e2;
    // Gate-drain feedthrough can return a little charge to the supply on one edge; fold any
    // negative part into the other edge so the energy of a full cycle is kept.
    let riseEnergy = out1Dir === "rise" ? eOut1 : eOut2;
    let fallEnergy = out1Dir === "fall" ? eOut1 : eOut2;
    if (fallEnergy < 0) {
      riseEnergy += fallEnergy;
      fallEnergy = 0;
    }
    if (riseEnergy < 0) {
      fallEnergy = Math.max(0, fallEnergy + riseEnergy);
      riseEnergy = 0;
    }
    const qIn = Math.abs(integrate(t, iin, t1, t1 + win));
    (capSamples[p.input] ??= []).push(qIn / vdd);
    arcs.push({
      input: p.input,
      slew: p.slew,
      load: p.load,
      cellRise: out1Dir === "rise" ? d1 : d2,
      cellFall: out1Dir === "fall" ? d1 : d2,
      riseTransition: out1Dir === "rise" ? tr1 : tr2,
      fallTransition: out1Dir === "fall" ? tr1 : tr2,
      riseEnergy,
      fallEnergy,
    });
  }
  const inputCap = Object.fromEntries(Object.entries(capSamples).map(([k, v]) => [k, Math.min(...v)]));
  const leakage = leaks.reduce((a, b) => a + b, 0) / Math.max(1, leaks.length);

  const ns = (s: number) => Number((s * 1e9).toPrecision(6));
  const tableOf = (input: string, f: (a: (typeof arcs)[number]) => number): LibertyTable => ({
    index1: slews.map((s) => ns(s)),
    index2: loads.map((c) => Number((c * 1e12).toPrecision(6))),
    values: slews.map((s) => loads.map((c) => f(arcs.find((a) => a.input === input && a.slew === s && a.load === c)!))),
  });
  const area = opts.area ?? (opts.layout ? ((opts.layout.bbox.x2 - opts.layout.bbox.x1) / 1000) * ((opts.layout.bbox.y2 - opts.layout.bbox.y1) / 1000) : 0);
  const cellName = (opts.cellName ?? dut.name).replace(/[^A-Za-z0-9_]/g, "_");
  const cell: LibertyCell = {
    name: cellName,
    area: Number(area.toPrecision(6)),
    leakagePower: Number((leakage * 1e9).toPrecision(6)),
    pgPins: pgPins(power, groundNet),
    pins: [
      ...inputs.map((name): LibertyPin => ({ name, direction: "input", capacitance: Number((inputCap[name] * 1e12).toPrecision(6)), timing: [], internalPower: [] })),
      {
        name: output,
        direction: "output",
        function: opts.function ?? defaultFunction(inputs, sense),
        maxCapacitance: Number((Math.max(...loads) * 1e12).toPrecision(6)),
        timing: inputs.map((rel) => ({
          relatedPin: rel,
          timingSense: sense,
          cellRise: tableOf(rel, (a) => ns(a.cellRise)),
          cellFall: tableOf(rel, (a) => ns(a.cellFall)),
          riseTransition: tableOf(rel, (a) => ns(a.riseTransition)),
          fallTransition: tableOf(rel, (a) => ns(a.fallTransition)),
        })),
        internalPower: inputs.map((rel) => ({
          relatedPin: rel,
          risePower: tableOf(rel, (a) => Number((a.riseEnergy * 1e12).toPrecision(6))),
          fallPower: tableOf(rel, (a) => Number((a.fallEnergy * 1e12).toPrecision(6))),
        })),
      },
    ],
  };
  const corner = opts.corner ?? pdk.simulator.ngspice.defaultCorner;
  const library: LibertyLibrary = {
    ...baseLibrary(opts.libraryName ?? `${cellName}_${pdk.id}_${corner}`, pdk, vdd, temperature, [cell], `ngspice NLDM characterization (Latchworks), corner ${corner}, ${temperature} C, ${vdd} V`),
    characterization: "ngspice",
  };
  return { library, liberty: generateLiberty(library), netlist, seconds, arcs, inputCap, leakage };
}
