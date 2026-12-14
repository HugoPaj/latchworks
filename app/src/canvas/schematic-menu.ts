// What the schematic canvas's right-click menu offers, by what was clicked: one part, a wire,
// several parts, or empty sheet. Every item calls a store action (one undo step each).

import type { Net } from "../../../core/model/connectivity.ts";
import { freeBlockName, replaceCandidates, type AlignEdge } from "../../../core/model/edit-arrange.ts";
import type { Part, Wire } from "../../../core/model/types.ts";
import { snap } from "../../../core/model/types.ts";
import { actions, derived, useApp } from "../store.ts";
import type { MenuEntry, MenuItem } from "../ui/context-menu-logic.ts";
import { panelActions } from "../ui/panels.ts";
import type { IconName } from "../ui/Icon.tsx";
import { showInLayout } from "../ui/show-in.ts";
import { partTunables } from "../model/tuning.ts";
import { tuneActions } from "../tuning-store.ts";
import { netIntentMenu, partIntentMenu, removeNetRuleItem, selectionIntentMenu } from "./schematic-constraint-menu.ts";

export type SchematicMenuTarget =
  | { kind: "part"; part: Part }
  | { kind: "wire"; wire: Wire; net: Net | null; at: { x: number; y: number } }
  | { kind: "multi" }
  | { kind: "empty" };

export interface SchematicMenuHooks {
  /** Asks for the new block's name (a dialog), then makes it. */
  askBlockName: (initial: string, make: (name: string) => string | void) => void;
  /** Opens the in-place field to name the net at `at` (sheet coordinates); the label is placed only when the name is confirmed. */
  nameNet?: (at: { x: number; y: number }, initial: string | undefined) => void;
  /** Opens the in-place field on a part (a label's name, a passive's value). */
  editPartInline?: (partId: string) => void;
}

const D: MenuItem = { type: "divider" };

/** The point of a wire nearest `at`, on the grid: where a net label attaches. */
export function pointOnWire(w: Wire, at: { x: number; y: number }): { x: number; y: number } {
  const dx = w.x2 - w.x1;
  const dy = w.y2 - w.y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((at.x - w.x1) * dx + (at.y - w.y1) * dy) / len2));
  const x = w.x1 + t * dx;
  const y = w.y1 + t * dy;
  // Wires are drawn on the grid and straight, so snapping along the wire keeps the point on it.
  return dy === 0 ? { x: Math.max(Math.min(w.x1, w.x2), Math.min(Math.max(w.x1, w.x2), snap(x))), y: w.y1 } : dx === 0 ? { x: w.x1, y: Math.max(Math.min(w.y1, w.y2), Math.min(Math.max(w.y1, w.y2), snap(y))) } : { x: w.x1, y: w.y1 };
}

const clipboardItems = (): MenuItem[] => [
  { label: "Cut", commandId: "cut", onClick: () => actions.cut() },
  { label: "Copy", commandId: "copy", onClick: () => actions.copy() },
  { label: "Duplicate", commandId: "duplicate", onClick: () => actions.duplicate() },
  { label: "Delete", commandId: "delete", danger: true, onClick: () => actions.deleteSelection() },
];

export function alignSubmenu(count: number): MenuItem[] {
  const off = { disabled: count < 2, disabledReason: "Select two or more parts" };
  const a = (label: string, edge: AlignEdge, icon: IconName): MenuItem => ({ label, id: `align-${edge}`, icon, onClick: () => actions.alignSelection(edge), ...off });
  return [a("Left", "left", "alignLeft"), a("Centre", "hcenter", "alignHCenter"), a("Right", "right", "alignRight"), D, a("Top", "top", "alignTop"), a("Middle", "vcenter", "alignVCenter"), a("Bottom", "bottom", "alignBottom")];
}

