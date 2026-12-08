// The timing writers of the foundry digital flow (`core/digital-sta.ts` is the entry): IEEE 1481
// SPEF of the RC net model, so OpenSTA can time the same parasitics and constraints for
// correlation, and IEEE 1497 SDF 3.0 with the cell and wire delays as FF:TT:SS triplets.
//
// Pure and deterministic: no Node or DOM imports, no PDK names, no clocks or random numbers;
// fixed dates, so every file is reproducible.

import type { LibertyCell, LibertyLibrary } from "./macro-char.ts";
import { timeDesign } from "./digital-sta-engine.ts";
import { buildNetTree, type SdcConstraints, type SdfCorner, type StaCorner, type StaNetRc, type StaNetlist, type StaOptions } from "./digital-sta-types.ts";

// =====================================================================================
// SPEF (IEEE 1481)
// =====================================================================================

export interface SpefOptions {
  netlist: StaNetlist;
  /** For pin directions and cell names (the first corner's libraries do). */
  libraries: LibertyLibrary[];
  nets: StaNetRc[];
  rcScale?: { res?: number; cap?: number };
  /** `*DATE` (fixed by default, so the file is reproducible). */
  date?: string;
}

const spefEscape = (s: string) => s.replace(/[^A-Za-z0-9_[\]/]/g, (c) => `\\${c}`);
const sn = (v: number) => {
  const r = Number(v.toPrecision(9));
  return r.toString();
};

/**
 * Writes the RC net model as SPEF (`*D_NET` with `*CONN`, `*CAP`, `*RES`; pin capacitances are not
 * included, `*DESIGN_FLOW "PIN_CAP NONE"`), in ns, pF and kOhm, with a name map. A lumped net is
 * written as the same star `runSta` times; nets without parasitics are left out (no wire).
 */
export function emitSpef(opts: SpefOptions): string {
  const { netlist } = opts;
  const cells = new Map<string, LibertyCell>();
  for (const lib of opts.libraries) for (const c of lib.cells) if (!cells.has(c.name)) cells.set(c.name, c);
  const names = new Map<string, number>();
  const idx = (s: string) => {
    let i = names.get(s);
    if (i === undefined) names.set(s, (i = names.size + 1));
    return i;
  };
  const signalPorts = netlist.ports.filter((p) => p.use !== "power" && p.use !== "ground");
  // Connectivity.
  const conn = new Map<string, { driver: string | null; sinks: string[]; pins: { node: string; dir: "I" | "O"; port: boolean; cell?: string }[] }>();
  const at = (net: string) => {
    let c = conn.get(net);
    if (!c) conn.set(net, (c = { driver: null, sinks: [], pins: [] }));
    return c;
  };
  for (const p of signalPorts) {
    const c = at(p.net ?? p.name);
    c.pins.push({ node: p.name, dir: p.direction === "input" ? "I" : "O", port: true });
    if (p.direction === "input") c.driver = p.name;
    else c.sinks.push(p.name);
  }
  for (const inst of netlist.instances) {
    const cell = cells.get(inst.cell);
    if (!cell) throw new Error(`emitSpef: cell ${inst.cell} of ${inst.name} is not in the libraries. Pass the Liberty files the netlist is mapped onto.`);
    const pg = new Set((cell.pgPins ?? []).map((p) => p.name));
    for (const [pin, net] of Object.entries(inst.pins)) {
      if (pg.has(pin)) continue;
      const lp = cell.pins.find((p) => p.name === pin);
      if (!lp) continue;
      const node = `${inst.name}/${pin}`;
      const c = at(net);
      // SPEF direction is from the net's side: the driver's output is "O".
      const dir = lp.direction === "output" ? "O" : "I";
      c.pins.push({ node, dir, port: false, cell: inst.cell });
      if (dir === "O") c.driver = node;
      else c.sinks.push(node);
    }
  }
  for (const p of signalPorts) idx(p.name);
  const nodeName = (net: string, node: string, internal: Map<string, number>) => {
    const slash = node.lastIndexOf("/");
    const isPort = signalPorts.some((p) => p.name === node);
    if (isPort) return `*${idx(node)}`;
    const c = conn.get(net);
    if (slash > 0 && c?.pins.some((p) => p.node === node)) return `*${idx(node.slice(0, slash))}:${spefEscape(node.slice(slash + 1))}`;
    let k = internal.get(node);
    if (k === undefined) internal.set(node, (k = internal.size + 1));
    return `*${idx(net)}:${k}`;
  };
  const body: string[] = [];
  for (const rc of opts.nets) {
    const c = conn.get(rc.net);
    if (!c?.driver) throw new Error(`emitSpef: net ${rc.net} has no driver in the netlist. Give parasitics only for driven nets.`);
    const tree = buildNetTree(rc.net, c.driver, c.sinks, rc, opts.rcScale?.res ?? 1, opts.rcScale?.cap ?? 1);
    const internal = new Map<string, number>();
    let total = 0;
    for (const n of tree.order) total += tree.cap.get(n) ?? 0;
    const netIdx = idx(rc.net);
    body.push("", `*D_NET *${netIdx} ${sn(total)}`, "*CONN");
    for (const p of c.pins) body.push(p.port ? `*P ${nodeName(rc.net, p.node, internal)} ${p.dir}` : `*I ${nodeName(rc.net, p.node, internal)} ${p.dir} *D ${spefEscape(p.cell!)}`);
    const caps = tree.order.filter((n) => (tree.cap.get(n) ?? 0) > 0);
    const resList = tree.order.slice(1);
    if (caps.length) {
      body.push("*CAP");
      caps.forEach((n, i) => body.push(`${i + 1} ${nodeName(rc.net, n, internal)} ${sn(tree.cap.get(n)!)}`));
    }
    if (resList.length) {
      body.push("*RES");
      resList.forEach((n, i) => body.push(`${i + 1} ${nodeName(rc.net, tree.parent.get(n)!, internal)} ${nodeName(rc.net, n, internal)} ${sn(tree.res.get(n)!)}`));
    }
    body.push("*END");
  }
  const head = [
    '*SPEF "IEEE 1481-1998"',
    `*DESIGN "${netlist.name}"`,
    `*DATE "${opts.date ?? "Thu Jan 1 00:00:00 1970"}"`,
    '*VENDOR "Latchworks"',
    '*PROGRAM "Latchworks digital-sta"',
    '*VERSION "1"',
    '*DESIGN_FLOW "PIN_CAP NONE"',
    "*DIVIDER /",
    "*DELIMITER :",
    "*BUS_DELIMITER [ ]",
    "*T_UNIT 1 NS",
    "*C_UNIT 1 PF",
    "*R_UNIT 1 KOHM",
    "*L_UNIT 1 HENRY",
    "",
    "*NAME_MAP",
  ];
  for (const [s, i] of names) head.push(`*${i} ${spefEscape(s)}`);
  head.push("", "*PORTS");
  for (const p of signalPorts) head.push(`*${idx(p.name)} ${p.direction === "input" ? "I" : "O"}`);
  return [...head, ...body, ""].join("\n");
}

