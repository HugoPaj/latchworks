// Saved measurements and specs: what each kind of measurement is and how it is computed
// from simulation results, the matrix of conditions (corner, temperature, supply, sweep
// point, Monte Carlo run) a spec run covers, and the pass/fail summary across those runs.
// Everything here is pure, so the engine tests use the same code as the Specs panel.

import { evalExpr } from "../../../core/expr.ts";
import { acMeasures, bode, integrateNoise, range, stats, stbMeasures, swings, valueAt, valueAtLog } from "../../../core/measure.ts";
import type { StabilityNetlists } from "../../../core/netlist.ts";
import type { MonteCarloMode, Pdk } from "../../../core/pdk.ts";
import { maxOscillationFrequency, peakVoltageToDbm, returnLossDb, transitionFrequency, twoPortMetrics, twoPortNoiseParams, vswr } from "../../../core/rf.ts";
import { cpk, crossingTime, delayBetween, distribution, meanProduct, overshoot, settlingTime, slewRate } from "../../../core/specmath.ts";
import { computeFft, evalWaveExpr, type SIGNAL_CALLS } from "../../../core/wavemath.ts";
import { dbm, hbAmplitude, hbConversionGain, hbIip3, hbImd3, hbOip3, hbThd, phaseNoiseAt, type HbComplex } from "../../../core/harmonic-balance.ts";
import { analyzePowerSweep, averagePower, extractToneFromTransient, type PowerSweepPoint } from "../../../core/rf-sweeps.ts";
import type { PlotData } from "../bridge.ts";
import { toCircuit } from "../../../core/model/circuit.ts";
import { opPoint, RESULT_LABEL, resultSets, traceVariable, variableLabel, variableUnit, type ResultKind, type ResultSet } from "./results.ts";
import { planRuns } from "./run.ts";
import { powerSweepPort, sweepRunCount } from "../../../core/model/analyses.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell, Measurement, SimSettings, SpecMatrix, SpecSettings, SupplyLevel } from "../../../core/model/types.ts";
import { uid } from "../../../core/model/types.ts";
import { activeTestbench, listTestbenches } from "./testbenches.ts";
import { eng, parseEng } from "../../../core/format.ts";

type Num = ArrayLike<number>;

// ---------- kinds ----------

export interface KindDef {
  id: string;
  label: string;
  /** One line for the form: what the figure is. */
  about: string;
  analyses: ResultKind[];
  /** What `signal` chooses: a net or source current, a source (for current and power), a noise curve, or nothing. */
  signal: "net" | "source" | "noise" | null;
  reference?: boolean;
  /** The reference is a source (the DC supply of PAE) rather than a net. */
  refSource?: boolean;
  /** The `at` field: its label and what unit it is in ("x": the x axis, "y": the signal's unit, "%"). */
  at?: { label: string; unit: "x" | "y" | "%" | "Hz"; fallback?: number; /** Left empty, the kind uses its own default (the peak, the first tone, the whole window). */ optional?: string };
  edge?: boolean;
  refEdge?: boolean;
  nth?: boolean;
  window?: boolean;
  /** Unit of the result: a fixed one, "signal" for the signal's own, or "x" for the x axis. */
  unit: string;
}

const ALL: ResultKind[] = ["tran", "dc", "ac", "noise", "op", "stb", "sp", "hb"];

export const KINDS: KindDef[] = [
  { id: "min", label: "Minimum", about: "The lowest value.", analyses: ["tran", "dc"], signal: "net", window: true, unit: "signal" },
  { id: "max", label: "Maximum", about: "The highest value.", analyses: ["tran", "dc"], signal: "net", window: true, unit: "signal" },
  { id: "pkpk", label: "Peak to peak", about: "Highest minus lowest value.", analyses: ["tran", "dc"], signal: "net", window: true, unit: "signal" },
  { id: "mean", label: "Mean", about: "Time-weighted average.", analyses: ["tran"], signal: "net", window: true, unit: "signal" },
  { id: "rms", label: "RMS", about: "Root mean square.", analyses: ["tran"], signal: "net", window: true, unit: "signal" },
  { id: "value", label: "Value at", about: "The value at one time, or at one point of a DC sweep.", analyses: ["tran", "dc"], signal: "net", at: { label: "At", unit: "x" }, unit: "signal" },
  { id: "cross", label: "Crossing", about: "When (or at which swept value) the signal crosses a level.", analyses: ["tran", "dc"], signal: "net", at: { label: "Level", unit: "y" }, edge: true, nth: true, window: true, unit: "x" },
  { id: "freq", label: "Frequency", about: "From the 50 % rising crossings.", analyses: ["tran"], signal: "net", window: true, unit: "Hz" },
  { id: "period", label: "Period", about: "From the 50 % rising crossings.", analyses: ["tran"], signal: "net", window: true, unit: "s" },
  { id: "duty", label: "Duty cycle", about: "Share of a period spent above 50 %.", analyses: ["tran"], signal: "net", window: true, unit: "%" },
  { id: "rise", label: "Rise time", about: "10 % to 90 % of the first rising edge.", analyses: ["tran"], signal: "net", window: true, unit: "s" },
  { id: "fall", label: "Fall time", about: "90 % to 10 % of the first falling edge.", analyses: ["tran"], signal: "net", window: true, unit: "s" },
  { id: "delay", label: "Delay", about: "From a 50 % crossing of one signal to the next 50 % crossing of another.", analyses: ["tran"], signal: "net", reference: true, edge: true, refEdge: true, nth: true, window: true, unit: "s" },
  { id: "settle", label: "Settling time", about: "Time for a step response to stay within a tolerance of its final value.", analyses: ["tran"], signal: "net", at: { label: "Tolerance", unit: "%", fallback: 1 }, window: true, unit: "s" },
  { id: "overshoot", label: "Overshoot", about: "How far a step response goes past its final value, as a share of the step.", analyses: ["tran"], signal: "net", window: true, unit: "%" },
  { id: "slew", label: "Slew rate", about: "Slope between 10 % and 90 % of the first edge.", analyses: ["tran"], signal: "net", edge: true, window: true, unit: "V/s" },
  { id: "thd", label: "THD (FFT)", about: "Total harmonic distortion (harmonics 2..10 relative to fundamental).", analyses: ["tran"], signal: "net", window: true, unit: "dB" },
  { id: "snr", label: "SNR (FFT)", about: "Signal-to-noise ratio from the FFT spectrum.", analyses: ["tran"], signal: "net", window: true, unit: "dB" },
  { id: "sndr", label: "SNDR / SINAD (FFT)", about: "Signal-to-noise-and-distortion ratio from the FFT spectrum.", analyses: ["tran"], signal: "net", window: true, unit: "dB" },
  { id: "sfdr", label: "SFDR (FFT)", about: "Spurious-free dynamic range from the FFT spectrum.", analyses: ["tran"], signal: "net", window: true, unit: "dB" },
  { id: "enob", label: "ENOB (FFT)", about: "Effective number of bits: (SNDR − 1.76) / 6.02.", analyses: ["tran"], signal: "net", window: true, unit: "bits" },
  { id: "current", label: "Supply current", about: "Current a source delivers: at rest, or averaged over time.", analyses: ["tran", "op"], signal: "source", window: true, unit: "A" },
  { id: "power", label: "Average power", about: "Power a source delivers: at rest, or averaged over time.", analyses: ["tran", "op"], signal: "source", window: true, unit: "W" },
  { id: "op", label: "Resting value", about: "The value at the operating point.", analyses: ["op"], signal: "net", unit: "signal" },
  { id: "gain", label: "Low-frequency gain", about: "Gain at the lowest simulated frequency.", analyses: ["ac", "stb"], signal: "net", unit: "dB" },
  { id: "bandwidth", label: "−3 dB bandwidth", about: "Where the gain has fallen to half power.", analyses: ["ac", "stb"], signal: "net", unit: "Hz" },
  { id: "peaking", label: "Peaking", about: "How far the gain rises above its low-frequency value (0 dB when it never does).", analyses: ["ac"], signal: "net", unit: "dB" },
  { id: "ugf", label: "Unity-gain frequency", about: "Where the gain falls through 0 dB.", analyses: ["ac", "stb"], signal: "net", unit: "Hz" },
  { id: "pm", label: "Phase margin", about: "180° minus the phase lag at the unity-gain frequency.", analyses: ["ac", "stb"], signal: "net", unit: "°" },
  { id: "gm", label: "Gain margin", about: "How far the gain is below 0 dB where the phase lag reaches 180°.", analyses: ["ac", "stb"], signal: "net", unit: "dB" },
  { id: "gain_at", label: "Gain at", about: "Gain at one frequency.", analyses: ["ac", "stb", "sp"], signal: "net", at: { label: "Frequency", unit: "x" }, unit: "dB" },
  { id: "phase_at", label: "Phase at", about: "Phase at one frequency.", analyses: ["ac", "stb", "sp"], signal: "net", at: { label: "Frequency", unit: "x" }, unit: "°" },
  { id: "sp_k", label: "Min stability K", about: "Lowest Rollett stability factor K across the frequency sweep (> 1 is unconditionally stable).", analyses: ["sp"], signal: null, unit: "" },
  { id: "sp_nf", label: "Noise figure at", about: "RF noise figure (NF) at one frequency.", analyses: ["sp"], signal: null, at: { label: "Frequency", unit: "x" }, unit: "dB" },
  { id: "sp_mu", label: "Min stability µ", about: "Lowest Edwards–Sinsky stability factor µ across the sweep (> 1 alone means unconditionally stable).", analyses: ["sp"], signal: null, unit: "" },
  { id: "sp_gmax", label: "Max gain (MAG / MSG)", about: "Maximum available gain where the 2-port is unconditionally stable, maximum stable gain elsewhere; at one frequency, or the peak over the sweep.", analyses: ["sp"], signal: null, at: { label: "Frequency", unit: "x", optional: "Empty: the peak" }, unit: "dB" },
  { id: "sp_u", label: "Mason's gain U", about: "Unilateral power gain U at one frequency (invariant to lossless embedding; fmax is where it reaches 0 dB).", analyses: ["sp"], signal: null, at: { label: "Frequency", unit: "x" }, unit: "dB" },
  { id: "sp_fmax", label: "fmax (U = 0 dB)", about: "Maximum oscillation frequency: where Mason's unilateral gain U falls to 0 dB.", analyses: ["sp"], signal: null, unit: "Hz" },
  { id: "sp_ft", label: "fT (|h21| = 0 dB)", about: "Transition frequency: where the short-circuit current gain h21 = −2·S21 / ((1 − S11)(1 + S22) + S12·S21) falls to 0 dB.", analyses: ["sp"], signal: null, unit: "Hz" },
  { id: "sp_rl", label: "Return loss (worst)", about: "Lowest return loss −20·log10|Sii| of a reflection over the frequency window, or at one frequency.", analyses: ["sp"], signal: "net", at: { label: "Frequency", unit: "x", optional: "Empty: worst in the window" }, window: true, unit: "dB" },
  { id: "sp_vswr", label: "VSWR (worst)", about: "Highest VSWR (1 + |Sii|) / (1 − |Sii|) of a reflection over the frequency window, or at one frequency.", analyses: ["sp"], signal: "net", at: { label: "Frequency", unit: "x", optional: "Empty: worst in the window" }, window: true, unit: "" },
  { id: "sp_nf50", label: "NF from Z0 at", about: "Noise figure with a source of the reference impedance (Γs = 0), from the noise parameters: NFmin + 4·Rn/Z0·|Γopt|² / |1 + Γopt|².", analyses: ["sp"], signal: null, at: { label: "Frequency", unit: "x" }, unit: "dB" },
  { id: "sp_rn", label: "Noise resistance Rn at", about: "Equivalent noise resistance Rn: how fast the noise figure rises as the source moves away from Γopt.", analyses: ["sp"], signal: null, at: { label: "Frequency", unit: "x" }, unit: "Ω" },
  { id: "sp_gopt", label: "|Γopt| at", about: "Magnitude of the optimum source reflection coefficient Γopt (the source match that gives NFmin).", analyses: ["sp"], signal: null, at: { label: "Frequency", unit: "x" }, unit: "" },
  { id: "sp_gopt_phase", label: "∠Γopt at", about: "Angle of the optimum source reflection coefficient Γopt.", analyses: ["sp"], signal: null, at: { label: "Frequency", unit: "x" }, unit: "°" },
  { id: "sp_nfmin", label: "NFmin at", about: "Minimum noise figure (with the optimum source match) at one frequency.", analyses: ["sp"], signal: null, at: { label: "Frequency", unit: "x" }, unit: "dB" },
  { id: "noise", label: "Integrated noise", about: "RMS noise over a frequency range.", analyses: ["noise"], signal: "noise", window: true, unit: "V" },
  { id: "noise_at", label: "Noise density at", about: "Noise density at one frequency.", analyses: ["noise"], signal: "noise", at: { label: "Frequency", unit: "x" }, unit: "V/√Hz" },
  { id: "hb_fund", label: "Fundamental (HB)", about: "Peak amplitude at the fundamental tone of a harmonic balance run.", analyses: ["hb"], signal: "net", unit: "V" },
  { id: "hb_thd", label: "THD (HB)", about: "Harmonics 2, 3, … of the fundamental against the fundamental, from harmonic balance.", analyses: ["hb"], signal: "net", unit: "%" },
  { id: "hb_power", label: "Tone power (HB)", about: "Power of a tone delivered into the RF port on that net (its Z0), or into 50 Ω when it has none, in dBm: the fundamental, or the frequency given.", analyses: ["hb"], signal: "net", at: { label: "Tone frequency", unit: "x", optional: "Empty: the fundamental (f1)" }, unit: "dBm" },
  { id: "hb_imd3", label: "IMD3 (HB, two-tone)", about: "Worst third-order intermodulation product (2f1 − f2 or 2f2 − f1) against the two tones f1 and f2, in dBc.", analyses: ["hb"], signal: "net", unit: "dBc" },
  { id: "hb_oip3", label: "OIP3 (HB, two-tone)", about: "Output third-order intercept: tone power into the RF port on that net (its Z0; 50 Ω when it has none) + |IMD3| / 2, in dBm.", analyses: ["hb"], signal: "net", unit: "dBm" },
  { id: "hb_iip3", label: "IIP3 (HB, two-tone)", about: "Input third-order intercept referred to the power available from the RF port driving the input (the reference: the port, or the net on its plus pin): P_avs + |IMD3| / 2 of the output (the signal), in dBm. That is OIP3 minus the transducer gain, whatever the input match.", analyses: ["hb"], signal: "net", reference: true, unit: "dBm" },
  { id: "hb_iip3_v", label: "IIP3 as voltage (HB, two-tone)", about: "Input third-order intercept referred to the voltage at an input net (the reference): its tone amplitude + |IMD3| / 2 of the output (the signal), in dBV (dB relative to 1 V peak). OIP3 in dBV minus the voltage gain.", analyses: ["hb"], signal: "net", reference: true, unit: "dBV" },
  { id: "hb_pnoise", label: "Phase noise at offset", about: "Single-sideband phase noise L(f) of the carrier at an offset frequency: from a transient with noise on (ngspice: Transient → Phase noise). No simulator here has HB noise (Xyce has no .HBNOISE).", analyses: ["hb", "tran"], signal: null, at: { label: "Offset", unit: "Hz" }, unit: "dBc/Hz" },
  { id: "rf_ip1db", label: "Input P1dB (power sweep)", about: "Input power at 1 dB gain compression, from a sweep of an RF port's power (harmonic balance, or the steady state of a transient). The tone is HB's f1, or the frequency given.", analyses: ["hb", "tran"], signal: "net", at: { label: "Tone frequency", unit: "Hz", optional: "Empty: HB's f1 (enter it for a transient)" }, unit: "dBm" },
  { id: "rf_op1db", label: "Output P1dB (power sweep)", about: "Output power into the RF port on that net (its Z0; 50 Ω when it has none) at 1 dB gain compression, from a sweep of an RF port's power.", analyses: ["hb", "tran"], signal: "net", at: { label: "Tone frequency", unit: "Hz", optional: "Empty: HB's f1 (enter it for a transient)" }, unit: "dBm" },
  { id: "rf_pae", label: "Peak PAE (power sweep)", about: "Highest power-added efficiency (Pout − Pin) / PDC over a sweep of an RF port's power; PDC from the supply source chosen (its current must be recorded).", analyses: ["hb", "tran"], signal: "net", reference: true, refSource: true, at: { label: "Tone frequency", unit: "Hz", optional: "Empty: HB's f1 (enter it for a transient)" }, unit: "%" },
  { id: "hb_conv", label: "Conversion gain (HB)", about: "Voltage conversion gain: the output tone's amplitude (the signal, at the frequency given; |f2 − f1| when left empty) over the input tone's (the reference, at f1).", analyses: ["hb"], signal: "net", reference: true, at: { label: "Output frequency", unit: "x" }, unit: "dB" },
  { id: "expr", label: "Expression", about: "A calculation over other measurements and signals.", analyses: ALL, signal: null, unit: "" },
];

