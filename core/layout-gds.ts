// GDSII / OASIS export and import on PDK mask layers, preserving polygons, paths, and device flavor markers.
// Pure: PDK-agnostic.

import type { Pdk, PdkLayout, PdkMaskLayer } from "./pdk.ts";
import { boxPoints, readGds, writeGds, type GdsBox, type GdsCell, type GdsLibrary, type GdsText } from "./gds.ts";
import { isOasis, readOasis, writeOasis } from "./oasis.ts";
import { foundryCellLayout, foundryStructures } from "./foundry-cells.ts";
import { inductorMaskShapes, withoutCoilMetal } from "./layout-inductor.ts";
import { bondpadCell, sealRingCell, sealRingGds } from "./pad-ring-drawn.ts";
import {
  LAYERS,
  LAYER,
  deriveRules,
  isLayer,
  isOpaqueShape,
  newShapeId,
  type Box,
  type LayerName,
  type LayoutCell,
  type ExtraGdsShape,
  type LayoutLabel,
  type LayoutMarker,
  type LayoutPin,
  type LayoutRect,
  type LayoutRef,
  type RefRotation,
} from "./layout-types.ts";
import {
  SpatialIndex,
  bboxOf,
  boxOfPoints,
  contains,
  isManhattan,
  decomposeRectilinear,
  flattenLayout,
  grow,
  inside,
  layoutLibrary,
  overlaps,
  pathBoxesFromPoints,
  rectilinearView,
  refBoxOf,
  refNet,
  refPoint,
  composePlacement,
} from "./layout-spatial.ts";

export interface GdsExportOptions {
  /**
   * The PDK the layout was drawn for. Its `layout` section gives the mask layers: real GDS
   * numbers, pin and label purposes, tie diffusion, and the layers derived at export.
   * Without it the placeholder numbers of `LAYERS` are written.
   */
  pdk?: Pdk;
  /** Per-layer GDS numbers; overrides the PDK's. */
  layerMap?: Partial<Record<LayerName, { layer: number; datatype: number; pinDatatype?: number; textType?: number }>>;
  libName?: string;
  /** Library and structure date written into the file (default: now). */
  modified?: Date;
  /** Leave out the cell boundary. */
  dropBoundary?: boolean;
  /**
   * Write placed sub-cells as copies in the top cell instead of one structure each with
   * references (what the foundry decks are given). Default false: the hierarchy is kept.
   */
  flatten?: boolean;
  /**
   * Foundry structures written empty (their name only: no geometry, none of the structures
   * they place), for a tool that takes them from abstract views instead (black-box LVS reads
   * the foundry's LEF first). The references to them are kept.
   */
  abstracts?: string[];
  /**
   * With `flatten`: placed cells (by layout cell name, GDS structure name or foundry structure)
   * kept whole as structures of their own, with every shape inside them and the cells they place,
   * each placement an SREF from the flattened top. Hierarchical transistor-level LVS compares a
   * standard cell or a hardened macro this way: its internal metal stays in the file (so a route
   * shorted to it is caught), and the extraction keeps one subcircuit per instance instead of
   * flattening thousands of cells into one transistor list. Wins over `abstracts`.
   */
  preserveStructures?: string[];
  /**
   * Leave out each inductor's coil metal inside its marker (`IND`) and its recognition texts: for
   * a check that cannot compare an inductor (Magic's extraction reads a coil as a wire joining its
   * ports). The leads outside the marker stay.
   */
  cutCoils?: boolean;
}

const isTieRole = (role: LayoutRect["role"]) => role === "tap" || role === "guard";

/**
 * The mask layer a layout shape is written to: the PDK's name and GDS numbers, or null when
 * the PDK has no mask for that layer (an implant the process does not draw, a marker).
 * A package without a `layout` section gets the placeholder numbers.
 */
export function maskLayer(pdk: Pdk | undefined, layer: LayerName, role?: LayoutRect["role"]): PdkMaskLayer | null {
  const pl = pdk?.layout;
  if (!pl) {
    const d = LAYER[layer];
    return { name: d.label, gds: [d.gds.layer, d.gds.datatype], pin: [d.gds.layer, d.pinDatatype], label: [d.gds.layer, d.textType] };
  }
  if (layer === "DIFF" && isTieRole(role) && pl.tap) return pl.tap;
  // Dummy fill goes on the foundry's fill mask; a layer without one gets no fill written.
  if (role === "fill") {
    const f = pl.density?.[layer]?.fill;
    return f ? { name: f.name, gds: f.gds } : null;
  }
  return pl.layers[layer] ?? null;
}

/** "Metal 1 (li1)": the layout layer with the PDK's own name for it. */
export function layerTitle(pdk: Pdk | undefined, layer: LayerName): string {
  const m = pdk?.layout ? pdk.layout.layers[layer] : undefined;
  return m ? `${LAYER[layer].label} (${m.name})` : LAYER[layer].label;
}

/** Boxes closer than `gap` become one box (their bounding box), until none are. */
function mergeClose(boxes: Box[], gap: number): Box[] {
  const out = boxes.map((b) => ({ ...b }));
  for (let changed = true; changed; ) {
    changed = false;
    outer: for (let i = 0; i < out.length; i++)
      for (let j = i + 1; j < out.length; j++) {
        const a = out[i], b = out[j];
        const dx = Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2), dy = Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2);
        if (dx >= gap || dy >= gap) continue;
        out[i] = bboxOf([a, b]);
        out.splice(j, 1);
        changed = true;
        break outer;
      }
  }
  return out;
}

