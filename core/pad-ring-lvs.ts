// The chip's schematic for LVS: the core's circuit with every pad, corner and filler as an
// instance of its subcircuit from the foundry's netlist (the substrate threaded through where
// the cells use it, or black-boxed cells left empty), and the netlist reader behind it.
// Pure and PDK-agnostic.

import type { BlockInstance, Circuit } from "./netlist.ts";
import type { Pdk } from "./pdk.ts";
import { foundryGdsBytes } from "./foundry-cells.ts";
import type { LayoutCell } from "./layout-types.ts";
import { padRingOf } from "./pad-ring-package.ts";

/** The package file holding the pad cells' netlist, when the chip has pads and the package names one. */
export function padNetlistFile(pdk: Pdk, layout: LayoutCell): string | null {
  return layout.chip?.pads.length && pdk.layout?.padRing?.netlist ? pdk.layout.padRing.netlist : null;
}

/** Every package file holding subcircuits of the pad cells (`netlist`, then `netlists`), when the chip has pads. */
export function padNetlistFiles(pdk: Pdk, layout: LayoutCell): string[] {
  const pr = pdk.layout?.padRing;
  return layout.chip?.pads.length && pr?.netlist ? [pr.netlist, ...(pr.netlists ?? [])] : [];
}

/** Reads the `.subckt` definitions a netlist text holds, by (lower-case) name, continuation lines joined. */
export function readSubckts(text: string): Map<string, { name: string; ports: string[]; text: string }> {
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*\+/.test(raw) && lines.length) lines[lines.length - 1] += " " + raw.replace(/^\s*\+/, "").trim();
    else lines.push(raw);
  }
  const out = new Map<string, { name: string; ports: string[]; text: string }>();
  let cur: { name: string; ports: string[]; body: string[] } | null = null;
  for (const l of lines) {
    const t = l.trim();
    const head = /^\.subckt\s+(\S+)(.*)$/i.exec(t);
    if (head) {
      cur = { name: head[1], ports: head[2].trim().split(/\s+/).filter((p) => p && !p.includes("=")), body: [] };
      continue;
    }
    if (/^\.ends\b/i.test(t) && cur) {
      out.set(cur.name.toLowerCase(), { name: cur.name, ports: cur.ports, text: [`.subckt ${cur.name} ${cur.ports.join(" ")}`, ...cur.body, `.ends ${cur.name}`].join("\n") });
      cur = null;
      continue;
    }
    if (cur && t && !t.startsWith("*")) cur.body.push(t.replace(/\s+\/\s+/, " "));
  }
  return out;
}

/** The subcircuit `name` and every subcircuit it calls, callees first. */
function subcktClosure(all: Map<string, { name: string; ports: string[]; text: string }>, names: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (n: string) => {
    const k = n.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    const s = all.get(k);
    if (!s) return;
    for (const line of s.text.split("\n").slice(1, -1)) {
      if (!/^x/i.test(line)) continue;
      const words = line.split(/\s+/).filter((x) => x && !x.includes("="));
      const callee = words[words.length - 1];
      if (callee && all.has(callee.toLowerCase())) visit(callee);
    }
    out.push(s.text);
  };
  for (const n of names) visit(n);
  return out;
}

/**
 * The chip's schematic for LVS: the core's circuit with every pad as an instance of the pad
 * cell's subcircuit, on the nets the ring gives it, and the pad cells' subcircuits from the
 * package's netlist (the foundry's own CDL), as the foundry flow compares a padded chip. Throws,
 * saying what to do, when the netlist is not installed.
 */