export const kindOf = (id: string): KindDef | undefined => KINDS.find((k) => k.id === id);

/** Names people reach for, by the kind that measures it. */
const KIND_ALIASES: Record<string, string> = { pp: "pkpk", p2p: "pkpk", peak_to_peak: "pkpk", final: "value", last: "value", avg: "mean", average: "mean", frequency: "freq", f: "freq", settling: "settle", slewrate: "slew", slew_rate: "slew", bw: "bandwidth", phase_margin: "pm", gain_margin: "gm", dcgain: "gain", dc_gain: "gain", i: "current", idd: "current", dc: "op", operating_point: "op" };

/** Names for a net's voltage, which kind measures by the analysis (`measurementProblem`). */
const VOLTAGE_WORDS = new Set(["voltage", "v", "volts", "node_voltage", "net_voltage", "dc_voltage", "level"]);

/**
 * Why a spec cannot be measured as written (an unknown kind, or one its analysis does not give),
 * with the kind or analysis to use instead; null when it can.
 */
export function measurementProblem(m: { kind: string; analysis: string }): string | null {
  const k = kindOf(m.kind);
  if (!k) {
    const key = m.kind.trim().toLowerCase().replace(/[\s-]+/g, "_");
    // A net's voltage is read by the analysis: its resting value at the operating point, its value at a time or sweep point otherwise.
    const voltage = VOLTAGE_WORDS.has(key) ? (m.analysis === "op" ? "op" : m.analysis === "tran" || m.analysis === "dc" ? "value" : undefined) : undefined;
    const near = (Object.hasOwn(KIND_ALIASES, key) ? KIND_ALIASES[key] : undefined) ?? voltage ?? KINDS.find((x) => x.id === key || x.label.toLowerCase() === m.kind.trim().toLowerCase())?.id;
    const hint = near === "value" ? (m.analysis === "dc" ? ` Use kind "value" with at set to the sweep point.` : ` Use kind "value" with at set to the time (the run's stop time for the end of a transient).`) : near ? ` Use kind "${near}" (${kindOf(near)!.label}).` : "";
    return `There is no measurement kind "${m.kind}".${hint || ` The kinds are: ${KINDS.map((x) => x.id).join(", ")}.`}`;
  }
  if (!Object.hasOwn(RESULT_LABEL, m.analysis)) return `There is no analysis "${m.analysis}" to measure from. Use one of: ${Object.keys(RESULT_LABEL).join(", ")}.`;
  if (!k.analyses.includes(m.analysis as ResultKind)) {
    const from = k.analyses.map((x) => RESULT_LABEL[x].toLowerCase()).join(" or ");
    const opHint = m.analysis === "op" && k.signal === "net" ? ` For a net's voltage at the operating point, use kind "op".` : "";
    return `"${k.label}" (${k.id}) is read from the ${from} analysis, not the ${RESULT_LABEL[m.analysis as ResultKind].toLowerCase()} one.${opHint}`;
  }
  return null;
}

const X_UNIT: Record<ResultKind, string> = { tran: "s", dc: "V", ac: "Hz", noise: "Hz", op: "", stb: "Hz", sp: "Hz", hb: "Hz" };

/** Unit a measurement's value is in. */
/**
 * The noise curve a noise measurement reads: input-referred for "inoise", "input" or the curve's
 * own name, else the output noise (the curve's name, "onoise", "output", the noise output net or
 * nothing at all).
 */
export function noiseCurve(signal: string | undefined): string {
  const s = (signal ?? "").trim().toLowerCase();
  return s === "inoise_spectrum" || s === "inoise" || s === "input" ? "inoise_spectrum" : "onoise_spectrum";
}

/**
 * The unit an '=' signal is in when the spec gives none: what the expression evaluates to
 * (=v(gate)-v(vin): V; =(i(a)+i(b))/2: A; =v(a)*i(b): W; =db20(v(o)): dB), none when unknown.
 */
export function expressionSignalUnit(signal: string | undefined): string {
  // The waveform evaluator's own unit algebra (inferBinaryUnit), on a stand-in for each signal, so
  // a spec reads the unit the expression evaluates to: sums of one unit keep it, a plain scale
  // factor keeps it (a mean), a factor of a hundred or more (`*1e3`) or a mix of units gives none
  // (combineUnits in core/wavemath.ts).
  const body = (signal ?? "").trim().replace(/^=/, "").trim();
  if (!body) return "";
  try {
    // Each signal stands in with the unit the results give it (v(…) V, i(…) A, zre_… Ω, nf dB).
    return evalWaveExpr(body, [0], (name) => ({ re: Float64Array.of(1), unit: variableUnit(name.toLowerCase()) })).unit;
  } catch {
    return "";
  }
}

export function unitOf(m: Measurement): string {
  const k = kindOf(m.kind);
  if (!k) return "";
  if (m.kind === "expr") return m.unit ?? "";
  const exprUnit = isExpressionSignal(m.signal) ? m.unit ?? (expressionSignalUnit(m.signal) || undefined) : undefined;
  if (isExpressionSignal(m.signal) && (k.unit === "signal" || (k.unit === "V/s" && exprUnit))) return k.unit === "V/s" ? `${exprUnit}/s` : exprUnit ?? "";
  if (k.unit === "signal") return m.signal ? variableUnit(traceVariable(m.signal)) : "V";
  if (k.unit === "x") return X_UNIT[m.analysis];
  if (k.unit === "V/s" && m.signal && variableUnit(traceVariable(m.signal)) === "A") return "A/s";
  return k.unit;
}

/** Unit of the `at` field of a measurement. */
export function atUnit(m: Measurement): string {
  const a = kindOf(m.kind)?.at;
  if (!a) return "";
  if (a.unit === "%") return "%";
  if (a.unit === "x") return X_UNIT[m.analysis];
  if (a.unit === "Hz") return "Hz";
  if (isExpressionSignal(m.signal)) return m.unit ?? expressionSignalUnit(m.signal);
  return m.signal ? variableUnit(traceVariable(m.signal)) : "V";
}

/** "1.234 ns", "45.2 %", "62.1°", "–" for nothing. */
export function formatValue(v: number | null | undefined, unit: string, digits = 4): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  if (unit === "%" || unit === "dB" || unit === "dBm" || unit === "dBV" || unit === "dBc" || unit === "dBc/Hz" || unit === "bits") return `${Number(v.toPrecision(digits))} ${unit}`;
  if (unit === "°") return `${Number(v.toPrecision(digits))}°`;
  if (unit === "°C") return `${Number(v.toPrecision(digits))} °C`;
  if (!unit) return String(Number(v.toPrecision(digits)));
  return eng(v, unit, digits);
}

const arrow = (e: Measurement["edge"]) => (e === "rise" ? "↑" : e === "fall" ? "↓" : "");
/** " (2nd)" for an occurrence other than the first, which is part of what a crossing or a delay measures. */
const nthText = (n: number | undefined) => {
  if (!n || n <= 1) return "";
  const tens = n % 100, last = n % 10;
  return ` (${n}${tens >= 11 && tens <= 13 ? "th" : last === 1 ? "st" : last === 2 ? "nd" : last === 3 ? "rd" : "th"})`;
};
const sig = (s: string | undefined) => (s ? variableLabel(traceVariable(s)) : "?");
const src = (s: string | undefined) => (s ? s.replace(/^supply_(.*)$/, "$1 supply").toUpperCase().replace(" SUPPLY", " supply") : "?");

/** One line saying what a measurement measures, e.g. "Delay A↑ → Y↓ · Transient". */
export function describe(m: Measurement): string {
  const k = kindOf(m.kind);
  const where = RESULT_LABEL[m.analysis];
  if (!k) return `Unknown measurement · ${where}`;
  if (m.kind === "expr") return `${m.expr || "(empty expression)"} · ${where}`;
  if (m.kind === "delay") return `Delay ${sig(m.reference)}${arrow(m.refEdge)} → ${sig(m.signal)}${arrow(m.edge)}${nthText(m.nth)} · ${where}`;
  // A loop-gain measurement with no signal reads the loop gain (as `measure` does), not a missing net.
  // "supply" alone is the drawing's one supply (`sourceId`), not a source called SUPPLY.
  const srcOf = (s: string | undefined) => (s?.toLowerCase() === "supply" ? "the supply" : src(s));
  const of = k.signal === "source" ? srcOf(m.signal) : k.signal === "noise" ? (noiseCurve(m.signal) === "inoise_spectrum" ? "input-referred" : "output") : m.analysis === "stb" && !m.signal ? "the loop gain" : sig(m.signal);
  let extra = "";
  if (k.at && m.kind !== "settle" && !(k.at.optional && m.at === undefined)) extra = ` ${m.kind === "cross" ? "through" : "at"} ${formatValue(m.at ?? 0, atUnit(m))}`;
  if (k.refSource) return `${k.label} of ${of} from ${srcOf(m.reference)}${extra} · ${where}`.replace(/\s+/g, " ");
  if (k.reference && m.analysis === "hb") return `${k.label} of ${of} from ${sig(m.reference)} · ${where}`;
  if (k.signal === null) return `${k.label}${extra} · ${where}`.replace(/\s+/g, " ");
  if (m.kind === "settle") extra = ` to ${m.at ?? 1} %`;
  if (m.kind === "cross" || m.kind === "slew") extra += arrow(m.edge) ? ` ${arrow(m.edge)}` : "";
  if (k.nth) extra += nthText(m.nth);
  return `${k.label}${k.at && m.kind !== "settle" && m.kind !== "cross" ? "" : ""} ${k.signal === "noise" ? `(${of})` : `of ${of}`}${extra} · ${where}`.replace(/\s+/g, " ");
}

/** A name for a new measurement, from what it measures. */
export function suggestName(m: Measurement, taken: string[]): string {
  const k = kindOf(m.kind);
  let base = k ? k.label : "Measurement";
  if (m.kind === "delay") base = `Delay ${sig(m.reference)}${arrow(m.refEdge)}→${sig(m.signal)}${arrow(m.edge)}`;
  else if (k?.signal === "net" && m.signal) base = `${k.label} ${sig(m.signal)}`;
  else if (k?.signal === "source" && m.signal) base = `${k.label} ${src(m.signal)}`;
  let name = base;
  for (let i = 2; taken.includes(name); i++) name = `${base} ${i}`;
  return name;
}

/** The name a measurement goes by inside expressions: lower case, letters, digits and underscores. */
export const exprName = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "_$1");

// ---------- evaluating ----------

export interface EvalContext {
  sets: ResultSet[];
  /** The operating point, when that analysis ran. */
  op: Map<string, number> | null;
  /**
   * Voltage sources and RF ports by lower-case name: the nets on their plus and minus pins, as in
   * the netlist, and for a port its impedance and the power it makes available at each tone.
   */
  sources: Record<string, SourceInfo>;
  /** The RF port whose available power the run's sweep steps (each family's value, dBm), if any. */
  powerSweepPort?: string;
}

export interface SourceInfo {
  p: string;
  n: string;
  port?: RfPortInfo;
}

/** An RF port as the measurements see it. */
export interface RfPortInfo {
  /** Resistance of the port's impedance (Ω): the part that absorbs and sources power. */
  r: number;
  /** Series reactance (Ω) at `xFreq` (Hz): an inductor when positive, a capacitor when negative. */
  x?: number;
  xFreq?: number;
  /** The tones the port drives: open-circuit EMF turned into available power, |Vs|² / (8·R), in dBm. */
  tones: { freq: number; dbm: number }[];
}

export interface Measured {
  value: number | null;
  /** Plain-language reason when there is no value. */
  why?: string;
  /** Positions on the x axis where the figure was taken, for the viewer's cursors. */
  marks?: number[];
  /** Plain-language caveat on a value that was measured but may not be what was meant. */
  note?: string;
}

const none = (why: string): Measured => ({ value: null, why });

/**
 * Why a loop gain's margins read 0 or less: it is positive feedback at DC. A latch does that, and so
 * does a loop that is stable closed while a second loop inside it is not with this one broken
 * (a supply wire the output device shares with the amplifier, after layout).
 */
const LATCHED = "The loop's feedback is positive at DC (its phase is 180°) and its gain is below 0 dB: the circuit has latched at a rail, where little gain is left. Check the feedback goes to the inverting input; the operating point shows the devices out of saturation.";
const POSITIVE_AT_DC = "The loop gain is positive feedback at DC, so the margins read 0 or less. If a transient step settles, a second loop closes inside this one, such as a supply or ground wire the output device shares with the amplifier: give that wire a route of its own or a width rule.";

/** Results of one simulator run, ready to be measured. */
export function contextOf(plots: PlotData[], sim: SimSettings, sources: EvalContext["sources"]): EvalContext {
  const swept = sim.sweep?.on ? /^(.+)\.powerDbm$/.exec(sim.sweep.target)?.[1] : undefined;
  return { sets: resultSets(plots, null, sim), op: opPoint(plots), sources, ...(swept ? { powerSweepPort: swept } : {}) };
}

/**
 * A signal written as an expression ("=v(outp) - v(outn)", "=v(out)/v(in)", "=deriv(out)"), worked
 * out point by point over the run with the waveform calculator, or why it cannot be. In AC, S-
 * parameter and stability results the expression stays complex, so gain and phase come from it.
 */