/** Mask shapes a PDK asks for beyond the drawn ones: derived layers and per-device layers. */
export function derivedMaskShapes(layout: LayoutCell, pl: PdkLayout): { name: string; layer: number; datatype: number; box: Box }[] {
  const out: { name: string; layer: number; datatype: number; box: Box }[] = [];
  // A foundry cell's keep-out and pin stand-ins are not mask shapes; its own GDS carries its layers.
  const drawn = layout.shapes.filter((s) => !isOpaqueShape(s));
  for (const d of pl.derived ?? []) {
    if (!isLayer(d.from)) continue;
    const over = d.over && isLayer(d.over) ? new SpatialIndex(drawn.filter((s) => s.layer === d.over)) : null;
    const src = drawn.filter((s) => s.layer === d.from && (!over || over.query(s).some((o) => overlaps(o, s))));
    for (const box of mergeClose(src.map((s) => grow(s, d.grow)), d.merge ?? 0)) out.push({ name: d.name, layer: d.gds[0], datatype: d.gds[1], box });
  }
  const seen = new Set<string>();
  const bridged = new Map<string, number>();
  for (const dev of layout.devices) {
    const extra = pl.devices?.[dev.device]?.layers;
    if (!extra?.length) continue;
    const ids = new Set([dev.id, ...(dev.matchedWith ? [dev.matchedWith] : [])]);
    const active = drawn.filter((s) => s.layer === "DIFF" && !isTieRole(s.role) && s.device !== undefined && ids.has(s.device));
    const bodies = drawn.filter((s) => s.role === "body" && s.device !== undefined && ids.has(s.device));
    const poly = drawn.filter((s) => s.layer === "POLY" && s.device !== undefined && ids.has(s.device));
    // Gates: the device's poly over its diffusion, ties included (a varactor's diffusion is a well tie).
    const gates = extra.some((l) => l.around === "gate")
      ? drawn
          .filter((s) => s.layer === "DIFF" && s.device !== undefined && ids.has(s.device))
          .flatMap((d) => poly.filter((p) => overlaps(p, d)).map((p) => ({ x1: Math.max(p.x1, d.x1), y1: Math.max(p.y1, d.y1), x2: Math.min(p.x2, d.x2), y2: Math.min(p.y2, d.y2) })))
      : [];
    const wells = extra.some((l) => l.around === "well") ? drawn.filter((s) => s.layer === "NWELL" && s.device !== undefined && ids.has(s.device)) : [];
    const markers = extra.some((l) => l.around === "marker") ? drawn.filter((s) => (s.layer === "DIODE" || s.layer === "BJT") && s.device !== undefined && ids.has(s.device)) : [];
    if (!active.length && !bodies.length && !gates.length && !wells.length && !markers.length) continue;
    const bb = bboxOf(active.length ? active : bodies.length ? bodies : gates);
    const cell = bboxOf(drawn.filter((s) => (s.layer === "DIFF" || s.layer === "NWELL" || s.layer === "POLY") && inside(s, dev.bbox)));
    const mos = dev.kind === "nmos" || dev.kind === "pmos";
    const units = bodies.map((b) => bboxOf([b, ...poly.filter((s) => overlaps(grow(b, 1), s))]));
    const heads = poly.filter((s) => s.role === "head");
    for (const l of extra) {
      const boxes = l.around === "island" ? mergeClose(active.map((a) => ({ x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2 })), 1) : l.around === "gate" ? gates : l.around === "well" ? wells : l.around === "marker" ? markers : l.around === "cell" ? [cell] : l.around === "body" ? bodies : l.around === "unit" ? units : l.around === "heads" ? heads : mos ? [bb] : active;
      for (const b of boxes) {
        let box = grow(b, l.grow);
        // A head's layer stops where the body begins (a high-resistance poly's implant ends at the body).
        if (l.around === "heads")
          for (const r of bodies) {
            if (r.y1 < b.y2 && r.y2 > b.y1 && r.x1 === b.x2) box = { ...box, x2: b.x2 };
            if (r.y1 < b.y2 && r.y2 > b.y1 && r.x2 === b.x1) box = { ...box, x1: b.x1 };
            if (r.x1 < b.x2 && r.x2 > b.x1 && r.y1 === b.y2) box = { ...box, y2: b.y2 };
            if (r.x1 < b.x2 && r.x2 > b.x1 && r.y2 === b.y1) box = { ...box, y1: b.y1 };
          }
        if (l.across !== undefined && l.around === "body") {
          const unit = units.find((u) => inside(b, u)) ?? b;
          const alongX = unit.x2 - unit.x1 > b.x2 - b.x1 || (unit.y2 - unit.y1 === b.y2 - b.y1 && b.x2 - b.x1 >= b.y2 - b.y1);
          box = alongX ? { ...box, y1: b.y1 - l.across, y2: b.y2 + l.across } : { ...box, x1: b.x1 - l.across, x2: b.x2 + l.across };
        }
        // A layer with a least width is widened about its centre to it (a resistor implant narrower than the body allows).
        if (l.min && box.x2 - box.x1 < l.min) box = { ...box, x1: box.x1 - Math.ceil((l.min - (box.x2 - box.x1)) / 10) * 5, x2: box.x2 + Math.ceil((l.min - (box.x2 - box.x1)) / 10) * 5 };
        if (l.min && box.y2 - box.y1 < l.min) box = { ...box, y1: box.y1 - Math.ceil((l.min - (box.y2 - box.y1)) / 10) * 5, y2: box.y2 + Math.ceil((l.min - (box.y2 - box.y1)) / 10) * 5 };
        const key = `${l.gds[0]}/${l.gds[1]}:${box.x1},${box.y1},${box.x2},${box.y2}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ name: l.name, layer: l.gds[0], datatype: l.gds[1], box });
        if (l.merge) bridged.set(`${l.gds[0]}/${l.gds[1]}`, Math.max(l.merge, bridged.get(`${l.gds[0]}/${l.gds[1]}`) ?? 0));
      }
    }
  }
  // Device layers with `merge`: two boxes of one mask closer than that (two thick-oxide devices side
  // by side, one grown further than the other) are joined across the gap where they face each other,
  // so the deck sees one shape instead of a spacing error. Only the gap is filled, never past either box.
  for (const [key, gap] of bridged) {
    const mine = out.filter((o) => `${o.layer}/${o.datatype}` === key);
    for (let i = 0; i < mine.length; i++)
      for (let j = i + 1; j < mine.length; j++) {
        const a = mine[i].box, b = mine[j].box;
        const ys = Math.max(a.y1, b.y1), ye = Math.min(a.y2, b.y2), xs = Math.max(a.x1, b.x1), xe = Math.min(a.x2, b.x2);
        const box = ye > ys && xs - xe > 0 && xs - xe < gap ? { x1: xe, y1: ys, x2: xs, y2: ye } : xe > xs && ys - ye > 0 && ys - ye < gap ? { x1: xs, y1: ye, x2: xe, y2: ys } : null;
        if (box) out.push({ name: mine[i].name, layer: mine[i].layer, datatype: mine[i].datatype, box });
      }
  }
  return out;
}

/** The GDS structure name of a layout cell. */
export const gdsCellName = (layout: Pick<LayoutCell, "name">) => layout.name.replace(/[^A-Za-z0-9_$]/g, "_") || "top";

/**
 * A layout cell as a GDS library (1 nm database unit, 1 µm user unit) on the PDK's mask layers.
 * Each placed sub-cell is a structure of its own, written before the cells that place it, and
 * each placement an SREF (with its mirror and rotation); `flatten` writes one structure instead.
 */
export function layoutToGds(layout: LayoutCell, opts: GdsExportOptions = {}): GdsLibrary {
  const preserve = new Set(opts.flatten ? (opts.preserveStructures ?? []) : []);
  const kept = preserve.size ? keptPlacements(layout, preserve) : null;
  const top = opts.flatten ? flattenLayout(kept ? kept.stripped : layout, { internalLabels: false }) : layout;
  const pdkId = opts.pdk?.id ?? layout.pdk;
  // A fixed foundry cell is written as the foundry's own structures, byte for byte.
  const foundry = new Map<string, GdsCell>();
  const abstract = new Set((opts.abstracts ?? []).filter((s) => !preserve.has(s)));
  const addFoundry = (f: NonNullable<LayoutCell["foundry"]>) => {
    if (abstract.has(f.structure)) {
      if (!foundry.has(f.structure)) foundry.set(f.structure, { name: f.structure, boxes: [], texts: [] });
      return;
    }
    for (const c of foundryStructures(pdkId, f)) if (!foundry.has(c.name)) foundry.set(c.name, c);
  };
  const ours: GdsCell[] = [];
  for (const l of [...(opts.flatten ? [] : layoutLibrary(top)), top]) {
    if (l.foundry) addFoundry(l.foundry);
    else ours.push(cellToGds(l, opts));
  }
  if (opts.flatten)
    for (const o of top.opaque ?? []) {
      addFoundry(o.foundry);
      ours[ours.length - 1].refs = [...(ours[ours.length - 1].refs ?? []), { cell: o.foundry.structure, x: o.x, y: o.y, ...(o.rot ? { angle: o.rot } : {}), ...(o.mirror ? { reflect: true } : {}) }];
    }
  if (kept) {
    // The preserved cells: whole, each with the cells it places (children first), not flattened.
    const written = new Set(ours.map((c) => c.name));
    const topCell = ours[ours.length - 1];
    const own: GdsCell[] = [];
    for (const def of kept.defs)
      for (const l of [...layoutLibrary(def), def]) {
        if (l.foundry) addFoundry(l.foundry);
        else if (!written.has(gdsCellName(l))) {
          written.add(gdsCellName(l));
          own.push(cellToGds(l, opts));
        }
      }
    ours.splice(ours.length - 1, 0, ...own);
    const topTexts = (topCell.texts ??= []);
    const pinLabel = new Set(topTexts.map((t) => `${t.layer}/${t.texttype}:${t.x},${t.y}:${t.text}`));
    // An inner net's label only names it for the extraction (LVS compares inner nets by how they
    // connect), so a synthesis name Magic would misread (`$0\mask[4:0][3]`: a subscript range, then
    // a second subscript) is written as a plain identifier, kept distinct from every other net.
    const plain = /^[A-Za-z_][A-Za-z0-9_]*(\[\d+\])?$/;
    const safeName = new Map<string, string>();
    const used = new Set<string>();
    const labelOf = (net: string) => {
      if (plain.test(net)) return net;
      let v = safeName.get(net);
      if (v) return v;
      const base = `n_${net.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "")}`;
      v = base;
      for (let k = 1; used.has(v) || plain.test(v) === false; k++) v = `${base}_${k}`;
      used.add(v);
      safeName.set(net, v);
      return v;
    };
    for (const p of kept.places) for (const pin of p.def.pins) {
      const net = p.net(pin.net);
      if (net && plain.test(net)) used.add(net);
    }
    for (const p of kept.places) {
      topCell.refs = [...(topCell.refs ?? []), { cell: p.def.foundry ? p.def.foundry.structure : gdsCellName(p.def), x: p.x, y: p.y, ...(p.rot ? { angle: p.rot } : {}), ...(p.mirror ? { reflect: true } : {}) }];
      // The parent's net on each pin of the placement, as `flattenLayout` labels a placed cell's pins.
      for (const pin of p.def.pins) {
        const net = p.net(pin.net);
        const m = maskLayer(opts.pdk, pin.layer);
        const lab = m?.label ?? m?.gds;
        if (!net || net.includes("/") || !lab || top.pins.some((q) => q.net === net)) continue;
        const c = refPoint(p, (pin.x1 + pin.x2) / 2, (pin.y1 + pin.y2) / 2);
        const text = labelOf(net);
        const key = `${lab[0]}/${lab[1]}:${Math.round(c.x)},${Math.round(c.y)}:${text}`;
        if (pinLabel.has(key)) continue;
        pinLabel.add(key);
        topTexts.push({ layer: lab[0], texttype: lab[1], x: Math.round(c.x), y: Math.round(c.y), text });
      }
    }
  }
  const cells = [...foundry.values(), ...ours];
  const names = new Set<string>();
  for (const c of cells) {
    if (names.has(c.name)) throw new Error(`Two cells are both written to GDS as ${c.name}. Rename one of them, then export again.`);
    names.add(c.name);
  }
  return { name: opts.libName ?? `${cells[cells.length - 1].name}_lib`, userUnit: 0.001, dbUnit: 1e-9, cells, ...(opts.modified ? { modified: opts.modified } : {}) };
}

/** A placement of a preserved cell, composed up to the top cell, with the map from its nets to the top's. */
interface KeptPlace {
  def: LayoutCell;
  x: number;
  y: number;
  rot: RefRotation;
  mirror?: boolean;
  net: (n: string) => string | null;
}

/**
 * The layout with every placement of a preserved cell taken out (at any depth, the cells between
 * copied so the originals stay as they are), the placements themselves composed up to the top,
 * and the preserved cells once each by name.
 */
function keptPlacements(layout: LayoutCell, preserve: Set<string>): { stripped: LayoutCell; places: KeptPlace[]; defs: LayoutCell[] } {
  const isKept = (def: LayoutCell) => preserve.has(def.name) || preserve.has(gdsCellName(def)) || (!!def.foundry && preserve.has(def.foundry.structure));
  const places: KeptPlace[] = [];
  const defs = new Map<string, LayoutCell>();
  const identity = { x: 0, y: 0, rot: 0 as RefRotation };
  const strip = (l: LayoutCell, outer: Pick<LayoutRef, "x" | "y" | "rot" | "mirror">, up: (n: string) => string | null, trail: string[]): LayoutCell => {
    if (!l.refs?.length) return l;
    if (trail.includes(l.name) || trail.length > 32) throw new Error(`Cell ${l.name} places itself (${[...trail, l.name].join(" > ")}). Delete that placement.`);
    const refs: LayoutRef[] = [];
    const library: Record<string, LayoutCell> = { ...(l.library ?? {}) };
    for (const r of l.refs) {
      const def = l.library?.[r.cell];
      if (!def) {
        refs.push(r);
        continue;
      }
      const place = composePlacement(outer, r);
      const net = (n: string) => {
        const mine = refNet(def, r, n);
        return mine === null ? null : up(mine);
      };
      if (isKept(def)) {
        places.push({ def, ...place, net });
        if (!defs.has(def.name)) defs.set(def.name, def);
        continue;
      }
      library[r.cell] = strip(def, place, net, [...trail, l.name]);
      refs.push(r);
    }
    return { ...l, refs, library };
  };
  const stripped = strip(layout, identity, (n) => n, []);
  return { stripped, places, defs: [...defs.values()] };
}

function cellToGds(layout: LayoutCell, opts: GdsExportOptions): GdsCell {
  const pl = opts.pdk?.layout;
  const map = (l: LayerName, role?: LayoutRect["role"]) => {
    const o = opts.layerMap?.[l];
    const m = maskLayer(opts.pdk, l, role);
    if (o) return { layer: o.layer, datatype: o.datatype, pin: o.pinDatatype !== undefined ? [o.layer, o.pinDatatype] : m?.pin, label: o.textType !== undefined ? [o.layer, o.textType] : m?.label ?? m?.gds };
    return m ? { layer: m.gds[0], datatype: m.gds[1], pin: m.pin, label: m.label ?? m.gds } : null;
  };
  const boxes: GdsCell["boxes"] = [];
  const polygons: NonNullable<GdsCell["polygons"]> = [];
  // A MIM capacitor whose top plate is another mask (`mim.plate`, a second MIM layer) writes its MIM shape there.
  const plateOf = new Map<string, [number, number]>();
  for (const d of layout.devices) {
    const plate = pl?.devices?.[d.device]?.mim?.plate;
    if (plate) plateOf.set(d.id, plate.gds);
  }
  const markers = opts.cutCoils ? layout.shapes.filter((s) => s.layer === "IND") : [];
  // Cut on the coil's true outline: its 45° pieces as the slabs the checks see them as.
  for (const s of markers.length ? withoutCoilMetal(rectilinearView(layout).shapes, markers, opts.pdk) : layout.shapes) {
    if ((opts.dropBoundary && s.layer === "BOUNDARY") || isOpaqueShape(s)) continue;
    const plate = s.layer === "MIM" && s.device !== undefined ? plateOf.get(s.device) : undefined;
    const m = plate ? { layer: plate[0], datatype: plate[1] } : map(s.layer, s.role);
    if (!m) continue;
    // A 45° (or any-angle) shape is written as its true polygon: a GDSII BOUNDARY / OASIS POLYGON.
    if (s.points && s.points.length >= 3) polygons.push({ layer: m.layer, datatype: m.datatype, points: s.points.map(([x, y]): [number, number] => [x, y]) });
    else boxes.push({ layer: m.layer, datatype: m.datatype, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 });
  }
  // What the export makes beyond the drawn shapes and pins (derived masks, kept layers, markers, an
  // inductor's ports) is written once, and not over a drawn box: a GDS read back keeps some of them as
  // drawn (a marker that is also a derived layer, SKY130's npc; an inductor's port boxes), and the
  // export makes them again. The drawn shapes are written as they are.
  const madeBoxes = new Set<object>();
  const made = { push: (b: GdsBox) => (madeBoxes.add(b), boxes.push(b)) };
  if (pl) for (const d of derivedMaskShapes(layout, pl)) made.push({ layer: d.layer, datatype: d.datatype, ...d.box });
  for (const e of layout.extraGds ?? []) if (e.text === undefined) made.push({ layer: e.gds[0], datatype: e.gds[1], x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2 });
  // Device markers read from a GDS (hvtp over a gate, rpm over a resistor) go back where they were.
  for (const m of layout.markers ?? []) if (m.gds) made.push({ layer: m.gds[0], datatype: m.gds[1], x1: m.x1, y1: m.y1, x2: m.x2, y2: m.y2 });
  for (const p of layout.pins) {
    const m = map(p.layer);
    if (m?.pin) boxes.push({ layer: m.pin[0], datatype: m.pin[1], x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2 });
  }
  const texts: GdsCell["texts"] = [];
  for (const t of layout.labels) {
    const m = map(t.layer);
    if (m?.label) texts.push({ layer: m.label[0], texttype: m.label[1], x: Math.round(t.x), y: Math.round(t.y), text: t.text });
  }
  // Texts the export makes, written once and not over a drawn label, as the boxes above.
  const madeTextSet = new Set<object>();
  const madeTexts = { push: (t: GdsText) => (madeTextSet.add(t), texts.push(t)) };
  // A device's recognition text read from a GDS (`deviceTextAt`), written back where it was.
  for (const e of layout.extraGds ?? []) if (e.text !== undefined) madeTexts.push({ layer: e.gds[0], texttype: e.gds[1], x: e.x1, y: e.y1, text: e.text });
  // A pin with no label of its net on it (one added by hand or by the block composer) gets one
  // at its middle: without a text the foundry tools see the pin's box but not its name.
  for (const p of layout.pins) {
    const named = layout.labels.some((t) => t.text === p.net && t.layer === p.layer && t.x >= p.x1 && t.x <= p.x2 && t.y >= p.y1 && t.y <= p.y2);
    const m = map(p.layer);
    if (named || !m?.label) continue;
    madeTexts.push({ layer: m.label[0], texttype: m.label[1], x: Math.round((p.x1 + p.x2) / 2), y: Math.round((p.y1 + p.y2) / 2), text: p.net });
  }
  // A device the foundry's decks recognise by a text (`layout.devices.<id>.text`): on the middle
  // of its largest diffusion's left edge, where it marks the diffusion but names none of its nets.
  for (const d of layout.devices) {
    const tx = pl?.devices?.[d.device]?.text;
    if (!tx || pl?.devices?.[d.device]?.spiral) continue;
    const diff = layout.shapes.filter((s) => s.layer === "DIFF" && s.device === d.id).sort((a, b) => (b.x2 - b.x1) * (b.y2 - b.y1) - (a.x2 - a.x1) * (a.y2 - a.y1))[0];
    if (diff) madeTexts.push({ layer: tx.gds[0], texttype: tx.gds[1], x: diff.x1, y: Math.round((diff.y1 + diff.y2) / 2), text: tx.text });
  }
  // An inductor (`layout.devices.<id>.spiral`): its port boxes and names on the marker's pin and
  // text layers, and its recognition text in the middle of the marker.
  const ind = opts.cutCoils ? { pins: [], portTexts: [], texts: [] } : inductorMaskShapes(layout, opts.pdk);
  const im = ind.pins.length || ind.portTexts.length ? map("IND") : null;
  for (const b of ind.pins) if (im?.pin) made.push({ layer: im.pin[0], datatype: im.pin[1], x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 });
  for (const t of ind.portTexts) if (im?.label) madeTexts.push({ layer: im.label[0], texttype: im.label[1], x: t.x, y: t.y, text: t.text });
  for (const t of ind.texts) madeTexts.push({ layer: t.gds[0], texttype: t.gds[1], x: t.x, y: t.y, text: t.text });
  const refs: GdsCell["refs"] = (layout.refs ?? []).map((r) => {
    const def = layout.library?.[r.cell];
    if (!def) throw new Error(`${r.id} places cell ${r.cell}, which is not in the layout's library. Delete ${r.id} and place the cell again.`);
    return { cell: def.foundry ? def.foundry.structure : gdsCellName(def), x: r.x, y: r.y, ...(r.rot ? { angle: r.rot } : {}), ...(r.mirror ? { reflect: true } : {}) };
  });
  /** The items in their order, each one the export made left out when a drawn one or an earlier one is the same. */
  const once = <T extends object>(items: T[], madeSet: Set<object>, key: (x: T) => string) => {
    const seen = new Set(items.filter((x) => !madeSet.has(x)).map(key));
    return items.filter((x) => !madeSet.has(x) || (!seen.has(key(x)) && !!seen.add(key(x))));
  };
  return {
    name: gdsCellName(layout),
    boxes: once(boxes, madeBoxes, (b) => `${b.layer}/${b.datatype}:${b.x1},${b.y1},${b.x2},${b.y2}`),
    texts: once(texts, madeTextSet, (t) => `${t.layer}/${t.texttype}:${t.x},${t.y}:${t.text}`),
    ...(polygons.length ? { polygons } : {}),
    ...(refs.length ? { refs } : {}),
  };
}

