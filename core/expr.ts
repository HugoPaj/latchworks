// Tiny arithmetic evaluator used by PDK device templates, e.g.
// "int((nf+1)/2) * w/nf * 0.29". No access to anything but the given variables.

const FUNCS: Record<string, (...a: number[]) => number> = {
  int: Math.trunc,
  floor: Math.floor,
  ceil: Math.ceil,
  min: Math.min,
  max: Math.max,
  abs: Math.abs,
  sqrt: Math.sqrt,
  exp: Math.exp,
  ln: Math.log,
  log10: Math.log10,
  pow: Math.pow,
  /** A voltage ratio in decibels. */
  db: (x) => 20 * Math.log10(Math.abs(x)),
};

export function evalExpr(src: string, vars: Record<string, number>): number {
  const tokens = src.match(/\s*(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+|[A-Za-z_][A-Za-z_0-9]*|[-+*/(),])/gy);
  if (!tokens || tokens.join("").length !== src.length) {
    throw new Error(`Cannot parse expression: ${src}`);
  }
  const t = tokens.map((s) => s.trim());
  let i = 0;

  const peek = () => t[i];
  const eat = (s: string) => {
    if (t[i] !== s) throw new Error(`Expected "${s}" in expression: ${src}`);
    i++;
  };

  function primary(): number {
    const tok = t[i++];
    if (tok === undefined) throw new Error(`Unexpected end of expression: ${src}`);
    if (tok === "(") {
      const v = sum();
      eat(")");
      return v;
    }
    if (tok === "-") return -primary();
    if (tok === "+") return primary();
    if (/^[\d.]/.test(tok)) return Number(tok);
    if (/^[A-Za-z_]/.test(tok)) {
      if (peek() === "(") {
        const fn = FUNCS[tok];
        if (!fn) throw new Error(`Unknown function "${tok}" in expression: ${src}`);
        i++;
        const args: number[] = [];
        if (peek() !== ")") {
          args.push(sum());
          while (peek() === ",") {
            i++;
            args.push(sum());
          }
        }
        eat(")");
        return fn(...args);
      }
      if (!(tok in vars)) throw new Error(`Unknown name "${tok}" in expression: ${src}`);
      return vars[tok];
    }
    throw new Error(`Unexpected "${tok}" in expression: ${src}`);
  }

  function product(): number {
    let v = primary();
    while (peek() === "*" || peek() === "/") {
      const op = t[i++];
      const r = primary();
      v = op === "*" ? v * r : v / r;
    }
    return v;
  }

  function sum(): number {
    let v = product();
    while (peek() === "+" || peek() === "-") {
      const op = t[i++];
      const r = product();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  }

  const result = sum();
  if (i !== t.length) throw new Error(`Unexpected "${t[i]}" in expression: ${src}`);
  if (!Number.isFinite(result)) throw new Error(`Expression is not finite: ${src}`);
  return result;
}

/** Format a number for a SPICE line: at most 6 significant digits, no trailing zeros. */
export function fmt(v: number): string {
  return String(Number(v.toPrecision(6)));
}
