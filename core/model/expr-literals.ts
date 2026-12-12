// The number stored beside a design-variable expression, kept equal to what the expression gives.
//
// A device parameter written as an expression (`paramExprs.w = "win"`), a passive value
// (`valueExpr`) and a DC source level (`dcExpr`) each keep a plain number too (`params.w`,
// `value`, the DC wave's `v`). The netlist evaluates the expression; everything that reads the
// number (exports, migration, labels, size checks, other programs reading the cell file) must
// see the same value, so every edit and every save brings the number up to date here.

import { evalExpr } from "../expr.ts";
import { evalParamExpr, resolveDesignVars } from "../subckt.ts";
import type { Cell, Part, Project } from "./types.ts";

/** A value as stored: 12 significant digits, so 0.1 + 0.2 is saved as 0.3. */
const tidy = (v: number) => Number(v.toPrecision(12));

function evaluate(expr: string | undefined, vars: Record<string, number>): number | null {
  const e = expr?.trim();
  if (!e) return null;
  try {
    const v = evalParamExpr(e, vars, evalExpr);
    return Number.isFinite(v) ? tidy(v) : null;
  } catch {
    // Left as it was: the design checks report the expression.
    return null;
  }
}

/** The part with its stored numbers matching its expressions; the same object when they already do. */
export function partWithEvaluatedLiterals(part: Part, vars: Record<string, number>): Part {
  let out: Part | null = null;
  const edit = () => (out ??= { ...part });
  if (part.paramExprs) {
    let params: Record<string, number> | null = null;
    for (const [k, e] of Object.entries(part.paramExprs)) {
      const v = evaluate(e, vars);
      if (v !== null && part.params?.[k] !== v) (params ??= { ...(part.params ?? {}) })[k] = v;
    }
    if (params) edit().params = params;
  }
  if (part.valueExpr) {
    const v = evaluate(part.valueExpr, vars);
    if (v !== null && part.value !== v) edit().value = v;
  }
  if (part.dcExpr && part.wave?.type === "dc") {
    const v = evaluate(part.dcExpr, vars);
    if (v !== null && part.wave.v !== v) edit().wave = { type: "dc", v };
  }
  return out ?? part;
}

/** The cell with every part's stored numbers matching its expressions, over the project's and the cell's variables. */
export function cellWithEvaluatedLiterals(cell: Cell, projectParams?: Record<string, string>): Cell {
  if (!cell.parts.some((p) => p.paramExprs || p.valueExpr || p.dcExpr)) return cell;
  const vars = resolveDesignVars({ ...(projectParams ?? {}), ...(cell.params ?? {}) }, evalExpr).values;
  let changed = false;
  const parts = cell.parts.map((p) => {
    const n = partWithEvaluatedLiterals(p, vars);
    if (n !== p) changed = true;
    return n;
  });
  return changed ? { ...cell, parts } : cell;
}

/**
 * The project with every cell's stored numbers matching its expressions (a cell placed as a
 * block takes its own variables' values: the ones it simulates with on its own). The same
 * object when nothing changes, so callers can compare by identity.
 */
export function withEvaluatedLiterals(project: Project): Project {
  let changed = false;
  const cells = project.cells.map((c) => {
    const n = cellWithEvaluatedLiterals(c, project.params);
    if (n !== c) changed = true;
    return n;
  });
  return changed ? { ...project, cells } : project;
}