export function expressionColumn(set: ResultSet, expr: string): { x: Num; re: Num; im?: Num } | string {
  const f = set.families[0];
  if (!f) return "The result is empty.";
  const text = expr.replace(/^=/, "").trim();
  if (!text) return "Enter the signal expression.";
  try {
    const ev = evalWaveExpr(text, f.x, (vn) => {
      const c = f.columns.get(vn) ?? f.columns.get(vn.toLowerCase());
      return c ? { re: c.re, ...(c.im ? { im: c.im } : {}), unit: variableUnit(vn) } : null;
    }, set.x.unit);
    const complexKind = set.kind === "ac" || set.kind === "stb" || set.kind === "sp";
    return { x: f.x, re: ev.re, ...(ev.im ? { im: ev.im } : complexKind ? { im: new Float64Array(ev.re.length) } : {}) };
  } catch (e) {
    return `The expression ${text} could not be worked out: ${(e as Error).message.replace(/\.$/, "")}.`;
  }
}

/** True for a signal written as an expression ("=…"). */
export const isExpressionSignal = (s: string | undefined) => !!s && s.trim().startsWith("=");

function column(set: ResultSet, name: string): { x: Num; re: Num; im?: Num } | null {
  if (isExpressionSignal(name)) {
    const c = expressionColumn(set, name);
    return typeof c === "string" ? null : c;
  }
  const f = set.families[0];
  const c = f?.columns.get(name) ?? f?.columns.get(name.toLowerCase());
  return c ? { x: f.x, re: c.re, im: c.im } : null;
}

/**
 * What a result does have, for a signal it lacks: the curve the name was meant for, spelled
 * apart from it only by case or separators (`loopgain` for `loop_gain`), else every curve of a
 * result with a few.
 */
function resultHint(set: ResultSet, names: string[]): string {
  const keys = [...new Set([...(set.families[0]?.columns.keys() ?? [])].map((k) => k.toLowerCase()))];
  const norm = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, "");
  const want = new Set(names.map(norm));
  // As a spec writes it: a net's voltage by its name.
  const typed = (k: string) => /^v\([^()]+\)$/.test(k) ? k.slice(2, -1) : k;
  const near = keys.filter((k) => want.has(norm(k)) || want.has(norm(typed(k))));
  if (near.length) return ` Did you mean ${near.map(typed).join(" or ")}?`;
  return keys.length && keys.length <= 6 ? ` It has ${keys.map(typed).join(", ")}.` : "";
}

const zeros = (n: number) => new Float64Array(n);

/** The sources a measurement can name, for a message. */
const sourceHint = (sources: EvalContext["sources"]) => {
  const ids = Object.keys(sources);
  // As a spec names them: a supply by its key ("core"), any other source by its name.
  const named = (id: string) => (id.startsWith("supply_") ? `"${id.slice(7)}" (the ${id.slice(7)} supply)` : `"${id}"`);
  return ids.length ? ` Choose one of ${ids.slice(0, 6).map(named).join(", ")}.` : "";
};

/**
 * The source a measurement names: its id, or a supply by its key ("core"), as the results show it
 * ("core supply", "supply_core") or by its net ("vdd"), and "supply" alone the drawing's one supply.
 */
export function sourceId(sources: EvalContext["sources"], raw: string): string | null {
  // A source's current names the source: i(VL) is VL.
  const typed = raw.trim().toLowerCase();
  const name = /^i\(\s*([^()]+?)\s*\)$/.exec(typed)?.[1] ?? typed;
  if (sources[name]) return name;
  if (sources[`supply_${name}`]) return `supply_${name}`;
  const word = /^(\w+)\s+supply$/.exec(name)?.[1];
  if (word && sources[`supply_${word}`]) return `supply_${word}`;
  // "supply" alone (or its current), with no source of that name: the drawing's supply when it has one.
  const supplies = Object.keys(sources).filter((k) => k.startsWith("supply_"));
  if (name === "supply" && supplies.length === 1) return supplies[0];
  const byNet = Object.keys(sources).filter((k) => k.startsWith("supply_") && sources[k].p === name && sources[k].n === "0");
  return byNet.length === 1 ? byNet[0] : null;
}

/**
 * `i(VL)`, `i(core)` or `i(vdd)` in a signal or expression: the current of that source as the
 * results name it (`i(vvl)`, the netlist's element; `i(vsupply_core)`). A name that is no source
 * is kept as written.
 */
export function sourceCurrentNames(text: string, sources: EvalContext["sources"]): string {
  return text.replace(/\bi\(\s*([^()]+?)\s*\)/gi, (all, name: string) => {
    const id = sourceId(sources, name);
    return id ? `i(v${id})` : all;
  });
}

/** v(p) − v(n) of a source over an analysis, and the current through it. */
function sourceCurves(set: ResultSet, ctx: EvalContext, raw: string): { x: Num; v: Num; i: Num } | string {
  const name = sourceId(ctx.sources, raw) ?? raw;
  const s = ctx.sources[name.toLowerCase()];
  if (!s) return `Source ${src(raw)} is not in the drawing.${sourceHint(ctx.sources)}`;
  const i = column(set, `i(v${name.toLowerCase()})`);
  if (!i) return `The current of ${src(name)} was not recorded.`;
  const node = (n: string) => (n === "0" ? zeros(i.x.length) : column(set, `v(${n})`)?.re ?? null);
  const p = node(s.p);
  const n = node(s.n);
  if (!p || !n) return `The voltage across ${src(name)} was not recorded.`;
  const v = s.n === "0" ? p : Array.from(p, (a, k) => a - n[k]);
  return { x: i.x, v, i: i.re };
}

/** Load impedance of the harmonic-balance power figures (dBm, OIP3, P1dB) on a net with no RF port. */
const HB_Z0 = 50;

const sameFreq = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b));

/** The RF port a reference names: by its name, or by the net on its plus pin. */
function portOf(ctx: EvalContext, ref: string): { name: string; info: RfPortInfo } | null {
  const want = ref.toLowerCase();
  const byName = ctx.sources[want];
  if (byName?.port) return { name: want, info: byName.port };
  for (const [name, s] of Object.entries(ctx.sources)) if (s.port && s.p === want && s.n === "0") return { name, info: s.port };
  return null;
}

/** A port's impedance at frequency `f`: R plus its series inductor's or capacitor's reactance there. */
function portImpedance(info: RfPortInfo, f: number): HbComplex {
  const x = info.x ?? 0;
  if (x === 0 || !(info.xFreq! > 0) || !(f > 0)) return { re: info.r, im: x };
  return { re: info.r, im: x > 0 ? (x * f) / info.xFreq! : (x * info.xFreq!) / f };
}

/** What a net's tone power is delivered into: the RF port on it (to ground), else 50 Ω. */
function loadAt(ctx: EvalContext, signal: string, f: number): number | HbComplex {
  const want = signal.toLowerCase();
  for (const s of Object.values(ctx.sources)) if (s.port && s.p === want && s.n === "0") return portImpedance(s.port, f);
  return HB_Z0;
}

/**
 * The power (dBm) a port makes available at tone `f` in this result: from its settings, or the
 * family's swept value when the run steps that port's power. Null when it drives no tone at `f`.
 */
function availableAt(ctx: EvalContext, set: ResultSet, port: { name: string; info: RfPortInfo }, f: number): number | null {
  const i = port.info.tones.findIndex((t) => sameFreq(t.freq, f));
  if (i < 0) return null;
  const swept = set.families[0]?.value;
  if (i === 0 && ctx.powerSweepPort?.toLowerCase() === port.name && swept !== null && swept !== undefined && Number.isFinite(swept)) return swept;
  return port.info.tones[i].dbm;
}

/** The S-parameter figures: stability, gains, fT / fmax, reflections and noise. */
function measureSp(m: Measurement, set: ResultSet, z0 = 50): Measured {
  const inRange = (x: Num, f: number) => f >= x[0] && f <= x[x.length - 1];
  if (m.kind === "sp_nf50" || m.kind === "sp_rn" || m.kind === "sp_gopt" || m.kind === "sp_gopt_phase") {
    if (m.at === undefined) return none("Enter the frequency.");
    const nfmin = column(set, "nfmin");
    const sopt = column(set, "sopt") ?? column(set, "gopt") ?? column(set, "gammaopt");
    const rn = column(set, "rn");
    if (!nfmin || !sopt?.im || !rn) return none("The noise parameters were not calculated: turn on RF noise in the S-parameter settings.");
    if (!inRange(nfmin.x, m.at)) return none("That frequency is outside the simulated range.");
    const at = (y: Num) => valueAtLog(nfmin.x, y, m.at!);
    const p = twoPortNoiseParams(at(nfmin.re), { re: at(sopt.re), im: at(sopt.im!) }, at(rn.re), z0);
    const value = m.kind === "sp_nf50" ? p.nf50Db : m.kind === "sp_rn" ? p.rnOhm : m.kind === "sp_gopt" ? Math.hypot(p.gammaOpt.re, p.gammaOpt.im) : (Math.atan2(p.gammaOpt.im, p.gammaOpt.re) * 180) / Math.PI;
    return Number.isFinite(value) ? { value, marks: [m.at] } : none("The noise parameters at that frequency give no finite value.");
  }
  if (m.kind === "sp_nf" || m.kind === "sp_nfmin") {
    if (m.at === undefined) return none("Enter the frequency.");
    const nf = column(set, m.kind === "sp_nf" ? "nf" : "nfmin");
    if (!nf) return none("Noise figure was not calculated: turn on RF noise in S-parameter settings.");
    if (!inRange(nf.x, m.at)) return none("That frequency is outside the simulated range.");
    return { value: valueAtLog(nf.x, nf.re, m.at), marks: [m.at] };
  }
  if (m.kind === "sp_rl" || m.kind === "sp_vswr") {
    if (!m.signal) return none("Choose a reflection (S11, S22, …).");
    const ij = /^s_(\d+)_(\d+)$/.exec(m.signal);
    if (!ij || ij[1] !== ij[2]) return none(`${sig(m.signal)} is a transmission: choose a reflection such as S11 or S22.`);
    const c = column(set, m.signal);
    if (!c?.im) return none(`${sig(m.signal)} is not in the S-parameter results.`);
    const im = c.im;
    const rl = Array.from(c.re, (re, i) => returnLossDb(re, im[i]));
    if (m.at !== undefined) {
      if (!inRange(c.x, m.at)) return none("That frequency is outside the simulated range.");
      const r = valueAtLog(c.x, rl, m.at);
      const g = Math.pow(10, -r / 20);
      return { value: m.kind === "sp_rl" ? r : g >= 1 ? Infinity : (1 + g) / (1 - g), marks: [m.at] };
    }
    const lo = m.from ?? -Infinity;
    const hi = m.to ?? Infinity;
    let worst = -1;
    for (let i = 0; i < c.x.length; i++) if (c.x[i] >= lo && c.x[i] <= hi && (worst < 0 || rl[i] < rl[worst])) worst = i;
    if (worst < 0) return none("The frequency window is outside the simulated range.");
    return { value: m.kind === "sp_rl" ? rl[worst] : vswr(c.re[worst], im[worst]), marks: [c.x[worst]] };
  }
  const s11 = column(set, "s_1_1"), s12 = column(set, "s_1_2"), s21 = column(set, "s_2_1"), s22 = column(set, "s_2_2");
  if (!s11?.im || !s12?.im || !s21?.im || !s22?.im) return none("This figure needs a 2-port S-parameter simulation (RF ports 1 and 2).");
  const a = { re: s11.re, im: s11.im }, b = { re: s12.re, im: s12.im }, c = { re: s21.re, im: s21.im }, d = { re: s22.re, im: s22.im };
  const x = s11.x;
  if (m.kind === "sp_ft" || m.kind === "sp_fmax") {
    const f = m.kind === "sp_ft" ? transitionFrequency(x, a, b, c, d) : maxOscillationFrequency(x, a, b, c, d);
    return f === null ? none(`${m.kind === "sp_ft" ? "|h21|" : "U"} does not fall through 0 dB within the sweep: extend the S-parameter sweep to higher frequencies.`) : { value: f, marks: [f] };
  }
  const met = twoPortMetrics(a, b, c, d);
  const extreme = (arr: Float64Array, lowest: boolean) => {
    let best = -1;
    for (let i = 0; i < arr.length; i++) if (Number.isFinite(arr[i]) && (best < 0 || (lowest ? arr[i] < arr[best] : arr[i] > arr[best]))) best = i;
    return best;
  };
  if (m.kind === "sp_k" || m.kind === "sp_mu") {
    const i = extreme(m.kind === "sp_k" ? met.k : met.mu, true);
    return i < 0 ? none(`${m.kind === "sp_k" ? "Rollett K" : "µ"} could not be computed.`) : { value: (m.kind === "sp_k" ? met.k : met.mu)[i], marks: [x[i]] };
  }
  const arr = m.kind === "sp_gmax" ? met.gmaxDb : met.uDb;
  if (m.at === undefined) {
    if (m.kind === "sp_u") return none("Enter the frequency.");
    const i = extreme(arr, false);
    return i < 0 ? none("The gain could not be computed (S21 or S12 is zero).") : { value: arr[i], marks: [x[i]] };
  }
  if (!inRange(x, m.at)) return none("That frequency is outside the simulated range.");
  return { value: valueAtLog(x, arr, m.at), marks: [m.at] };
}

/** Phase noise at an offset, from the HB noise result (a noise set whose x axis is the offset). */
function measurePhaseNoise(m: Measurement, ctx: EvalContext): Measured {
  if (m.at === undefined || !(m.at > 0)) return none("Enter the offset frequency.");
  const set = ctx.sets.find((s) => s.kind === "noise" && s.families[0]?.columns.has("phase_noise"));
  const c = set?.families[0]?.columns.get("phase_noise");
  if (!set || !c) return none("No phase-noise result: turn on Transient → Phase noise (ngspice), or phase noise in the harmonic balance settings (Xyce).");
  const v = phaseNoiseAt(set.families[0].x, c.re, m.at);
  return v === null ? none("That offset is outside the phase-noise sweep.") : { value: v, marks: [m.at] };
}

/**
 * P1dB and PAE over a sweep of an RF port's power: every family of the run is one input power
 * (its swept value, dBm). Pout is the output tone into 50 Ω, from harmonic balance or from the
 * steady state at the end of a transient (core/rf-sweeps.ts).
 */