/** One-click `.gds` bytes for a layout. */
export function exportGds(layout: LayoutCell, opts: GdsExportOptions = {}): Uint8Array {
  return writeGds(layoutToGds(layout, opts));
}

/** One-click `.oas` bytes for a layout: the same cells, layers and hierarchy as the GDSII. */
export function exportOasis(layout: LayoutCell, opts: GdsExportOptions = {}): Uint8Array {
  return writeOasis(layoutToGds(layout, opts));
}

/** Reads a GDS (or OASIS) stream back into a layout cell (shapes, paths, rectilinear polygons, device markers, and labels on known layers). */
export function gdsToLayout(bytes: Uint8Array, pdk: Pdk, opts: GdsExportOptions & { cell?: string; keepUnmapped?: boolean } = {}): LayoutCell {
  const lib = isOasis(bytes) ? readOasis(bytes) : readGds(bytes);
  const referenced = new Set(lib.cells.flatMap((c) => (c.refs ?? []).map((r) => r.cell)));
  const cell = lib.cells.find((c) => c.name === opts.cell) ?? [...lib.cells].reverse().find((c) => !referenced.has(c.name)) ?? lib.cells[lib.cells.length - 1];
  if (!cell) throw new Error("The GDS file has no cells");
  const scale = lib.dbUnit / 1e-9;
  const effPdk = opts.pdk ?? pdk;
  const table = new Map<string, { layer: LayerName; tie?: boolean }>();
  for (const l of LAYERS) {
    const o = opts.layerMap?.[l.name];
    const m = maskLayer(effPdk, l.name);
    if (!m && !o) continue;
    const g = o ? [o.layer, o.datatype] : m!.gds;
    const pinOf = o?.pinDatatype !== undefined ? [o.layer, o.pinDatatype] : m?.pin;
    const labelOf = o?.textType !== undefined ? [o.layer, o.textType] : m?.label ?? m?.gds;
    table.set(`shape:${g[0]}/${g[1]}`, { layer: l.name });
    if (pinOf) table.set(`pin:${pinOf[0]}/${pinOf[1]}`, { layer: l.name });
    if (labelOf) table.set(`text:${labelOf[0]}/${labelOf[1]}`, { layer: l.name });
  }
  const tie = effPdk.layout?.tap;
  if (tie) table.set(`shape:${tie.gds[0]}/${tie.gds[1]}`, { layer: "DIFF", tie: true });
  const devMarkerTable = new Map<string, string>();
  for (const devLayout of Object.values(effPdk.layout?.devices ?? {})) {
    for (const dl of devLayout.layers ?? []) {
      const k = `${dl.gds[0]}/${dl.gds[1]}`;
      if (!devMarkerTable.has(k)) devMarkerTable.set(k, dl.name);
    }
  }
  // With `keepUnmapped`, a shape on a layer the layout model has no name for (and that the export
  // does not make again from the drawn ones) is kept as it is, so the file is written back whole.
  const derivedPairs = new Set((effPdk.layout?.derived ?? []).map((d) => `${d.gds[0]}/${d.gds[1]}`));
  const keepAs = (layer: number, datatype: number): string | null => {
    const k = `${layer}/${datatype}`;
    return opts.keepUnmapped && !derivedPairs.has(k) ? k : null;
  };

  const find = (layer: number, datatype: number, kind: "shape" | "pin" | "text") => table.get(`${kind}:${layer}/${datatype}`);
  const lookup = (layer: number, datatype: number, kind: "shape" | "pin" | "text"): LayerName | undefined => find(layer, datatype, kind)?.layer;
  const tieRole = (layer: number, datatype: number): { role?: "tap" } => (find(layer, datatype, "shape")?.tie ? { role: "tap" } : {});
  const rules = deriveRules(pdk);
  const done = new Map<string, LayoutCell>();
  // A structure the package declares as a foundry cell (a bipolar, an ESD diode, a pad) is placed as
  // that cell, as the generator places it: its stand-in (outline, pins, keep-out), its own GDS
  // written back at export. Read as plain geometry, its device would be lost to extraction and LVS.
  const convert = (cell: GdsCell, trail: string[]): LayoutCell => {
    const known = done.get(cell.name);
    if (known) return known;
    if (trail.includes(cell.name)) throw new Error(`GDS cell ${cell.name} places itself (${[...trail, cell.name].join(" > ")}). The file is broken; export it again.`);
    const shapes: LayoutRect[] = [];
    const pins: LayoutPin[] = [];
    const markers: LayoutMarker[] = [];
    const extraGds: ExtraGdsShape[] = [];
    const s = (v: number) => Math.round(v * scale);
    // A box on no layout layer: a device marker, else (with `keepUnmapped`) kept as drawn.
    const other = (layer: number, datatype: number, box: Box) => {
      const mk = devMarkerTable.get(`${layer}/${datatype}`);
      if (mk) markers.push({ name: mk, gds: [layer, datatype], ...box });
      else {
        const k = keepAs(layer, datatype);
        if (k) extraGds.push({ name: k, gds: [layer, datatype], ...box });
      }
    };

    for (const b of cell.boxes ?? []) {
      const box = { x1: s(Math.min(b.x1, b.x2)), y1: s(Math.min(b.y1, b.y2)), x2: s(Math.max(b.x1, b.x2)), y2: s(Math.max(b.y1, b.y2)) };
      const l = lookup(b.layer, b.datatype, "shape");
      if (l) shapes.push({ id: newShapeId("g"), layer: l, ...box, ...tieRole(b.layer, b.datatype) });
      else {
        const pl = lookup(b.layer, b.datatype, "pin");
        if (pl) pins.push({ name: "", net: "", layer: pl, ...box });
        else other(b.layer, b.datatype, box);
      }
    }

    for (const p of cell.polygons ?? []) {
      const pts = p.points.map(([x, y]) => ({ x: s(x), y: s(y) }));
      // A polygon with slanted (45°) edges stays one shape with its true vertices.
      const ring: [number, number][] = pts.map((q) => [q.x, q.y]);
      if (ring.length >= 3 && !isManhattan(ring)) {
        const l = lookup(p.layer, p.datatype, "shape");
        if (l) {
          shapes.push({ id: newShapeId("g"), layer: l, ...boxOfPoints(ring), points: ring, ...tieRole(p.layer, p.datatype) });
          continue;
        }
      }
      const decomposed = decomposeRectilinear(pts);
      const boxes = decomposed.length ? decomposed : [bboxOf(pts.map((pt) => ({ x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y })))].filter((b) => b.x2 > b.x1 && b.y2 > b.y1);
      const l = lookup(p.layer, p.datatype, "shape");
      if (l) {
        const tr = tieRole(p.layer, p.datatype);
        for (const box of boxes) shapes.push({ id: newShapeId("g"), layer: l, ...box, ...tr });
      } else {
        const pl = lookup(p.layer, p.datatype, "pin");
        if (pl) for (const box of boxes) pins.push({ name: "", net: "", layer: pl, ...box });
        else for (const box of boxes) other(p.layer, p.datatype, box);
      }
    }

    for (const p of cell.paths ?? []) {
      const scaledPts = p.points.map(([x, y]): [number, number] => [s(x), s(y)]);
      const boxes = pathBoxesFromPoints(scaledPts, s(p.width), p.pathtype);
      const l = lookup(p.layer, p.datatype, "shape");
      if (l) {
        const tr = tieRole(p.layer, p.datatype);
        for (const box of boxes) shapes.push({ id: newShapeId("g"), layer: l, ...box, ...tr });
      } else {
        const pl = lookup(p.layer, p.datatype, "pin");
        if (pl) for (const box of boxes) pins.push({ name: "", net: "", layer: pl, ...box });
        else for (const box of boxes) other(p.layer, p.datatype, box);
      }
    }

    const labels: LayoutLabel[] = [];
    for (const t of cell.texts ?? []) {
      const l = lookup(t.layer, t.texttype, "text");
      if (l) labels.push({ text: t.text, layer: l, x: s(t.x), y: s(t.y) });
      // A device's recognition text (IHP's SVaricap) names no net: kept as drawn, so the foundry decks still see the device.
      else if (deviceTextAt(effPdk, t.layer, t.texttype, t.text) === "kept") extraGds.push({ name: t.text, gds: [t.layer, t.texttype], x1: s(t.x), y1: s(t.y), x2: s(t.x), y2: s(t.y), text: t.text });
    }
    for (const p of pins) {
      const lab = labels.find((t) => t.layer === p.layer && contains(p, t.x, t.y));
      if (lab) {
        p.name = lab.text;
        p.net = lab.text;
      }
    }
    const refs: LayoutRef[] = [];
    const library: Record<string, LayoutCell> = {};
    for (const r of cell.refs ?? []) {
      const def = lib.cells.find((c) => c.name === r.cell);
      if (!def) throw new Error(`GDS cell ${cell.name} places ${r.cell}, which is not in the file. Export the file again with every cell.`);
      const angle = (((r.angle ?? 0) % 360) + 360) % 360;
      if (angle % 90 !== 0 || (r.mag !== undefined && r.mag !== 1)) throw new Error(`GDS cell ${cell.name} places ${r.cell} at ${r.angle ?? 0}° or magnified ${r.mag ?? 1}x. Only quarter turns at 1x can be read; flatten that placement in the tool that wrote the file.`);
      const child = done.get(def.name) ?? packageCellFor(effPdk, def, scale) ?? convert(def, [...trail, cell.name]);
      done.set(def.name, child);
      library[child.name] = child;
      refs.push({ id: `I${refs.length + 1}`, cell: child.name, x: s(r.x), y: s(r.y), rot: angle as RefRotation, ...(r.reflect ? { mirror: true } : {}) });
    }
    const ports = pins.filter((p) => p.net).map((p) => p.net);
    const own = bboxOf(shapes);
    const bbox = refs.length ? bboxOf([...(shapes.length ? [own] : []), ...refs.map((r) => refBoxOf(r, library[r.cell].bbox))]) : own;
    const out: LayoutCell = {
      name: cell.name,
      pdk: pdk.id,
      lambda: rules.lambda,
      shapes,
      labels,
      pins: pins.filter((p) => p.net),
      devices: [],
      terminals: [],
      ports,
      bbox,
      rules,
      notes: [],
      ...(markers.length ? { markers } : {}),
      ...(extraGds.length ? { extraGds } : {}),
      ...(refs.length ? { refs, library } : {}),
    };
    done.set(cell.name, out);
    return out;
  };
  return convert(cell, []);
}

