// How simulation results travel from a backend to the UI: one binary message holding a
// small JSON header followed by the signal values as raw 64-bit floats, exactly as the
// simulator wrote them. No number is ever turned into text and back.
//
//   bytes 0..3      length of the header, little-endian
//   bytes 4..       header, JSON in UTF-8
//   (zero padding to a multiple of 8)
//   then            the columns listed in header.columns, one after another, little-endian f64
//
// The same layout is written by tools/dev-backend.ts (through `encodeFrame`) and by
// app/src-tauri/src/wire.rs, and read by `decodeFrame` in the UI. Runs in Node and in a browser.

/** A column of a frame: `plot` and `variable` index into the result, `imag` marks imaginary parts. */
export interface FrameColumn {
  plot: number;
  variable: number;
  imag?: boolean;
  length: number;
}

export interface ResultPlotHeader {
  name: string;
  vars: { name: string; type: string }[];
  points: number;
  complex: boolean;
}

export type ResultHeader =
  | {
      ok: true;
      log: string;
      seconds: number;
      plots: ResultPlotHeader[];
      /** Set when columns were left behind for `columns` requests; null when everything is in this frame. */
      result: number | null;
      /** The run was stopped (or failed) part-way; the plots hold what had been written. */
      partial?: boolean;
      columns: FrameColumn[];
    }
  | { ok: false; message: string; log: string; cancelled?: boolean };

export interface ColumnsHeader {
  ok: true;
  columns: FrameColumn[];
}

const LITTLE_ENDIAN = new Uint8Array(new Float64Array([1]).buffer)[7] === 0x3f;

export function encodeFrame(header: object, columns: Float64Array[] = []): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(header));
  const dataStart = Math.ceil((4 + text.length) / 8) * 8;
  let total = dataStart;
  for (const c of columns) total += c.length * 8;
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, text.length, true);
  out.set(text, 4);
  let off = dataStart;
  for (const c of columns) {
    if (LITTLE_ENDIAN) out.set(new Uint8Array(c.buffer, c.byteOffset, c.length * 8), off);
    else {
      const view = new DataView(out.buffer);
      for (let i = 0; i < c.length; i++) view.setFloat64(off + i * 8, c[i], true);
    }
    off += c.length * 8;
  }
  return out;
}

/**
 * Splits a frame into its header and columns. The columns are views into `buffer` where
 * the platform allows it (no copy), so the caller must not reuse the buffer.
 */
export function decodeFrame<H extends { columns?: FrameColumn[] }>(buffer: ArrayBuffer): { header: H; columns: Float64Array[] } {
  const view = new DataView(buffer);
  if (buffer.byteLength < 4) throw new Error("The result message is incomplete");
  const length = view.getUint32(0, true);
  if (4 + length > buffer.byteLength) throw new Error("The result message is incomplete");
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length))) as H;
  const columns: Float64Array[] = [];
  let off = Math.ceil((4 + length) / 8) * 8;
  for (const c of header.columns ?? []) {
    if (off + c.length * 8 > buffer.byteLength) throw new Error("The result message is incomplete");
    if (LITTLE_ENDIAN) columns.push(new Float64Array(buffer, off, c.length));
    else {
      const a = new Float64Array(c.length);
      for (let i = 0; i < c.length; i++) a[i] = view.getFloat64(off + i * 8, true);
      columns.push(a);
    }
    off += c.length * 8;
  }
  return { header, columns };
}

/**
 * Results up to this many bytes of values are sent whole. Larger ones send only the first
 * signal of each plot (time, frequency or the swept value); the rest are fetched when a
 * signal is plotted or measured.
 */
export const EAGER_BYTES = 48 << 20;

/** In a large result, plots up to this many bytes of values still go whole (an operating point beside a long transient). */
export const SMALL_PLOT_BYTES = 64 << 10;
