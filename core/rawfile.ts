// Parser for ngspice binary raw files (real plots, and complex ones from AC analysis).
//
// Two ways in: `parseRaw` turns a whole file held in memory into plots, and
// `scanRawFile` + `readRawColumns` read a file on disk without loading it, taking only
// the columns that are asked for. Values are copied as the 8 bytes ngspice wrote; nothing
// is rounded on the way.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";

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

/** Where a plot's numbers are in the file, and what they are. */
export interface PlotInfo {
  title: string;
  name: string;
  variables: { name: string; type: string }[];
  points: number;
  complex: boolean;
  /** Byte offset of the first value. */
  start: number;
  /** True when ngspice had not finished the plot: the point count comes from the file size. */
  partial: boolean;
}

const MARKER = "Binary:\n";

/**
 * Reads one plot header. `text` is the file from `pos` up to the marker; `available` is
 * the number of bytes after the marker. ngspice writes "No. Points: 0" first and fills the
 * real count in when the analysis ends, so a zero there means "still running" (or stopped):
 * the count is then what fits in the bytes that are present.
 */
function parseHeader(text: string, start: number, available: number): PlotInfo {
  const header = text.split(/\r?\n/);
  const field = (key: string) => {
    const line = header.find((l) => l.startsWith(key + ":"));
    return line ? line.slice(key.length + 1).trim() : "";
  };
  const flags = field("Flags");
  const complex = /\bcomplex\b/.test(flags);
  if (!complex && !/\breal\b/.test(flags)) throw new Error(`Unsupported raw file flags: ${flags}`);
  const nVars = Number(field("No. Variables"));
  const declared = Number(field("No. Points"));
  if (!(nVars > 0) || !Number.isFinite(declared)) throw new Error("Bad raw file header");
  const varStart = header.findIndex((l) => l.startsWith("Variables:"));
  const variables = header.slice(varStart + 1, varStart + 1 + nVars).map((l) => {
    const [, name, type] = l.trim().split(/\s+/);
    return { name: name.toLowerCase(), type };
  });
  const row = nVars * (complex ? 16 : 8);
  const partial = declared === 0;
  const points = partial ? Math.floor(available / row) : declared;
  if (points * row > available) throw new Error("Raw file is truncated");
  return { title: field("Title"), name: field("Plotname"), variables, points, complex, start, partial };
}

