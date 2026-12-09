// What the layout canvas's right-click menu offers, by what was clicked: a device, several items,
// a shape, a placed cell, a pin or label, a DRC marker, or empty space. A read-only view (a
// foundry macro, Compare) gets the view actions only. Every edit is a layout store action (one
// undo step each).

import { LAYER, routingStack, type DrcViolation, type LayerName, type LayoutCell } from "../../../core/layout.ts";
import { layerTitle } from "../../../core/layout-gds.ts";
import { freeConstraintId } from "../../../core/layout-constraints.ts";
import { selectionItems } from "../../../core/layout-edit.ts";
import { drcWaiverActions } from "../model/drc-waivers-store.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { layoutXlActions } from "../model/layout-xl-store.ts";
import { actions, currentCell, derived, useApp } from "../store.ts";
import type { MenuEntry, MenuItem } from "../ui/context-menu-logic.ts";
import { copyText, showInSchematic } from "../ui/show-in.ts";

export type LayoutMenuTarget =
  | { kind: "device"; id: string; net: string | null }
  | { kind: "multi" }
  | { kind: "shape"; id: string; layer: LayerName; net: string | null }
  | { kind: "ref"; id: string }
  | { kind: "pin"; pin: { kind: "pin" | "label"; index: number }; net: string | null }
  | { kind: "drc"; violation: DrcViolation }
  | { kind: "empty" };

export interface LayoutMenuContext {
  layout: LayoutCell;
  /** Where it was clicked, in nm. */
  at: { x: number; y: number };
  readOnly: boolean;
}

const D: MenuItem = { type: "divider" };
type Maybe = MenuEntry;

const autoNet = (n: string | null) => (n && !/^net\d+$/.test(n) ? n : null);

/** The devices among the selection (shapes of a device count as the device). */
export function selectedDevices(layout: LayoutCell): string[] {
  const s = useLayout.getState();
  const items = selectionItems(layout, s.selected, s.selectedInstance ? [s.selectedInstance] : []);
  return [...new Set(items.filter((i) => i.kind === "instance").map((i) => i.id))];
}

function markNet(ctx: LayoutMenuContext, net: string | null): MenuItem {
  return { label: "Mark net", id: "mark-net", commandId: "lay-marknet", onClick: () => (net ? layoutActions.markNetByName(net) : layoutActions.markNetAt(ctx.at, false)) };
}

function viewItems(): Maybe[] {
  const ratsnest = useLayout.getState().showRatsnest;
  return [
    { label: "Zoom to fit", id: "fit", shortcut: "F", onClick: () => layoutActions.zoomTo() },
    { label: "Ratsnest", id: "ratsnest", checked: ratsnest, onClick: () => layoutActions.setShowRatsnest(!ratsnest) },
  ];
}

function transformItems(): Maybe[] {
  return [
    { label: "Rotate", id: "rotate", shortcut: "R", onClick: () => layoutActions.rotateInstance() },
    { label: "Flip horizontal", id: "flip-h", shortcut: "H", onClick: () => layoutActions.flipInstance(undefined, "x") },
    { label: "Flip vertical", id: "flip-v", shortcut: "Shift+H", onClick: () => layoutActions.flipInstance(undefined, "y") },
  ];
}

function clipboardItems(): Maybe[] {
  return [
    { label: "Copy", id: "copy", shortcut: "Ctrl+C", onClick: () => layoutActions.copySelection() },
    { label: "Duplicate", id: "duplicate", shortcut: "Ctrl+D", onClick: () => layoutActions.duplicateSelection() },
    { label: "Delete", id: "delete", shortcut: "Del", danger: true, onClick: () => layoutActions.deleteSelected() },
  ];
}

function alignSubmenu(): MenuItem[] {
  const a = (label: string, mode: Parameters<typeof layoutActions.align>[0], icon: string): MenuItem => ({ label, id: `align-${mode}`, icon: icon as never, onClick: () => layoutActions.align(mode) });
  return [
    a("Left", "left", "alignLeft"),
    a("Centre", "hcenter", "alignHCenter"),
    a("Right", "right", "alignRight"),
    D,
    a("Top", "top", "alignTop"),
    a("Middle", "vcenter", "alignVCenter"),
    a("Bottom", "bottom", "alignBottom"),
    D,
    { label: "Distribute horizontally", id: "distribute-x", icon: "distributeX", onClick: () => layoutActions.distribute("x") },
    { label: "Distribute vertically", id: "distribute-y", icon: "distributeY", onClick: () => layoutActions.distribute("y") },
  ];
}

/** The metals a routed shape can move to; other layers keep theirs (the Inspector edits them). */
function layerSubmenu(ctx: LayoutMenuContext, id: string, layer: LayerName): MenuItem {
  const pdk = derived()?.env.pdk;
  const metals = LAYER[layer].kind === "metal" ? routingStack(ctx.layout) : [];
  return {
    label: "Change layer",
    id: "change-layer",
    disabled: !metals.length,
    disabledReason: "Only metal moves between layers here; the Inspector (Q) edits other shapes",
    submenu: metals.map((m) => ({ label: layerTitle(pdk, m), id: `layer-${m}`, checked: m === layer, onClick: () => m !== layer && layoutXlActions.editShape(id, { layer: m }) })),
  };
}

