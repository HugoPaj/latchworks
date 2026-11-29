// The path of simulation results from the simulator's file to the viewer: every value
// must arrive as the same 64 bits, whichever way it travels.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lastSweepValue, parseRaw, readRawColumns, scanRawFile } from "../core/rawfile.ts";
import { columnsFrame, failureFrame, resultFrame } from "../core/results-node.ts";
import { decodeFrame, encodeFrame } from "../core/wire.ts";
import { decodeResult, withColumns } from "../app/src/bridge.ts";
import { column, imagColumn, isFetched, resultIds, scalar, sweepColumn, unfetched } from "../app/src/model/results.ts";
import { pyramidOf, walk } from "../app/src/ui/envelope.ts";

/** Bit patterns of a column, so that -0, NaN payloads and denormals count as differences. */
const bits = (a: Float64Array) => Array.from(new BigUint64Array(a.buffer.slice(a.byteOffset, a.byteOffset + a.byteLength)));
const sameBits = (a: Float64Array, b: Float64Array, what: string) => assert.deepEqual(bits(a), bits(b), what);
const toBuffer = (frame: Uint8Array) => frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer;

/** Deterministic values that exercise the awkward corners of a double. */
function awkward(n: number, seed: number): Float64Array {
  const out = new Float64Array(n);
  const special = [0, -0, 5e-324, -5e-324, Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE, 1 / 3, -1e-18, 0.1 + 0.2, Infinity, -Infinity, NaN, 2 ** 53 + 2, 1.7976931348623157e308];
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = i < special.length ? special[i] : (s / 2 ** 32 - 0.5) * 10 ** ((s % 61) - 30);
  }
  return out;
}

/** A raw file as ngspice writes it: a transient plot, a complex AC plot and an operating point. */
function rawFile(points: number, declared = points): { buffer: Buffer; tran: Float64Array[]; acRe: Float64Array[]; acIm: Float64Array[]; op: Float64Array[] } {
  const head = (name: string, flags: string, vars: [string, string][], n: number) =>
    Buffer.from(`Title: t\nDate: d\nPlotname: ${name}\nFlags: ${flags}\nNo. Variables: ${vars.length}\nNo. Points: ${String(n).padEnd(8)}\nVariables:\n${vars.map(([v, t], i) => `\t${i}\t${v}\t${t}\n`).join("")}Binary:\n`, "latin1");
  const tran = [0, 1, 2, 3].map((v) => awkward(points, 11 + v));
  // Time rises, as it does in a real file.
  for (let i = 0; i < points; i++) tran[0][i] = i * 1e-12;
  const acRe = [0, 1, 2].map((v) => awkward(7, 31 + v));
  const acIm = [0, 1, 2].map((v) => awkward(7, 41 + v));
  const op = [0, 1].map((v) => awkward(1, 51 + v).map(() => 0.9 + v / 7));
  const rows = (cols: Float64Array[][], n: number) => {
    const width = cols.reduce((w, c) => w + c.length, 0);
    const b = Buffer.alloc(8 * width * n);
    let at = 0;
    for (let i = 0; i < n; i++) {
      for (let v = 0; v < cols[0].length; v++) for (const part of cols) {
        new DataView(b.buffer, b.byteOffset).setFloat64(at, part[v][i], true);
        at += 8;
      }
    }
    return b;
  };
  const acRows = Buffer.alloc(8 * 2 * 3 * 7);
  for (let i = 0, at = 0; i < 7; i++) for (let v = 0; v < 3; v++) {
    acRows.writeDoubleLE(acRe[v][i], at);
    acRows.writeDoubleLE(acIm[v][i], at + 8);
    at += 16;
  }
  const buffer = Buffer.concat([
    head("AC Analysis", "complex", [["frequency", "frequency"], ["v(out)", "voltage"], ["i(vv1)", "current"]], 7),
    acRows,
    head("Operating Point", "real", [["v(out)", "voltage"], ["v(in)", "voltage"]], 1),
    rows([op], 1),
    head("Transient Analysis", "real", [["time", "time"], ["v(out)", "voltage"], ["v(in)", "voltage"], ["i(vv1)", "current"]], declared),
    rows([tran], points),
  ]);
  return { buffer, tran, acRe, acIm, op };
}