function measurePowerSweep(m: Measurement, ctx: EvalContext): Measured {
  const set = ctx.sets.find((s) => s.kind === m.analysis);
  if (!set || !set.families.length) return none(`No ${RESULT_LABEL[m.analysis].toLowerCase()} result: turn that analysis on in the simulation settings.`);
  if (!m.signal) return none("Choose the output signal.");
  const fams = set.families.filter((f) => f.value !== null && Number.isFinite(f.value));
  if (fams.length < 3) return none("This needs a sweep of an RF port's power (Simulate → Sweep → the port's RF power) with at least three steps.");
  const f0 = m.at ?? set.tones?.[0];
  if (!(f0 !== undefined && f0 > 0)) return none("Enter the tone frequency (the RF port's frequency).");
  const name = traceVariable(m.signal);
  const points: PowerSweepPoint[] = [];
  for (const fam of fams) {
    const c = fam.columns.get(name);
    if (!c) return none(`${sig(m.signal)} is not in the results: measure a net or source the circuit has.`);
    let amp: number | null;
    let phase: number | undefined;
    let window: [number, number] | null = null;
    if (m.analysis === "hb") {
      if (!c.im) return none(`${sig(m.signal)} has no phasors in the harmonic balance result.`);
      amp = hbAmplitude({ freq: fam.x, re: c.re, im: c.im }, f0);
      const k = Array.from(fam.x).findIndex((f) => Math.abs(f - f0) <= 1e-6 * f0);
      phase = k >= 0 ? (Math.atan2(c.im[k], c.re[k]) * 180) / Math.PI : undefined;
    } else {
      try {
        const t = extractToneFromTransient(fam.x, c.re, f0);
        amp = t.amplitude;
        phase = t.phaseDeg;
        window = [t.from, t.to];
      } catch (e) {
        return none((e as Error).message);
      }
    }
    if (amp === null) return none(`The result has no tone at ${formatValue(f0, "Hz")}.`);
    const p: PowerSweepPoint = { pinDbm: fam.value!, poutDbm: dbm(amp, loadAt(ctx, m.signal, f0)), phaseDeg: phase };
    if (m.kind === "rf_pae") {
      if (!m.reference) return none("Choose the supply source whose power the amplifier draws.");
      const s = ctx.sources[m.reference.toLowerCase()];
      const i = fam.columns.get(`i(v${m.reference.toLowerCase()})`);
      if (!s || !i) return none(`The current of ${src(m.reference)} was not recorded. Record source currents (Simulate → Options), and simulate again.`);
      const node = (n: string) => (n === "0" ? null : fam.columns.get(`v(${n})`)?.re ?? undefined);
      const vp = node(s.p);
      const vn = node(s.n);
      if (vp === undefined || vn === undefined) return none(`The voltage across ${src(m.reference)} was not recorded.`);
      if (m.analysis === "hb") {
        // The DC bins (frequency 0): PDC = −V·I.
        const v = (vp?.[0] ?? 0) - (vn?.[0] ?? 0);
        p.pdcW = -v * i.re[0];
      } else {
        const v = Float64Array.from(i.re, (_, k) => (vp?.[k] ?? 0) - (vn?.[k] ?? 0));
        p.pdcW = -averagePower(fam.x, v, i.re, window![0], window![1]);
      }
    }
    points.push(p);
  }
  let a;
  try {
    a = analyzePowerSweep(points);
  } catch (e) {
    return none((e as Error).message);
  }
  if (m.kind === "rf_pae") return a.peakPae ? { value: a.peakPae.pct } : none("PAE needs the DC power: the supply must deliver power in every step.");
  if (a.ip1dbDbm === null) return none("The gain never falls 1 dB in this sweep: sweep to a higher input power.");
  return { value: m.kind === "rf_ip1db" ? a.ip1dbDbm : a.op1dbDbm };
}

function measureOne(m: Measurement, ctx: EvalContext): Measured {
  const k = kindOf(m.kind);
  const problem = measurementProblem(m);
  if (!k || problem) return none(problem ?? `There is no measurement kind "${m.kind}".`);
  // A net signal may name a source's current as i(<source>); a source kind names the source itself.
  if (k.signal !== "source") {
    const names = (x: string | undefined) => x && sourceCurrentNames(x, ctx.sources);
    m = { ...m, signal: names(m.signal), reference: names(m.reference) };
  }
  const from = m.from ?? -Infinity;
  const to = m.to ?? Infinity;

  if (m.analysis === "op") {
    if (!ctx.op) return none("No operating point: turn that analysis on in the simulation settings.");
    const get = (name: string) => (name === "0" ? 0 : ctx.op!.get(name) ?? ctx.op!.get(name.toLowerCase()));
    if (m.kind === "op") {
      if (!m.signal) return none("Choose a signal.");
      if (isExpressionSignal(m.signal)) {
        // "=(v(outp)+v(outn))/2": worked out on the operating point's one sample.
        const text = m.signal.trim().replace(/^=/, "").trim();
        try {
          const ev = evalWaveExpr(text, [0], (vn) => {
            const x = get(vn) ?? get(traceVariable(vn));
            return x === undefined ? null : { re: Float64Array.of(x), unit: variableUnit(vn) };
          });
          const v = ev.re[0];
          return Number.isFinite(v) ? { value: v } : none(`The expression ${text} has no value at the operating point: check it does not divide by zero or take the log of a negative value.`);
        } catch (e) {
          return none(`The expression ${text} could not be worked out: ${(e as Error).message.replace(/\.$/, "")}. Fix the expression, or measure one net.`);
        }
      }
      const v = get(traceVariable(m.signal));
      return v === undefined ? none(`${sig(m.signal)} is not in the results: measure a net or source the circuit has.`) : { value: v };
    }
    const id = m.signal ? (sourceId(ctx.sources, m.signal) ?? m.signal.toLowerCase()) : "";
    const s = ctx.sources[id];
    if (!s) return none(m.signal ? `Source ${src(m.signal)} is not in the drawing.${sourceHint(ctx.sources)}` : "Choose a source.");
    const i = ctx.op.get(`i(v${id})`);
    const vp = get(s.p === "0" ? "0" : `v(${s.p})`);
    const vn = get(s.n === "0" ? "0" : `v(${s.n})`);
    if (i === undefined || vp === undefined || vn === undefined) return none(`The current of ${src(m.signal)} was not recorded.`);
    // The simulator counts current into the plus pin; a source that delivers power has it negative.
    return { value: m.kind === "current" ? -i : -(vp - vn) * i };
  }

  if (m.kind === "hb_pnoise") return measurePhaseNoise(m, ctx);
  if (m.kind === "rf_ip1db" || m.kind === "rf_op1db" || m.kind === "rf_pae") return measurePowerSweep(m, ctx);

  const set = ctx.sets.find((s) => s.kind === m.analysis);
  if (!set || !set.families.length) return none(`No ${RESULT_LABEL[m.analysis].toLowerCase()} result: turn that analysis on in the simulation settings.`);

  if (k.signal === "source") {
    if (!m.signal) return none("Choose a source.");
    const c = sourceCurves(set, ctx, m.signal);
    if (typeof c === "string") return none(c);
    const mean = m.kind === "current" ? meanProduct(c.x, c.i, null, from, to) : meanProduct(c.x, c.v, c.i, from, to);
    return mean === null ? none("The window is outside the simulated time.") : { value: -mean };
  }

  if (m.analysis === "sp" && m.kind.startsWith("sp_")) {
    // The reference impedance of the noise figure: the RF ports' (when they agree), else 50 Ω.
    const rs = [...new Set(Object.values(ctx.sources).flatMap((s) => (s.port ? [s.port.r] : [])))];
    return measureSp(m, set, rs.length === 1 && rs[0] > 0 ? rs[0] : 50);
  }

  if (m.analysis === "hb") {
    const f1 = set.tones?.[0];
    if (f1 === undefined) return none("The harmonic balance result does not say which tones ran. Simulate again.");
    const phasor = (s: string | undefined) => {
      const c = s ? column(set, traceVariable(s)) : null;
      return c?.im ? { freq: c.x, re: c.re, im: c.im } : null;
    };
    if (!m.signal) return none("Choose a signal.");
    const out = phasor(m.signal);
    if (!out) return none(`${sig(m.signal)} is not in the harmonic balance results.`);
    if (m.kind === "hb_fund") {
      const a = hbAmplitude(out, f1);
      return a === null ? none("The result has no tone at the fundamental.") : { value: a, marks: [f1] };
    }
    if (m.kind === "hb_thd") {
      const t = hbThd(out, f1);
      return t ? { value: 100 * t.ratio, marks: [f1] } : none("Raise the number of harmonics to 2 or more: there is no second harmonic to compare.");
    }
    const f2 = set.tones?.[1];
    if (m.kind === "hb_power") {
      const f = m.at ?? f1;
      const a = hbAmplitude(out, f);
      return a === null ? none(`The result has no tone at ${formatValue(f, "Hz")}. Enter a frequency that ran (a harmonic or mixing product).`) : { value: dbm(a, loadAt(ctx, m.signal, f)), marks: [f] };
    }
    if (m.kind === "hb_imd3" || m.kind === "hb_oip3" || m.kind === "hb_iip3" || m.kind === "hb_iip3_v") {
      if (f2 === undefined) return none("IMD3 and IP3 need a two-tone run: set the second tone f2 in the harmonic balance settings (and a second tone on the RF port).");
      if (!hbImd3(out, f1, f2)) return none(`${sig(m.signal)} has no third-order product at 2f1 − f2 or 2f2 − f1: raise the number of harmonics, or check that both tones reach it.`);
      if (m.kind === "hb_imd3") return { value: hbImd3(out, f1, f2)!.dbc, marks: [f1, f2] };
      if (m.kind === "hb_oip3") {
        // The two tones are close together: the load at their mean frequency.
        const v = hbOip3(out, f1, f2, loadAt(ctx, m.signal, (f1 + f2) / 2));
        return v === null ? none("OIP3 could not be computed.") : { value: v, marks: [f1, f2] };
      }
      if (!m.reference) return none(m.kind === "hb_iip3" ? "Choose the RF port that drives the input (or the net on its plus pin) as the reference." : "Choose the input net as the reference.");
      if (m.kind === "hb_iip3_v") {
        const input = phasor(m.reference);
        if (!input) return none(`${sig(m.reference)} is not in the harmonic balance results.`);
        const v = hbIip3(out, f1, f2, { voltage: input });
        return v === null ? none(`${sig(m.reference)} has no tone at f1 and f2: choose the net the two tones drive.`) : { value: v, marks: [f1, f2] };
      }
      // Power-referred: the power the source makes available, never the input node's voltage,
      // which depends on the input match (an open gate sees twice the matched voltage).
      const port = portOf(ctx, m.reference);
      if (!port) return none(`IIP3 in dBm is referred to the power an RF port makes available, and ${sig(m.reference)} is not driven by one. Drive the input from an RF port with a power set, and choose it as the reference; or measure "IIP3 as voltage" (dBV) at this net.`);
      const p1 = availableAt(ctx, set, port, f1);
      const p2 = availableAt(ctx, set, port, f2);
      if (p1 === null || p2 === null) return none(`The RF port ${port.name.toUpperCase()} does not drive both tones (${formatValue(f1, "Hz")} and ${formatValue(f2, "Hz")}): set its frequency and second tone to the harmonic balance tones f1 and f2.`);
      const v = hbIip3(out, f1, f2, { availableDbm: [p1, p2] });
      return v === null ? none("IIP3 could not be computed.") : { value: v, marks: [f1, f2] };
    }
    const fOut = m.at ?? (f2 !== undefined ? Math.abs(f2 - f1) : f1);
    if (!m.reference) return none("Choose the input signal as the reference.");
    const input = phasor(m.reference);
    if (!input) return none(`${sig(m.reference)} is not in the harmonic balance results.`);
    const g = hbConversionGain(out, fOut, input, f1);
    return g === null ? none(`The result has no tone at ${formatValue(fOut, "Hz")}. Enter a mixing product that ran (e.g. |f2 − f1|).`) : { value: g, marks: [fOut] };
  }

  const wantSignal = m.analysis === "stb" ? m.signal || "loop_gain" : k.signal === "noise" ? noiseCurve(m.signal) : m.signal;
  if (!wantSignal) return none("Choose a signal.");
  const name = k.signal === "noise" ? wantSignal : traceVariable(wantSignal);
  if (k.signal === "net" && isExpressionSignal(name)) {
    const ec = expressionColumn(set, name);
    if (typeof ec === "string") return none(ec);
  }
  const c = column(set, name);
  if (!c) return none(`${k.signal === "noise" ? "That noise curve" : sig(wantSignal)} is not in the ${RESULT_LABEL[m.analysis].toLowerCase()} results.${k.signal === "noise" ? "" : resultHint(set, [name, wantSignal])}`);
  const { x, re } = c;

  if (m.analysis === "ac" || m.analysis === "stb" || m.analysis === "sp") {
    if (!c.im) return none(`The ${RESULT_LABEL[m.analysis]} result has no phase information.`);
    const { db, phase } = bode(re, c.im);
    if (m.kind === "gain_at" || m.kind === "phase_at") {
      if (m.at === undefined) return none("Enter the frequency.");
      if (m.at < x[0] || m.at > x[x.length - 1]) return none("That frequency is outside the simulated range.");
      return { value: valueAtLog(x, m.kind === "gain_at" ? db : phase, m.at), marks: [m.at] };
    }
    const a = m.analysis === "stb" ? stbMeasures(x, db, phase) : acMeasures(x, db, phase);
    if (!a) return none(`The ${RESULT_LABEL[m.analysis]} analysis has too few points.`);
    const latched = m.analysis === "stb" && a.positiveAtDc && a.lowGain <= 0 ? LATCHED : null;
    if (m.kind === "gain") return { value: a.lowGain, marks: [x[0]], ...(latched ? { note: latched } : {}) };
    if (m.kind === "peaking") {
      let k = 0;
      for (let i = 1; i < db.length; i++) if (db[i] > db[k]) k = i;
      return { value: db[k] - a.lowGain, marks: [x[k]] };
    }
    if (m.kind === "bandwidth") return a.bandwidth === null ? none("The gain never falls 3 dB within the simulated range.") : { value: a.bandwidth, marks: [a.bandwidth] };
    if (latched && (m.kind === "ugf" || m.kind === "pm" || m.kind === "gm")) return none(latched);
    if (m.kind === "ugf") return a.unityFreq === null ? none("No unity-gain crossing: the gain never falls through 0 dB within the simulated range. Extend the AC sweep to higher frequencies, or raise the gain.") : { value: a.unityFreq, marks: [a.unityFreq] };
    const note = a.positiveAtDc ? { note: latched ?? POSITIVE_AT_DC } : {};
    if (m.kind === "pm") return a.phaseMargin === null ? none("No unity-gain crossing: the gain never falls through 0 dB, so there is no phase margin to read. Extend the AC sweep, or raise the gain.") : { value: a.phaseMargin, marks: [a.unityFreq!], ...note };
    return a.gainMargin === null ? none("The phase lag never reaches 180° within the simulated range.") : { value: a.gainMargin, marks: [a.phaseCrossFreq!], ...note };
  }

  if (m.analysis === "noise") {
    if (m.kind === "noise_at") {
      if (m.at === undefined) return none("Enter the frequency.");
      if (m.at < x[0] || m.at > x[x.length - 1]) return none("That frequency is outside the simulated range.");
      // Density follows a power law between points, so interpolate in log-log.
      const logs = Array.from(re, (d) => Math.log(Math.max(d, 1e-300)));
      return { value: Math.exp(valueAtLog(x, logs, m.at)), marks: [m.at] };
    }
    const lo = Math.max(from, x[0]);
    const hi = Math.min(to, x[x.length - 1]);
    if (!(hi > lo)) return none("The frequency range is outside the simulated range.");
    return { value: integrateNoise(x, re, lo, hi), marks: [lo, hi] };
  }

  // Transient and DC sweep.
  const lo = Math.max(from, Math.min(x[0], x[x.length - 1]));
  const hi = Math.min(to, Math.max(x[0], x[x.length - 1]));
  if (!(hi > lo)) return none("The window is outside the simulated range.");
  const window = m.from !== undefined || m.to !== undefined ? [lo, hi] : undefined;

  if (m.kind === "value") {
    if (m.at === undefined) return none(`Enter where to read the value.`);
    if (m.at < lo || m.at > hi) return none("That point is outside the simulated range.");
    return { value: valueAt(x, re, m.at), marks: [m.at] };
  }
  if (m.kind === "cross") {
    if (m.at === undefined) return none("Enter the level.");
    const t = crossingTime(x, re, m.at, m.edge ?? "either", m.nth ?? 1, lo, hi);
    return t === null ? none(`${sig(m.signal)} never crosses ${formatValue(m.at, atUnit(m))}${arrow(m.edge) ? ` ${m.edge === "rise" ? "rising" : "falling"}` : ""}${(m.nth ?? 1) > 1 ? ` ${m.nth} times` : ""}.`) : { value: t, marks: [t] };
  }
  if (m.kind === "min" || m.kind === "max" || m.kind === "pkpk") {
    if (m.analysis === "dc") {
      let mn = Infinity;
      let mx = -Infinity;
      let at = [lo, lo];
      for (let i = 0; i < x.length; i++) {
        if (x[i] < lo || x[i] > hi) continue;
        if (re[i] < mn) (mn = re[i]), (at[0] = x[i]);
        if (re[i] > mx) (mx = re[i]), (at[1] = x[i]);
      }
      if (!Number.isFinite(mn)) return none("The window holds no points.");
      return m.kind === "min" ? { value: mn, marks: [at[0]] } : m.kind === "max" ? { value: mx, marks: [at[1]] } : { value: mx - mn, marks: at };
    }
  }
  if (m.kind === "delay") {
    if (!m.reference) return none("Choose the signal the delay starts from.");
    const ref = column(set, traceVariable(m.reference));
    if (!ref) return none(`${sig(m.reference)} is not in the results: measure against a net the circuit has.`);
    // Each edge is timed at the middle of its own signal's swing; a voltage that swings under a
    // fifth as far as the voltage the delay starts from (an output bumped by the clock but not
    // switching, as a comparator's when it decides the other way) has no edge to time. A level
    // shifter's or a CML output's smaller swing is still an edge.
    const ra = range(x, ref.re, lo, hi), rb = range(x, re, lo, hi);
    const swingA = ra.max - ra.min, swingB = rb.max - rb.min;
    const isCurrent = (t: string) => /^i\(/i.test(traceVariable(t));
    if (!isCurrent(m.signal ?? "") && !isCurrent(m.reference) && swingA > 0 && swingB < swingA / 5) return none(`${sig(m.signal)} swings only ${formatValue(swingB, "V", 3)} while ${sig(m.reference)} swings ${formatValue(swingA, "V", 3)}, so it does not switch in this window. Check the waveform: the circuit may have switched another output instead.`);
    const d = delayBetween(x, ref.re, re, { fromEdge: m.refEdge ?? "either", toEdge: m.edge ?? "either", nth: m.nth ?? 1, from: lo, to: hi });
    if (d?.later) {
      const nth = Math.max(1, Math.round(m.nth ?? 1));
      const edges = `${d.later} more ${sig(m.reference)}${arrow(m.refEdge)} edge${d.later === 1 ? "" : "s"}`;
      return { value: d.time, marks: [d.start, d.end], note: `${sig(m.signal)}${arrow(m.edge)} came only after ${edges}, so it answers ${d.later === 1 ? "that edge" : "a later edge"}, not this one (an output already past mid-swing at the start, such as a latch at its balanced operating point, has no edge here). Measure from edge ${nth + d.later} instead (nth ${nth + d.later}).` };
    }
    return d ? { value: d.time, marks: [d.start, d.end] } : none(`No ${sig(m.reference)}${arrow(m.refEdge)} edge followed by ${/^[AEIOU]/i.test(sig(m.signal)) ? "an" : "a"} ${sig(m.signal)}${arrow(m.edge)} edge was found.`);
  }
  if (m.kind === "settle") {
    const s = settlingTime(x, re, (m.at ?? 1) / 100, lo, hi);
    return s ? { value: s.time, marks: [lo, s.at] } : none(`${sig(m.signal)} does not settle within the window.`);
  }
  if (m.kind === "overshoot") {
    const o = overshoot(x, re, lo, hi);
    return o ? { value: o.fraction * 100, marks: [o.at] } : none(`${sig(m.signal)} does not change over the window, so there is no step to overshoot.`);
  }
  if (m.kind === "slew") {
    const s = slewRate(x, re, m.edge ?? "either", lo, hi);
    return s ? { value: s.rate, marks: [s.start, s.end] } : none(`No complete edge of ${sig(m.signal)} was found.`);
  }
  if (m.kind === "thd" || m.kind === "snr" || m.kind === "sndr" || m.kind === "sfdr" || m.kind === "enob") {
    const fft = computeFft(x, re, { from: lo, to: hi, window: "hann" });
    const met = fft?.metrics;
    const val = met ? met[m.kind] : null;
    return val === null || !Number.isFinite(val) ? none(`Could not extract ${m.kind.toUpperCase()} from ${sig(m.signal)} in this window.`) : { value: val, marks: window };
  }
  const st = stats(x, re, lo, hi);
  if (!st) return none("The window holds no points.");
  const wave = (v: number | null, what: string): Measured =>
    v !== null
      ? { value: v, marks: window }
      : // A flat signal (a stuck node, an oscillator that never started) has no edges at all.
        none(swings(st.min, st.max) ? `${sig(m.signal)} has no ${what} in the window.` : `${sig(m.signal)} stays at ${eng(st.mean, variableUnit(traceVariable(m.signal ?? "")) ?? "", 4)} over the window, so it has no ${what}: check that it switches (an oscillator may need a kick to start).`);
  switch (m.kind) {
    case "min":
      return { value: st.min, marks: window };
    case "max":
      return { value: st.max, marks: window };
    case "pkpk":
      return { value: st.max - st.min, marks: window };
    case "mean":
      return { value: st.mean, marks: window };
    case "rms":
      return { value: st.rms, marks: window };
    case "freq":
      return wave(st.period ? 1 / st.period : null, "two rising edges");
    case "period":
      return wave(st.period, "two rising edges");
    case "duty":
      return wave(st.duty === null ? null : st.duty * 100, "full period");
    case "rise":
      return wave(st.rise, "complete rising edge");
    case "fall":
      return wave(st.fall, "complete falling edge");
  }
  return none("This measurement cannot be computed.");
}

/** Signal functions an expression may call, each reduced to a number before it is evaluated. */
const SIGNAL_FUNCS: Record<(typeof SIGNAL_CALLS)[number], (x: Num, y: Num, arg?: number) => number | null> = {
  vmin: (x, y) => stats(x, y)?.min ?? null,
  vmax: (x, y) => stats(x, y)?.max ?? null,
  pp: (x, y) => {
    const s = stats(x, y);
    return s ? s.max - s.min : null;
  },
  avg: (x, y) => stats(x, y)?.mean ?? null,
  rms: (x, y) => stats(x, y)?.rms ?? null,
  initial: (_x, y) => y[0],
  final: (_x, y) => y[y.length - 1],
  at: (x, y, arg) => (arg === undefined ? null : valueAt(x, y, arg)),
};

export const EXPRESSION_HELP =
  "Use other measurements by name (lower case, spaces as _), numbers, + − * / and ( ). Functions: min, max, abs, sqrt, exp, ln, log10, pow, db. On signals: vmin(y), vmax(y), pp(y), avg(y), rms(y), initial(y), final(y), at(y, 5n).";

/**
 * Replaces each call of a signal function (vmin(y), at(y, 5n), ...) by what `value` gives for it.
 * The signal may be any wave expression with its own brackets ("v(op) - v(on)"); the optional
 * argument is what follows the last comma at the call's own level.
 */
function replaceSignalCalls(text: string, value: (fn: string, signal: string, arg: string | undefined) => string): string {
  const head = new RegExp(`(^|[^\\w.])(${Object.keys(SIGNAL_FUNCS).join("|")})\\s*\\(`, "g");
  let out = "";
  let from = 0;
  for (let m = head.exec(text); m; m = head.exec(text)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let comma = -1;
    let close = -1;
    for (let k = open; k < text.length; k++) {
      const ch = text[k];
      if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) {
        close = k;
        break;
      } else if (ch === "," && depth === 1) comma = k;
    }
    if (close < 0) break;
    const inner = comma < 0 ? text.slice(open + 1, close) : text.slice(open + 1, comma);
    const arg = comma < 0 ? undefined : text.slice(comma + 1, close).trim();
    out += text.slice(from, m.index + m[1].length) + value(m[2], inner.trim(), arg);
    from = close + 1;
    head.lastIndex = from;
  }
  return out + text.slice(from);
}

