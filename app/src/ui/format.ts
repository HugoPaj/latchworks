// Engineering notation: "5 ns", "1.8 V", and parsing of "5n", "100p", "1.8".

const PREFIXES: [number, string][] = [[1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"]];

export function eng(v: number, unit = "", digits = 4): string {
  if (v === 0 || !Number.isFinite(v)) return `0${unit ? " " + unit : ""}`;
  const a = Math.abs(v);
  const [scale, prefix] = PREFIXES.find(([s]) => a >= s * 0.9999) ?? PREFIXES[PREFIXES.length - 1];
  return `${Number((v / scale).toPrecision(digits))}${unit || prefix ? " " : ""}${prefix}${unit}`;
}

const SUFFIX: Record<string, number> = { g: 1e9, meg: 1e6, k: 1e3, m: 1e-3, u: 1e-6, "µ": 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 };

/** Accepts "5n", "5 ns", "100p", "1.8", "1.8V", "2e-9". Returns null when it is not a number. */
export function parseEng(text: string): number | null {
  const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(meg|[gkmuµnpf])?\s*([a-zΩ]*)\s*$/i.exec(text.replace(",", "."));
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  // "M" alone is ambiguous in SPICE, so a bare "M" or "m" is milli and "meg" is mega. A
  // capital M before a unit ("1 MHz", "2 MΩ") is mega, as eng() writes it.
  const mega = m[2] === "M" && m[3] !== "";
  const suffix = m[2] ? (mega || m[2].toLowerCase() === "meg" ? "meg" : m[2] === "µ" ? "µ" : m[2].toLowerCase()) : "";
  return suffix ? n * SUFFIX[suffix] : n;
}
