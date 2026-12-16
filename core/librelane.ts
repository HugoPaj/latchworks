// LibreLane, both ways (pure). Out: a LibreLane design folder from the Digital workspace's RTL
// (`librelaneDesign`: config.json, the sources, the SDC and a pin order), so a block started here
// hardens in LibreLane with the same constraints, outline and pin sides as Latchworks' own Harden.
// In: a LibreLane run folder's final views as a macro folder (`librelaneRunViews`, and
// `poweredVerilogToCdl` for the powered netlist LVS needs as CDL), which `importHardenedMacro`
// then checks like any other macro. The config keys are LibreLane 3's (librelane/config/flow.py,
// steps/openroad.py, steps/odb.py); the run layout is `runs/<tag>/final/<format>/<design>.<ext>`
// (`librelane/state/design_format.py`), Liberty and SPEF one file per corner.

import type { Pdk } from "./pdk.ts";
import { asyncResetPorts, defaultSdc } from "./yosys-wasm.ts";

/** A port of the top module as its header and declarations give it. */
export interface RtlPort {
  name: string;
  direction: "input" | "output" | "inout";
  /** Declared with a range (`[3:0]`): a bus whose bits LibreLane names `name[i]`. */
  bus: boolean;
}

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");

/** The ports of module `top` in declaration order (ANSI header or body declarations); [] when it is not found. */
export function rtlModulePorts(sources: Record<string, string>, top: string): RtlPort[] {
  for (const text of Object.values(sources)) {
    const src = stripComments(text);
    const re = new RegExp(`\\bmodule\\s+${top.replace(/[$]/g, "\\$")}\\b([\\s\\S]*?)\\bendmodule\\b`);
    const m = re.exec(src);
    if (!m) continue;
    const body = m[1].replace(/#\s*\((?:[^()]|\([^()]*\))*\)/, " ");
    const out: RtlPort[] = [];
    const seen = new Set<string>();
    const decl = /\b(input|output|inout)\b((?:\s+(?:wire|reg|logic|signed|unsigned|var|tri))*)\s*(\[[^\]]*\])?([^;()]*?)(?=\b(?:input|output|inout)\b|[;)])/g;
    for (const d of body.matchAll(decl)) {
      for (const raw of d[4].split(",")) {
        const name = raw.replace(/=.*$/, "").trim();
        if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) || seen.has(name)) continue;
        seen.add(name);
        out.push({ name, direction: d[1] as RtlPort["direction"], bus: !!d[3] });
      }
    }
    return out;
  }
  return [];
}

