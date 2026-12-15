// Place and route (digital-pnr.ts): the structural equivalence proof of the placed netlist and the
// Yosys script that proves it formally from the Liberty models.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every sort broken by name.

import type { StdCellLibrary } from "./digital-stdcell.ts";
import type { StaNetlist } from "./digital-sta.ts";
import type { LibertyLibrary } from "./macro-char.ts";
import { cmp } from "./digital-util.ts";
import { PHYSICAL_ROLES, TRANSPARENT_ROLES, isPhysical, type PnrDesign } from "./digital-pnr-types.ts";
import { libertyCells, logicKey } from "./digital-pnr-repair.ts";

// =====================================================================================
// Equivalence
// =====================================================================================

export interface EquivalenceResult {
  equivalent: boolean;
  /** Each names the instance, pin or net that differs. */
  errors: string[];
  /** Inserted buffers, delay cells and antenna diodes folded away. */
  collapsed: string[];
  /** Cells without logic left out (taps, end caps, fillers, decaps). */
  ignored: string[];
  /** Instances resized to another cell of the same function (Liberty given). */
  resized: string[];
  matchedInstances: number;
  matchedNets: number;
}

/**
 * Proves that a placed netlist computes what the synthesised one did, structurally: inserted
 * buffers, clock buffers, delay cells and antenna diodes are folded (their output net joined to
 * their input, after checking each is a one-input one-output cell, and with a Liberty library its
 * function is the input), cells without logic are left out, and then every logic cell and flop
 * must exist under its name with the same cell type, and the nets must map one-to-one through
 * every pin and port. Any difference comes back naming the exact instance, pin and net.
 */
export function checkStructuralEquivalence(pre: StaNetlist, post: StaNetlist | PnrDesign, lib: StdCellLibrary, opts: { liberty?: LibertyLibrary } = {}): EquivalenceResult {
  const postNet: StaNetlist = "netlist" in post ? post.netlist : post;
  const physical = "netlist" in post ? post.instances.filter(isPhysical) : [];
  const masters = new Map(lib.cells.map((m) => [m.name, m]));
  const errors: string[] = [];
  const collapsed: string[] = [];
  const resized: string[] = [];
  const ignored: string[] = physical.filter((i) => i.source !== "antenna").map((i) => i.name).sort(cmp);
  const preByName = new Map(pre.instances.map((i) => [i.name, i]));
  const postByName = new Map(postNet.instances.map((i) => [i.name, i]));

  // ---- union-find over the post nets ----
  const parent = new Map<string, string>();
  const find = (n: string): string => {
    let r = n;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    let c = n;
    while (c !== r) {
      const nx = parent.get(c)!;
      parent.set(c, r);
      c = nx;
    }
    return r;
  };
  const union = (a: string, b: string) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const inst of postNet.instances) {
    if (preByName.has(inst.name)) continue;
    const m = masters.get(inst.cell);
    if (!m) {
      errors.push(`${inst.name} is a ${inst.cell}, which the library does not have.`);
      continue;
    }
    if (PHYSICAL_ROLES.includes(m.role)) {
      ignored.push(inst.name);
      continue;
    }
    if (!TRANSPARENT_ROLES.includes(m.role)) {
      errors.push(`${inst.name} (${inst.cell}) is new logic: it is not in the synthesised netlist and is not a buffer, delay cell or antenna diode. Remove it or re-run synthesis.`);
      continue;
    }
    if (m.role === "antenna") {
      collapsed.push(inst.name);
      continue;
    }
    const ins = m.pins.filter((p) => p.signal && p.direction === "INPUT"), outs = m.pins.filter((p) => p.signal && p.direction === "OUTPUT");
    if (ins.length !== 1 || outs.length !== 1) {
      errors.push(`${inst.name} (${inst.cell}) is listed as a buffer but has ${ins.length} inputs and ${outs.length} outputs; it cannot be folded.`);
      continue;
    }
    if (opts.liberty) {
      const lc = opts.liberty.cells.find((c) => c.name === inst.cell);
      const fn = lc?.pins.find((p) => p.name === outs[0].name)?.function?.replace(/[\s()]/g, "");
      if (fn !== undefined && fn !== ins[0].name) {
        errors.push(`${inst.name} (${inst.cell}) computes ${fn}, not a copy of ${ins[0].name}; it is not a buffer and cannot be folded.`);
        continue;
      }
    }
    const a = inst.pins[ins[0].name], b = inst.pins[outs[0].name];
    if (a === undefined || b === undefined) {
      errors.push(`${inst.name} (${inst.cell}) has an unconnected ${a === undefined ? `input ${ins[0].name}` : `output ${outs[0].name}`}.`);
      continue;
    }
    union(a, b);
    collapsed.push(inst.name);
  }

  // ---- one-to-one nets ----
  const preToPost = new Map<string, string>(), postToPre = new Map<string, string>();
  const bind = (preNet: string, postNetName: string, where: string) => {
    const cls = find(postNetName);
    const a = preToPost.get(preNet), b = postToPre.get(cls);
    if (a === undefined && b === undefined) {
      preToPost.set(preNet, cls);
      postToPre.set(cls, preNet);
      return;
    }
    if (a !== undefined && a !== cls) errors.push(`${where}: net ${preNet} is split — it is on ${postNetName} here but on ${a} elsewhere after placement (an open or a rewired pin).`);
    else if (b !== undefined && b !== preNet) errors.push(`${where}: nets ${preNet} and ${b} are joined into ${postNetName} after placement (a short or a rewired pin).`);
  };
  let matched = 0;
  for (const p of pre.instances) {
    const q = postByName.get(p.name);
    if (!q) {
      errors.push(`${p.name} (${p.cell}) is missing after placement.`);
      continue;
    }
    if (q.cell !== p.cell) {
      const ma = masters.get(p.cell), mb = masters.get(q.cell);
      const lcs = opts.liberty ? libertyCells([opts.liberty]) : null;
      const ka = ma && lcs ? logicKey(ma, lcs.get(p.cell)) : null, kb = mb && lcs ? logicKey(mb, lcs.get(q.cell)) : null;
      if (!ka || ka !== kb) {
        errors.push(`${p.name} was ${p.cell} and is ${q.cell} after placement: the gate was swapped${lcs ? " for a cell that computes something else" : ""}.`);
        continue;
      }
      resized.push(p.name);
    }
    const pins = [...new Set([...Object.keys(p.pins), ...Object.keys(q.pins)])].sort(cmp);
    for (const pin of pins) {
      const a = p.pins[pin], b = q.pins[pin];
      if (a === undefined || b === undefined) {
        errors.push(`${p.name}/${pin} is ${a === undefined ? "connected only after" : "unconnected after"} placement.`);
        continue;
      }
      bind(a, b, `${p.name}/${pin}`);
    }
    matched++;
  }
  const postPorts = new Map(postNet.ports.map((p) => [p.name, p]));
  for (const p of pre.ports) {
    if (p.use === "power" || p.use === "ground") continue;
    const q = postPorts.get(p.name);
    if (!q) {
      errors.push(`Port ${p.name} is missing after placement.`);
      continue;
    }
    if (q.direction !== p.direction) errors.push(`Port ${p.name} was an ${p.direction} and is an ${q.direction} after placement.`);
    bind(p.net ?? p.name, q.net ?? q.name, `port ${p.name}`);
  }
  for (const q of postNet.ports) if (q.use !== "power" && q.use !== "ground" && !pre.ports.some((p) => p.name === q.name)) errors.push(`Port ${q.name} is new after placement.`);
  return { equivalent: errors.length === 0, errors, collapsed: collapsed.sort(cmp), ignored: ignored.sort(cmp), resized: resized.sort(cmp), matchedInstances: matched, matchedNets: preToPost.size };
}


