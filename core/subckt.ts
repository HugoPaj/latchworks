// External SPICE .subckt library parser & formatter.
// Pure: runs in the UI and in Node.
//
// Parses standard SPICE/ngspice .subckt files (SKY130/GF180/IHP stdcells, third-party op-amp
// macromodels, post-layout PEX extracted netlists) into structured subcircuit definitions.

export interface ParsedSubckt {
  name: string;
  ports: string[];
  /** Default subcircuit parameters declared on the .subckt header (name -> expression). */
  params: Record<string, string>;
  /** Full normalized `.subckt ... .ends` text ready for inclusion in a netlist. */
  raw: string;
}

/** Joins SPICE `+` continuation lines and strips inline `;` comments while keeping structure. */
function joinContinuations(text: string): string[] {
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of rawLines) {
    if (/^\s*\+/.test(line) && out.length > 0) {
      out[out.length - 1] += " " + line.replace(/^\s*\+/, "").trim();
    } else {
      out.push(line);
    }
  }
  return out;
}

/**
 * Parses all top-level `.subckt ... .ends` blocks in a SPICE file or snippet.
 * Handles `params:` / `PARAMS:` separators, default `key=val` parameters, and nested `.subckt`s.
 */
export function parseSpiceSubckts(text: string): ParsedSubckt[] {
  const joined = joinContinuations(text);
  const results: ParsedSubckt[] = [];
  let depth = 0;
  let currentHeader: { name: string; ports: string[]; params: Record<string, string> } | null = null;
  let currentLines: string[] = [];

  for (const line of joined) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("*")) {
      if (depth > 0) currentLines.push(line);
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (/^\.subckt\s+/i.test(trimmed)) {
      if (depth === 0) {
        // Strip trailing inline comment starting with `;` or `$ `
        const noComment = trimmed.replace(/\s+[;$].*$/, "");
        const tokens = noComment.split(/\s+/).slice(1);
        if (tokens.length >= 2) {
          const name = tokens[0];
          const ports: string[] = [];
          const params: Record<string, string> = {};
          let inParams = false;
          for (let i = 1; i < tokens.length; i++) {
            const tok = tokens[i];
            if (/^params?:$/i.test(tok)) {
              inParams = true;
              continue;
            }
            const eq = tok.indexOf("=");
            if (eq > 0) {
              inParams = true;
              params[tok.slice(0, eq)] = tok.slice(eq + 1);
            } else if (!inParams) {
              ports.push(tok);
            }
          }
          currentHeader = { name, ports, params };
          currentLines = [line];
        }
      } else {
        currentLines.push(line);
      }
      depth++;
      continue;
    }
    if (/^\.ends\b/i.test(lower)) {
      if (depth > 0) {
        currentLines.push(line);
        depth--;
        if (depth === 0 && currentHeader) {
          results.push({
            name: currentHeader.name,
            ports: currentHeader.ports,
            params: currentHeader.params,
            raw: currentLines.join("\n"),
          });
          currentHeader = null;
          currentLines = [];
        }
      }
      continue;
    }
    if (depth > 0) currentLines.push(line);
  }
  return results;
}

/**
 * Evaluates a design variable / parameter dictionary (with dependency order & SI suffixes like `1u`, `10k`, `2*wn`).
 * Returns numeric values for every variable that resolves cleanly, plus any error message for circular/bad expressions.
 */
export function resolveDesignVars(
  vars: Record<string, string>,
  evalFn: (expr: string, env: Record<string, number>) => number,
): { values: Record<string, number>; errors: Record<string, string> } {
  const values: Record<string, number> = {};
  const errors: Record<string, string> = {};
  const keys = Object.keys(vars);
  // Normalize SI suffixes on numeric literals inside an expression (e.g. `2 * 1.5u` -> `2 * 1.5e-6`).
  const expandSi = (s: string) =>
    s.replace(/(?<![A-Za-z0-9_])(\d+(?:\.\d+)?|\.\d+)(meg|t|g|k|m|u|µ|n|p|f|a)(?![A-Za-z0-9_])/gi, (_, num: string, suf: string) => {
      const map: Record<string, string> = {
        t: "e12",
        g: "e9",
        meg: "e6",
        k: "e3",
        m: "e-3",
        u: "e-6",
        "µ": "e-6",
        n: "e-9",
        p: "e-12",
        f: "e-15",
        a: "e-18",
      };
      return `${num}${map[suf.toLowerCase()] ?? ""}`;
    });

  // Topological / fixed-point pass so `wp = 2 * wn` works regardless of declaration order.
  const remaining = new Set(keys);
  for (let pass = 0; pass <= keys.length && remaining.size > 0; pass++) {
    let progressed = false;
    for (const k of [...remaining]) {
      const raw = (vars[k] ?? "").trim();
      if (!raw) {
        remaining.delete(k);
        continue;
      }
      try {
        const v = evalFn(expandSi(raw), values);
        if (Number.isFinite(v)) {
          values[k] = v;
          values[k.toLowerCase()] = v;
          remaining.delete(k);
          progressed = true;
        }
      } catch {
        // Wait for dependencies on another pass.
      }
    }
    if (!progressed) break;
  }
  for (const k of remaining) {
    try {
      const v = evalFn(expandSi(vars[k]), values);
      if (!Number.isFinite(v)) errors[k] = `Variable "${k}" does not evaluate to a finite number.`;
      else values[k] = v;
    } catch (e) {
      errors[k] = `${k}: ${(e as Error).message}`;
    }
  }
  return { values, errors };
}

/** Evaluates a single parameter expression string (supporting SI suffixes and design variables). */
export function evalParamExpr(
  expr: string,
  vars: Record<string, number>,
  evalFn: (expr: string, env: Record<string, number>) => number,
): number {
  // SPICE writes an expression in braces ({w*2}) or quotes ('w*2'); the value is the same.
  let body = expr.trim();
  const wrapped = /^\{([^{}]*)\}$/.exec(body) ?? /^'([^']*)'$/.exec(body);
  if (wrapped) body = wrapped[1].trim();
  const expanded = body.replace(/(?<![A-Za-z0-9_])(\d+(?:\.\d+)?|\.\d+)(meg|t|g|k|m|u|µ|n|p|f|a)(?![A-Za-z0-9_])/gi, (_, num: string, suf: string) => {
    const map: Record<string, string> = {
      t: "e12", g: "e9", meg: "e6", k: "e3", m: "e-3", u: "e-6", "µ": "e-6", n: "e-9", p: "e-12", f: "e-15", a: "e-18",
    };
    return `${num}${map[suf.toLowerCase()] ?? ""}`;
  });
  return evalFn(expanded, vars);
}
