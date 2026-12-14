// RF results read from a finished run's plots: the load-pull of a run planned with
// `sim.loadPull` (one transient per load point) and the phase noise of a run with `sim.pnoise`.
// Shared by the result viewer, the CLI and the MCP server; the numbers come from
// core/rf-loadpull.ts and core/rf-phase-noise.ts.

import type { PhaseNoiseInjection } from "../../../core/device-noise.ts";
import type { PlotData } from "../bridge.ts";
import { toCircuit } from "../../../core/model/circuit.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell, SimSettings } from "../../../core/model/types.ts";
import type { Complex } from "../../../core/rf.ts";
import { loadPullColumns, loadPullContext, loadPullFromRuns, type LoadPullAnalysis, type LoadPullPointResult } from "../../../core/rf-loadpull.ts";
import type { TransientPhaseNoise } from "../../../core/rf-phase-noise.ts";
import { column, fetchColumns, plotKind } from "./results.ts";

/** The load-pull of a run's plots (each transient carries its point's index as `run.index`). */
export async function loadPullOfPlots(plots: PlotData[], cell: Cell, env: Env, sim: SimSettings = cell.sim): Promise<LoadPullAnalysis> {
  const subject = sim === cell.sim ? cell : { ...cell, sim };
  const ctx = loadPullContext(subject, toCircuit(subject, env).circuit);
  const trans = plots.filter((p) => plotKind(p) === "tran" && p.run);
  if (!trans.length) throw new Error("Load-pull: the run has no transient results. Turn the transient on and simulate again.");
  const full = await fetchColumns(trans, loadPullColumns(ctx));
  return loadPullFromRuns(ctx, full.map((p) => ({ index: p.run!.index, time: p.data[0], column: (name: string) => column(p, name) })));
}

const g = (x: Complex) => ({ mag: Number(Math.hypot(x.re, x.im).toFixed(4)), angleDeg: Number(((Math.atan2(x.im, x.re) * 180) / Math.PI).toFixed(2)) });
const r = (v: number | null, d = 3) => (v === null || !Number.isFinite(v) ? null : Number(v.toFixed(d)));
const point = (p: LoadPullPointResult) => ({ gamma: g(p.gamma), zOhm: { re: r(p.z.re, 2), im: r(p.z.im, 2) }, poutDbm: r(p.poutDbm), gainDb: r(p.gainDb), pdcMw: r(p.pdcW === null ? null : p.pdcW * 1e3), drainEffPct: r(p.drainEffPct, 2), paePct: r(p.paePct, 2) });

/** A load-pull as plain JSON: the optimum loads, the contour levels and every point. */
export function loadPullSummary(a: LoadPullAnalysis) {
  return {
    optimumPout: a.optPout ? point(a.optPout) : null,
    optimumPae: a.optPae ? point(a.optPae) : null,
    poutContoursDbm: a.poutContours.map((c) => r(c.level)),
    paeContoursPct: a.paeContours.map((c) => r(c.level, 2)),
    points: a.points.map(point),
  };
}

/** Transient phase noise as plain JSON. */
export function phaseNoiseSummary(pn: TransientPhaseNoise) {
  return {
    fOscHz: Number(pn.fOsc.toPrecision(7)),
    amplitudeV: r(pn.amplitude, 4),
    cycles: pn.cycles,
    jitter: { periodRmsS: Number(pn.jitter.periodRms.toPrecision(4)), cycleToCycleRmsS: Number(pn.jitter.cycleToCycleRms.toPrecision(4)), accumulatedRmsS: Number(pn.jitter.accumulatedRms.toPrecision(4)) },
    offsetRangeHz: { min: Number(pn.range.min.toPrecision(4)), max: Number(pn.range.max.toPrecision(4)) },
    phaseNoiseDbcHz: pn.at.map((a) => ({ offsetHz: a.offset, dbcHz: r(a.dbcHz, 2) })),
    fomDb: pn.fom?.map((f) => ({ offsetHz: f.offset, dB: r(f.dB, 2) })) ?? null,
    noiseScaleCorrectionDb: r(pn.correctionDb, 2),
    extraction: pn.extraction.method === "bandpass" ? { method: "bandpass" as const, bandHz: pn.extraction.bandHz.map((f) => Number(f.toPrecision(4))) } : { method: "crossings" as const },
    ...(pn.injection ? { modelled: phaseNoiseModelled(pn.injection) } : {}),
    warnings: pn.warnings,
  };
}

/** What a phase-noise run gave noise to, as plain JSON and one line of text. */
export function phaseNoiseModelled(inj: PhaseNoiseInjection) {
  const parts = [
    inj.resistors ? `${inj.resistors} resistor${inj.resistors > 1 ? "s" : ""}` : "",
    inj.pdkResistors ? `${inj.pdkResistors} package resistor${inj.pdkResistors > 1 ? "s" : ""}` : "",
    inj.inductors ? `${inj.inductors} spiral inductor${inj.inductors > 1 ? "s" : ""} (coil and substrate loss)` : "",
    inj.mos ? `${inj.mos} MOSFET${inj.mos > 1 ? "s" : ""} (thermal${inj.flicker ? ", 1/f" : ""})` : "",
    inj.bjt ? `${inj.bjt} bipolar${inj.bjt > 1 ? "s" : ""} (shot${inj.flicker ? ", base 1/f" : ""})` : "",
    inj.extraDensity ? `${Number(inj.extraDensity.toPrecision(3))} A/√Hz across the output` : "",
  ].filter(Boolean);
  return {
    resistors: inj.resistors,
    pdkResistors: inj.pdkResistors,
    inductors: inj.inductors ?? 0,
    mosfets: inj.mos,
    bipolars: inj.bjt,
    flicker: inj.flicker,
    extraDensity: inj.extraDensity,
    bandwidthHz: Number(inj.fmaxHz.toPrecision(4)),
    flickerBandwidthHz: inj.flickerFmaxHz === null ? null : Number(inj.flickerFmaxHz.toPrecision(4)),
    noiseScale: inj.scale,
    assumed: inj.assumed,
    skipped: inj.skipped,
    text: `${parts.length ? parts.join(", ") : "nothing"}, white up to ${inj.fmaxHz.toPrecision(3)} Hz`,
  };
}