export interface YosysEquivOptions {
  top: string;
  /** The reference: the RTL (`rtl`) or a mapped netlist (`netlist`, the default). */
  gold: { files: string[]; kind?: "rtl" | "netlist" };
  /** The placed netlist (structural Verilog). */
  gate: { files: string[] };
  /** The package's Liberty files: the cells' logic comes from them, never from UDP Verilog models. */
  liberty: string[];
  /** Sequential depth for equiv_simple / equiv_induct (default 5). */
  seq?: number;
}

const yq = (p: string) => (/^[A-Za-z0-9_./+-]+$/.test(p) ? p : `"${p.replace(/(["\\])/g, "\\$1")}"`);

/**
 * The Yosys script that proves the placed netlist equals the reference: both are read with the
 * library's cells from `read_liberty` (their Liberty functions; no UDP Verilog), flattened, paired
 * by `equiv_make`, proven with `equiv_induct` first (over every pair at once: a pair `equiv_simple`
 * proves leaves the induction's assumptions, so a register it proved, such as an internal state
 * vector, would no longer be assumed equal and everything depending on it would fail), then
 * `equiv_simple` and `equiv_induct` again for what is left, and `equiv_status -assert` fails
 * the run on any unproven pair.
 */
export function buildYosysEquivScript(opts: YosysEquivOptions): string {
  if (!opts.liberty.length) throw new Error("Give the package's Liberty file: the equivalence check reads the cells' logic from it (read_liberty).");
  const seq = opts.seq ?? 5;
  const libs = opts.liberty.map((l) => `read_liberty -ignore_miss_func ${yq(l)}`);
  const o: string[] = ["# Equivalence of the placed netlist against the reference (generated by Latchworks)"];
  o.push("# gold");
  if (opts.gold.kind === "rtl") {
    for (const f of opts.gold.files) o.push(`read_verilog -sv ${yq(f)}`);
    o.push(`hierarchy -check -top ${opts.top}`, "proc", "opt_clean");
  } else {
    o.push(...libs);
    for (const f of opts.gold.files) o.push(`read_verilog ${yq(f)}`);
    o.push(`hierarchy -check -top ${opts.top}`);
  }
  o.push("flatten", "splitnets", `rename ${opts.top} gold`, "design -stash gold");
  o.push("# gate", ...libs);
  for (const f of opts.gate.files) o.push(`read_verilog ${yq(f)}`);
  o.push(`hierarchy -check -top ${opts.top}`, "flatten", "splitnets", `rename ${opts.top} gate`, "design -stash gate");
  o.push("# prove", "design -copy-from gold -as gold gold", "design -copy-from gate -as gate gate", "equiv_make gold gate equiv", "hierarchy -top equiv", "async2sync", `equiv_induct -seq ${seq}`, `equiv_simple -seq ${seq}`, `equiv_induct -seq ${seq}`, "equiv_status -assert", "");
  return o.join("\n");
}