/**
 * Whether `text` on `layer`/`texttype` is a package device's recognition text (`layout.devices.<id>.text`):
 * "regenerated" for a drawn inductor's, which the export writes again from its marker
 * (`inductorMaskShapes`), else "kept" (kept as drawn on import, written back unchanged); null when it is none.
 */
export function deviceTextAt(pdk: Pdk | undefined, layer: number, texttype: number, text: string): "kept" | "regenerated" | null {
  const d = Object.values(pdk?.layout?.devices ?? {}).find((x) => x.text && x.text.gds[0] === layer && x.text.gds[1] === texttype && x.text.text === text);
  return !d ? null : d.spiral ? "regenerated" : "kept";
}

/** The package's foundry cells by their GDS structure name. */
export function foundryCellsByStructure(pdk: Pdk | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, c] of Object.entries(pdk?.layout?.cells ?? {})) if (c.structure && !out.has(c.structure)) out.set(c.structure, id);
  return out;
}

/**
 * A cell the package draws itself (`pad-ring-drawn.ts`: the bond pad, the seal ring) read back as
 * that drawn cell, as the pad ring placed it, when the structure is exactly the one it draws (box
 * for box): read as plain geometry, the seal ring's cut lines are each a cut-size finding.
 */
function drawnPlaced(pdk: Pdk | undefined, def: GdsCell, scale: number): LayoutCell | null {
  if (!pdk?.layout || def.refs?.length || def.polygons?.length || def.paths?.length) return null;
  const sig = (boxes: { layer: number; datatype: number; x1: number; y1: number; x2: number; y2: number }[], k: number) =>
    boxes.map((b) => `${b.layer}/${b.datatype}:${Math.round(Math.min(b.x1, b.x2) * k)},${Math.round(Math.min(b.y1, b.y2) * k)},${Math.round(Math.max(b.x1, b.x2) * k)},${Math.round(Math.max(b.y1, b.y2) * k)}`).sort().join(";");
  const mine = sig(def.boxes ?? [], scale);
  try {
    if (pdk.layout.padRing?.bondpad) {
      const bp = bondpadCell(pdk);
      if (bp.name === def.name && bp.foundry?.drawn && sig(bp.foundry.drawn.boxes ?? [], 1) === mine) return bp;
    }
    const sr = pdk.layout.sealRing;
    if (sr && /^sealring_\d+x\d+$/.test(def.name) && def.boxes?.length) {
      // The die from the drawn extent: the ring keeps the same margin to the die edge on every side.
      const probe = sealRingGds(sr, 1e6, 1e6, "probe").boxes ?? [];
      const margin = 1e6 - Math.max(...probe.map((b) => b.x2));
      const w = Math.round(Math.max(...def.boxes.map((b) => b.x2)) * scale) + margin, h = Math.round(Math.max(...def.boxes.map((b) => b.y2)) * scale) + margin;
      const ring = sealRingCell(pdk, w, h);
      if (ring.name === def.name && ring.foundry?.drawn && sig(ring.foundry.drawn.boxes ?? [], 1) === mine) return ring;
    }
  } catch {
    return null;
  }
  return null;
}

/** The stand-in of the package's foundry cell `id`, or null when there is none or its declaration does not read. */
function foundryPlaced(pdk: Pdk | undefined, id: string | undefined): LayoutCell | null {
  if (!pdk || !id) return null;
  try {
    return foundryCellLayout(pdk, id);
  } catch {
    return null;
  }
}

/**
 * The package's own cell a GDS structure is, placed as the generators place it, or null: a foundry
 * cell the package declares (by its structure name), or a cell it draws itself when the structure
 * is exactly that drawing. `scale` turns the file's units into nm.
 */
export function packageCellFor(pdk: Pdk | undefined, def: GdsCell | undefined, scale: number): LayoutCell | null {
  if (!def) return null;
  return foundryPlaced(pdk, foundryCellsByStructure(pdk).get(def.name)) ?? drawnPlaced(pdk, def, scale);
}

export { boxPoints };
