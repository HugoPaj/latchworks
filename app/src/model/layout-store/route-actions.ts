// Routing actions: the route modes and snapping, the assisted router, differential pairs, buses,
// symmetric routes and shields, and Mark Net.
// Composed into `layoutActions` in model/layout-store.ts; import them from there, never from this file.

import { addShielding, applyRouteSegments, assistRoute, markNet, mirrorRouteSegments, partnerNetOf, partnerNets, routeBus, routeDiffPair, symmetryAxisOf, type SymmetryConstraint, routingStack, type LayerName, type RouteSegmentOptions } from "../../../../core/layout.ts";
import { actions } from "../../store.ts";
import { type LayoutPt, MARK_COLORS, ROUTE_MODES, type RouteMode, type SnapMode, get, set } from "./state.ts";
import { currentLayout } from "./project-sync.ts";
import { layoutExtraction } from "./worker-sync.ts";
import { applyEdit, fail, layerAndNetAt } from "./helpers.ts";
import { layoutActions } from "../layout-store.ts";

export const routeActions = {
  // ---------- routing modes, snapping ----------

  setRouteMode(mode: RouteMode) {
    set({ routeMode: mode, tool: "route", draft: [] });
  },
  /** The next routing mode, round the list (ribbon). */
  cycleRouteMode() {
    const i = ROUTE_MODES.findIndex(([m]) => m === get().routeMode);
    layoutActions.setRouteMode(ROUTE_MODES[(i + 1) % ROUTE_MODES.length][0]);
  },
  /** Routes on the `index`-th metal of the package's stack (0 = metal 1), as keys 1–7 do. */
  setStackMetal(index: number) {
    const layout = currentLayout();
    const stack = layout ? routingStack(layout) : [];
    const layer = stack[index];
    if (!layer) {
      set({ error: `This PDK has ${stack.length || "no"} routing metal${stack.length === 1 ? "" : "s"}; pick one of metal 1 to ${stack.length || 1}.` });
      return;
    }
    layoutActions.setActiveLayer(layer);
  },
  setBusNets(text: string) {
    set({ busNets: text });
  },
  setShieldNet(net: string) {
    set({ shieldNet: net.trim() });
  },
  toggleSnap(mode: SnapMode) {
    set({ snap: { ...get().snap, [mode]: !get().snap[mode] } });
  },
  setDrd(on: boolean) {
    set({ drd: on });
  },
  setEip(on: boolean) {
    set({ eip: on });
  },
  setRenderer(r: "auto" | "canvas") {
    set({ renderer: r });
  },

  /** Routes `net` from `from` to `to` with the A* router and commits it as one undo step, or says why it cannot. */
  assistedRoute(from: LayoutPt, to: LayoutPt, net?: string): boolean {
    const layout = currentLayout();
    if (!layout) return false;
    const start = layerAndNetAt(layout, from), end = layerAndNetAt(layout, to);
    const name = net || start.net || end.net || "";
    const r = assistRoute(layout, { net: name, from, to, startLayer: start.layer ?? get().activeLayer, endLayer: end.layer ?? get().activeLayer });
    if (!r.ok) {
      fail(new Error(r.message));
      return false;
    }
    applyEdit((l) => applyRouteSegments(l, r.segments), { select: "keep" });
    actions.toast(r.message);
    return true;
  },

  /**
   * Draws the analog route modes along a centre line: a differential pair (the net at the start
   * and its partner from the constraints), a bus (the Bus field's nets), or a route with its
   * mirror image on the partner net (Symmetric). One undo step.
   */
  routeAlong(points: LayoutPt[], layer: LayerName = get().activeLayer, startNet = "", startLayer?: LayerName) {
    const layout = currentLayout();
    if (!layout || points.length < 2) return;
    const mode = get().routeMode;
    try {
      if (mode === "diffpair") {
        const net = startNet || layerAndNetAt(layout, points[0]).net || "";
        const partner = net ? partnerNetOf(layout, net) : undefined;
        if (!net || !partner) throw new Error(`Start the pair on a wire of one of its nets${net ? ` (${net} has no partner)` : ""}: give it a net constraint with the diff-pair role and its partner net (Inspector, Constraints).`);
        const dp = routeDiffPair(layout, { netA: net, netB: partner, points, layer, ...(startLayer && startLayer !== layer ? { startLayer } : {}) });
        applyEdit((l) => applyRouteSegments(l, dp.segments), { select: "keep" });
        actions.toast(`Routed ${net} / ${partner} as a pair, ${(dp.pitch / 1000).toFixed(3)} µm apart${dp.mismatchNm ? `; ${(dp.mismatchNm / 1000).toFixed(3)} µm length mismatch from the turns` : ", lengths matched"}.`);
      } else if (mode === "bus") {
        const nets = get().busNets.split(/[\s,]+/).filter(Boolean);
        const bus = routeBus(layout, { nets, points, layer });
        applyEdit((l) => applyRouteSegments(l, bus.segments), { select: "keep" });
        actions.toast(`Routed a ${nets.length}-net bus at a ${(bus.pitch / 1000).toFixed(3)} µm pitch.`);
      }
    } catch (e) {
      fail(e);
    }
  },

  /** Commits a hand-drawn route and, in Symmetric mode, its mirror image on the partner net. */
  commitSymmetric(segments: RouteSegmentOptions[]) {
    const layout = currentLayout();
    if (!layout || !segments.length) return;
    const sym = (layout.layoutConstraints ?? []).find((c): c is SymmetryConstraint => c.kind === "symmetry");
    if (!sym) {
      fail(new Error("Symmetric routing mirrors across a symmetry constraint's axis. Add one (Inspector, Constraints, Symmetry) with the device pairs, then route one side."));
      return;
    }
    try {
      const axis = symmetryAxisOf(layout, sym);
      const mirrored = mirrorRouteSegments(segments, axis, partnerNets(layout, sym));
      applyEdit((l) => applyRouteSegments(l, [...segments, ...mirrored]), { select: "keep" });
      actions.toast(`Routed ${segments[0].net || "the net"} and its mirror image ${mirrored[0].net || ""} across the ${sym.axis} axis.`);
    } catch (e) {
      fail(e);
    }
  },

  /** Shields the net of the wire under a point with the shield net (Shield mode). */
  shieldAt(p: LayoutPt) {
    const layout = currentLayout();
    if (!layout) return;
    const { net } = layerAndNetAt(layout, p);
    const nc = (layout.layoutConstraints ?? []).find((c) => c.kind === "net" && c.net === net);
    const shieldNet = (nc && nc.kind === "net" ? nc.shieldNet : undefined) || get().shieldNet;
    let message = "";
    const ok = applyEdit((l) => {
      const r = addShielding(l, { net: net ?? "", shieldNet, coaxial: false });
      message = r.message;
      return r;
    });
    if (ok) actions.toast(message);
  },

  // ---------- mark net ----------

  /** Marks the net under a point (Shift keeps the others marked); clicking a marked net unmarks it. */
  markNetAt(p: LayoutPt, add = false) {
    const layout = currentLayout();
    if (!layout) return;
    const m = markNet(layout, p, layoutExtraction(layout).ex);
    if (!m) {
      if (!add) set({ marked: [] });
      return;
    }
    layoutActions.markNetByName(m.net, add);
    if (m.open) actions.toast(`${m.net} is open: ${m.islands.length} separate pieces carry its name (dashed). Connect them.`);
    else if (m.shortedWith.length) actions.toast(`${m.net} is shorted to ${m.shortedWith.join(", ")}: the marked geometry joins them.`);
  },

  markNetByName(net: string, add = false) {
    const cur = get().marked;
    if (cur.some((m) => m.net === net)) {
      set({ marked: cur.filter((m) => m.net !== net) });
      return;
    }
    const keep = add ? cur : [];
    const used = new Set(keep.map((m) => m.color));
    const color = MARK_COLORS.find((c) => !used.has(c)) ?? MARK_COLORS[keep.length % MARK_COLORS.length];
    set({ marked: [...keep, { net, color }] });
  },

  clearMarkedNets() {
    if (get().marked.length) set({ marked: [] });
  },
};
