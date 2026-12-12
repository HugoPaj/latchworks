// Analog modgens: matched devices laid out together. MOS devices that share a source and bulk
// become one strip (1D common centroid or interdigitated) or several stacked rows (2D common
// centroid, and a single device folded into rows); resistors and capacitors become their unit
// cells in a common-centroid or interdigitated order. Pure; nothing here names a specific PDK.

import type { DrcRules, LayoutDevice, LayoutRect, ModgenPattern } from "./layout-types.ts";
import { LAYER } from "./layout-types.ts";
import { bboxOf, ceil5, grow, snap } from "./layout-spatial.ts";
import { Builder, type Column, type Unit } from "./layout-pcell.ts";
import { guardRing, mosStrip, type DiffusionSplit, type MosSpec } from "./layout-mos.ts";

/**
 * Spreads each device's units evenly along the sequence, `chunk` at a time: a device with n
 * chunks puts them at (k + ½) / n of the way along, and the sequence takes them in that order
 * (ties to the lower index). A 1:4 mirror becomes B B A B B rather than A B B B B, so even a
 * device of one unit sits among the others.
 */
function interleave(counts: number[], chunk: number): number[] {
  const items: { pos: number; dev: number; n: number }[] = [];
  counts.forEach((c, i) => {
    if (c <= 0) return;
    const chunks = Math.ceil(c / chunk);
    for (let k = 0; k < chunks; k++) items.push({ pos: (k + 0.5) / chunks, dev: i, n: Math.min(chunk, c - k * chunk) });
  });
  items.sort((a, b) => (Math.abs(a.pos - b.pos) > 1e-9 ? a.pos - b.pos : a.dev - b.dev));
  return items.flatMap((it) => Array.from({ length: it.n }, () => it.dev));
}

/**
 * A one-row order of the devices' units (fingers or unit cells), by device index:
 * "common-centroid" puts half of each device's units either side of the middle as mirror
 * images (an odd unit goes in the middle); "interdigitated" spreads them evenly. Units come in
 * twos where every count allows it, so MOS fingers of one device share their diffusion.
 */
export function modgenOrder(counts: number[], style: "common-centroid" | "interdigitated", twos = true): number[] {
  if (counts.some((c) => c < 1 || !Number.isInteger(c))) throw new Error("Every device of a matched group needs at least one finger or unit.");
  // In twos only where each device still gets two or more turns; two fingers each would sit side by side.
  if (style === "interdigitated") return interleave(counts, twos && counts.every((c) => c % 2 === 0 && c >= 4) ? 2 : 1);
  const half = counts.map((c) => Math.floor(c / 2));
  const odd = counts.flatMap((c, i) => (c % 2 ? [i] : []));
  const left = interleave(half, twos && half.every((h) => h % 2 === 0) ? 2 : 1);
  return [...left, ...odd, ...[...left].reverse()];
}

/** The row orders of a pattern: one row, or two rows that mirror each other (2D common centroid). */
export function modgenRows(counts: number[], pattern: ModgenPattern): number[][] {
  if (pattern === "common-centroid-2d") {
    if (counts.some((c) => c % 2)) throw new Error(`A 2D common-centroid modgen splits every device's fingers over two rows, so each needs an even count (now ${counts.join(":")}). Make every finger count (nf × m) even, or use the 1D common-centroid pattern.`);
    // Fingers in twos keep each row one diffusion, the same width either way round; otherwise a
    // mirror-image (palindrome) order keeps the rows' diffusion breaks in the same places.
    const half = counts.map((c) => c / 2);
    const row = half.every((h) => h % 2 === 0) ? interleave(half, 2) : modgenOrder(half, "common-centroid");
    return [row, [...row].reverse()];
  }
  return [modgenOrder(counts, pattern === "interdigitated" ? "interdigitated" : "common-centroid")];
}

/** Why these MOS devices cannot be one modgen, or null when they can. */
export function mosModgenProblem(specs: MosSpec[]): string | null {
  if (!specs.length) return "The group has no transistors.";
  const a = specs[0];
  for (const b of specs.slice(1)) {
    if (b.kind !== a.kind) return `${a.id} and ${b.id} are not both ${a.kind.toUpperCase()}: a modgen holds one kind. Split the group.`;
    if (b.device !== a.device) return `${a.id} is ${a.device} and ${b.id} is ${b.device}: a modgen holds one device type. Use the same device for both.`;
    if (b.L !== a.L) return `${a.id} and ${b.id} have different lengths: matched devices need the same L. Set both to the same length.`;
    if (b.wf !== a.wf) return `${a.id} and ${b.id} have different widths per finger: set W / nf equal (a ratio goes in the finger count).`;
    if (b.s !== a.s) return `${a.id} and ${b.id} do not share a source net (${a.s} and ${b.s}): a modgen shares its source diffusion. Group devices on one source (a pair's tail, a mirror's rail).`;
    if (b.b !== a.b) return `${a.id} and ${b.id} have different bulk nets: give them the same body.`;
  }
  const gates = new Set(specs.map((s) => s.g));
  const drains = new Set(specs.filter((s) => s.d !== s.s).map((s) => s.d));
  if (gates.size > 2) return `The group has ${gates.size} gate nets; a modgen strip carries at most two. Split it into groups of two gate nets.`;
  return null;
}