function onDisk<T>(buffer: Buffer, body: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-datapath-"));
  try {
    const path = join(dir, "out.raw");
    writeFileSync(path, buffer);
    return body(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a frame carries doubles bit for bit, whatever the header length", () => {
  for (const pad of ["", "x", "xx", "xxxxxxx", "é√Ω"]) {
    const cols = [awkward(40, 1), awkward(1, 2), new Float64Array(0), awkward(1000, 3)];
    const frame = encodeFrame({ ok: true, pad, columns: cols.map((c, i) => ({ plot: 0, variable: i, length: c.length })) }, cols);
    assert.equal(frame.byteLength % 8, 0);
    const back = decodeFrame<{ pad: string; columns: { plot: number; variable: number; length: number }[] }>(toBuffer(frame));
    assert.equal(back.header.pad, pad);
    back.columns.forEach((c, i) => sameBits(c, cols[i], `column ${i}`));
  }
});

test("a whole result arrives with the same bits as the simulator's file", () => {
  const { buffer } = rawFile(500);
  const reference = parseRaw(buffer);
  assert.deepEqual(reference.map((p) => p.name), ["AC Analysis", "Operating Point", "Transient Analysis"]);
  onDisk(buffer, (path) => {
    const made = resultFrame(path, { log: "the log", seconds: 1.5 }, 7);
    assert.equal(made.lazy, false);
    const out = decodeResult(toBuffer(made.frame));
    assert.ok(out.ok);
    assert.equal(out.log, "the log");
    assert.equal(out.seconds, 1.5);
    assert.equal(out.plots.length, reference.length);
    out.plots.forEach((p, i) => {
      const ref = reference[i];
      assert.equal(p.name, ref.name);
      assert.deepEqual(p.vars, ref.variables);
      assert.equal(p.points, ref.points);
      assert.equal(p.pending, undefined);
      assert.equal(!!p.imag, !!ref.imag);
      ref.data.forEach((d, v) => sameBits(p.data[v], d, `${p.name} ${p.vars[v].name}`));
      ref.imag?.forEach((d, v) => sameBits(p.imag![v], d, `${p.name} ${p.vars[v].name} imaginary`));
    });
    assert.deepEqual(resultIds(out.plots), []);
  });
});

test("a large result sends the sweep first and the signals on request, with the same bits", () => {
  const { buffer } = rawFile(3000);
  const reference = parseRaw(buffer);
  onDisk(buffer, (path) => {
    // A limit this low makes every plot count as large.
    const made = resultFrame(path, { log: "", seconds: 0 }, 42, 0);
    assert.equal(made.lazy, true);
    const out = decodeResult(toBuffer(made.frame));
    assert.ok(out.ok);
    assert.deepEqual(resultIds(out.plots), [42]);
    const tran = out.plots[2];
    sameBits(sweepColumn(tran), reference[2].data[0], "time arrives with the result");
    assert.equal(tran.points, 3000);
    assert.deepEqual(tran.pending, { result: 42, plot: 2, missing: [1, 2, 3] });
    assert.equal(column(tran, "v(out)"), null, "an unfetched signal reads as absent, not as zeros");
    assert.equal(scalar(tran, "v(out)"), null);
    assert.equal(isFetched(tran, 0), true);
    assert.deepEqual(unfetched(out.plots, ["v(out)", "time", "nothing"]), ["v(out)"]);

    const one = withColumns(tran, toBuffer(columnsFrame(path, made.plots, 2, [3, 1])));
    assert.notEqual(one, tran, "the plot is replaced, not changed in place");
    assert.deepEqual(tran.pending!.missing, [1, 2, 3]);
    assert.deepEqual(one.pending!.missing, [2]);
    sameBits(column(one, "v(out)")!, reference[2].data[1], "v(out)");
    sameBits(column(one, "i(vv1)")!, reference[2].data[3], "i(vv1)");
    const all = withColumns(one, toBuffer(columnsFrame(path, made.plots, 2, [2])));
    assert.equal(all.pending, undefined, "nothing is pending once every signal is here");
    sameBits(column(all, "v(in)")!, reference[2].data[2], "v(in)");

    const ac = withColumns(out.plots[0], toBuffer(columnsFrame(path, made.plots, 0, [1, 2])));
    sameBits(column(ac, "v(out)")!, reference[0].data[1], "AC real part");
    sameBits(imagColumn(ac, "v(out)")!, reference[0].imag![1], "AC imaginary part");
    sameBits(imagColumn(ac, "i(vv1)")!, reference[0].imag![2], "AC imaginary part of a current");
    assert.throws(() => columnsFrame(path, made.plots, 9, [0]), /No such plot/);
  });
  // With the normal limits a small plot beside a large one is sent whole.
  onDisk(rawFile(4000).buffer, (path) => {
    const out = decodeResult(toBuffer(resultFrame(path, { log: "", seconds: 0 }, 1, 100_000).frame));
    assert.ok(out.ok);
    assert.equal(out.plots[1].pending, undefined);
    assert.equal(scalar(out.plots[1], "v(in)"), 0.9 + 1 / 7);
    assert.deepEqual(out.plots[2].pending!.missing, [1, 2, 3]);
  });
});

test("a file the simulator was still writing gives the complete rows it holds", () => {
  // ngspice writes "No. Points: 0" until the analysis ends; a stopped run leaves it so, and may end mid-row.
  const whole = rawFile(100, 0).buffer;
  const cut = whole.subarray(0, whole.length - 8 * 4 * 10 - 13);
  const reference = rawFile(100).tran;
  onDisk(cut, (path) => {
    const plots = scanRawFile(path);
    const tran = plots[2];
    assert.equal(tran.partial, true);
    assert.equal(tran.points, 89, "the row that was cut short is dropped");
    const cols = readRawColumns(path, tran, [0, 1, 2, 3]);
    cols.forEach((c, v) => sameBits(c.re, reference[v].subarray(0, 89), `variable ${v}`));
    assert.equal(lastSweepValue(path, tran), 88 * 1e-12);
    const out = decodeResult(toBuffer(resultFrame(path, { log: "", seconds: 2, partial: true }, 3).frame));
    assert.ok(out.ok && out.partial);
    assert.equal(out.plots[2].points, 89);
    sameBits(parseRaw(cut)[2].data[1], reference[1].subarray(0, 89), "parseRaw agrees");
  });
});

test("failures and stops travel in the same kind of message", () => {
  const failed = decodeResult(toBuffer(failureFrame("it broke", "log text")));
  assert.deepEqual(failed, { ok: false, message: "it broke", log: "log text" });
  const stopped = decodeResult(toBuffer(failureFrame("Stopped.", "", true)));
  assert.ok(!stopped.ok && stopped.cancelled);
});

test("the viewer's stored ranges give exactly the per-pixel lows and highs of the points", () => {
  const n = 200_000;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  let s = 12345;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    // Uneven time steps, as a simulator makes them.
    x[i] = (i ? x[i - 1] : 0) + 1e-12 * (1 + (s % 9));
    y[i] = Math.sin(i / 37) * (s / 2 ** 32) + (i % 5003 === 0 ? 40 : 0);
  }
  const whole = pyramidOf(y);
  assert.equal(whole.min, y.reduce((m, v) => Math.min(m, v), Infinity));
  assert.equal(whole.max, y.reduce((m, v) => Math.max(m, v), -Infinity));
  assert.equal(pyramidOf(y), whole, "worked out once per signal");
  assert.ok(whole.levels.length > 3);

  for (const [first, last, pixels] of [[0, n - 1, 900], [0, n - 1, 37], [1234, 150_001, 640], [31, 4000, 1200], [5, 5, 10], [99_968, 100_031, 3]] as const) {
    const span = x[last] - x[first] || 1;
    const columnOf = (v: number) => Math.floor(((v - x[first]) / span) * (pixels - 1));
    type Col = { lo: number; hi: number; enter: number; leave: number };
    const naive = new Map<number, Col>();
    for (let i = first; i <= last; i++) {
      const c = columnOf(x[i]);
      const at = naive.get(c);
      if (!at) naive.set(c, { lo: y[i], hi: y[i], enter: y[i], leave: y[i] });
      else {
        at.lo = Math.min(at.lo, y[i]);
        at.hi = Math.max(at.hi, y[i]);
        at.leave = y[i];
      }
    }
    const fast = new Map<number, Col>();
    let calls = 0;
    let previous = -Infinity;
    walk(x, y, first, last, pixels, columnOf, (c, lo, hi, enter, leave) => {
      calls++;
      assert.ok(c >= previous, "columns come in order");
      previous = c;
      const at = fast.get(c);
      if (!at) fast.set(c, { lo, hi, enter, leave });
      else {
        at.lo = Math.min(at.lo, lo);
        at.hi = Math.max(at.hi, hi);
        at.leave = leave;
      }
    });
    assert.deepEqual([...fast], [...naive], `points ${first}..${last} at ${pixels} px`);
    if (last - first > 100_000) assert.ok(calls < (last - first) / 4, `far fewer steps than points (${calls})`);
  }
});