// =====================================================================================
// SDF (IEEE 1497, SDF 3.0)
// =====================================================================================

export interface SdfOptions {
  /** SDC text or parsed constraints: the clocks and input slews the delays are computed at. */
  sdc: string | SdcConstraints;
  asyncPorts?: string[];
  clockArrivals?: StaOptions["clockArrivals"];
  /** `(DATE ...)` (fixed by default, so the file is reproducible). */
  date?: string;
  /**
   * The corners of the min:typ:max triplets. Default: the corners named ff / tt / ss (or fast /
   * typ / slow); without them the fastest and slowest value over every corner and the first
   * corner's as typical.
   */
  triplet?: { min: string; typ: string; max: string };
}

const sdfId = (s: string) => s.replace(/[^A-Za-z0-9_]/g, (c) => `\\${c}`);
const sdfNode = (node: string) => {
  const i = node.lastIndexOf("/");
  return i < 0 ? sdfId(node) : `${sdfId(node.slice(0, i))}/${sdfId(node.slice(i + 1))}`;
};
const sdfNum = (v: number) => (Math.round(v * 1e6) / 1e6).toFixed(6);

/**
 * Writes the design's delays as IEEE 1497 SDF 3.0: the header (`SDFVERSION "3.0"`, a fixed `DATE`,
 * `DIVIDER /`, `TIMESCALE 1ns`), one top-level `CELL` with every wire's Elmore delay as an
 * `INTERCONNECT`, and a `CELL` per instance with its `IOPATH`s (rise and fall, launch arcs with
 * their clock edge) and its `TIMINGCHECK`s (`SETUP`, `HOLD`, `RECOVERY`, `REMOVAL`; clock-gating
 * checks as `SETUP` / `HOLD`). Every value is a min:typ:max triplet over the FF, TT and SS corners,
 * computed at the slews and loads `runSta` sees (a pin no timed signal reaches is taken at its
 * zero slew). Throws, with what to do, when the timer refuses the design.
 */