function measureExpr(m: Measurement, ctx: EvalContext, others: Record<string, number | null>): Measured {
  const text = sourceCurrentNames((m.expr ?? "").trim(), ctx.sources);
  if (!text) return none("Enter an expression.");
  let failure: string | null = null;
  const set = ctx.sets.find((s) => s.kind === m.analysis);
  // A plain number or one with an engineering suffix and unit: at(out, 5e-9), at(out, 5n), at(out, 5ns).
  const number = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?(?:meg|[GgKkMmUuµNnPpFf])?[A-Za-zΩ]*$/;
  const plain = /^(?:[A-Za-z_][\w#.]*|[iv]\(\s*[\w#.]+\s*\))$/;
  // The signal of a call: a name ("out", "v(out)", "i(vdd)"), else a wave expression ("v(op)-v(on)").
  const signalColumn = (signal: string): { x: Num; re: Num } | null => {
    if (!set) return null;
    if (plain.test(signal)) return column(set, traceVariable(signal.toLowerCase()));
    const c = expressionColumn(set, `=${signal}`);
    if (typeof c === "string") {
      failure ??= c;
      return null;
    }
    return c;
  };
  const opValue = (signal: string): number | undefined => {
    if (plain.test(signal)) return ctx.op?.get(traceVariable(signal.toLowerCase()));
    try {
      const v = evalWaveExpr(signal, [0], (vn) => {
        const x = ctx.op?.get(vn) ?? ctx.op?.get(traceVariable(vn.toLowerCase()));
        return x === undefined ? null : { re: Float64Array.of(x), unit: variableUnit(vn) };
      }).re[0];
      return Number.isFinite(v) ? v : undefined;
    } catch {
      return undefined;
    }
  };
  const vars: Record<string, number> = {};
  for (const [name, v] of Object.entries(others)) if (v !== null) vars[name] = v;
  // A call's x: a number (5e-9, 5n), or arithmetic over the other specs (at(v(in), t_fall), t_fall + 1e-9).
  const xOf = (fn: string, signal: string, arg: string): number | null => {
    if (number.test(arg)) {
      const v = parseEng(arg);
      if (v === null || !Number.isFinite(v)) failure ??= `${arg} in ${fn}(${signal}, ${arg}) is not a finite number.`;
      return v !== null && Number.isFinite(v) ? v : null;
    }
    try {
      const v = evalExpr(arg, vars);
      if (Number.isFinite(v)) return v;
      failure ??= `${arg} in ${fn}(${signal}, ${arg}) is not a finite number.`;
    } catch (e) {
      const unknown = /Unknown name "([^"]+)"/.exec((e as Error).message);
      failure ??= /^Expression is not finite/.test((e as Error).message)
        ? `${arg} in ${fn}(${signal}, ${arg}) is not a finite number.`
        : unknown && unknown[1] in others
        ? `"${unknown[1]}" has no value in this run, so ${fn}(${signal}, ${arg}) has none.`
        : `${arg} in ${fn}(${signal}, ${arg}) is neither a number nor a spec: write it as 5e-9, 5n or a spec's name.`;
    }
    return null;
  };
  const reduced = replaceSignalCalls(text, (fn, signal, arg) => {
    if (m.analysis === "op") {
      const v = opValue(signal);
      if (v === undefined) failure ??= `${plain.test(signal) ? sig(signal) : signal} is not in the operating point.`;
      return `(${v ?? 0})`;
    }
    const c = signalColumn(signal);
    if (!c) {
      failure ??= set ? `${sig(signal)} is not in the ${RESULT_LABEL[m.analysis].toLowerCase()} results.` : `No ${RESULT_LABEL[m.analysis].toLowerCase()} result: turn that analysis on in the simulation settings.`;
      return "(0)";
    }
    const at = arg === undefined ? undefined : xOf(fn, signal, arg);
    if (at === null) return "(0)";
    const v = SIGNAL_FUNCS[fn as keyof typeof SIGNAL_FUNCS](c.x, c.re, at);
    if (v === null || !Number.isFinite(v)) failure ??= `${fn}(${signal}) has no value.`;
    return `(${v ?? 0})`;
  });
  if (failure) return none(failure);
  try {
    return { value: evalExpr(reduced, vars) };
  } catch (e) {
    const unknown = /Unknown name "([^"]+)"/.exec((e as Error).message);
    if (unknown && unknown[1] in others) return none(`"${unknown[1]}" has no value in this run.`);
    if (unknown) return none(`"${unknown[1]}" is not a measurement of this schematic.`);
    const fn = /Unknown function "([^"]+)"/.exec((e as Error).message);
    if (fn) return none(`${fn[1]}() is not a function here. Use ${Object.keys(SIGNAL_FUNCS).join(", ")} on a signal, or a spec kind (set_specs) such as gain_at.`);
    return none((e as Error).message.replace(/ in expression:.*$/, "").replace(/^Cannot parse expression.*$/, "The expression could not be read.").replace(/^Expression is not finite.*$/, "The result is not a finite number.") + (/\.$/.test((e as Error).message) ? "" : "."));
  }
}

/** Every measurement of one run. Expressions see the others' values; expressions may use earlier expressions. */
export function measureAll(measurements: Measurement[], ctx: EvalContext): Record<string, Measured> {
  const out: Record<string, Measured> = {};
  const values: Record<string, number | null> = {};
  for (const m of measurements) {
    if (m.kind === "expr") continue;
    out[m.id] = measureOne(m, ctx);
    values[exprName(m.name)] = out[m.id].value;
  }
  for (const m of measurements) {
    if (m.kind !== "expr") continue;
    out[m.id] = measureExpr(m, ctx, values);
    values[exprName(m.name)] = out[m.id].value;
  }
  return out;
}

// ---------- limits ----------

export const hasLimits = (m: Measurement) => m.min !== undefined || m.max !== undefined;

export function passes(m: Measurement, value: number | null): boolean {
  if (!hasLimits(m)) return true;
  if (value === null) return false;
  return (m.min === undefined || value >= m.min) && (m.max === undefined || value <= m.max);
}

