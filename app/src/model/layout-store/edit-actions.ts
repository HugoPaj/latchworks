// Editing actions: devices, routes, shapes, vias and taps, stretch, area select, move, align
// and distribute, arrays, delete, rulers, copy and paste, merge and chop, and pins and labels.
// Composed into `layoutActions` in model/layout-store.ts; import them from there, never from this file.

import { addRouteSegment, deleteLayoutShape, deleteNetRoutes as deleteNetRoutesCore, flipLayoutInstance, LAYERS, moveLayoutInstance, rotateLayoutInstance, routeOpenNets, type Box, type LayerName, type RouteSegmentOptions } from "../../../../core/layout.ts";
import { addBodyTaps as addBodyTapsCore, addTap as addTapCore, addPath as addPathCore, addPolygon as addPolygonCore, addLabel as addLabelCore, addPin as addPinCore, addRectangle, alignItems, chopShapes, copyShapes, defaultDuplicateOffset, deleteLabel as deleteLabelCore, deletePin as deletePinCore, duplicateItems, mergeShapes, pasteShapes, pinOrLabelAt, updateLabel as updateLabelCore, updatePin as updatePinCore, arrayItems, defaultArrayPitch, defaultPathWidth, distributeItems, gridNm, placeVia as placeViaCore, selectionItems, movePinOrLabel as movePinOrLabelCore, translateItems, shapesInside, stretchShapes, type AlignMode, type Edge } from "../../../../core/layout-edit.ts";
import { arrayRef as arrayRefCore, defaultRefPitch, flipRef as flipRefCore, refsInside, removeRef as removeRefCore, rotateRef as rotateRefCore } from "../../../../core/layout-hierarchy.ts";
import { actions } from "../../store.ts";
import { type LayoutDrawOptions, type LayoutPt, get, set } from "./state.ts";
import { currentLayout } from "./project-sync.ts";
import { layoutExtraction } from "./worker-sync.ts";
import { applyEdit, boxOf, fail, layerAndNetAt, netAt, putLayout, selectedItems, selectedRefIds } from "./helpers.ts";
import { layoutActions } from "../layout-store.ts";