/** The finished device records of a modgen: one per device, the whole unit as its box. */
function modgenDevices(unit: Unit, specs: MosSpec[], opts: { dummies: boolean; guard: boolean; group?: string; folds?: number }): LayoutDevice[] {
  const bb = bboxOf(unit.shapes);
  return specs.map((sp) => ({
    id: sp.id,
    kind: sp.kind,
    device: sp.device,
    w: sp.wUm * sp.m,
    l: sp.lUm,
    fingers: sp.nf,
    m: sp.m,
    nets: Object.fromEntries(Object.entries({ d: sp.d, g: sp.g, s: sp.s, b: sp.b }).map(([role, net]) => [sp.pins[role as "d"] ?? role, net])),
    bbox: bb,
    ...(specs.length === 2 ? { matchedWith: specs.find((o) => o !== sp)!.id } : {}),
    ...(opts.group ? { modgen: opts.group } : {}),
    ...(opts.folds && opts.folds > 1 ? { folds: opts.folds } : {}),
    ...(opts.dummies ? { dummies: true } : {}),
    ...(opts.guard ? { guardRing: true } : {}),
  }));
}

/**
 * MOS strips stacked as rows (row 0 on top). Every row carries the same nets at the same
 * columns, so a lower row's risers hop over the rows above on metal 3 and land on the top row's
 * risers; one well (PMOS) and, when asked, one guard ring hold them all.
 */
export function mosRows(rules: DrcRules, specs: MosSpec[], rowOrders: number[][], opts: { dummies: boolean; guard: boolean; tie?: boolean; group?: string; split?: DiffusionSplit }): Unit {
  const lam = rules.lambda;
  const gateOrder = [...new Set(specs.map((s) => s.g))];
  const multi = rowOrders.length > 1;
  // In several rows one guard ring holds them all and stands for every row's body tie.
  const strips = rowOrders.map((o) => mosStrip(rules, specs, o, { dummies: opts.dummies, guard: !multi && opts.guard, gateOrder, tie: opts.tie !== false && !(multi && opts.guard), ...(opts.split ? { split: opts.split } : {}) }));
  if (strips.length === 1) {
    const u = strips[0];
    u.devices = modgenDevices(u, specs, opts);
    return u;
  }
  const sig = (u: Unit) => u.columns.map((c) => `${c.net}@${c.x1}`).join("|");
  if (strips.some((u) => sig(u) !== sig(strips[0]))) throw new Error("The rows of this modgen do not line up (their diffusion breaks differ). Give each device a finger count divisible by four, or use the 1D pattern.");
  const solid = (s: LayoutRect) => LAYER[s.layer].kind !== "implant" && s.layer !== "NWELL";
  const g = new Builder(rules, specs.length === 1 ? specs[0].id : undefined);
  const columns: Column[] = strips[0].columns.map((c) => ({ ...c, pins: [...c.pins] }));
  let bottom = 0;
  const lower: { cols: Column[]; top: number }[] = [];
  strips.forEach((u, i) => {
    const shapes = u.shapes.filter((s) => s.role !== "riser");
    const top = bboxOf(shapes.filter(solid)).y2 + 4 * lam;
    const risers = u.columns.map((c) => ({ x1: c.x1, y1: c.y1, x2: c.x2, y2: top }));
    const bb = bboxOf([...shapes, ...risers]);
    const dy = i === 0 ? 0 : snap(bottom - ceil5(10 * lam) - bb.y2);
    for (const s of shapes) g.shapes.push({ ...s, y1: s.y1 + dy, y2: s.y2 + dy });
    if (i > 0) {
      const cols = u.columns.map((c) => ({ ...c, y1: c.y1 + dy }));
      for (const c of cols) g.r("MET2", c.x1, c.y1, c.x2, top + dy, c.net, "riser");
      lower.push({ cols, top: top + dy });
      u.columns.forEach((c, k) => columns[k].pins.push(...c.pins.filter((p) => !columns[k].pins.some((q) => q.device === p.device && q.pin === p.pin))));
    }
    bottom = (i === 0 ? bb.y1 : bb.y1 + dy);
  });
  const first = specs[0];
  if (opts.guard) guardRing(g, first.kind, first.b, specs.map((s) => s.id));
  if (first.kind === "pmos") {
    // One well over every row (and the ring): the rows' own wells merge into it.
    const diff = bboxOf(g.shapes.filter((s) => s.layer === "DIFF"));
    const wb = grow(diff, Math.max(g.enc("DIFF", "NWELL", 5 * lam, "pmos"), ceil5(rules.deviceWell?.[first.device] ?? 0)));
    g.r("NWELL", wb.x1, wb.y1, wb.x2, wb.y2, first.b, "well");
  }
  // The lower rows' risers hop over the rows above on metal 3 and land on the top row's risers.
  const hopTop = bboxOf(g.shapes.filter(solid)).y2 + 4 * lam;
  for (const row of lower)
    for (const c of row.cols) {
      const mid = (c.x1 + c.x2) / 2;
      g.r("VIA2", mid - lam, row.top - 3 * lam, mid + lam, row.top - lam, c.net, "via");
      g.r("MET3", c.x1, row.top - 4 * lam, c.x2, hopTop, c.net, "route");
      g.r("VIA2", mid - lam, hopTop - 3 * lam, mid + lam, hopTop - lam, c.net, "via");
    }
  g.columns.unshift(...columns);
  const unit = g.finish([]);
  unit.devices = modgenDevices(unit, specs, { ...opts, folds: specs.length === 1 ? rowOrders.length : undefined });
  return unit;
}

