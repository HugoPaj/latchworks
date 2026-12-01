// Earlier runs (app/src/model/run-history.ts): bounded memory, pinning, overlaying an
// earlier run's waveforms and comparing spec tables.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlotData } from "../app/src/bridge.ts";
import { resultSets } from "../app/src/model/results.ts";
import {
  addSpecRun,
  addWaveRun,
  deltaVerdict,
  deserializePinnedHistory,
  emptyHistory,
  heldResultIds,
  HISTORY_LIMITS,
  NOW_LABEL,
  overlaySets,
  pinnedHistoryKey,
  pinRun,
  plotsSize,
  releasable,
  removeRun,
  renameRun,
  serializePinnedHistory,
  specDeltas,
  type SpecRun,
  type WaveRun,
} from "../app/src/model/run-history.ts";
import type { RunResult } from "../app/src/model/specs.ts";
import type { Measurement, Project } from "../core/model/types.ts";

const project = { format: "latchworks.project/0", name: "p", pdk: { id: "x", version: "1" }, corner: "tt", cells: [] } as unknown as Project;

function tran(values: number[], result?: number): PlotData {
  const t = Float64Array.from(values.map((_, i) => i * 1e-9));
  return { name: "Transient Analysis", vars: [{ name: "time", type: "time" }, { name: "v(out)", type: "voltage" }], points: values.length, data: [t, Float64Array.from(values)], ...(result !== undefined ? { pending: { result, plot: 0, missing: [] } } : {}) };
}

let n = 0;
function wave(cellId: string, plots: PlotData[], over: Partial<WaveRun> = {}): WaveRun {
  n++;
  return { id: `w${n}`, cellId, at: n, name: `Run ${n}`, pinned: false, plots, sweep: null, ran: null, seconds: n, project, size: plotsSize(plots), ...over };
}

test("keeps the newest unpinned runs per cell and drops the oldest", () => {
  let h = emptyHistory();
  const dropped: WaveRun[] = [];
  for (let i = 0; i < HISTORY_LIMITS.waves + 3; i++) {
    const out = addWaveRun(h, wave("a", [tran([0, 1, 2])]));
    h = out.history;
    dropped.push(...out.dropped);
  }
  h = addWaveRun(h, wave("b", [tran([0, 1])])).history;
  assert.equal(h.waves.filter((w) => w.cellId === "a").length, HISTORY_LIMITS.waves);
  assert.equal(h.waves.filter((w) => w.cellId === "b").length, 1);
  assert.equal(dropped.length, 3);
  // Newest first: the oldest kept is newer than every dropped one.
  const oldestKept = Math.min(...h.waves.filter((w) => w.cellId === "a").map((w) => w.at));
  assert.ok(dropped.every((d) => d.at < oldestKept));
});

test("a pinned run outlives newer unpinned ones; pinning is bounded with a message", () => {
  let h = emptyHistory();
  const first = wave("a", [tran([1, 2])]);
  h = addWaveRun(h, first).history;
  h = pinRun(h, "waves", first.id, true).history;
  for (let i = 0; i < HISTORY_LIMITS.waves + 2; i++) h = addWaveRun(h, wave("a", [tran([1, 2])])).history;
  assert.ok(h.waves.some((w) => w.id === first.id && w.pinned));
  // Pin up to the limit, then one more is refused with what to do.
  for (const w of h.waves.filter((x) => !x.pinned).slice(0, HISTORY_LIMITS.pinnedWaves - 1)) h = pinRun(h, "waves", w.id, true).history;
  const extra = h.waves.find((w) => !w.pinned)!;
  const refused = pinRun(h, "waves", extra.id, true);
  assert.match(refused.error ?? "", /Unpin or remove one first/);
  assert.equal(refused.history, h);
});

test("the total number of values is bounded, never dropping the newest run", () => {
  const big = Math.ceil(HISTORY_LIMITS.numbers / 2.5);
  const fake = (k: number): WaveRun => wave("a", [tran([0])], { size: big, id: `big${k}` });
  let h = emptyHistory();
  const dropped: WaveRun[] = [];
  for (let k = 0; k < 4; k++) {
    const out = addWaveRun(h, fake(k));
    h = out.history;
    dropped.push(...out.dropped);
  }
  assert.ok(h.waves.reduce((s, w) => s + w.size, 0) <= HISTORY_LIMITS.numbers);
  assert.equal(h.waves[0].id, "big3");
  assert.deepEqual(dropped.map((d) => d.id).sort(), ["big0", "big1"]);
});

test("results held by kept runs are not released; dropped ones are, unless on screen", () => {
  let h = emptyHistory();
  const a = wave("a", [tran([1], 11)]);
  const b = wave("a", [tran([1], 12)]);
  h = addWaveRun(addWaveRun(h, a).history, b).history;
  assert.deepEqual([...heldResultIds(h)].sort(), [11, 12]);
  const out = removeRun(h, "waves", a.id);
  assert.deepEqual(releasable(out.dropped, out.history, []), [11]);
  assert.deepEqual(releasable(out.dropped, out.history, a.plots), []);
});

test("rename trims and ignores empty names", () => {
  let h = addWaveRun(emptyHistory(), wave("a", [tran([1])], { id: "r" })).history;
  h = renameRun(h, "waves", "r", "  W = 2u  ");
  assert.equal(h.waves[0].name, "W = 2u");
  assert.equal(renameRun(h, "waves", "r", "  ").waves[0].name, "W = 2u");
});

