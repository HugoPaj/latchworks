// Editing a part's name or value in place on the sheet: what a double-click on a net label, a pin
// or an ideal passive (or Name net… on a wire) edits, the text it starts from, and the change a
// typed text makes. Pure, so the canvas and the tests share it.
//   node --test test/schematic-inline.test.ts   (in app/)

import { eng, parseEng } from "../../../core/format.ts";
import { PASSIVE_DEFAULT } from "../../../core/model/symbols.ts";
import { cleanName, type Part, type PartKind } from "../../../core/model/types.ts";

export type InlineKind = "net" | "pin" | "value";

export interface InlineConfig {
  kind: InlineKind;
  /** The text the field opens with (selected, so typing replaces it). */
  initial: string;
  placeholder: string;
  /** Accessible name of the field. */
  label: string;
}

const PASSIVES = new Set<PartKind>(["res", "cap", "ind"]);
const UNIT: Record<"res" | "cap" | "ind", string> = { res: "Ω", cap: "F", ind: "H" };

/** "1k", "10p", "2.2n": a value in engineering notation without spaces or a unit. */
export function compactEng(v: number): string {
  return eng(v).replace(/\s+/g, "");
}

/** What a double-click edits in place on this part, or null when it opens Properties instead. */
export function inlineEditFor(part: Pick<Part, "kind" | "name" | "value" | "valueExpr">): InlineConfig | null {
  if (part.kind === "label") return { kind: "net", initial: part.name, placeholder: "net name", label: "Net name" };
  if (part.kind === "pin") return { kind: "pin", initial: part.name, placeholder: "pin name", label: "Pin name" };
  if (PASSIVES.has(part.kind)) {
    const k = part.kind as "res" | "cap" | "ind";
    const expr = part.valueExpr?.trim();
    return { kind: "value", initial: expr || compactEng(part.value ?? PASSIVE_DEFAULT[k]), placeholder: `e.g. ${compactEng(PASSIVE_DEFAULT[k])}`, label: `Value (${UNIT[k]})` };
  }
  return null;
}

/** The field for naming a net from a wire (Name net…): the net's name when it has one. */
export function netNameConfig(initial: string | undefined): InlineConfig {
  return { kind: "net", initial: initial ?? "", placeholder: "net name", label: "Net name" };
}

export type InlineResult = { patch: Partial<Part> } | { unchanged: true } | { error: string };

/** The change `text` makes to a part edited as `cfg`, or why it cannot be taken. */
export function inlinePatch(cfg: InlineConfig, text: string): InlineResult {
  const t = text.trim();
  if (cfg.kind === "net" || cfg.kind === "pin") {
    const name = cleanName(t);
    if (!name) return { error: cfg.kind === "net" ? "Type a net name: letters, digits and _." : "Type a pin name: letters, digits and _." };
    if (name === cleanName(cfg.initial) && cfg.initial !== "") return { unchanged: true };
    return { patch: { name } };
  }
  if (t === cfg.initial.trim()) return { unchanged: true };
  const v = parseEng(t);
  if (v === null || !Number.isFinite(v) || v <= 0) return { error: "Type a positive value, such as 1k, 10p or 2.2n." };
  return { patch: { value: v, valueExpr: undefined } };
}