/** The clock an SDC creates first: its port and period (ns); null when it creates none on a port. */
export function sdcClock(sdc: string): { port: string; periodNs: number } | null {
  for (const line of stripComments(sdc.replace(/#[^\n]*/g, "")).split("\n")) {
    if (!/^\s*create_clock\b/.test(line)) continue;
    const period = /-period\s+([0-9.eE+-]+)/.exec(line);
    const port = /\[\s*get_ports\s+\{?\s*([A-Za-z_][A-Za-z0-9_$]*)\s*\}?\s*\]/.exec(line);
    if (period && port && Number(period[1]) > 0) return { port: port[1], periodNs: Number(period[1]) };
  }
  return null;
}

export interface LibrelaneDesignInput {
  pdk: Pick<Pdk, "id" | "layout"> & { manifest?: { name?: string } };
  /** The sources Yosys reads (headers inlined), by file name. */
  verilog: Record<string, string>;
  top: string;
  sdc?: string;
  /** Clock frequency when no SDC gives one (default 50 MHz, as Harden). */
  clockMHz?: number;
  /** The cells' share of the core, 0–1 (default 0.5, as Harden), unless `dieUm` fixes the outline. */
  utilization?: number;
  /** A fixed outline, µm. */
  dieUm?: [number, number];
}

export interface LibrelaneDesign {
  /** Folder-relative path → text: config.json, src/…, pin_order.cfg. */
  files: Record<string, string>;
  config: Record<string, unknown>;
  notes: string[];
}

const ns = (v: number) => Number(v.toPrecision(6));

/**
 * A LibreLane design folder for the RTL: `config.json` (LibreLane 3 keys, paths as `dir::`), the
 * sources under `src/`, the SDC (the project's, else the constraints Harden would use: one clock and
 * a false path from each asynchronous reset) and `pin_order.cfg` with Harden's sides (inputs west,
 * outputs east). The power grid takes the package's strap pitch and width, on one layer when Harden
 * uses one, and its supply names, so the macro drops in where Harden's would. Throws, saying what to
 * do, when the package declares no standard cells or the top module is not in the sources.
 */
export function librelaneDesign(input: LibrelaneDesignInput): LibrelaneDesign {
  const { pdk, top } = input;
  const name = pdk.manifest?.name ?? pdk.id;
  const cfg = pdk.layout?.stdCells;
  if (!cfg) throw new Error(`${name} declares no standard-cell library (layout.stdCells), so there is nothing for LibreLane to harden onto. Use a package with standard cells.`);
  const ports = rtlModulePorts(input.verilog, top);
  if (!ports.length) throw new Error(`No module ${top} with ports in the RTL. Name the top module (--top) or add its source.`);
  const notes: string[] = [];
  const files: Record<string, string> = {};
  const srcNames: string[] = [];
  for (const [file, text] of Object.entries(input.verilog)) {
    const safe = file.replace(/[^A-Za-z0-9_.-]+/g, "_");
    files[`src/${safe}`] = text;
    srcNames.push(`dir::src/${safe}`);
  }
  // Timing: the project's SDC as written, else Harden's default constraints.
  const fromSdc = input.sdc?.trim() ? sdcClock(input.sdc) : null;
  const clockPort = fromSdc?.port ?? ports.find((p) => p.direction === "input" && /^(clk|clock|CLK)$/.test(p.name))?.name ?? null;
  const periodNs = fromSdc?.periodNs ?? ns(1000 / (input.clockMHz ?? 50));
  let sdc = input.sdc?.trim() ? input.sdc : null;
  if (!sdc && clockPort) sdc = defaultSdc(clockPort, input.clockMHz ?? 50, asyncResetPorts(Object.values(input.verilog).join("\n"), clockPort));
  if (input.sdc?.trim() && !fromSdc) notes.push("The SDC creates no clock on a port, so CLOCK_PORT is left out: LibreLane times the block as combinational. Add create_clock to the SDC if it has a clock.");
  if (!clockPort) notes.push(`${top} has no input named clk or clock and no SDC clock, so CLOCK_PORT is left out. Set it in config.json if the block is clocked.`);
  if (sdc) files[`src/${top}.sdc`] = sdc;
  // Pin sides as Harden places them: inputs on the west edge, outputs (and inouts) on the east.
  const re = (p: RtlPort) => (p.bus ? `${p.name}\\[\\d+\\]` : p.name);
  const west = ports.filter((p) => p.direction === "input").map(re);
  const east = ports.filter((p) => p.direction !== "input").map(re);
  files["pin_order.cfg"] = [...(west.length ? ["#W", ...west, ""] : []), ...(east.length ? ["#E", ...east, ""] : [])].join("\n");
  const pg = cfg.powerGrid;
  const pitch = pg.strapPitch / 1000;
  const maxLayer = pdk.layout?.layers?.[cfg.defaultMaxRouteLayer]?.name;
  const ll = cfg.librelane;
  if (!ll) notes.push(`${name} does not say what LibreLane calls it (layout.stdCells.librelane), so PDK is left out: run LibreLane with --pdk <its name> --scl ${cfg.libraryName}.`);
  const config: Record<string, unknown> = {
    DESIGN_NAME: top,
    ...(ll ? { PDK: ll.pdk, STD_CELL_LIBRARY: ll.scl ?? cfg.libraryName } : {}),
    VERILOG_FILES: srcNames,
    ...(clockPort ? { CLOCK_PORT: clockPort } : {}),
    CLOCK_PERIOD: periodNs,
    ...(sdc ? { PNR_SDC_FILE: `dir::src/${top}.sdc`, SIGNOFF_SDC_FILE: `dir::src/${top}.sdc` } : {}),
    ...(input.dieUm ? { FP_SIZING: "absolute", DIE_AREA: [0, 0, input.dieUm[0], input.dieUm[1]] } : { FP_CORE_UTIL: Math.round((input.utilization ?? 0.5) * 100) }),
    IO_PIN_ORDER_CFG: "dir::pin_order.cfg",
    VDD_NETS: [pg.vddName],
    GND_NETS: [pg.vssName],
    PDN_MULTILAYER: pg.strapLayers.length > 1,
    PDN_VPITCH: pitch,
    PDN_HPITCH: pitch,
    PDN_VWIDTH: pg.strapWidth / 1000,
    PDN_HWIDTH: pg.strapWidth / 1000,
    PDN_VOFFSET: Math.min(5, pitch / 4),
    PDN_HOFFSET: Math.min(5, pitch / 4),
    ...(maxLayer ? { RT_MAX_LAYER: maxLayer } : {}),
    meta: { version: 2 },
  };
  files["config.json"] = JSON.stringify(config, null, 2) + "\n";
  return { files, config, notes };
}

/** The command that runs the folder in LibreLane (inside IIC-OSIC-TOOLS or a LibreLane install). */
export function librelaneCommand(config: Record<string, unknown>): string {
  const pdk = typeof config.PDK === "string" ? ` --pdk ${config.PDK}` : "";
  const scl = typeof config.STD_CELL_LIBRARY === "string" ? ` --scl ${config.STD_CELL_LIBRARY}` : "";
  return `librelane --manual-pdk${pdk}${scl} config.json`;
}

// ---------- the way in: a LibreLane run as a macro ----------

/** A subcircuit's name and pin order (from the package's standard-cell CDL). */
export interface CdlPins {
  name: string;
  pins: string[];
}

interface VModule {
  name: string;
  ports: string[];
  instances: { master: string; name: string; conns: Map<string, string> | string[] }[];
  aliases: [string, string][];
}

const cdlName = (s: string) => s.replace(/^\\/, "");

/** Splits a structural Verilog file into modules (comments and attributes removed). */
function parseStructuralModules(text: string): VModule[] {
  const src = stripComments(text).replace(/\(\*[\s\S]*?\*\)/g, " ");
  const mods: VModule[] = [];
  for (const m of src.matchAll(/\bmodule\s+(\\\S+|[A-Za-z_][A-Za-z0-9_$]*)\s*(?:#\s*\((?:[^()]|\([^()]*\))*\)\s*)?(\([\s\S]*?\))?\s*;([\s\S]*?)\bendmodule\b/g)) {
    const mod: VModule = { name: cdlName(m[1]), ports: [], instances: [], aliases: [] };
    const header = (m[2] ?? "()").slice(1, -1);
    const order: string[] = [];
    const ranges = new Map<string, [number, number]>();
    const headerDecls = /\b(input|output|inout)\b/.test(header);
    const declare = (body: string) => {
      for (const d of body.matchAll(/\b(input|output|inout)\b((?:\s+(?:wire|reg|logic|signed|tri))*)\s*(?:\[\s*(-?\d+)\s*:\s*(-?\d+)\s*\])?([^;]*?)(?=\b(?:input|output|inout)\b|;|$)/g)) {
        for (const raw of d[5].split(",")) {
          const n = raw.trim().split(/\s+/)[0];
          if (!n) continue;
          const name = cdlName(n);
          if (!order.includes(name)) order.push(name);
          if (d[3] !== undefined) ranges.set(name, [Number(d[3]), Number(d[4])]);
        }
      }
    };
    if (headerDecls) declare(header);
    else for (const n of header.split(",").map((s) => s.trim()).filter(Boolean)) order.push(cdlName(n));
    const statements = m[3].split(";").map((s) => s.trim()).filter(Boolean);
    for (const st of statements) {
      if (/^(input|output|inout)\b/.test(st)) {
        declare(st + ";");
        continue;
      }
      if (/^(wire|reg|supply0|supply1|tri|logic|parameter|localparam)\b/.test(st)) continue;
      const as = /^assign\s+(\S+)\s*=\s*(\S+)$/.exec(st);
      if (as) {
        if (/'/.test(as[2])) throw new Error(`${mod.name} ties ${as[1]} to the constant ${as[2]} with an assign; a powered netlist ties constants with tie cells. Harden again with tie cells (LibreLane's default), then import.`);
        mod.aliases.push([cdlName(as[1]), cdlName(as[2])]);
        continue;
      }
      if (/^assign\b/.test(st)) throw new Error(`${mod.name} has an assign LibreLane's netlist should not have (${st.slice(0, 60)}). Harden with LibreLane's default netlist checks, then import.`);
      const inst = /^(\\\S+|[A-Za-z_][A-Za-z0-9_$]*)\s+(\\\S+|[A-Za-z_][A-Za-z0-9_$\[\]]*)\s*\(([\s\S]*)\)$/.exec(st);
      if (!inst) throw new Error(`Cannot read this statement of ${mod.name}'s netlist: "${st.slice(0, 80)}". Import the powered netlist LibreLane writes (final/pnl/<design>.pnl.v).`);
      const body = inst[3].trim();
      if (body.startsWith(".")) {
        const conns = new Map<string, string>();
        for (const c of body.matchAll(/\.\s*(\\\S+|[A-Za-z_][A-Za-z0-9_$]*)\s*\(\s*([^()]*?)\s*\)/g)) conns.set(cdlName(c[1]), c[2]);
        mod.instances.push({ master: cdlName(inst[1]), name: cdlName(inst[2]), conns });
      } else mod.instances.push({ master: cdlName(inst[1]), name: cdlName(inst[2]), conns: body ? body.split(",").map((s) => s.trim()) : [] });
    }
    for (const p of order) {
      const r = ranges.get(p);
      if (!r) mod.ports.push(p);
      else for (let i = Math.min(r[0], r[1]); i <= Math.max(r[0], r[1]); i++) mod.ports.push(`${p}[${i}]`);
    }
    mods.push(mod);
  }
  return mods;
}

/**
 * The powered Verilog netlist LibreLane writes (`final/pnl/<design>.pnl.v`) as CDL: one `.SUBCKT`
 * per module, bus ports one pin per bit (`q[0]`), each instance's pins in its master's order from
 * the package's standard-cell CDL (`cells`), an `assign` between two nets one net. Throws, saying
 * what to do, on a master neither the netlist nor the cells define, a bus or constant on a cell pin.
 */
export function poweredVerilogToCdl(pnl: string, cells: CdlPins[]): string {
  const mods = parseStructuralModules(pnl);
  if (!mods.length) throw new Error("The powered netlist has no module. Give LibreLane's final/pnl/<design>.pnl.v.");
  const masters = new Map<string, string[]>();
  for (const c of cells) masters.set(c.name.toLowerCase(), c.pins);
  for (const m of mods) masters.set(m.name.toLowerCase(), m.ports);
  const L: string[] = ["* Written by Latchworks from LibreLane's powered Verilog netlist", ""];
  for (const m of mods) {
    const parent = new Map<string, string>();
    const find = (n: string): string => {
      let r = n;
      while (parent.has(r)) r = parent.get(r)!;
      return r;
    };
    // A port keeps its own name; an assign joins the other net onto it.
    for (const [a, b] of m.aliases) {
      const ra = find(a), rb = find(b);
      if (ra === rb) continue;
      if (m.ports.includes(rb) && !m.ports.includes(ra)) parent.set(ra, rb);
      else parent.set(rb, ra);
    }
    L.push(`.SUBCKT ${m.name} ${m.ports.join(" ")}`);
    let nc = 0;
    for (const inst of m.instances) {
      const pins = masters.get(inst.master.toLowerCase());
      if (!pins) throw new Error(`${m.name} places ${inst.master}, which neither the netlist nor the package's standard-cell CDL defines. Harden with the package's own standard cells, then import again.`);
      const net = (raw: string | undefined, pin: string) => {
        const t = (raw ?? "").trim();
        if (!t) return `${inst.name}_${pin}_nc${nc++}`.replace(/[^A-Za-z0-9_\[\]$]/g, "_");
        if (/'|\{/.test(t)) throw new Error(`${inst.name}'s pin ${pin} is wired to ${t}: a cell pin takes one net. Import LibreLane's powered netlist as written (constants on tie cells, no concatenations).`);
        return find(cdlName(t).replace(/\s+/g, ""));
      };
      const nets = Array.isArray(inst.conns) ? pins.map((p, i) => net((inst.conns as string[])[i], p)) : pins.map((p) => net((inst.conns as Map<string, string>).get(p), p));
      if (!Array.isArray(inst.conns)) {
        const extra = [...inst.conns.keys()].filter((k) => !pins.includes(k));
        if (extra.length) throw new Error(`${inst.name} wires pin ${extra.join(", ")} that ${inst.master} does not have in the package's CDL. Harden with the package's own standard cells, then import again.`);
      }
      L.push(`X${inst.name} ${nets.join(" ")} ${inst.master}`);
    }
    L.push(".ENDS", "");
  }
  return L.join("\n");
}

/** The final views of a LibreLane run, as paths relative to its `final/` folder. */
export interface LibrelaneViews {
  design: string;
  gds: string;
  lef: string;
  pnl: string;
  /** The typical corner's Liberty (`nom_tt_*`, else the first nominal one, else any). */
  lib: string;
  /** The nominal SPEF, when the run wrote one. */
  spef: string | null;
}

/**
 * Picks the views of design `design` (or the only one) from the listing of a run's `final/`
 * folder (paths relative to it, `/`-separated). Throws, naming what is missing, when the run did
 * not finish (no GDS, LEF, powered netlist or Liberty).
 */
export function librelaneRunViews(paths: string[], design?: string): LibrelaneViews {
  const inDir = (dir: string, ext: string) => paths.filter((p) => p.startsWith(`${dir}/`) && p.endsWith(ext));
  const gdsAll = inDir("gds", ".gds");
  const name = design ?? (gdsAll.length === 1 ? gdsAll[0].slice(4, -4) : undefined);
  if (!name) throw new Error(gdsAll.length ? `The run has ${gdsAll.length} designs in final/gds (${gdsAll.join(", ")}). Name the one to import with --cell.` : "The run's final/ folder has no gds/<design>.gds: the run did not finish. Run LibreLane to the end (its final/ folder holds the views), then import again.");
  const need = (dir: string, file: string, what: string) => {
    const p = `${dir}/${file}`;
    if (!paths.includes(p)) throw new Error(`The run has no final/${p} (${what}). Run LibreLane to the end, then import again.`);
    return p;
  };
  const gds = need("gds", `${name}.gds`, "the layout");
  const lef = need("lef", `${name}.lef`, "the abstract");
  const pnl = need("pnl", `${name}.pnl.v`, "the powered netlist");
  const libs = inDir("lib", ".lib").filter((p) => p.split("/").pop()!.startsWith(`${name}__`));
  const lib = libs.find((p) => /\/nom_tt_/.test(p)) ?? libs.find((p) => /\/nom_/.test(p)) ?? libs.sort()[0];
  if (!lib) throw new Error(`The run has no Liberty of ${name} under final/lib/<corner>/. Run LibreLane to the end, then import again.`);
  const spefs = inDir("spef", ".spef").filter((p) => p.split("/").pop()!.startsWith(`${name}.`));
  const spef = spefs.find((p) => p.startsWith("spef/nom/")) ?? spefs.sort()[0] ?? null;
  return { design: name, gds, lef, pnl, lib, spef };
}