test("overlay adds the earlier run's families, labelled, beside the current ones", () => {
  const now = resultSets([tran([0, 1, 2])], null, null);
  const before = resultSets([tran([0, 0.5, 1])], null, null);
  const [set] = overlaySets(now, before, "W = 1u");
  assert.equal(set.families.length, 2);
  assert.deepEqual(set.families.map((f) => f.label), [NOW_LABEL, "W = 1u"]);
  assert.deepEqual([...set.families[1].columns.get("v(out)")!.re], [0, 0.5, 1]);
  assert.equal(set.familyName, "Run");
  // A kind the earlier run lacks stays as it is.
  assert.equal(overlaySets(now, [], "x")[0], now[0]);
});

const m = (id: string, name: string, min?: number, max?: number): Measurement => ({ id, name, analysis: "tran", kind: "max", signal: "out", ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
const run = (key: string, values: Record<string, number | null>, nominal = false): RunResult => ({ key, label: key, corner: "tt", temperature: 27, supply: "nom", supplyVolts: 1.8, nominal, status: "ok", values });

test("spec deltas say what a change did", () => {
  const ms = [m("gain", "gain", 40), m("bw", "bw", 1e6), m("pwr", "power", undefined, 1e-3), m("free", "free")];
  const before = [run("tt", { gain: 38, bw: 2e6, pwr: 0.5e-3, free: 1 }, true), run("ss", { gain: 36, bw: 1.5e6, pwr: 0.6e-3, free: 1 })];
  const now = [run("tt", { gain: 44, bw: 0.9e6, pwr: 0.4e-3, free: 1 }, true), run("ss", { gain: 41, bw: 0.8e6, pwr: 0.45e-3, free: 1 })];
  const rows = specDeltas(ms, now, ms, before);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(by.gain.change, "fixed");
  assert.equal(by.gain.dTyp, 6);
  assert.ok(Math.abs(by.gain.dTypPercent! - (600 / 38)) < 1e-9);
  assert.equal(by.gain.dWorst, 41 - 36);
  assert.equal(by.bw.change, "broke");
  assert.equal(by.pwr.change, "better");
  assert.equal(by.free.change, "same");
  assert.match(deltaVerdict(rows), /1 spec now pass, 1 now fail, 1 closer to passing or with more margin/);
});

test("measurements added or removed between tables are reported as such", () => {
  const a = m("a", "a", 0);
  const b = m("b", "b", 0);
  const rows = specDeltas([a, b], [run("tt", { a: 1, b: 2 }, true)], [a], [run("tt", { a: 1 }, true)]);
  assert.equal(rows.find((r) => r.id === "b")!.change, "new");
  const gone = specDeltas([a], [run("tt", { a: 1 }, true)], [a, b], [run("tt", { a: 1, b: 2 }, true)]);
  assert.equal(gone.find((r) => r.id === "b")!.change, "gone");
});

test("spec tables are kept per cell up to the limit, pinned ones beyond it", () => {
  const spec = (id: string, pinned = false): SpecRun => ({ id, cellId: "a", at: new Date(0).toISOString(), name: id, pinned, measurements: [], runs: [], project });
  let h = addSpecRun(emptyHistory(), spec("pinned", true));
  for (let i = 0; i < HISTORY_LIMITS.specs + 4; i++) h = addSpecRun(h, spec(`s${i}`));
  assert.equal(h.specs.filter((s) => !s.pinned).length, HISTORY_LIMITS.specs);
  assert.ok(h.specs.some((s) => s.id === "pinned"));
});

test("pinned run history serializes bounded summaries without waveforms and restores safely", () => {
  const spec = (id: string, pinned: boolean): SpecRun => ({
    id,
    cellId: "a",
    at: new Date(0).toISOString(),
    name: id,
    pinned,
    measurements: [m("g", "gain", 40)],
    runs: [run("tt", { g: 42 }, true)],
    project,
  });
  let h = emptyHistory();
  h = addWaveRun(h, wave("a", [tran([0, 1, 2])], { id: "w_pin", pinned: true })).history;
  h = addWaveRun(h, wave("a", [tran([0, 1, 2])], { id: "w_unpin", pinned: false })).history;
  h = addSpecRun(h, spec("s_pin", true));
  h = addSpecRun(h, spec("s_unpin", false));

  assert.equal(pinnedHistoryKey("demo"), "latchworks:pinned-runs:demo");
  const json = serializePinnedHistory(h);
  assert.ok(json.length > 0);
  const restored = deserializePinnedHistory(json);
  assert.deepEqual(restored.waves.map((w) => w.id), ["w_pin"]);
  assert.deepEqual(restored.waves[0].plots, [], "waveform arrays stay in memory, not persisted");
  assert.deepEqual(restored.specs.map((s) => s.id), ["s_pin"]);
  assert.equal(restored.specs[0].runs[0].values.g, 42);

  // Bounded size drops oldest pinned items to stay under maxBytes.
  const tiny = serializePinnedHistory(h, 400);
  assert.ok(tiny.length <= 400);

  // Corrupt JSON returns empty history safely.
  assert.deepEqual(deserializePinnedHistory("{bad json"), emptyHistory());
  assert.deepEqual(deserializePinnedHistory(null), emptyHistory());
});