/**
 * Why a source's current or power fails only on its sign: it counts what the source delivers, so a
 * source that takes it in (a load, a compliance source on an output) reads negative.
 */
export function sourceSignNote(m: Measurement, value: number | null): string | null {
  if ((m.kind !== "current" && m.kind !== "power") || value === null || !(value < 0) || passes(m, value) || !passes(m, -value)) return null;
  const what = m.kind === "current" ? "current" : "power";
  return `${m.signal ?? "The source"} takes ${what} in, so its ${what} (what a source delivers) is negative. Give the limits as negative values${m.kind === "current" ? `, or measure i(${m.signal ?? "source"}) as a signal` : ""}.`;
}

/**
 * Why a measurement in per cent fails when its limits read as fractions (0.24 … 0.26 for a duty
 * cycle of 25 %): the value is in per cent, so the limits are too. Null otherwise.
 */
export function percentScaleNote(m: Measurement, value: number | null): string | null {
  if (unitOf(m) !== "%" || value === null || !Number.isFinite(value) || passes(m, value)) return null;
  // Both bounds as fractions: a lone upper bound under 1 % is a real limit (0.5 % THD, 1 % overshoot).
  if (m.min === undefined || m.max === undefined || !(m.min > 0) || m.max > 1 || !passes(m, value / 100)) return null;
  const scaled = (b: number | undefined) => (b === undefined ? undefined : +(b * 100).toPrecision(6));
  const lim = [scaled(m.min), scaled(m.max)];
  return `${kindOf(m.kind)?.label ?? m.kind} is in per cent, so its limits are too: ${limitsText(m)} reads as a fraction of one per cent. Give min ${lim[0]} and max ${lim[1]}.`;
}

/** A note on why a measurement failed that the limits, not the circuit, explain. */
export function measurementNote(m: Measurement, value: number | null): string | null {
  return sourceSignNote(m, value) ?? percentScaleNote(m, value);
}

/** How far outside its limits a value is; negative is the margin left inside them. */
function excess(m: Measurement, value: number): number {
  const below = m.min === undefined ? -Infinity : m.min - value;
  const above = m.max === undefined ? -Infinity : value - m.max;
  return Math.max(below, above);
}

export function limitsText(m: Measurement): string {
  const u = unitOf(m);
  if (m.min !== undefined && m.max !== undefined) return `${formatValue(m.min, u)} … ${formatValue(m.max, u)}`;
  if (m.min !== undefined) return `≥ ${formatValue(m.min, u)}`;
  if (m.max !== undefined) return `≤ ${formatValue(m.max, u)}`;
  return m.target !== undefined ? `target ${formatValue(m.target, u)}` : "";
}

// ---------- the matrix of runs ----------

export interface MatrixRun {
  key: string;
  label: string;
  corner: string;
  temperature: number;
  supply: SupplyLevel;
  /** Voltage of the PDK's default supply in this run. */
  supplyVolts: number;
  /** Sweep point or Monte Carlo run within the condition. */
  sub?: { kind: "sweep" | "mc"; label: string; value: number };
  /** The typical condition: default corner, default temperature, nominal supply. */
  nominal: boolean;
  netlist: string;
  stability?: StabilityNetlists;
  /** Key used to cache raw results across identical netlists. */
  cacheKey: string;
  /** Settings the run uses, for reading its results. */
  sim: SimSettings;
  sources: EvalContext["sources"];
}

export const SUPPLY_LABEL: Record<SupplyLevel, string> = { min: "Low supply", nom: "Nominal supply", max: "High supply" };

/** Voltage of a supply at a level. Without a stated minimum, 10 % below nominal. */
export function supplyVolts(pdk: Pdk, key: string, level: SupplyLevel): number {
  const s = pdk.supplies[key] as { nominal: number; max: number; min?: number };
  if (level === "nom") return s.nominal;
  if (level === "max") return s.max;
  return s.min ?? Number((s.nominal * 0.9).toPrecision(6));
}

/** The PDK with every supply at the given end of its range. */
export function atSupply(pdk: Pdk, level: SupplyLevel): Pdk {
  if (level === "nom") return pdk;
  const supplies = Object.fromEntries(Object.keys(pdk.supplies).map((k) => [k, { ...pdk.supplies[k], nominal: supplyVolts(pdk, k, level) }]));
  return { ...pdk, supplies };
}

/** The voltage sources of a drawing, by lower-case name, with the nets on their pins as the simulator names them. */
export function sourcesOf(cell: Cell, env: Env): EvalContext["sources"] {
  const { circuit } = toCircuit(cell, env);
  const sources: EvalContext["sources"] = {};
  const node = (n: string) => (n === circuit.ground ? "0" : n.toLowerCase());
  for (const inst of circuit.instances) {
    if ("source" in inst && inst.source === "voltage") sources[inst.id.toLowerCase()] = { p: node(inst.conn.p), n: node(inst.conn.n) };
    else if ("port" in inst && "z0" in inst) {
      // The port's sine (and second tone) is an open-circuit EMF behind its resistance.
      const tones: RfPortInfo["tones"] = [];
      if (inst.sine && inst.sine.amplitude > 0 && inst.sine.freq > 0) tones.push({ freq: inst.sine.freq, dbm: peakVoltageToDbm(inst.sine.amplitude, inst.z0) });
      if (inst.tone2 && inst.tone2.amplitude > 0 && inst.tone2.freq > 0) tones.push({ freq: inst.tone2.freq, dbm: peakVoltageToDbm(inst.tone2.amplitude, inst.z0) });
      const port: RfPortInfo = { r: inst.z0, tones, ...(inst.x0 ? { x: inst.x0, xFreq: inst.xFreq } : {}) };
      sources[inst.id.toLowerCase()] = { p: node(inst.conn.p), n: node(inst.conn.n), port };
    }
  }
  return sources;
}

export interface ResolvedMatrix {
  corners: string[];
  temperatures: number[];
  supplies: SupplyLevel[];
  sweep: boolean;
  mc: number;
  /** What the Monte Carlo runs vary, when the matrix says (else the cell's Monte Carlo setting). */
  mcMode?: MonteCarloMode;
}

/** The matrix with its defaults filled in: every corner, the default temperature, nominal supply. */
export function resolveMatrix(matrix: SpecMatrix | undefined, pdk: Pdk, cell: Cell): ResolvedMatrix {
  const sim = pdk.simulator.ngspice;
  const all = Object.keys(sim.corners);
  const corners = (matrix?.corners ?? all).filter((c) => all.includes(c));
  const temperatures = [...new Set(matrix?.temperatures?.length ? matrix.temperatures : [cell.sim.temperature ?? sim.temperature.default])].sort((a, b) => a - b);
  const order: SupplyLevel[] = ["min", "nom", "max"];
  const supplies = order.filter((l) => (matrix?.supplies?.length ? matrix.supplies : ["nom"]).includes(l));
  return {
    corners: corners.length ? corners : [sim.defaultCorner],
    temperatures,
    supplies: supplies.length ? supplies : ["nom"],
    sweep: !!matrix?.sweep && !!cell.sim.sweep,
    mc: sim.monteCarlo ? Math.max(0, Math.round(matrix?.mc ?? 0)) : 0,
    ...(matrix?.mcMode ? { mcMode: matrix.mcMode } : {}),
  };
}

/** Most runs one spec run may start. */
export const MAX_SPEC_RUNS = 2000;

/** How many runs a matrix makes, without planning them. */
export function matrixSize(r: ResolvedMatrix, cell: Cell): number {
  const per = r.mc > 0 ? r.mc : r.sweep && cell.sim.sweep ? sweepRunCount({ ...cell.sim.sweep, on: true }) : 1;
  return r.corners.length * r.temperatures.length * r.supplies.length * per;
}

/** The settings a spec run simulates with: the cell's, plus whatever the measurements read. */
export function specSim(cell: Cell, r: ResolvedMatrix): SimSettings {
  const ms = cell.specs?.measurements ?? [];
  const sim: SimSettings = { ...cell.sim };
  if (ms.some((m) => m.analysis === "op")) sim.op = true;
  if (ms.some((m) => m.analysis === "tran")) sim.tran = true;
  if (ms.some((m) => m.analysis === "stb") && sim.stb) sim.stb = { ...sim.stb, on: true };
  if (ms.some((m) => m.analysis === "sp") && sim.sp) sim.sp = { ...sim.sp, on: true };
  if (ms.some((m) => m.analysis === "hb") && sim.hb) sim.hb = { ...sim.hb, on: true };
  sim.sweep = r.sweep && !r.mc && cell.sim.sweep ? { ...cell.sim.sweep, on: true } : cell.sim.sweep ? { ...cell.sim.sweep, on: false } : undefined;
  const mode = r.mcMode ?? cell.sim.mc?.mode;
  sim.mc = r.mc > 0 ? { on: true, runs: Math.max(2, r.mc), seed: cell.sim.mc?.seed ?? 1, ...(mode ? { mode } : {}) } : cell.sim.mc ? { ...cell.sim.mc, on: false } : undefined;
  return sim;
}

/**
 * Every run of a spec run, with its netlist. Throws an Error with a plain-language
 * message when the drawing or the settings cannot be simulated.
 */
export function planMatrix(cell: Cell, env: Env): MatrixRun[] {
  const pdk = env.pdk;
  const ng = pdk.simulator.ngspice;
  const r = resolveMatrix(cell.specs?.matrix, pdk, cell);
  if (matrixSize(r, cell) > MAX_SPEC_RUNS) throw new Error(`That is ${matrixSize(r, cell).toLocaleString("en")} runs. Choose fewer conditions: at most ${MAX_SPEC_RUNS.toLocaleString("en")} runs at a time.`);
  const sim = specSim(cell, r);
  const runs: MatrixRun[] = [];
  const nominalTemp = r.temperatures.includes(ng.temperature.default) ? ng.temperature.default : r.temperatures[Math.floor((r.temperatures.length - 1) / 2)];
  const nominalCorner = r.corners.includes(env.project.corner) ? env.project.corner : r.corners.includes(ng.defaultCorner) ? ng.defaultCorner : r.corners[0];
  const nominalSupply: SupplyLevel = r.supplies.includes("nom") ? "nom" : r.supplies[0];
  for (const supply of r.supplies) {
    const at = { ...env, pdk: atSupply(pdk, supply) };
    const sources = sourcesOf({ ...cell, sim }, at);
    for (const corner of r.corners) {
      for (const temperature of r.temperatures) {
        const plan = planRuns(cell, at, { corner, temperature, sim });
        const parts = [ng.corners[corner]?.label ?? corner, `${temperature} °C`];
        if (r.supplies.length > 1) parts.push(`${Number(supplyVolts(pdk, pdk.defaultSupply, supply).toPrecision(4))} V`);
        const sweptPort = plan.sweep?.kind === "sweep" ? powerSweepPort(cell, plan.sweep.target) : null;
        plan.runs.forEach((p, i) => {
          // A run of an RF power sweep: the port makes that run's power available.
          const runSources = sweptPort && p.run ? sourcesOf({ ...cell, sim, parts: cell.parts.map((q) => (q.kind === "port" && q.name === sweptPort ? { ...q, powerDbm: p.run!.value } : q)) }, at) : sources;
          const sub = p.run && plan.sweep ? { kind: plan.sweep.kind, label: plan.sweep.kind === "mc" ? p.run.label : `${plan.sweep.label} ${p.run.label}`, value: p.run.value } : undefined;
          runs.push({
            key: [corner, temperature, supply, sub ? i : ""].join("|"),
            label: [...parts, ...(sub ? [sub.label] : [])].join(", "),
            corner,
            temperature,
            supply,
            supplyVolts: supplyVolts(pdk, pdk.defaultSupply, supply),
            ...(sub ? { sub } : {}),
            nominal: corner === nominalCorner && temperature === nominalTemp && supply === nominalSupply && (!sub || i === (plan.sweep?.kind === "mc" ? 0 : Math.floor((plan.runs.length - 1) / 2))),
            netlist: p.netlist,
            ...(p.stability ? { stability: p.stability } : {}),
            cacheKey: p.stability ? `${p.netlist}\n---\n${p.stability.pass1}\n---\n${p.stability.pass2}` : p.netlist,
            sim,
            sources: runSources,
          });
        });
      }
    }
  }
  return runs;
}

// ---------- results across runs ----------

export interface RunResult {
  key: string;
  label: string;
  corner: string;
  temperature: number;
  supply: SupplyLevel;
  supplyVolts: number;
  sub?: MatrixRun["sub"];
  nominal: boolean;
  status: "pending" | "running" | "ok" | "failed" | "stopped";
  /** Plain-language reason a run failed. */
  message?: string;
  /** Caveats on values that were measured (`Measured.note`), by measurement id. */
  notes?: Record<string, string>;
  seconds?: number;
  /** Measurement id -> value; null when it could not be measured. */
  values: Record<string, number | null>;
  /** Measurement id -> why there is no value. */
  why?: Record<string, string>;
}

export const pendingRun = (r: MatrixRun): RunResult => ({ key: r.key, label: r.label, corner: r.corner, temperature: r.temperature, supply: r.supply, supplyVolts: r.supplyVolts, ...(r.sub ? { sub: r.sub } : {}), nominal: r.nominal, status: "pending", values: {} });

/** Fills a run's values from its measured figures. */
export function finishRun(run: RunResult, measured: Record<string, Measured>, seconds: number): RunResult {
  const values: Record<string, number | null> = {};
  const why: Record<string, string> = {};
  const notes: Record<string, string> = {};
  for (const [id, m] of Object.entries(measured)) {
    values[id] = m.value;
    if (m.value === null && m.why) why[id] = m.why;
    if (m.note) notes[id] = m.note;
  }
  return { ...run, status: "ok", seconds, values, ...(Object.keys(why).length ? { why } : {}), ...(Object.keys(notes).length ? { notes } : {}) };
}

/** Kinds read over every step of a power sweep at once (P1dB, PAE), not step by step. */
export const SWEEP_WIDE_KINDS: ReadonlySet<string> = new Set(["rf_ip1db", "rf_op1db", "rf_pae"]);

/** Whether a matrix run's plots must be kept for `sweepWideSpecs`: a step of a sweep, with a power-sweep spec to measure over it. */
export const keepsSweepPlots = (measurements: readonly Measurement[], run: MatrixRun) => run.sub?.kind === "sweep" && measurements.some((m) => SWEEP_WIDE_KINDS.has(m.kind));

/**
 * The finished runs of a spec matrix with its power-sweep specs (`SWEEP_WIDE_KINDS`) put in: each is
 * measured once per condition (corner, temperature, supply) over the plots of every step of that
 * condition's sweep, each plot given its step (`MatrixRun.sub`) as the family it is, as one
 * simulation's sweep gives them. The value goes on the condition's nominal step (the matrix's typical
 * run), else its first, and the other steps leave the spec out, so a spec row counts each condition
 * once and its typical value is the nominal condition's. A run's pass or fail reads only the specs it has. `plotsOf` gives a run's plots (kept
 * where `keepsSweepPlots`); runs without them are left as measured.
 */
