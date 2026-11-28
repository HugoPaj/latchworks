// Parser for ngspice binary raw files (real plots, and complex ones from AC analysis).

export interface Plot {
  title: string;
  name: string;
  variables: { name: string; type: string }[];
  points: number;
  /** One Float64Array per variable, in the order of `variables`. For complex plots, the real parts. */
  data: Float64Array[];
  /** Imaginary parts, present only for complex plots (AC analysis). */
  imag?: Float64Array[];
}

export function parseRaw(buf: Buffer): Plot[] {
  const plots: Plot[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const marker = buf.indexOf("Binary:\n", pos, "latin1");
    if (marker < 0) break;
    const header = buf.toString("latin1", pos, marker).split(/\r?\n/);
    const field = (key: string) => {
      const line = header.find((l) => l.startsWith(key + ":"));
      return line ? line.slice(key.length + 1).trim() : "";
    };
    const flags = field("Flags");
    const complex = /\bcomplex\b/.test(flags);
    if (!complex && !/\breal\b/.test(flags)) throw new Error(`Unsupported raw file flags: ${flags}`);
    const width = complex ? 16 : 8;
    const nVars = Number(field("No. Variables"));
    const nPoints = Number(field("No. Points"));
    const varStart = header.findIndex((l) => l.startsWith("Variables:"));
    const variables = header.slice(varStart + 1, varStart + 1 + nVars).map((l) => {
      const [, name, type] = l.trim().split(/\s+/);
      return { name: name.toLowerCase(), type };
    });
    const start = marker + "Binary:\n".length;
    const end = start + nVars * nPoints * width;
    if (end > buf.length) throw new Error("Raw file is truncated");
    const data = variables.map(() => new Float64Array(nPoints));
    const imag = complex ? variables.map(() => new Float64Array(nPoints)) : undefined;
    let off = start;
    for (let p = 0; p < nPoints; p++) {
      for (let v = 0; v < nVars; v++, off += width) {
        data[v][p] = buf.readDoubleLE(off);
        if (imag) imag[v][p] = buf.readDoubleLE(off + 8);
      }
    }
    plots.push({ title: field("Title"), name: field("Plotname"), variables, points: nPoints, data, ...(imag ? { imag } : {}) });
    pos = end;
  }
  if (plots.length === 0) throw new Error("No plots found in raw file");
  return plots;
}

export function trace(plot: Plot, name: string): Float64Array {
  const want = name.toLowerCase();
  const idx = plot.variables.findIndex((v) => v.name === want || v.name === `v(${want})`);
  if (idx < 0) {
    throw new Error(`No trace "${name}" in plot (have: ${plot.variables.map((v) => v.name).join(", ")})`);
  }
  return plot.data[idx];
}
