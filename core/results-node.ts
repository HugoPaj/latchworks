// Turns a result file on disk into the binary messages of core/wire.ts.

import { readRawColumns, scanRawFile, type PlotInfo } from "./rawfile.ts";
import { EAGER_BYTES, SMALL_PLOT_BYTES, encodeFrame, type FrameColumn, type ResultHeader } from "./wire.ts";

const plotBytes = (p: PlotInfo) => p.points * p.variables.length * (p.complex ? 16 : 8);

/** Columns of several plots as one list, in frame order: per variable the real part, then the imaginary part. */
function collect(rawFile: string, plots: PlotInfo[], wanted: (plot: PlotInfo, index: number) => number[]): { columns: FrameColumn[]; data: Float64Array[] } {
  const columns: FrameColumn[] = [];
  const data: Float64Array[] = [];
  plots.forEach((plot, pi) => {
    const vars = wanted(plot, pi);
    if (!vars.length) return;
    readRawColumns(rawFile, plot, vars).forEach((col, k) => {
      columns.push({ plot: pi, variable: vars[k], length: col.re.length });
      data.push(col.re);
      if (col.im) {
        columns.push({ plot: pi, variable: vars[k], imag: true, length: col.im.length });
        data.push(col.im);
      }
    });
  });
  return { columns, data };
}

/**
 * The message for a finished (or stopped) run. Small results carry every signal; large
 * ones only the first signal of each plot, and `lazy` is true: the caller keeps the file
 * and passes the id it will answer `columnsFrame` requests under.
 */
export function resultFrame(rawFile: string, meta: { log: string; seconds: number; partial?: boolean }, resultId: number, eagerBytes = EAGER_BYTES): { frame: Uint8Array; lazy: boolean; plots: PlotInfo[] } {
  const plots = scanRawFile(rawFile);
  if (plots.length === 0) throw new Error("No plots found in raw file");
  const lazy = plots.reduce((n, p) => n + plotBytes(p), 0) > eagerBytes;
  // Small plots (an operating point beside a long transient) always go whole.
  const { columns, data } = collect(rawFile, plots, (p) => (lazy && plotBytes(p) > Math.min(SMALL_PLOT_BYTES, eagerBytes) ? [0] : p.variables.map((_, i) => i)));
  const header: ResultHeader = {
    ok: true,
    log: meta.log,
    seconds: meta.seconds,
    plots: plots.map((p) => ({ name: p.name, vars: p.variables, points: p.points, complex: p.complex })),
    result: lazy ? resultId : null,
    ...(meta.partial ? { partial: true } : {}),
    columns,
  };
  return { frame: encodeFrame(header, data), lazy, plots };
}

/** The message answering a request for some signals of one plot of a kept result. */
export function columnsFrame(rawFile: string, plots: PlotInfo[], plot: number, vars: number[]): Uint8Array {
  if (!plots[plot]) throw new Error("No such plot in the result");
  const { columns, data } = collect(rawFile, plots, (_, i) => (i === plot ? vars : []));
  return encodeFrame({ ok: true, columns }, data);
}

export function failureFrame(message: string, log: string, cancelled = false): Uint8Array {
  return encodeFrame({ ok: false, message, log, ...(cancelled ? { cancelled: true } : {}) } satisfies ResultHeader);
}