export function sweepWideSpecs(measurements: readonly Measurement[], matrix: readonly MatrixRun[], runs: readonly RunResult[], plotsOf: (key: string) => PlotData[] | undefined): RunResult[] {
  const wide = measurements.filter((m) => SWEEP_WIDE_KINDS.has(m.kind));
  if (!wide.length) return [...runs];
  const out = new Map(runs.map((r) => [r.key, r]));
  const groups = new Map<string, MatrixRun[]>();
  for (const r of matrix) {
    if (r.sub?.kind !== "sweep") continue;
    const g = `${r.corner}|${r.temperature}|${r.supply}`;
    groups.set(g, [...(groups.get(g) ?? []), r]);
  }
  for (const steps of groups.values()) {
    const done = steps.filter((r) => out.get(r.key)?.status === "ok" && plotsOf(r.key));
    if (!done.length) continue;
    const plots = done.flatMap((r, index) => plotsOf(r.key)!.map((p) => ({ ...p, run: { index, label: r.sub!.label, value: r.sub!.value } })));
    const measured = measureAll(wide, contextOf(plots, done[0].sim, done[0].sources));
    const host = done.find((r) => r.nominal) ?? done[0];
    done.forEach((r) => {
      const run = out.get(r.key)!;
      const values = { ...run.values }, why = { ...run.why }, notes = { ...run.notes };
      for (const m of wide) {
        delete values[m.id];
        delete why[m.id];
        delete notes[m.id];
        if (r !== host) continue;
        values[m.id] = measured[m.id].value;
        if (measured[m.id].value === null && measured[m.id].why) why[m.id] = measured[m.id].why!;
        if (measured[m.id].note) notes[m.id] = measured[m.id].note!;
      }
      const { why: _w, notes: _n, ...rest } = run;
      out.set(r.key, { ...rest, values, ...(Object.keys(why).length ? { why } : {}), ...(Object.keys(notes).length ? { notes } : {}) });
    });
  }
  return runs.map((r) => out.get(r.key)!);
}

export interface Summary {
  id: string;
  /** Runs with a value. */
  n: number;
  min: number | null;
  max: number | null;
  /** Value at the typical condition; with Monte Carlo, the median of its runs there (each run is a sample, none nominal). */
  typ: number | null;
  /** The run furthest outside the limits, or closest to them when all pass. */
  /** The run furthest from the limits; `why` says why it has no value (no unity-gain crossing...). */
  worst: { key: string; label: string; value: number | null; why?: string } | null;
  /** A caveat on a value (`Measured.note`): the worst run's, else the first run's that has one. */
  note?: { label: string; text: string };
  passed: number;
  failed: number;
  status: "pass" | "fail" | "none" | "unknown";
  /** Monte Carlo and sweeps: spread of the values. */
  mean: number | null;
  sigma: number | null;
  /** Process capability index Cpk relative to spec limits. */
  cpk: number | null;
}

/** The value at the typical condition: its run's, or the median of its Monte Carlo runs. */
function typicalValue(vals: { r: RunResult; v: number | null }[]): number | null {
  const nom = vals.find((x) => x.r.nominal) ?? vals[0];
  if (!nom) return null;
  if (nom.r.sub?.kind !== "mc") return nom.v;
  const same = vals.filter((x) => x.r.sub?.kind === "mc" && x.r.corner === nom.r.corner && x.r.temperature === nom.r.temperature && x.r.supply === nom.r.supply && x.v !== null).map((x) => x.v as number).sort((a, b) => a - b);
  if (!same.length) return null;
  const h = same.length >> 1;
  return same.length % 2 ? same[h] : (same[h - 1] + same[h]) / 2;
}

export function summarise(measurements: Measurement[], runs: RunResult[]): { rows: Summary[]; verdict: string; tone: "pass" | "fail" | "none"; specs: number; passing: number } {
  const done = runs.filter((r) => r.status === "ok");
  const broken = runs.filter((r) => r.status === "failed").length;
  const rows = measurements.map((m): Summary => {
    // A measurement added since the runs has no entry at all: unknown, not failing.
    const vals = done.filter((r) => m.id in r.values).map((r) => ({ r, v: r.values[m.id] ?? null }));
    const nums = vals.filter((x) => x.v !== null) as { r: RunResult; v: number }[];
    const limited = hasLimits(m);
    let worst: Summary["worst"] = null;
    if (limited && vals.length) {
      const missing = vals.find((x) => x.v === null);
      if (missing) worst = { key: missing.r.key, label: missing.r.label, value: null, ...(missing.r.why?.[m.id] ? { why: missing.r.why[m.id] } : {}) };
      else {
        const w = nums.reduce((a, b) => (excess(m, b.v) > excess(m, a.v) ? b : a));
        worst = { key: w.r.key, label: w.r.label, value: w.v };
      }
    }
    const failed = limited ? vals.filter((x) => !passes(m, x.v)).length : 0;
    const d = distribution(nums.map((x) => x.v));
    const noted = [...(worst ? vals.filter((x) => x.r.key === worst!.key) : []), ...vals].find((x) => x.r.notes?.[m.id]);
    return {
      id: m.id,
      n: nums.length,
      min: d ? d.min : null,
      max: d ? d.max : null,
      typ: typicalValue(vals),
      worst,
      ...(noted ? { note: { label: noted.r.label, text: noted.r.notes![m.id] } } : {}),
      passed: limited ? vals.length - failed : 0,
      failed,
      status: !vals.length ? "unknown" : !limited ? "none" : failed ? "fail" : "pass",
      mean: d ? d.mean : null,
      sigma: d ? d.sigma : null,
      cpk: d ? cpk(d.mean, d.sigma, m.min, m.max) : null,
    };
  });
  const specs = measurements.filter(hasLimits);
  const failing = rows.filter((r) => r.status === "fail");
  const passing = rows.filter((r) => r.status === "pass").length;
  const tail = broken ? `; ${broken} ${broken === 1 ? "run" : "runs"} failed to simulate` : "";
  let verdict: string;
  let tone: "pass" | "fail" | "none" = "none";
  if (!measurements.length) verdict = "No measurements yet";
  else if (!done.length) verdict = broken ? `No run finished${tail}` : "Not run yet";
  else if (!specs.length) verdict = `${measurements.length} ${measurements.length === 1 ? "measurement" : "measurements"} over ${done.length} ${done.length === 1 ? "run" : "runs"}; no limits set${tail}`;
  else if (!failing.length) {
    verdict = `${specs.length === 1 ? "The spec passes" : `All ${specs.length} specs pass`} across ${done.length} ${done.length === 1 ? "run" : "runs"}${tail}`;
    tone = broken ? "fail" : "pass";
  } else {
    const name = (id: string) => measurements.find((m) => m.id === id)?.name ?? id;
    const first = failing.slice(0, 2).map((f) => `${name(f.id)} fails at ${f.worst?.label ?? "every run"}`);
    const more = failing.length > 2 ? ` and ${failing.length - 2} more` : "";
    verdict = `${passing} of ${specs.length} specs pass; ${first.join("; ")}${more}${tail}`;
    tone = "fail";
  }
  return { rows, verdict, tone, specs: specs.length, passing };
}

// ---------- staleness ----------