export const editActions = {
  // ---------- interactive editing ----------

  /** Moves a device instance by `(dx, dy)` nm snapped to grid, recording undo and re-running live DRC. */
  moveInstance(instId: string, dx: number, dy: number) {
    if (applyEdit((l) => moveLayoutInstance(l, instId, dx, dy, { gridUm: gridNm(l) / 1000 }), { select: "keep", quiet: true })) set({ selectedInstance: instId });
  },

  /** Rotates a device instance 90° clockwise around its grid-snapped center. */
  rotateInstance(instId?: string) {
    const ref = !instId ? get().selectedRef : null;
    if (ref) {
      applyEdit((l) => rotateRefCore(l, ref), { select: "keep" });
      return;
    }
    const target = instId ?? get().selectedInstance ?? get().highlightedDevice;
    if (!currentLayout() || !target) return;
    // A foundry cell a deck reads by orientation cannot be turned a quarter: the toast says why and what to do.
    if (applyEdit((l) => rotateLayoutInstance(l, target, { gridUm: gridNm(l) / 1000 }), { select: "keep", quiet: true, onError: "toast" })) set({ selectedInstance: target });
  },

  /** Mirrors a device instance across its center axis (`"x"` or `"y"`). */
  flipInstance(instId?: string, axis: "x" | "y" = "x") {
    const ref = !instId ? get().selectedRef : null;
    if (ref) {
      applyEdit((l) => flipRefCore(l, ref, axis), { select: "keep" });
      return;
    }
    const target = instId ?? get().selectedInstance ?? get().highlightedDevice;
    if (!currentLayout() || !target) return;
    if (applyEdit((l) => flipLayoutInstance(l, target, axis, { gridUm: gridNm(l) / 1000 }), { select: "keep", quiet: true })) set({ selectedInstance: target });
  },

  /** Commits one or more Manhattan route segments (with automatic PDK via stacks) in a single undoable step. */
  commitRoute(segments: RouteSegmentOptions | RouteSegmentOptions[]) {
    const list = Array.isArray(segments) ? segments : [segments];
    applyEdit((layout) => {
      let next = layout;
      for (const seg of list) next = addRouteSegment(next, { gridUm: gridNm(layout) / 1000, ...seg });
      return next;
    }, { select: "keep", quiet: true });
  },

  /** Deletes all route/via shapes for a given net without removing device PCells. */
  deleteNetRoutes(net: string) {
    applyEdit((layout) => deleteNetRoutesCore(layout, net), { select: "keep", quiet: true });
  },

  /** Draws a rectangle on the active layer (manual layout editing). */
  addRect(box: Box, layer: LayerName = get().activeLayer, net?: string) {
    applyEdit((l) => addRectangle(l, layer, box, { net }));
  },

  /** Draws a rectilinear polygon on the active layer (stored as the rectangles that cover it). */
  addPolygon(points: LayoutPt[], layer: LayerName = get().activeLayer) {
    applyEdit((l) => addPolygonCore(l, layer, points, { net: netAt(l, points[0], [layer]) }));
  },

  /** Draws a path (the layer's minimum width times the set factor) through the points on the active layer. */
  addPath(points: LayoutPt[], layer: LayerName = get().activeLayer) {
    const k = get().draw.pathScale;
    applyEdit((l) => addPathCore(l, layer, points, { width: defaultPathWidth(l, layer) * k, net: points.length ? netAt(l, points[0], [layer]) ?? netAt(l, points[points.length - 1], [layer]) : undefined }));
  },

  /** Places a via stack between the Via tool's two layers at a point; it takes the net found there. */
  placeVia(at: LayoutPt) {
    const { viaFrom, viaTo } = get().draw;
    applyEdit((l) => placeViaCore(l, at, viaFrom, viaTo, { net: netAt(l, at, [viaFrom, viaTo]) }));
  },

  /**
   * The Tap tool: a substrate or N-well tap at a point (a row of them to `to`), its kind from
   * whether the point is in an N-well and its net from the well or the NMOS bulk. One undo step.
   */
  placeTap(at: LayoutPt, to?: LayoutPt) {
    let done: { kind: string; net: string; wellAdded: boolean } | null = null;
    const ok = applyEdit((l) => {
      const r = addTapCore(l, { at, ...(to ? { to } : {}) });
      done = r;
      return r;
    });
    const d = done as { kind: string; net: string; wellAdded: boolean } | null;
    if (ok && d) actions.toast(`Placed ${to ? "a row of " : "a "}${d.kind === "well" ? "N-well" : "substrate"} tap${to ? "s" : ""} on ${d.net}${d.wellAdded ? " with an N-well around it" : ""}. Route it to ${d.net} (the ratsnest shows where).`);
  },

  /** Places a tap beside every transistor with no tie in reach (one undo step), and says what it could not place. */
  addBodyTaps() {
    let res: ReturnType<typeof addBodyTapsCore> | null = null;
    const layout = currentLayout();
    if (layout && !layout.devices.some((d) => d.kind === "nmos" || d.kind === "pmos")) {
      actions.toast("This layout has no transistors to tie. Generate the layout first, or place taps by hand with the Tap tool (T).");
      return;
    }
    const ok = applyEdit((l) => {
      res = addBodyTapsCore(l);
      return res.layout;
    }, { select: "keep" });
    const r = res as ReturnType<typeof addBodyTapsCore> | null;
    if (!r) return;
    if (!r.placed.length && !r.skipped.length) {
      actions.toast("Every transistor already has a tie within the tap distance.");
      return;
    }
    const placed = `Placed ${r.placed.length} body tap${r.placed.length === 1 ? "" : "s"}.`;
    const left = r.skipped.length ? ` ${r.skipped.map((x) => x.why).join(" ")}` : "";
    actions.toast(`${ok ? placed : "No tap could be placed."}${left}${ok ? " Route them to their nets: Insert → Route open nets, or by hand along the ratsnest." : ""}`);
  },

  /** Routes every open ratsnest connection with the assisted router (one undo step), and says what stayed open. */
  routeOpen() {
    let res: ReturnType<typeof routeOpenNets> | null = null;
    const ok = applyEdit((l) => {
      res = routeOpenNets(l);
      return res.layout;
    }, { select: "keep" });
    const r = res as ReturnType<typeof routeOpenNets> | null;
    if (!r) return;
    if (!r.routed.length && !r.failed.length) {
      actions.toast("Nothing is open: every net is connected.");
      return;
    }
    const nets = [...new Set(r.failed.map((f) => f.net))];
    const round = [...new Set(r.routed.filter((x) => x.detourNm !== undefined).map((x) => x.net))];
    actions.toast(`${ok ? `Routed ${r.routed.length} open connection${r.routed.length === 1 ? "" : "s"}.` : "No open connection could be routed."}${round.length ? ` ${round.join(", ")} went round a block; move the blocks to shorten ${round.length === 1 ? "it" : "them"}.` : ""}${nets.length ? ` Still open: ${nets.join(", ")}. Move what blocks them, or route them by hand (W).` : ""}`);
  },

  setDraw(patch: Partial<LayoutDrawOptions>) {
    set({ draw: { ...get().draw, ...patch } });
  },

  /** Moves one edge of the given shapes (or the selection) by `delta` nm. */
  stretch(ids: string[], edge: Edge, delta: number) {
    let skipped = 0;
    const ok = applyEdit((l) => {
      const r = stretchShapes(l, ids, edge, delta);
      skipped = r.skipped.length;
      if (!r.stretched.length && r.skipped.length) throw new Error("Cuts keep the PDK's exact size, so they cannot be stretched. Stretch the metal around them, or place more cuts with the Via tool.");
      return r.layout;
    }, { select: "keep" });
    if (ok && skipped) actions.toast(`${skipped} cut${skipped > 1 ? "s were" : " was"} left at the exact size; the other shapes were stretched.`);
  },

  /** Selects every visible shape entirely inside a box (Shift adds to the selection). */
  selectArea(box: Box, add = false) {
    const layout = currentLayout();
    if (!layout) return;
    const { visible, selectable } = get();
    const pickable = Object.fromEntries(LAYERS.map((l) => [l.name, visible[l.name] && selectable[l.name] !== false])) as Record<LayerName, boolean>;
    const ids = shapesInside(layout, box, pickable);
    const next = add ? [...new Set([...get().selected, ...ids])] : ids;
    const items = selectionItems(layout, next);
    const inst = items.find((i) => i.kind === "instance")?.id ?? null;
    // Placed sub-cells inside the box are selected with the shapes, so align, distribute and move take them along.
    const inside = refsInside(layout, box);
    const refs = add ? [...new Set([...selectedRefIds(), ...inside])] : inside;
    const ref = !next.length && !inst ? refs[0] ?? null : null;
    set({ selected: next, selectedInstance: inst, selectedRef: ref, selectedRefs: refs, refsWith: next });
  },

  /**
   * Moves the selection (free shapes, wires, vias and polygons, and whole devices for any
   * device shape in it) by (dx, dy) nm on the grid as one undo step; a pin or label selected
   * alone moves by itself.
   */
  moveSelection(dx: number, dy: number) {
    const pin = get().selectedPin;
    if (pin && !get().selected.length) {
      applyEdit((l) => movePinOrLabelCore(l, pin, dx, dy), { select: "keep" });
      return;
    }
    const items = selectedItems();
    if (!items.length) return;
    applyEdit((l) => translateItems(l, items, dx, dy), { select: "keep" });
  },

  /** Selects every shape drawn on one layer (dummy fill left out), for the layer palette's menu. */
  selectLayerShapes(layer: LayerName) {
    const layout = currentLayout();
    if (!layout) return;
    const ids = layout.shapes.filter((x) => x.layer === layer && x.role !== "fill").map((x) => x.id);
    const inst = selectionItems(layout, ids).find((i) => i.kind === "instance")?.id ?? null;
    set({ selected: ids, selectedInstance: inst, selectedRef: null, selectedRefs: [], refsWith: ids, selectedPin: null });
    if (!ids.length) actions.toast(`Nothing is drawn on ${layer} in this cell.`);
  },

  /** Aligns the selected shapes and instances. */
  align(mode: AlignMode) {
    const items = selectedItems();
    applyEdit((l) => alignItems(l, items, mode), { select: "keep" });
  },

  /** Spreads the selected shapes and instances with equal gaps along x or y. */
  distribute(axis: "x" | "y") {
    const items = selectedItems();
    applyEdit((l) => distributeItems(l, items, axis), { select: "keep" });
  },

  /** Opens the Array dialog with a pitch from the selection's size and spacing. */
  openArray() {
    const layout = currentLayout();
    const items = selectedItems();
    const ref = layout && !items.some((i) => i.kind === "shape") ? get().selectedRef : null;
    if (layout && ref && layout.refs?.some((r) => r.id === ref)) {
      const p = defaultRefPitch(layout, ref);
      set({ draw: { ...get().draw, arrayOpen: true, pitchX: p.x, pitchY: p.y } });
      return;
    }
    if (!layout || !items.some((i) => i.kind === "shape")) {
      actions.toast("Select drawn shapes or a placed cell to array first (drag a box around a via or wire, or click a placed cell's outline). Device instances come from the schematic: raise their m or fingers there.");
      return;
    }
    const p = defaultArrayPitch(layout, items);
    set({ draw: { ...get().draw, arrayOpen: true, pitchX: p.x, pitchY: p.y } });
  },

  /** Copies the selected shapes into rows x columns at the Array dialog's pitch. */
  arraySelection(rows = get().draw.rows, cols = get().draw.cols, pitchX = get().draw.pitchX, pitchY = get().draw.pitchY) {
    const items = selectedItems();
    const ref = !items.some((i) => i.kind === "shape") ? get().selectedRef : null;
    if (ref) {
      let copies = 0;
      const done = applyEdit((l) => {
        const r = arrayRefCore(l, ref, rows, cols, pitchX, pitchY);
        copies = r.added.length;
        return r.layout;
      }, { select: "keep" });
      if (done) {
        set({ draw: { ...get().draw, rows, cols, pitchX, pitchY, arrayOpen: false } });
        actions.toast(`Arrayed ${ref} into ${rows} x ${cols} (${copies} cop${copies === 1 ? "y" : "ies"} added). LVS counts every copy: the schematic needs as many instances of the cell.`);
      }
      return;
    }
    let skipped = 0;
    const ok = applyEdit((l) => {
      const r = arrayItems(l, items, rows, cols, pitchX, pitchY);
      skipped = r.skippedInstances.length;
      return r;
    }, { select: "keep" });
    if (ok) {
      set({ draw: { ...get().draw, rows, cols, pitchX, pitchY, arrayOpen: false } });
      actions.toast(`Arrayed ${rows} x ${cols}.${skipped ? ` ${skipped} device instance${skipped > 1 ? "s were" : " was"} not copied: add devices in the schematic (or raise m) and regenerate.` : ""}`);
    }
  },

  grid(): number {
    const layout = currentLayout();
    return layout ? gridNm(layout) : 5;
  },

  /** A wire of the active layer's routing width from a to b (horizontal or vertical). */
  addWire(a: LayoutPt, b: LayoutPt) {
    const layout = currentLayout();
    if (!layout) return;
    const layer = get().activeLayer;
    const { ex } = layoutExtraction(layout);
    const start = ex.pieces.find((p) => p.layer === layer && a.x >= p.box.x1 && a.x <= p.box.x2 && a.y >= p.box.y1 && a.y <= p.box.y2);
    const net = start && !/^net\d+$/.test(start.net) ? start.net : "";
    layoutActions.commitRoute({ net, layer, points: [a, b] });
  },

  deleteSelected() {
    const pin = get().selectedPin;
    if (pin && !get().selected.length) {
      if (applyEdit((l) => (pin.kind === "pin" ? deletePinCore(l, pin.index) : deleteLabelCore(l, pin.index)), { select: "keep" })) set({ selectedPin: null });
      return;
    }
    const refs = selectedRefIds();
    if (refs.length && !get().selected.length) {
      if (applyEdit((l) => refs.reduce((cur, id) => (cur.refs?.some((r) => r.id === id) ? removeRefCore(cur, id) : cur), l), { select: "keep" })) set({ selectedRef: null, selectedRefs: [], refsWith: null });
      return;
    }
    const layout = currentLayout();
    const sel = get().selected;
    if (!layout || !sel.length) return;
    const region = boxOf(sel, layout);
    let next = layout;
    for (const id of sel) next = deleteLayoutShape(next, id);
    if (next === layout) return;
    putLayout(next);
    set({ selected: [], lvs: null });
    if (get().liveDrc && region) layoutActions.runDrcNow(region);
  },

  addRuler(a: LayoutPt, b: LayoutPt) {
    if (a.x === b.x && a.y === b.y) return;
    set({ rulers: [...get().rulers, { a, b }] });
  },

  clearRulers() {
    if (get().rulers.length) set({ rulers: [] });
  },

  // ---------- copy, paste, merge, chop ----------

  copySelection() {
    const layout = currentLayout();
    if (!layout) return;
    try {
      const clip = copyShapes(layout, get().selected);
      set({ clipboard: clip });
      actions.toast(`Copied ${clip.shapes.length} shape${clip.shapes.length === 1 ? "" : "s"}. Ctrl+V pastes them at the cursor.`);
    } catch (e) {
      fail(e);
    }
  },

  /** Pastes the copied shapes with their lower-left corner at `at` (or beside the originals). */
  paste(at?: LayoutPt) {
    const clip = get().clipboard;
    if (!clip) {
      actions.toast("Nothing to paste. Select shapes and copy them (Ctrl+C) first.");
      return;
    }
    const layout = currentLayout();
    if (!layout) return;
    const p = at ?? { x: layout.bbox.x2 + 10 * layout.lambda, y: layout.bbox.y1 };
    applyEdit((l) => pasteShapes(l, clip, p));
  },

  /** Copies the selected shapes beside themselves (Ctrl+D). */
  duplicateSelection() {
    const ids = get().selected;
    applyEdit((l) => {
      const off = defaultDuplicateOffset(l, ids);
      return duplicateItems(l, ids, off.dx, off.dy);
    });
  },

  /** Merges the selected overlapping or touching shapes of each layer into clean rectangles. */
  mergeSelection() {
    let n = 0;
    if (applyEdit((l) => {
      const r = mergeShapes(l, get().selected);
      n = r.merged;
      return r;
    })) actions.toast(`Merged ${n} shapes.`);
  },

  /** Cuts a box out of the selected shapes (Chop). */
  chop(box: Box) {
    applyEdit((l) => chopShapes(l, get().selected, box));
  },

  // ---------- pins and labels ----------

  setPinText(text: string) {
    set({ pinText: text });
  },

  /** Places a pin over a dragged box on the active layer, named from the Pin / Label field or the net under it. */
  addPinBox(box: Box) {
    const layout = currentLayout();
    if (!layout) return;
    const layer = get().activeLayer;
    const name = get().pinText.trim() || layerAndNetAt(layout, { x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 }, [layer]).net || "";
    if (!name) {
      actions.toast("Type the pin's name in the Pin / Label field (toolbar), then drag its box over the metal.");
      return;
    }
    if (applyEdit((l) => addPinCore(l, { name, layer, ...box }), { select: "keep" })) set({ selectedPin: { kind: "pin", index: (currentLayout()?.pins.length ?? 1) - 1 } });
  },

  /** Places a net label at a point on the active layer (a click with the Pin / Label tool). */
  addLabelAt(p: LayoutPt) {
    const layout = currentLayout();
    if (!layout) return;
    const hit = pinOrLabelAt(layout, p, 3 * layout.lambda);
    if (hit) {
      set({ selectedPin: hit, selected: [], selectedInstance: null, selectedRef: null });
      return;
    }
    const text = get().pinText.trim();
    if (!text) {
      actions.toast("Type the label's text in the Pin / Label field (toolbar), then click on the metal it names. Drag to place a pin instead.");
      return;
    }
    if (applyEdit((l) => addLabelCore(l, { text, layer: get().activeLayer, x: p.x, y: p.y }), { select: "keep" })) set({ selectedPin: { kind: "label", index: (currentLayout()?.labels.length ?? 1) - 1 } });
  },

  selectPin(sel: { kind: "pin" | "label"; index: number } | null) {
    set({ selectedPin: sel, ...(sel ? { selected: [], selectedInstance: null, selectedRef: null } : {}) });
  },

  updatePin(index: number, patch: Parameters<typeof updatePinCore>[2]) {
    applyEdit((l) => updatePinCore(l, index, patch), { select: "keep" });
  },
  updateLabel(index: number, patch: Parameters<typeof updateLabelCore>[2]) {
    applyEdit((l) => updateLabelCore(l, index, patch), { select: "keep" });
  },
  deletePin(index: number) {
    if (applyEdit((l) => deletePinCore(l, index), { select: "keep" })) set({ selectedPin: null });
  },
  deleteLabel(index: number) {
    if (applyEdit((l) => deleteLabelCore(l, index), { select: "keep" })) set({ selectedPin: null });
  },
};