export function emitSdf(netlist: StaNetlist, corners: StaCorner[], rcs: StaNetRc[], opts: SdfOptions): string {
  const collected: SdfCorner[] = [];
  const r = timeDesign({ netlist, corners, sdc: opts.sdc, nets: rcs, mode: "repair", ...(opts.asyncPorts ? { asyncPorts: opts.asyncPorts } : {}), ...(opts.clockArrivals ? { clockArrivals: opts.clockArrivals } : {}) }, collected, true);
  if (r.refused) throw new Error(`emitSdf: the timer refused the design: ${r.errors.join(" ")}`);
  const named = (re: RegExp) => collected.findIndex((c) => re.test(c.corner));
  let iMin = opts.triplet ? collected.findIndex((c) => c.corner === opts.triplet!.min) : named(/^(ff|fast|min)/i);
  let iTyp = opts.triplet ? collected.findIndex((c) => c.corner === opts.triplet!.typ) : named(/^(tt|typ|nom)/i);
  let iMax = opts.triplet ? collected.findIndex((c) => c.corner === opts.triplet!.max) : named(/^(ss|slow|max)/i);
  if (opts.triplet && (iMin < 0 || iTyp < 0 || iMax < 0)) throw new Error(`emitSdf: triplet corners ${opts.triplet.min} / ${opts.triplet.typ} / ${opts.triplet.max} are not all among ${collected.map((c) => c.corner).join(", ")}. Name corners the timing passes.`);
  const fallback = iMin < 0 || iTyp < 0 || iMax < 0;
  if (fallback) [iMin, iTyp, iMax] = [-1, 0, -1];
  /** Picks min (fast corner's min), typ (typical corner's max) and max (slow corner's max) from per-corner {min, max}. */
  const triplet = (get: (c: SdfCorner) => { min: number; max: number } | undefined): string | null => {
    const vals = collected.map(get);
    if (vals.every((v) => v === undefined)) return null;
    const ok = vals.filter((v): v is { min: number; max: number } => v !== undefined);
    const mn = iMin >= 0 ? (vals[iMin] ?? ok[0]).min : Math.min(...ok.map((v) => v.min));
    const ty = (vals[iTyp] ?? ok[0]).max;
    const mx = iMax >= 0 ? (vals[iMax] ?? ok[0]).max : Math.max(...ok.map((v) => v.max));
    return `(${sdfNum(mn)}:${sdfNum(ty)}:${sdfNum(mx)})`;
  };
  const L: string[] = [
    "(DELAYFILE",
    '  (SDFVERSION "3.0")',
    `  (DESIGN "${netlist.name}")`,
    `  (DATE "${opts.date ?? "Thu Jan 1 00:00:00 1970"}")`,
    '  (VENDOR "Latchworks")',
    '  (PROGRAM "Latchworks digital-sta")',
    '  (VERSION "1")',
    "  (DIVIDER /)",
    "  (TIMESCALE 1ns)",
  ];
  // Wires.
  const sinks = [...collected[0].wires.keys()];
  if (sinks.length) {
    L.push("  (CELL", `    (CELLTYPE "${netlist.name}")`, "    (INSTANCE)", "    (DELAY", "      (ABSOLUTE");
    for (const k of sinks) {
      const w = triplet((c) => {
        const x = c.wires.get(k);
        return x ? { min: x.delay, max: x.delay } : undefined;
      });
      L.push(`        (INTERCONNECT ${sdfNode(collected[0].wires.get(k)!.driver)} ${sdfNode(k)} ${w} ${w})`);
    }
    L.push("      )", "    )", "  )");
  }
  // Cells, in netlist order.
  const arcsBy = new Map<string, string[]>(), checksBy = new Map<string, string[]>();
  for (const k of collected[0].arcs.keys()) arcsBy.set(collected[0].arcs.get(k)!.inst, [...(arcsBy.get(collected[0].arcs.get(k)!.inst) ?? []), k]);
  for (const k of collected[0].checks.keys()) checksBy.set(collected[0].checks.get(k)!.inst, [...(checksBy.get(collected[0].checks.get(k)!.inst) ?? []), k]);
  for (const inst of netlist.instances) {
    const arcs = arcsBy.get(inst.name) ?? [], checks = checksBy.get(inst.name) ?? [];
    if (!arcs.length && !checks.length) continue;
    L.push("  (CELL", `    (CELLTYPE "${inst.cell}")`, `    (INSTANCE ${sdfId(inst.name)})`);
    if (arcs.length) {
      L.push("    (DELAY", "      (ABSOLUTE");
      for (const k of arcs) {
        const a = collected[0].arcs.get(k)!;
        const rise = triplet((c) => c.arcs.get(k)?.rise), fall = triplet((c) => c.arcs.get(k)?.fall);
        const from = a.edge ? `(${a.edge} ${sdfId(a.from)})` : sdfId(a.from);
        L.push(`        (IOPATH ${from} ${sdfId(a.to)} ${rise ?? "()"} ${fall ?? "()"})`);
      }
      L.push("      )", "    )");
    }
    if (checks.length) {
      L.push("    (TIMINGCHECK");
      for (const k of checks) {
        const ch = collected[0].checks.get(k)!;
        const v = triplet((c) => {
          const x = c.checks.get(k);
          return x ? { min: x.value, max: x.value } : undefined;
        });
        L.push(`      (${ch.kind} ${sdfId(ch.pin)} (${ch.edge} ${sdfId(ch.clock)}) ${v})`);
      }
      L.push("    )");
    }
    L.push("  )");
  }
  L.push(")", "");
  return L.join("\n");
}