export function layoutMenuItems(target: LayoutMenuTarget, ctx: LayoutMenuContext): Maybe[] {
  const { at, readOnly, layout } = ctx;
  const clip = !!useLayout.getState().clipboard;

  if (readOnly) {
    const net = target.kind === "shape" || target.kind === "device" || target.kind === "pin" ? target.net : null;
    return [
      ...viewItems().slice(0, 1),
      target.kind !== "empty" && target.kind !== "drc" && markNet(ctx, net),
      autoNet(net) && { label: "Copy net name", id: "copy-net", onClick: () => void copyText(net!, "Net name copied") },
    ];
  }

  switch (target.kind) {
    case "drc": {
      const v = target.violation;
      return [
        { label: "Zoom to", id: "drc-zoom", onClick: () => layoutActions.zoomTo(v.bbox) },
        {
          label: "Why",
          id: "drc-why",
          onClick: () => {
            layoutActions.hoverViolation(v.id);
            layoutActions.openDrawer("drc");
            actions.toast(`${v.message} ${v.fix}`);
          },
        },
        { label: "Copy message", id: "drc-copy", onClick: () => void copyText(`${v.rule} (${v.layer}): ${v.message} ${v.fix}`, "Finding copied") },
        D,
        { label: "Waive", id: "drc-waive", onClick: () => drcWaiverActions.waive([v]) },
        D,
        markNet(ctx, null),
      ];
    }
    case "device": {
      const devices = selectedDevices(layout);
      return [
        { label: "Inspect", id: "inspect", shortcut: "Q", onClick: () => layoutXlActions.toggleInspector(true) },
        { label: "Show in schematic", id: "show-in-schematic", onClick: () => showInSchematic({ device: target.id }) },
        markNet(ctx, autoNet(target.net)),
        D,
        ...transformItems(),
        devices.length === 2 && { label: `Abut ${devices[1]} to ${devices[0]}`, id: "abut", onClick: () => layoutXlActions.abut(devices[0], devices[1]) },
        { label: "Add body tap", id: "body-tap", onClick: () => layoutActions.placeTap(at) },
        D,
        ...clipboardItems(),
      ];
    }
    case "ref":
      return [
        { label: "Inspect", id: "inspect", shortcut: "Q", onClick: () => layoutXlActions.toggleInspector(true) },
        { label: "Descend", id: "descend", shortcut: "X", onClick: () => layoutActions.descend() },
        D,
        ...transformItems(),
        { label: "Array…", id: "array", onClick: () => layoutActions.openArray() },
        D,
        ...clipboardItems(),
      ];
    case "pin": {
      const p = target.pin;
      return [
        { label: "Inspect", id: "inspect", shortcut: "Q", onClick: () => (layoutActions.selectPin(p), layoutXlActions.toggleInspector(true)) },
        markNet(ctx, autoNet(target.net)),
        target.net && { label: "Show in schematic", id: "show-in-schematic", onClick: () => showInSchematic({ net: target.net }) },
        D,
        { label: p.kind === "pin" ? "Delete pin" : "Delete label", id: "delete", danger: true, onClick: () => (p.kind === "pin" ? layoutActions.deletePin(p.index) : layoutActions.deleteLabel(p.index)) },
      ];
    }
    case "shape": {
      const net = autoNet(target.net);
      const s = useLayout.getState();
      const many = s.selected.length > 1;
      return [
        { label: "Inspect", id: "inspect", shortcut: "Q", onClick: () => layoutXlActions.toggleInspector(true) },
        markNet(ctx, net),
        net && { label: "Show in schematic", id: "show-in-schematic", onClick: () => showInSchematic({ net }) },
        D,
        layerSubmenu(ctx, target.id, target.layer),
        many && { label: "Merge", id: "merge", shortcut: "Shift+M", onClick: () => layoutActions.mergeSelection() },
        { label: "Place via here", id: "place-via", onClick: () => layoutActions.placeVia(at) },
        net && { label: `Shield ${net}`, id: "shield", onClick: () => layoutActions.shieldAt(at) },
        net && { label: `Delete routes of ${net}`, id: "delete-net-routes", danger: true, onClick: () => layoutActions.deleteNetRoutes(net) },
        D,
        ...clipboardItems(),
      ];
    }
    case "multi": {
      const devices = selectedDevices(layout);
      const cell = currentCell(useApp.getState());
      return [
        { label: "Align", id: "align", submenu: alignSubmenu() },
        { label: "Array…", id: "array", onClick: () => layoutActions.openArray() },
        { label: "Merge", id: "merge", shortcut: "Shift+M", onClick: () => layoutActions.mergeSelection() },
        devices.length === 2 && { label: `Abut ${devices[1]} to ${devices[0]}`, id: "abut", onClick: () => layoutXlActions.abut(devices[0], devices[1]) },
        {
          label: "Add matched group",
          id: "matched-group",
          disabled: devices.length < 2,
          disabledReason: "Select two or more devices",
          onClick: () => {
            layoutXlActions.upsertConstraint({ id: freeConstraintId(cell?.layoutConstraints, "matched-group"), kind: "matched-group", devices, pattern: "common-centroid-1d" });
            layoutXlActions.toggleInspector(true);
            actions.toast(`Matched group of ${devices.join(", ")} added. Apply it in the Inspector to redraw them as one modgen.`);
          },
        },
        D,
        ...clipboardItems(),
      ];
    }
    case "empty":
      return [
        { label: "Route", id: "route", shortcut: "W", onClick: () => layoutActions.setTool("route") },
        { label: "Select", id: "select", shortcut: "V", onClick: () => layoutActions.setTool("select") },
        clip && { label: "Paste", id: "paste", shortcut: "Ctrl+V", onClick: () => layoutActions.paste(at) },
        D,
        { label: "Place via here", id: "place-via", onClick: () => layoutActions.placeVia(at) },
        { label: "Place tap here", id: "place-tap", onClick: () => layoutActions.placeTap(at) },
        { label: "Add body taps", id: "body-taps", onClick: () => layoutActions.addBodyTaps() },
        D,
        ...viewItems(),
      ];
  }
}