export function schematicMenuItems(target: SchematicMenuTarget, hooks: SchematicMenuHooks): MenuEntry[] {
  const s = useApp.getState();
  const d = derived(s);
  if (target.kind === "part") {
    const { part } = target;
    const isBlock = part.kind === "block" && !!part.cell;
    const candidates = d ? replaceCandidates(part, d.env) : [];
    const blockCell = isBlock ? s.project?.cells.find((c) => c.id === part.cell) : undefined;
    return [
      { label: "Properties", id: "properties", commandId: "properties", onClick: () => panelActions.showProps(true) },
      { label: "Rotate", id: "rotate", commandId: "rotate", onClick: () => actions.transform("rotate") },
      { label: "Mirror", id: "mirror", commandId: "flip", onClick: () => actions.transform("flip") },
      D,
      isBlock && { label: "Descend", id: "descend", onClick: () => actions.descendBlock(part.cell!, part.name) },
      isBlock && {
        label: "Edit symbol",
        id: "edit-symbol",
        onClick: () => {
          actions.openCell(part.cell!);
          useApp.setState({ modal: "symbol" });
        },
        disabled: !blockCell,
        disabledReason: "The block's schematic is missing",
      },
      {
        label: "Show in layout",
        id: "show-in-layout",
        onClick: () => showInLayout({ device: part.name }),
        disabled: !(part.kind !== "pin" && part.kind !== "label" && part.kind !== "gnd" && part.kind !== "vdd" && part.kind !== "noconn"),
        disabledReason: "Only devices and blocks are drawn in the layout",
      },
      {
        label: "Replace with",
        id: "replace",
        disabled: !candidates.length,
        disabledReason: part.kind === "device" || part.kind === "res" || part.kind === "cap" || part.kind === "ind" ? "No other part connects at the same points" : "Only devices and passives can be replaced",
        submenu: candidates.map((c) => ({ label: c.label, id: `replace-${c.device ?? c.kind}`, onClick: () => actions.replacePart(part.id, c) })),
      },
      {
        label: "Tune",
        id: "tune",
        commandId: "sim-tune",
        onClick: () => tuneActions.addPart(part.id),
        disabled: !d || !partTunables(part, d.env.pdk).length,
        disabledReason: "Only devices and passives have values to tune",
      },
      partIntentMenu(part),
      D,
      ...clipboardItems(),
    ];
  }
  if (target.kind === "wire") {
    const { net } = target;
    const plotted = !!net && s.traces.includes(net.name);
    return [
      { label: "Properties", id: "properties", commandId: "properties", onClick: () => panelActions.showProps(true) },
      {
        label: "Name net…",
        id: "name-net",
        onClick: () => {
          const at = pointOnWire(target.wire, target.at);
          if (hooks.nameNet) return hooks.nameNet(at, net?.named ? net.name : undefined);
          const name = net?.named ? net.name : net?.name || undefined;
          actions.place({ kind: "label", name, x: at.x, y: at.y, rot: 0, flip: false });
          panelActions.showProps(true);
        },
        disabled: !!net?.isGround,
        disabledReason: "Ground is always named 0",
      },
      { label: "Select whole net", id: "select-net", onClick: () => net && actions.select([], net.wires), disabled: !net },
      D,
      {
        label: plotted ? "Remove from plot" : "Plot net",
        id: "plot",
        onClick: () => net && actions.toggleTrace(net.name),
        disabled: !net || net.isGround,
        disabledReason: "Ground is always 0 V",
      },
      { label: "Show in layout", id: "show-in-layout", onClick: () => net && showInLayout({ net: net.name }), disabled: !net },
      D,
      netIntentMenu(net, target.wire.id),
      removeNetRuleItem(net),
      D,
      { label: "Delete", id: "delete", commandId: "delete", danger: true, onClick: () => actions.deleteSelection() },
    ];
  }
  if (target.kind === "multi") {
    const n = s.selection.parts.length;
    return [
      { label: "Align", id: "align", submenu: alignSubmenu(n), disabled: n < 2, disabledReason: "Select two or more parts" },
      {
        label: "Distribute",
        id: "distribute",
        disabled: n < 3,
        disabledReason: "Select three or more parts",
        submenu: [
          { label: "Horizontally", id: "distribute-x", icon: "distributeX", onClick: () => actions.distributeSelection("x") },
          { label: "Vertically", id: "distribute-y", icon: "distributeY", onClick: () => actions.distributeSelection("y") },
        ],
      },
      {
        label: "Create block from selection…",
        id: "create-block",
        disabled: !n,
        disabledReason: "Select the parts to put in the block",
        onClick: () => {
          const project = useApp.getState().project;
          if (!project) return;
          hooks.askBlockName(freeBlockName(project), (name) => {
            const r = actions.createBlockFromSelection(name);
            return "error" in r ? r.error : undefined;
          });
        },
      },
      selectionIntentMenu(),
      D,
      ...clipboardItems(),
    ];
  }
  return [
    { label: "Wire", id: "wire", commandId: "wire", onClick: () => actions.setTool({ type: "wire" }) },
    { label: "Select", id: "select", shortcut: "Esc", onClick: () => actions.setTool({ type: "select" }) },
    { label: "Zoom to fit", id: "fit", commandId: "fit", onClick: () => actions.zoomTo() },
    !!s.clip && D,
    !!s.clip && { label: "Paste", id: "paste", commandId: "paste", onClick: () => actions.startPaste() },
  ];
}
