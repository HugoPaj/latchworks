/**
 * The ranges an RF structure's sizes may take (pure, no imports). A value below its package rule is
 * drawn at the rule with a note, by each generator; a value out of these ranges is a slip (a
 * negative width, a coil a metre across, a 1e300 µm pad) and is refused with what to give, before
 * anything is drawn or extracted.
 */

/** No RF structure on a die is larger than this, µm (dies are a few mm across). */
export const RF_MAX_UM = 10_000;

/** [least, whether the least itself is allowed, most, unit]. */
type Range = readonly [min: number, minAllowed: boolean, max: number, unit: string];

const LEN: Range = [0, false, RF_MAX_UM, " µm"];
const LEN0: Range = [0, true, RF_MAX_UM, " µm"];
const TURNS: Range = [0, false, 20, ""];
const FREQ: Range = [0, false, 1000, " GHz"];
const COUNT: Range = [1, true, 2000, ""];

export const RF_SIZE_RANGES = {
  inductor: { turns: TURNS, innerDiameterUm: LEN0, widthUm: LEN, spacingUm: LEN, freqGhz: FREQ, keepoutUm: LEN0 },
  transformer: { turnsPrimary: TURNS, turnsSecondary: TURNS, innerDiameterUm: LEN0, widthUm: LEN, spacingUm: LEN, freqGhz: FREQ, keepoutUm: LEN0 },
  line: { lengthUm: LEN, widthUm: LEN, gapUm: LEN, groundWidthUm: LEN, viaPitchUm: LEN, freqGhz: FREQ, keepoutUm: LEN0 },
  momcap: { fingers: COUNT, lengthUm: LEN, widthUm: LEN, spacingUm: LEN },
  probeFrame: { pitchUm: LEN, padSizeUm: LEN, traceUm: LEN, ringUm: LEN, gapUm: LEN0 },
} as const satisfies Record<string, Record<string, Range>>;

/** Throws, naming every size out of its range and what to give, when `opts` has one. */
export function checkRfSizes(what: string, opts: object, ranges: Record<string, Range>): void {
  const problems: string[] = [];
  for (const [key, [min, minAllowed, max, unit]] of Object.entries(ranges)) {
    const v = (opts as Record<string, unknown>)[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) problems.push(`${key} = ${String(v)}: give a number`);
    else if (v < min || (v === min && !minAllowed)) problems.push(`${key} = ${v}${unit}: give ${minAllowed ? "at least" : "more than"} ${min}${unit}`);
    else if (v > max) problems.push(`${key} = ${v}${unit}: give at most ${max}${unit}${unit === " µm" ? " (a die is a few mm across)" : ""}`);
  }
  if (problems.length) throw new Error(`${what}: ${problems.join("; ")}.`);
}