/** A matched group of MOS devices as one modgen unit, in the pattern asked for. */
export function mosModgen(rules: DrcRules, specs: MosSpec[], pattern: ModgenPattern, opts: { dummies: boolean; guard: boolean; tie?: boolean; group?: string; minFingerW?: number; split?: DiffusionSplit }): Unit {
  // Widths per finger in a whole ratio (a 1:2 mirror drawn as W and 2W at one finger each): the
  // wider devices are drawn as more fingers of the narrowest width, as a designer would.
  const wMin = Math.min(...specs.map((s) => s.wf));
  let effective = specs.every((s) => s.wf % wMin === 0) ? specs.map((s) => (s.wf === wMin ? s : { ...s, nf: s.nf * (s.wf / wMin), wf: wMin })) : specs;
  const problem = mosModgenProblem(effective);
  if (problem) throw new Error(problem);
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  // A half finger must still be a width the device exists at (`minFingerW`, nm), not only a legal diffusion.
  const minW = Math.max(rules.minWidth.DIFF ?? 3 * rules.lambda, opts.minFingerW ?? 0);
  const halvable = effective.every((s) => s.wf % (2 * grid) === 0 && s.wf / 2 >= minW);
  const counts = () => effective.map((s) => s.nf).join(":");
  const oddCount = effective.filter((s) => s.nf % 2 === 1).length;
  if (pattern === "common-centroid-1d" && oddCount > 1) {
    if (!halvable) throw new Error(`A 1D common-centroid modgen with multiple odd finger counts (${counts()}) needs even finger counts or wider fingers to split in half.`);
    effective = effective.map((s) => ({ ...s, nf: s.nf * 2, wf: s.wf / 2 }));
  } else if (pattern === "interdigitated" && effective.some((s) => s.nf < 2) && halvable) {
    // One finger cannot interleave with anything: split every device's fingers in half. Fingers
    // too narrow to halve stay as they are (side by side, still one modgen with its dummies).
    effective = effective.map((s) => ({ ...s, nf: s.nf * 2, wf: s.wf / 2 }));
  }
  return mosRows(rules, effective, modgenRows(effective.map((s) => s.nf), pattern), opts);
}

/** One MOS device folded into `rows` rows (its fingers split evenly; the finger count stays). */
export function mosFolded(rules: DrcRules, spec: MosSpec, rows: number, opts: { dummies: boolean; guard: boolean; tie?: boolean; split?: DiffusionSplit }): Unit {
  const k = Math.max(1, Math.round(rows));
  if (spec.nf % k) throw new Error(`${spec.id} has ${spec.nf} fingers, which do not split evenly into ${k} rows. Pick a fold count that divides the finger count (nf × m).`);
  return mosRows(rules, [spec], Array.from({ length: k }, () => Array(spec.nf / k).fill(0)), opts);
}
