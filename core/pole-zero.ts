// Pole-zero analysis: reads the poles and zeros ngspice's `.pz` writes (complex values in
// rad/s, as vectors pole(1), pole(2), … and zero(1), …) into frequencies, damping and Q.
//
// Pure: runs in the UI, the CLI, the MCP server and tests.

import type { PlotLike } from "./optimizer.ts";

export interface PzRoot {
  /** Real and imaginary parts, rad/s. */
  re: number;
  im: number;
  /** Natural frequency |s| / 2π, Hz. */
  hz: number;
  /** Quality factor |s| / (2·|re|) of a complex pair; 0.5 or less for a real root. Infinity on the jω axis. */
  q: number;
  /** Damping ratio ζ = -re / |s|: positive in the LHP (damped), zero on the jω axis, negative in the RHP (growing). */
  damping: number;
  /** In the right half plane (re > 0): for a pole, the circuit is unstable. */
  rhp: boolean;
}

export interface PoleZeroResult {
  poles: PzRoot[];
  zeros: PzRoot[];
  /** Plain-language reading of the result, with what to do next when something is wrong. */
  summary: string;
  stable: boolean;
}

/** True for the plot a `.pz` run writes. */
export const isPoleZeroPlot = (p: { name: string }) => /^pole-zero/i.test(p.name);

function root(re: number, im: number): PzRoot {
  const mag = Math.hypot(re, im);
  const q = re === 0 ? Infinity : im === 0 ? 0.5 : mag / (2 * Math.abs(re));
  const damping = mag > 0 ? -re / mag : 0;
  return { re, im, hz: mag / (2 * Math.PI), q, damping, rhp: re > 0 };
}

const fmtHz = (hz: number) => {
  const steps: [number, string][] = [[1e9, "GHz"], [1e6, "MHz"], [1e3, "kHz"], [1, "Hz"], [1e-3, "mHz"]];
  const [k, u] = steps.find(([s]) => hz >= s * 0.9995) ?? steps[steps.length - 1];
  return `${Number((hz / k).toPrecision(3))} ${u}`;
};

/** The poles and zeros of a pole-zero plot, lowest frequency first; null when there is no such plot. */
export function readPoleZero(plots: PlotLike[]): PoleZeroResult | null {
  const p = plots.find(isPoleZeroPlot);
  if (!p) return null;
  const vars = p.vars ?? p.variables ?? [];
  const poles: PzRoot[] = [];
  const zeros: PzRoot[] = [];
  vars.forEach((v, i) => {
    const name = v.name.toLowerCase().replace(/^v\((.*)\)$/, "$1");
    const which = /^pole\(\d+\)$/.test(name) ? poles : /^zero\(\d+\)$/.test(name) ? zeros : null;
    if (!which) return;
    const re = Number(p.data[i]?.[0]);
    const im = Number(p.imag?.[i]?.[0] ?? 0);
    if (Number.isFinite(re) && Number.isFinite(im)) which.push(root(re, im));
  });
  const order = (a: PzRoot, b: PzRoot) => a.hz - b.hz || a.im - b.im;
  poles.sort(order);
  zeros.sort(order);
  const unstable = poles.filter((r) => r.rhp);
  const lowQ = poles.filter((r) => r.im !== 0 && r.q > 0.707 && !r.rhp);
  let summary: string;
  if (!poles.length && !zeros.length) summary = "The simulator found no poles or zeros. Check that the input and output nets are connected through the circuit.";
  else if (unstable.length) summary = `Unstable: ${unstable.length} pole${unstable.length > 1 ? "s" : ""} in the right half plane (at ${unstable.map((r) => fmtHz(r.hz)).join(", ")}). Add compensation or reduce the loop gain, then run again.`;
  else if (lowQ.length) summary = `Stable, with a complex pole pair of Q ${lowQ[0].q.toFixed(2)} at ${fmtHz(lowQ[0].hz)}: expect peaking and ringing. Add damping if that is not wanted.`;
  else summary = `Stable: ${poles.length} pole${poles.length === 1 ? "" : "s"} in the left half plane${poles.length ? `, the lowest at ${fmtHz(poles[0].hz)}` : ""}.`;
  return { poles, zeros, summary, stable: !unstable.length };
}

/**
 * Transient-noise source settings from a white-noise density (V/√Hz or A/√Hz) up to `fmax`:
 * samples every 1/(2·fmax) seconds, with the rms that gives that density over that band.
 */
export function trnoiseFromDensity(density: number, fmax: number): { rms: number; step: number } {
  if (!(density >= 0) || !(fmax > 0)) throw new Error("Transient noise needs a density of zero or more and a bandwidth above zero.");
  return { rms: density * Math.sqrt(fmax), step: 1 / (2 * fmax) };
}