export function parseRaw(buf: Buffer): Plot[] {
  const plots: Plot[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const marker = buf.indexOf(MARKER, pos, "latin1");
    if (marker < 0) break;
    const start = marker + MARKER.length;
    const info = parseHeader(buf.toString("latin1", pos, marker), start, buf.length - start);
    const nVars = info.variables.length;
    const width = info.complex ? 16 : 8;
    const data = info.variables.map(() => new Float64Array(info.points));
    const imag = info.complex ? info.variables.map(() => new Float64Array(info.points)) : undefined;
    let off = start;
    for (let p = 0; p < info.points; p++) {
      for (let v = 0; v < nVars; v++, off += width) {
        data[v][p] = buf.readDoubleLE(off);
        if (imag) imag[v][p] = buf.readDoubleLE(off + 8);
      }
    }
    plots.push({ title: info.title, name: info.name, variables: info.variables, points: info.points, data, ...(imag ? { imag } : {}) });
    pos = off;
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

// ---------- reading a file on disk without loading it ----------

function readAt(fd: number, pos: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, pos + got);
    if (n === 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

/** The plots of a raw file: headers only. Returns an empty list while ngspice has written nothing yet. */
export function scanRawFile(path: string): PlotInfo[] {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const plots: PlotInfo[] = [];
    let pos = 0;
    while (pos < size) {
      // Headers are small next to the data, but a plot with thousands of signals has a long one.
      let chunk: Buffer = Buffer.alloc(0);
      let marker = -1;
      for (let want = 1 << 16; marker < 0; want *= 4) {
        chunk = readAt(fd, pos, Math.min(want, size - pos));
        marker = chunk.indexOf(MARKER, 0, "latin1");
        if (chunk.length >= size - pos) break;
      }
      if (marker < 0) break;
      const start = pos + marker + MARKER.length;
      const info = parseHeader(chunk.toString("latin1", 0, marker), start, size - start);
      plots.push(info);
      pos = start + info.points * info.variables.length * (info.complex ? 16 : 8);
      if (info.partial) break;
    }
    return plots;
  } finally {
    closeSync(fd);
  }
}

export interface RawColumn {
  re: Float64Array;
  im?: Float64Array;
}

/** Chosen columns of one plot, read in pieces so memory stays near the size of what is returned. */
export function readRawColumns(path: string, plot: PlotInfo, vars: number[]): RawColumn[] {
  const nVars = plot.variables.length;
  for (const v of vars) if (!(v >= 0 && v < nVars)) throw new Error("No such signal in the result");
  const width = plot.complex ? 16 : 8;
  const row = nVars * width;
  const out: RawColumn[] = vars.map(() => ({ re: new Float64Array(plot.points), ...(plot.complex ? { im: new Float64Array(plot.points) } : {}) }));
  const rowsPerChunk = Math.max(1, Math.floor((8 << 20) / row));
  const fd = openSync(path, "r");
  try {
    for (let done = 0; done < plot.points; ) {
      const rows = Math.min(rowsPerChunk, plot.points - done);
      const buf = readAt(fd, plot.start + done * row, rows * row);
      if (buf.length < rows * row) throw new Error("Raw file is truncated");
      for (let k = 0; k < vars.length; k++) {
        const { re, im } = out[k];
        let off = vars[k] * width;
        for (let r = 0; r < rows; r++, off += row) {
          re[done + r] = buf.readDoubleLE(off);
          if (im) im[done + r] = buf.readDoubleLE(off + 8);
        }
      }
      done += rows;
    }
  } finally {
    closeSync(fd);
  }
  return out;
}

/** The last value of the first signal (time, for a transient run) of a plot that is still being written. */
export function lastSweepValue(path: string, plot: PlotInfo): number | null {
  if (plot.points === 0) return null;
  const row = plot.variables.length * (plot.complex ? 16 : 8);
  const fd = openSync(path, "r");
  try {
    const buf = readAt(fd, plot.start + (plot.points - 1) * row, 8);
    return buf.length === 8 ? buf.readDoubleLE(0) : null;
  } finally {
    closeSync(fd);
  }
}

/**
 * A SPICE raw file in ngspice's binary form (one or more plots, each with its header), as
 * `parseRaw` and other tools (the Python package's reader, xschem, Python's spicelib) read it.
 * `cli sim --raw` writes one per cell. A plot's `title` defaults to "latchworks".
 */
export function writeRaw(plots: { title?: string; name: string; variables: { name: string; type: string }[]; points: number; data: ArrayLike<number>[]; imag?: ArrayLike<number>[] }[], date = new Date()): Buffer {
  const parts: Buffer[] = [];
  for (const p of plots) {
    const complex = !!p.imag;
    const header = [
      `Title: ${(p.title ?? "latchworks").replace(/[\r\n]+/g, " ")}`,
      `Date: ${date.toUTCString()}`,
      `Plotname: ${p.name.replace(/[\r\n]+/g, " ")}`,
      `Flags: ${complex ? "complex" : "real"}`,
      `No. Variables: ${p.variables.length}`,
      `No. Points: ${p.points}`,
      "Variables:",
      ...p.variables.map((v, i) => `\t${i}\t${v.name.replace(/\s+/g, "_")}\t${v.type || "notype"}`),
      "Binary:",
      "",
    ].join("\n");
    const width = complex ? 16 : 8;
    const body = Buffer.alloc(p.points * p.variables.length * width);
    let off = 0;
    for (let k = 0; k < p.points; k++) {
      for (let v = 0; v < p.variables.length; v++, off += width) {
        body.writeDoubleLE(p.data[v][k] ?? NaN, off);
        if (complex) body.writeDoubleLE(p.imag![v][k] ?? 0, off + 8);
      }
    }
    parts.push(Buffer.from(header, "latin1"), body);
  }
  return Buffer.concat(parts);
}