/** A short hash of a string (cyrb53). */
export function hashText(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** What a measurement's value depends on: everything but its name and limits. */
const definition = (m: Measurement) => {
  const { name: _name, min: _min, max: _max, target: _target, ...rest } = m;
  // An expression reads other measurements by name.
  return m.kind === "expr" ? { ...rest, name: m.name } : rest;
};

/**
 * Identifies what a table of results was computed from: the circuit, the simulation
 * settings, the conditions and the measurement definitions. Moving parts around or
 * changing a limit does not change it; anything that could change a value does.
 */
export function fingerprint(cell: Cell, env: Env): string {
  try {
    const r = resolveMatrix(cell.specs?.matrix, env.pdk, cell);
    const { circuit } = toCircuit({ ...cell, sim: specSim(cell, r) }, env);
    const ms = cell.specs?.measurements ?? [];
    const names = ms.some((m) => m.kind === "expr") ? ms.map((m) => exprName(m.name)) : [];
    return hashText(JSON.stringify([env.pdk.id, env.pdk.version, circuit, r, ms.map(definition), names]));
  } catch {
    return "invalid";
  }
}

// ---------- saved results ----------

export interface SavedResults {
  format: "latchworks.specs/0";
  cell: string;
  /** ISO date of the run. */
  at: string;
  fingerprint: string;
  runs: RunResult[];
}

/** Most runs kept in the saved results file. */
export const MAX_SAVED_RUNS = 1000;

export const resultsFile = (cell: Cell) => `results/${cell.name.replace(/[^A-Za-z0-9_-]+/g, "_")}.specs.json`;

export function saveResults(cell: Cell, at: string, print: string, runs: RunResult[]): string {
  const kept = runs.filter((r) => r.status === "ok" || r.status === "failed").slice(0, MAX_SAVED_RUNS);
  const saved: SavedResults = { format: "latchworks.specs/0", cell: cell.id, at, fingerprint: print, runs: kept };
  return `{\n  "format": ${JSON.stringify(saved.format)},\n  "cell": ${JSON.stringify(saved.cell)},\n  "at": ${JSON.stringify(at)},\n  "fingerprint": ${JSON.stringify(print)},\n  "runs": [\n${kept.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ]\n}\n`;
}

export function loadResults(text: string, cell: Cell): SavedResults | null {
  try {
    const s = JSON.parse(text) as SavedResults;
    if (s.format !== "latchworks.specs/0" || s.cell !== cell.id || !Array.isArray(s.runs)) return null;
    return s;
  } catch {
    return null;
  }
}

// ---------- export ----------

const csvCell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** One row per run, one column per measurement, values in base units; then the limits. */
export function toCsv(measurements: Measurement[], runs: RunResult[], cornerLabel: (id: string) => string): string {
  const head = ["run", "corner", "temperature_c", "supply_v", "condition", "status", ...measurements.map((m) => `${m.name}${unitOf(m) ? ` (${unitOf(m)})` : ""}`), "all_specs_pass"];
  const rows = [head.map(csvCell).join(",")];
  for (const r of runs) {
    const ok = r.status === "ok";
    rows.push(
      [
        r.label,
        cornerLabel(r.corner),
        String(r.temperature),
        String(r.supplyVolts),
        r.sub?.label ?? "",
        ok ? "ok" : r.status === "failed" ? `failed: ${r.message ?? ""}` : r.status,
        ...measurements.map((m) => (ok && r.values[m.id] != null ? String(r.values[m.id]) : "")),
        ok ? (measurements.every((m) => !(m.id in r.values) || passes(m, r.values[m.id] ?? null)) ? "yes" : "no") : "",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  const limit = (pick: (m: Measurement) => number | undefined, name: string) => [name, "", "", "", "", "", ...measurements.map((m) => (pick(m) === undefined ? "" : String(pick(m)))), ""].map(csvCell).join(",");
  rows.push(limit((m) => m.min, "limit: minimum"), limit((m) => m.max, "limit: maximum"));
  return rows.join("\n") + "\n";
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface ReportInfo {
  project: string;
  cell: string;
  pdk: string;
  at: string;
  stale: boolean;
  /** PNG data URL of the schematic, when there is one to show. */
  image?: string;
  cornerLabel: (id: string) => string;
}

/** A report in one HTML file: verdict, summary per measurement, and every run. No scripts, no outside files. */
export function toHtml(measurements: Measurement[], runs: RunResult[], info: ReportInfo): string {
  const { rows, verdict, tone } = summarise(measurements, runs);
  const done = runs.filter((r) => r.status === "ok" || r.status === "failed");
  const cls = (ok: boolean | null) => (ok === null ? "" : ok ? ' class="pass"' : ' class="fail"');
  const summary = measurements
    .map((m, i) => {
      const s = rows[i];
      const u = unitOf(m);
      const status = s.status === "pass" ? "Pass" : s.status === "fail" ? "Fail" : "–";
      return `<tr><td>${esc(m.name)}</td><td>${esc(describe(m))}</td><td>${esc(limitsText(m))}</td><td>${esc(formatValue(s.typ, u))}</td><td>${esc(formatValue(s.min, u))}</td><td>${esc(formatValue(s.max, u))}</td><td>${s.worst ? `${esc(formatValue(s.worst.value, u))} at ${esc(s.worst.label)}` : ""}</td><td${cls(s.status === "pass" ? true : s.status === "fail" ? false : null)}>${status}</td></tr>`;
    })
    .join("\n");
  const all = done
    .map((r) => {
      if (r.status !== "ok") return `<tr><td>${esc(r.label)}</td><td class="fail" colspan="${measurements.length}">Did not simulate: ${esc(r.message ?? "")}</td></tr>`;
      return `<tr><td>${esc(r.label)}</td>${measurements.map((m) => `<td${cls(hasLimits(m) && m.id in r.values ? passes(m, r.values[m.id] ?? null) : null)}>${esc(formatValue(r.values[m.id], unitOf(m)))}</td>`).join("")}</tr>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(info.cell)} – spec report</title>
<style>
body { font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1b1f27; margin: 32px auto; max-width: 1100px; padding: 0 20px; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 15px; margin: 28px 0 8px; }
.meta { color: #6b7280; }
.verdict { margin: 16px 0; padding: 10px 14px; border-radius: 8px; font-weight: 600; background: #f1f2f5; }
.verdict.pass { background: #e6f5ec; color: #14804a; }
.verdict.fail { background: #fdeaec; color: #d1343f; }
.stale { color: #b7791f; font-weight: 600; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 5px 9px; border-bottom: 1px solid #e2e4e9; white-space: nowrap; }
th { font-size: 12px; color: #6b7280; }
td.pass { color: #14804a; }
td.fail { color: #d1343f; font-weight: 600; background: #fdeaec; }
img { max-width: 100%; border: 1px solid #e2e4e9; border-radius: 8px; }
.scroll { overflow-x: auto; }
</style>
</head>
<body>
<h1>${esc(info.cell)} – spec report</h1>
<div class="meta">${esc(info.project)} · ${esc(info.pdk)} · run ${esc(info.at)} · ${done.length} ${done.length === 1 ? "run" : "runs"}</div>
${info.stale ? '<p class="stale">The schematic has changed since these results were computed.</p>' : ""}
<div class="verdict ${tone}">${esc(verdict)}</div>
<h2>Summary</h2>
<div class="scroll"><table>
<tr><th>Measurement</th><th>What</th><th>Limits</th><th>Typical</th><th>Lowest</th><th>Highest</th><th>Worst case</th><th>Result</th></tr>
${summary}
</table></div>
<h2>Every run</h2>
<div class="scroll"><table>
<tr><th>Run</th>${measurements.map((m) => `<th>${esc(m.name)}</th>`).join("")}</tr>
${all}
</table></div>
${info.image ? `<h2>Schematic</h2>\n<img alt="Schematic of ${esc(info.cell)}" src="${info.image}">` : ""}
</body>
</html>
`;
}

// ---------- defaults and choices ----------

export const emptySpecs = (): SpecSettings => ({ measurements: [], matrix: {} });

/** Signals a measurement can read, from the drawing: net names, then source currents. */
export function signalChoices(cell: Cell, env: Env): { nets: string[]; sources: string[] } {
  try {
    const { circuit } = toCircuit(cell, env);
    const nets = new Set<string>();
    const sources: string[] = [];
    for (const inst of circuit.instances) {
      const names = "block" in inst ? inst.nets : Object.values(inst.conn);
      for (const n of names) if (n !== "0" && n !== circuit.ground && !n.startsWith("nc_")) nets.add(n);
      if ("source" in inst && inst.source === "voltage") sources.push(inst.id);
    }
    // Pins first: they are what people measure.
    const pins = cell.parts.filter((p) => p.kind === "pin" && p.name).map((p) => p.name);
    const ordered = [...new Set([...pins.filter((p) => nets.has(p)), ...[...nets].sort()])];
    // Supplies first: their current and power are what gets a limit.
    const supply = (id: string) => (id.startsWith("supply_") ? 0 : 1);
    return { nets: ordered, sources: [...sources].sort((x, y) => supply(x) - supply(y)) };
  } catch {
    return { nets: [], sources: [] };
  }
}

/** A measurement from a figure in the waveform panel's table; null when that figure has no saved form. */
export function fromViewer(v: { kind: ResultKind; row: string; trace?: string; from?: number; to?: number }): Omit<Measurement, "id" | "name"> | null {
  const delay = /^Delay (\S+?)([↑↓]) → (\S+?)([↑↓])/.exec(v.row);
  const window = v.from !== undefined && v.to !== undefined ? { from: v.from, to: v.to } : {};
  if (delay && v.kind === "tran") {
    const edge = (a: string) => (a === "↑" ? "rise" : "fall") as "rise" | "fall";
    // Labels are as the viewer shows them: "OUT" for a net, "I(V1)" for the current of source V1.
    const trace = (label: string) => label.toLowerCase().replace(/^i\((.*)\)$/, "i(v$1)");
    return { analysis: "tran", kind: "delay", reference: trace(delay[1]), refEdge: edge(delay[2]), signal: trace(delay[3]), edge: edge(delay[4]), ...window };
  }
  if (!v.trace) return null;
  const table: Partial<Record<ResultKind, Record<string, string>>> = {
    tran: { Min: "min", Max: "max", "Pk-Pk": "pkpk", Mean: "mean", RMS: "rms", Freq: "freq", Period: "period", Duty: "duty", Rise: "rise", Fall: "fall" },
    dc: { Min: "min", Max: "max", "Pk-Pk": "pkpk" },
    ac: { "Low-freq gain": "gain", "−3 dB bandwidth": "bandwidth", "Unity-gain freq": "ugf", "Phase margin": "pm", "Gain margin": "gm" },
    stb: { "Low-freq gain": "gain", "−3 dB bandwidth": "bandwidth", "Unity-gain freq": "ugf", "Phase margin": "pm", "Gain margin": "gm" },
    noise: { "RMS in range": "noise" },
  };
  const kind = table[v.kind]?.[v.row];
  if (!kind) return null;
  if (v.kind === "ac" || v.kind === "stb") return { analysis: v.kind, kind, signal: v.trace };
  if (v.kind === "noise") return { analysis: "noise", kind, signal: v.trace.includes("inoise") ? "inoise_spectrum" : "onoise_spectrum", ...window };
  return { analysis: v.kind as "tran" | "dc", kind, signal: v.trace, ...window };
}

// ---------- CACE (Circuit Automatic Characterization Engine) YAML interop ----------

const yamlStr = (s: string) => (/[:#\n"'[\]{},]|^\s|\s$/.test(s) ? JSON.stringify(s) : s);

/** The xschem testbench a CACE parameter names as its template: `<cell>.sch`, or `<cell>_<testbench>.sch` when the cell has several. */
export function caceTemplateName(cell: Cell, testbench: string): string {
  const safe = (n: string) => n.replace(/[^A-Za-z0-9_-]+/g, "_");
  return listTestbenches(cell).length > 1 ? `${safe(cell.name)}_${safe(testbench)}.sch` : `${safe(cell.name)}.sch`;
}

/**
 * Exports a cell's specs and PVT matrix as a CACE v2 (`cace_format: 5.2`) YAML datasheet,
 * compatible with the FOSSi / Tiny Tapeout / ChipFoundry CACE ecosystem. Every named
 * testbench contributes its parameters; each names its testbench as `tool.ngspice.template`
 * (see `caceTemplateName`) and carries the conditions where they differ from the active
 * testbench's. `runs` are results of the active testbench.
 */
export function toCaceYaml(cell: Cell, pdk: Pdk, runs?: RunResult[]): string {
  const r = resolveMatrix(cell.specs?.matrix, pdk, cell);
  const vnom = pdk.supplies[pdk.defaultSupply].nominal;
  const volts = (m: ReturnType<typeof resolveMatrix>) => m.supplies.map((s) => Number(supplyVolts(pdk, pdk.defaultSupply, s).toPrecision(4)));
  const vlist = volts(r);

  const lines: string[] = [
    `name: ${yamlStr(cell.name)}`,
    `description: ${yamlStr(`Latchworks datasheet for ${cell.name}`)}`,
    `PDK: ${yamlStr(pdk.id)}`,
    `cace_format: 5.2`,
    `default_conditions:`,
    `  vdd:`,
    `    display: Supply voltage`,
    `    unit: V`,
    `    typical: ${vnom}`,
    `    enumerate: [${vlist.join(", ")}]`,
    `  temperature:`,
    `    display: Temperature`,
    `    unit: °C`,
    `    typical: ${pdk.simulator.ngspice.temperature.default}`,
    `    enumerate: [${r.temperatures.join(", ")}]`,
    `  corner:`,
    `    display: Process corner`,
    `    typical: ${pdk.simulator.ngspice.defaultCorner}`,
    `    enumerate: [${r.corners.join(", ")}]`,
    `parameters:`,
  ];
  const benches = listTestbenches(cell);
  const several = benches.length > 1;
  const keys = new Set<string>();
  let n = 0;
  for (const tb of benches) {
    const ms = tb.specs?.measurements ?? [];
    const own = { ...cell, sim: tb.sim, ...(tb.specs ? { specs: tb.specs } : {}) };
    const tr = resolveMatrix(tb.specs?.matrix, pdk, own);
    const summary = tb.name === activeTestbench(cell) && runs?.length ? summarise(ms, runs) : null;
    const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i];
      n++;
      let key = (several ? `${exprName(tb.name)}_` : "") + (exprName(m.name) || `param_${n}`);
      while (keys.has(key)) key = `${key}_${n}`;
      keys.add(key);
      const u = unitOf(m);
      const s = summary?.rows[i];
      lines.push(`  ${key}:`);
      lines.push(`    display: ${yamlStr(m.name)}`);
      lines.push(`    description: ${yamlStr(describe(m))}`);
      if (u) lines.push(`    unit: ${yamlStr(u)}`);
      lines.push(`    tool:`);
      lines.push(`      ngspice:`);
      lines.push(`        template: ${yamlStr(caceTemplateName(cell, tb.name))}`);
      if (!same(tr.corners, r.corners) || !same(tr.temperatures, r.temperatures) || !same(volts(tr), vlist)) {
        lines.push(`    conditions:`);
        lines.push(`      vdd:`);
        lines.push(`        enumerate: [${volts(tr).join(", ")}]`);
        lines.push(`      temperature:`);
        lines.push(`        enumerate: [${tr.temperatures.join(", ")}]`);
        lines.push(`      corner:`);
        lines.push(`        enumerate: [${tr.corners.join(", ")}]`);
      }
      lines.push(`    latchworks:`);
      lines.push(`      testbench: ${yamlStr(tb.name)}`);
      lines.push(`      analysis: ${m.analysis}`);
      lines.push(`      kind: ${m.kind}`);
      if (m.signal) lines.push(`      signal: ${yamlStr(m.signal)}`);
      if (m.reference) lines.push(`      reference: ${yamlStr(m.reference)}`);
      if (m.at !== undefined) lines.push(`      at: ${m.at}`);
      if (m.edge) lines.push(`      edge: ${m.edge}`);
      if (m.refEdge) lines.push(`      refEdge: ${m.refEdge}`);
      if (m.nth !== undefined) lines.push(`      nth: ${m.nth}`);
      if (m.from !== undefined) lines.push(`      from: ${m.from}`);
      if (m.to !== undefined) lines.push(`      to: ${m.to}`);
      if (m.expr) lines.push(`      expr: ${yamlStr(m.expr)}`);
      if (m.min !== undefined || m.max !== undefined || m.target !== undefined) {
        lines.push(`    spec:`);
        if (m.min !== undefined) lines.push(`      minimum: { value: ${m.min} }`);
        if (m.target !== undefined) lines.push(`      typical: { value: ${m.target} }`);
        if (m.max !== undefined) lines.push(`      maximum: { value: ${m.max} }`);
      }
      if (s && s.n > 0) {
        lines.push(`    results:`);
        if (s.typ !== null) lines.push(`      typical: ${s.typ}`);
        if (s.min !== null) lines.push(`      minimum: ${s.min}`);
        if (s.max !== null) lines.push(`      maximum: ${s.max}`);
        if (s.cpk !== null) lines.push(`      cpk: ${Number(s.cpk.toPrecision(4))}`);
        lines.push(`      status: ${s.status}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

const unquoteYaml = (s: string) => {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    try {
      return t.startsWith('"') ? JSON.parse(t) : t.slice(1, -1);
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
};

/**
 * Imports parameter definitions & limits from a CACE YAML file (both Latchworks-exported
 * CACE files and standard CACE v2 datasheets) into Latchworks measurements and matrix hints.
 */
export function fromCaceYaml(text: string): { measurements: Measurement[]; matrix?: Partial<SpecMatrix>; testbenches?: Record<string, string> } {
  const lines = text.split(/\r?\n/);
  const measurements: Measurement[] = [];
  /** Measurement id -> the testbench it belongs to (from `latchworks.testbench`, or the template's file name). */
  const testbenches: Record<string, string> = {};
  const matrix: Partial<SpecMatrix> = {};

  let section: "root" | "conditions" | "parameters" = "root";
  let condKey = "";
  let cur: Partial<Measurement> & { _key?: string; _tb?: string; _template?: string } | null = null;
  let sub: "" | "spec" | "latchworks" | "tool" = "";

  const flush = () => {
    if (!cur) return;
    const analysis = (cur.analysis ?? "tran") as Measurement["analysis"];
    const kind = cur.kind && kindOf(cur.kind) ? cur.kind : analysis === "ac" || analysis === "stb" ? "gain" : analysis === "op" ? "op" : "max";
    const id = uid("m");
    const tb = cur._tb ?? (cur._template ? cur._template.replace(/\.[^.]*$/, "") : undefined);
    if (tb) testbenches[id] = tb;
    measurements.push({
      id,
      name: cur.name || cur._key || "Imported spec",
      analysis,
      kind,
      ...(cur.signal ? { signal: cur.signal } : {}),
      ...(cur.reference ? { reference: cur.reference } : {}),
      ...(cur.at !== undefined ? { at: cur.at } : {}),
      ...(cur.edge ? { edge: cur.edge } : {}),
      ...(cur.refEdge ? { refEdge: cur.refEdge } : {}),
      ...(cur.nth !== undefined ? { nth: cur.nth } : {}),
      ...(cur.from !== undefined ? { from: cur.from } : {}),
      ...(cur.to !== undefined ? { to: cur.to } : {}),
      ...(cur.expr ? { expr: cur.expr } : {}),
      ...(cur.unit ? { unit: cur.unit } : {}),
      ...(cur.min !== undefined ? { min: cur.min } : {}),
      ...(cur.max !== undefined ? { max: cur.max } : {}),
      ...(cur.target !== undefined ? { target: cur.target } : {}),
    });
    cur = null;
    sub = "";
  };

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indent = raw.search(/\S/);
    const trimmed = raw.trim();

    if (indent === 0) {
      flush();
      if (trimmed.startsWith("default_conditions:")) section = "conditions";
      else if (trimmed.startsWith("parameters:") || trimmed.startsWith("electrical_parameters:")) section = "parameters";
      else section = "root";
      condKey = "";
      continue;
    }

    if (section === "conditions") {
      if (indent === 2 && trimmed.endsWith(":")) {
        condKey = trimmed.slice(0, -1).toLowerCase();
      } else if (indent >= 4 && trimmed.startsWith("enumerate:")) {
        const arr = /\[([^\]]*)\]/.exec(trimmed)?.[1];
        if (arr) {
          const items = arr.split(",").map((x) => unquoteYaml(x)).filter(Boolean);
          if (condKey === "corner") matrix.corners = items;
          if (condKey === "temperature") {
            const nums = items.map(Number).filter(Number.isFinite);
            if (nums.length) matrix.temperatures = nums;
          }
        }
      }
      continue;
    }

    if (section === "parameters") {
      if (indent === 2 && trimmed.endsWith(":")) {
        flush();
        cur = { _key: trimmed.slice(0, -1) };
        continue;
      }
      if (!cur) continue;
      if (indent === 4) {
        sub = "";
        const m = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
        if (!m) continue;
        const [, k, val] = m;
        if (k === "display" && val) cur.name = unquoteYaml(val);
        else if (k === "unit" && val) cur.unit = unquoteYaml(val);
        else if (k === "spec") sub = "spec";
        else if (k === "latchworks") sub = "latchworks";
        else if (k === "tool") sub = "tool";
      } else if (indent >= 6) {
        const m = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
        if (!m) continue;
        const [, k, val] = m;
        if (sub === "spec") {
          const numMatch = /value\s*:\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/.exec(val);
          const num = numMatch ? Number(numMatch[1]) : Number(val);
          if (Number.isFinite(num)) {
            if (k === "minimum") cur.min = num;
            else if (k === "maximum") cur.max = num;
            else if (k === "typical") cur.target = num;
          }
        } else if (sub === "tool") {
          if (k === "template" && val) cur._template = unquoteYaml(val);
        } else if (sub === "latchworks") {
          const s = unquoteYaml(val);
          if (k === "testbench" && s) cur._tb = s;
          else if (k === "analysis" && Object.hasOwn(RESULT_LABEL, s)) cur.analysis = s as Measurement["analysis"];
          else if (k === "kind") cur.kind = s;
          else if (k === "signal") cur.signal = s;
          else if (k === "reference") cur.reference = s;
          else if (k === "expr") cur.expr = s;
          else if (k === "at" && Number.isFinite(Number(s))) cur.at = Number(s);
          else if ((k === "edge" || k === "refEdge") && (s === "rise" || s === "fall" || s === "either")) cur[k] = s;
          else if (k === "nth" && Number.isInteger(Number(s)) && Number(s) >= 1) cur.nth = Number(s);
          else if (k === "from" && Number.isFinite(Number(s))) cur.from = Number(s);
          else if (k === "to" && Number.isFinite(Number(s))) cur.to = Number(s);
        }
      }
    }
  }
  flush();
  return { measurements, ...(Object.keys(matrix).length ? { matrix } : {}), ...(Object.keys(testbenches).length ? { testbenches } : {}) };
}