export function padRingCircuit(circuit: Circuit, layout: LayoutCell, pdk: Pdk, opts: { blackBox?: string[] } = {}): Circuit {
  const chip = layout.chip;
  if (!chip?.pads.length) return circuit;
  const pr = padRingOf(pdk);
  const file = pr.netlist;
  if (!file) throw new Error(`The ${pr.library} pad library has no netlist in the package, so the decks cannot compare its pads. Add layout.padRing.netlist (the foundry's CDL) to the package.`);
  // A subcircuit is taken from the first file that defines it.
  const all = new Map<string, { name: string; ports: string[]; text: string }>();
  for (const f of [file, ...(pr.netlists ?? [])]) {
    const bytes = foundryGdsBytes(pdk.id, f);
    if (!bytes) throw new Error(`The ${pr.library} netlist (${f}) of the ${pdk.id} package is not installed. Run \`npm run setup ${pdk.id}\` (or reinstall the PDK in the app), then run LVS again.`);
    for (const [k, v] of readSubckts(new TextDecoder().decode(bytes))) if (!all.has(k)) all.set(k, v);
  }
  const used = new Set<string>();
  const pads: BlockInstance[] = chip.pads.map((p) => {
    const k = pr.kinds[p.kind];
    const structure = pdk.layout!.cells![k.cell].structure;
    const sub = all.get(structure.toLowerCase());
    if (!sub) throw new Error(`The ${pr.library} netlist has no subcircuit ${structure}. Reinstall the PDK, or fix layout.padRing.netlist in the package.`);
    used.add(sub.name);
    return { id: p.id, block: sub.name, nets: sub.ports.map((port) => p.nets[port] ?? `${p.id}_${port}`) };
  });
  // The corners and fillers are in the netlist too: they hold the ring's rails and their own taps and clamps.
  const padIds = new Set(chip.pads.map((p) => p.id));
  const boxed = new Set((opts.blackBox ?? []).map((n) => n.toLowerCase()));
  // A boxed cell's pins are its abstract view's: rails its netlist leaves out because the cell
  // joins them to another inside itself are pins of the box all the same (the package's `pins`).
  const boxPorts = new Map<string, string[]>();
  for (const ref of layout.refs ?? []) {
    const def = layout.library?.[ref.cell];
    const f = def?.foundry;
    if (padIds.has(ref.id) || !def || !f || f.drawn || f.device) continue;
    const sub = all.get(f.structure.toLowerCase());
    if (!sub) continue;
    used.add(sub.name);
    const extra = boxed.has(sub.name.toLowerCase()) ? [...new Set(def.pins.map((p) => p.name))].filter((n) => chip.rails?.[n] && !sub.ports.includes(n)) : [];
    if (extra.length) boxPorts.set(sub.name.toLowerCase(), [...sub.ports, ...extra]);
    pads.push({ id: ref.id, block: sub.name, nets: [...sub.ports, ...extra].map((port) => chip.rails?.[port] ?? `${ref.id}_${port}`) });
  }
  // Cells compared as closed boxes (`layout.lvsBlackBox`): their subcircuit is only its pins,
  // as the layout's abstract view is; nothing inside them, so no substrate is threaded through.
  if (boxed.size) {
    const texts = [...used].map((n) => {
      const s = all.get(n.toLowerCase())!;
      return boxed.has(n.toLowerCase()) ? `.subckt ${s.name} ${(boxPorts.get(n.toLowerCase()) ?? s.ports).join(" ")}\n.ends ${s.name}` : null;
    });
    const open = [...used].filter((n) => !boxed.has(n.toLowerCase()));
    return { ...circuit, instances: [...circuit.instances, ...pads], rawSubckts: [...(circuit.rawSubckts ?? []), ...texts.filter((t): t is string => !!t), ...subcktClosure(all, open)] };
  }
  let texts = subcktClosure(all, [...used]);
  const sub = pr.substrate;
  if (sub && chip.ground) {
    const needs = substrateUsers(texts, sub);
    texts = texts.map((t) => threadSubstrate(t, sub, needs));
    for (const p of pads) if (needs.has(p.block.toLowerCase())) p.nets = [...p.nets, chip.ground];
  }
  return { ...circuit, instances: [...circuit.instances, ...pads], rawSubckts: [...(circuit.rawSubckts ?? []), ...texts] };
}

const callee = (line: string) => {
  const words = line.split(/\s+/).filter((x) => x && !x.includes("="));
  return words[words.length - 1];
};

/** The subcircuits (lower-case names) that use the substrate net, directly or through a subcircuit they call. */
function substrateUsers(texts: string[], sub: string): Set<string> {
  const subs = texts.map((t) => {
    const lines = t.split("\n");
    const name = lines[0].split(/\s+/)[1].toLowerCase();
    const body = lines.slice(1, -1);
    return { name, direct: body.some((l) => l.split(/\s+/).includes(sub)), calls: body.filter((l) => /^x/i.test(l)).map((l) => callee(l).toLowerCase()) };
  });
  const needs = new Set(subs.filter((s) => s.direct).map((s) => s.name));
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of subs) if (!needs.has(s.name) && s.calls.some((c) => needs.has(c))) {
      needs.add(s.name);
      grew = true;
    }
  }
  return needs;
}

/** A subcircuit with the substrate made its last port, passed on to every call that needs it. */
function threadSubstrate(text: string, sub: string, needs: Set<string>): string {
  const lines = text.split("\n");
  const name = lines[0].split(/\s+/)[1].toLowerCase();
  if (!needs.has(name)) return text;
  return lines
    .map((l, i) => {
      if (i === 0) return `${l} ${sub}`;
      if (!/^x/i.test(l) || !needs.has(callee(l).toLowerCase())) return l;
      const words = l.split(/\s+/);
      const at = words.lastIndexOf(callee(l));
      return [...words.slice(0, at), sub, ...words.slice(at)].join(" ");
    })
    .join("\n");
}
