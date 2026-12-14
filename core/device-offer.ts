// What a package offers for each device, in words the app, the CLI, the MCP server and the
// tests share: the values a parameter may take (the models' choices, narrowed to the one size
// of a fixed foundry cell, without the values the package withholds), why another value is not
// offered, and whether the device is sign-off ready and why (not). Pure; nothing here names a PDK.

import type { Pdk, PdkDevice, PdkParam } from "./pdk.ts";

const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const unitOf = (def: PdkParam) => (def.unit === "um" ? " µm" : def.unit ? ` ${def.unit}` : "");
const listOf = (vs: number[], def: PdkParam) => `${vs.join(", ")}${unitOf(def)}`;

function deviceOf(pdk: Pdk, ref: string): PdkDevice | undefined {
  const id = pdk.defaultDevices[ref] ?? ref;
  return pdk.devices.find((d) => d.id === id);
}

/** The fixed foundry cell a device is laid out as, and the sizes it was drawn with (`layout.cells.<id>.params`). */
function fixedCell(pdk: Pdk, dev: PdkDevice): { id: string; structure: string; params: Record<string, number> } | null {
  const cellId = pdk.layout?.devices?.[dev.id]?.cell;
  const c = cellId ? pdk.layout?.cells?.[cellId] : undefined;
  return c && cellId ? { id: cellId, structure: c.structure, params: c.params ?? {} } : null;
}

/**
 * The values a device parameter may take, when it is a fixed list: the foundry cell's one size
 * when the device is a fixed cell drawn at a given value of it, else the package's `choices`.
 * Undefined when any value in the range will do.
 */
export function paramChoices(pdk: Pdk, deviceRef: string, name: string): number[] | undefined {
  const dev = deviceOf(pdk, deviceRef);
  const def = dev?.params[name];
  if (!dev || !def) return undefined;
  const cell = fixedCell(pdk, dev);
  if (cell && cell.params[name] !== undefined) return [cell.params[name]];
  return def.choices?.length ? def.choices : undefined;
}

/**
 * A size on the parameter's own step (`PdkParam.step`, the manufacturing grid of a width or
 * length): the nearest multiple of it, kept inside the parameter's limits. Parameters with a
 * list of values or integer ones are left as they are.
 */
export function snapToParamStep(def: PdkParam | undefined, value: number): number {
  if (!def?.step || def.step <= 0 || def.integer || def.choices?.length || !Number.isFinite(value)) return value;
  const decimals = Math.max(0, Math.ceil(-Math.log10(def.step) + 1e-9) + 2);
  let v = Number((Math.round(value / def.step) * def.step).toFixed(decimals));
  if (def.min !== undefined && v < def.min - 1e-12) v = Number((Math.ceil(def.min / def.step - 1e-9) * def.step).toFixed(decimals));
  if (def.max !== undefined && v > def.max + 1e-12) v = Number((Math.floor(def.max / def.step + 1e-9) * def.step).toFixed(decimals));
  return v;
}

/** The on-step value when `value` is off the parameter's step (see `snapToParamStep`), else null. */
export function offParamStep(def: PdkParam | undefined, value: number): number | null {
  const v = snapToParamStep(def, value);
  return same(v, value) ? null : v;
}

/**
 * Why a value of a device parameter is not offered, in a sentence that lists the values it may
 * take (and, for a withheld value or a fixed cell, why); null when the value is offered.
 * `fixedCell: false` leaves out a fixed foundry cell's size (the models take any value; only
 * the layout cannot draw it), for a check that only asks what simulates.
 */
export function paramValueProblem(pdk: Pdk, deviceRef: string, name: string, value: number, opts: { fixedCell?: boolean } = {}): string | null {
  const dev = deviceOf(pdk, deviceRef);
  const def = dev?.params[name];
  if (!dev || !def) return null;
  const what = `${def.label} ${value}${unitOf(def)}`;
  const cell = opts.fixedCell === false ? null : fixedCell(pdk, dev);
  if (cell && cell.params[name] !== undefined && !same(cell.params[name], value)) {
    const v = cell.params[name];
    return `${what} is not available for ${dev.label}: the foundry ships it only as its fixed cell ${cell.structure}, drawn with ${name} = ${v}${unitOf(def)}. Set ${name} to ${v}${name === "m" ? "" : " and use the multiplier m for more"}.`;
  }
  if (def.withheld?.values.some((w) => same(w, value)) && !def.choices?.some((c) => same(c, value))) {
    return `${what} is not offered for ${dev.label}: ${def.withheld.reason} Choose one of ${listOf(def.choices ?? [], def)}.`;
  }
  if (def.choices?.length && !def.choices.some((c) => same(c, value))) return `${what} is not available for ${dev.label}; choose one of ${listOf(def.choices, def)}.`;
  if ((def.min !== undefined && value < def.min) || (def.max !== undefined && value > def.max)) return `${what} is outside ${def.min ?? "-∞"}…${def.max ?? "∞"}${unitOf(def)} for ${dev.label}.`;
  return null;
}

/**
 * Why a device's combination of sizes is not modelled (`sizePairs`: the models exist only at
 * some combinations of two parameters), in a sentence that lists the combinations that are;
 * null when the combination is modelled, the device has no such list, or a value is missing.
 * `values` holds the part's parameter values (defaults filled in by the caller or here).
 */
export function sizePairProblem(pdk: Pdk, deviceRef: string, values: Record<string, number | undefined>): string | null {
  const dev = deviceOf(pdk, deviceRef);
  const sp = dev?.sizePairs;
  if (!dev || !sp) return null;
  const [a, b] = sp.params;
  const da = dev.params[a], db = dev.params[b];
  if (!da || !db) return null;
  const va = values[a] ?? da.default, vb = values[b] ?? db.default;
  if (sp.pairs.some(([x, y]) => same(x, va) && same(y, vb))) return null;
  const withA = sp.pairs.filter(([x]) => same(x, va)).map(([, y]) => y);
  const list = sp.pairs.map(([x, y]) => `${x}/${y}`).join(", ");
  const hint = withA.length ? ` With ${da.label} ${va}${unitOf(da)}, choose ${db.label} ${listOf(withA, db)}.` : "";
  return `${dev.label} is not modelled at ${da.label} ${va}${unitOf(da)} with ${db.label} ${vb}${unitOf(db)}${sp.reason ? `: ${sp.reason}` : "."}${hint} Modelled ${a}/${b}${unitOf(da)}: ${list}.`;
}

/**
 * The values of `name` that make a modelled combination with the part's other paired value,
 * when the device lists `sizePairs` and `name` is one of them; undefined otherwise.
 */
export function pairedChoices(pdk: Pdk, deviceRef: string, name: string, values: Record<string, number | undefined>): number[] | undefined {
  const dev = deviceOf(pdk, deviceRef);
  const sp = dev?.sizePairs;
  if (!dev || !sp) return undefined;
  const i = sp.params.indexOf(name);
  if (i < 0) return undefined;
  const other = sp.params[1 - i];
  const ov = values[other] ?? dev.params[other]?.default;
  if (ov === undefined) return undefined;
  return sp.pairs.filter((p) => same(p[1 - i], ov)).map((p) => p[i]);
}

/**
 * The parameters after `changed` was set, with the other paired parameter moved to the nearest
 * value that makes a modelled combination when the combination is not (`sizePairs`). Returns the
 * values unchanged when they already pair or the device has no list.
 */
export function fitSizePair(pdk: Pdk, deviceRef: string, values: Record<string, number>, changed: string): Record<string, number> {
  const dev = deviceOf(pdk, deviceRef);
  const sp = dev?.sizePairs;
  if (!dev || !sp || !sp.params.includes(changed) || !sizePairProblem(pdk, deviceRef, values)) return values;
  const i = sp.params.indexOf(changed);
  const other = sp.params[1 - i];
  const v = values[changed] ?? dev.params[changed]?.default;
  const cur = values[other] ?? dev.params[other]?.default ?? 0;
  const options = sp.pairs.filter((p) => same(p[i], v)).map((p) => p[1 - i]);
  if (!options.length) return values;
  const best = options.reduce((x, y) => (Math.abs(Math.log(y / cur)) < Math.abs(Math.log(x / cur)) ? y : x));
  return { ...values, [other]: best };
}

/**
 * The warning for a value the package withholds (`params.<name>.withheld`): the models have it,
 * so it simulates, but it cannot be laid out as drawn; why, and the values that can. Null for
 * any other value. The schematic check and the netlister warn with it; layout generation,
 * sign-off and the tapeout precheck still treat the value as an error (`paramValueProblem`).
 */
export function withheldValueWarning(pdk: Pdk, deviceRef: string, name: string, value: number): string | null {
  const dev = deviceOf(pdk, deviceRef);
  const def = dev?.params[name];
  if (!dev || !def?.withheld?.values.some((w) => same(w, value)) || def.choices?.some((c) => same(c, value))) return null;
  return `${def.label} ${value}${unitOf(def)} of ${dev.label} simulates (the models have it), but it cannot be laid out as drawn: ${def.withheld.reason} Layout generation draws it as a placeholder, and sign-off and the tapeout precheck refuse it. To lay it out, choose one of ${listOf(def.choices ?? [], def)}.`;
}

/**
 * Why a device may not be turned a quarter (90°) in the layout, and what works instead, when
 * its fixed foundry cell is marked `upright` (a deck reads the cell by its orientation). Null
 * when any turn will do. The properties panel and the MCP device list show it before the user
 * tries; a quarter turn is refused with the same reason (`refuseQuarterTurn`).
 */
export function deviceOrientationNote(pdk: Pdk, deviceRef: string): string | null {
  const dev = deviceOf(pdk, deviceRef);
  if (!dev) return null;
  const cell = fixedCell(pdk, dev);
  const why = cell ? pdk.layout?.cells?.[cell.id]?.upright : undefined;
  if (!cell || !why) return null;
  return `Cannot be turned 90° in the layout: it is ${possessive(pdk.manifest.foundry)} own cell ${cell.structure}. ${why} Mirror it, or turn it 180°, instead: both are allowed.`;
}

/** A device's sign-off standing: ready or not, and the note that says why (null when there is nothing to add). */
export interface DeviceSignoff {
  ready: boolean;
  note: string | null;
}

const checkWords = (check: string) => ({ "lvs-netgen": "Netgen LVS", "lvs-klayout": "KLayout LVS", "drc-magic": "Magic DRC", "drc-klayout": "KLayout DRC" })[check] ?? check;

const possessive = (name: string) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

/**
 * Whether the package marks a device sign-off ready (`layout.devices.<id>.signoff`) and the
 * note to show with it: for a device that is not, the package's `signoffNote` (why, deck by
 * deck); for one that is but is checked as the foundry's closed cell (`lvsBlackBox.fromPins`)
 * or has findings inside that cell (`foundryFindings`), what that means and how many.
 */
export function deviceSignoff(pdk: Pdk, deviceRef: string): DeviceSignoff {
  const dev = deviceOf(pdk, deviceRef);
  if (!dev) return { ready: false, note: null };
  const dl = pdk.layout?.devices?.[dev.id];
  if (!pdk.layout) return { ready: false, note: `The ${pdk.manifest.name} package has no layout section, so no device of it is proven on the foundry's decks. Add a "layout" section to its pdk.json (docs/pdk-package-format.md).` };
  if (!dl?.signoff) return { ready: false, note: dl?.signoffNote ?? `The ${pdk.manifest.name} package does not mark ${dev.label} as passing the foundry's decks. Run the sign-off checks on it before tapeout.` };
  const except = signoffExceptions(pdk, dev.id);
  const unc = Object.entries(dl.uncompared ?? {}).map(([check, why]) => `${checkWords(check)} does not compare it: ${why}`);
  if (except.length || unc.length) return { ready: true, note: [...except.map((e) => `Sign-off ready except at ${e.what}: ${e.note}`), ...unc].join(" ") };
  const cell = fixedCell(pdk, dev);
  const boxed = !!cell && (pdk.layout.lvsBlackBox?.fromPins ?? []).includes(cell.id);
  const findings = Object.entries(dl.foundryFindings ?? {});
  if (!cell || (!boxed && !findings.length)) return { ready: true, note: null };
  const foundry = possessive(pdk.manifest.foundry);
  const parts = [`Sign-off ready as ${foundry} own cell ${cell.structure}, placed exactly as delivered.`];
  if (boxed) parts.push(`Netgen LVS checks it as a closed box: each copy must be there, of the right kind and wired to the right nets, and what is inside it is not compared (KLayout LVS compares it whole).`);
  for (const [check, f] of findings) {
    const tool = checkWords(check);
    parts.push(`${tool} reports ${f.count} finding${f.count === 1 ? "" : "s"} (${f.rules.map((r) => `"${r}"`).join(", ")}) inside ${foundry} own cell for each copy: they are ${foundry}, and the package records them, so the check passes when it finds exactly those in each copy and nothing outside the cell (any other count or rule fails).`);
  }
  parts.push(findings.length ? "The other decks are clean on it." : "Every deck is clean on it.");
  return { ready: true, note: parts.join(" ") };
}

/** The parameter values at which a `signoff` device is not proven (`signoffExcept`), each with the package's note. */
export function signoffExceptions(pdk: Pdk, deviceRef: string): { param: string; values: number[]; what: string; note: string }[] {
  const dev = deviceOf(pdk, deviceRef);
  if (!dev) return [];
  return Object.entries(pdk.layout?.devices?.[dev.id]?.signoffExcept ?? {}).map(([param, e]) => {
    const def = dev.params[param];
    return { param, values: e.values, what: `${def?.label ?? param} ${def ? listOf(e.values, def) : e.values.join(", ")}`, note: e.note };
  });
}

/** The package's note when these parameter values make a `signoff` device unproven (`signoffExcept`); null when they do not. */
export function signoffExceptionAt(pdk: Pdk, deviceRef: string, params: Record<string, number | undefined>): string | null {
  for (const e of signoffExceptions(pdk, deviceRef)) {
    const v = params[e.param];
    if (v !== undefined && e.values.some((x) => same(x, v))) return `${e.what}: ${e.note}`;
  }
  return null;
}

/** What a package resistor's or capacitor's value comes from, as measured into the package (`passiveDensity`). */
export type PassiveDensity =
  | { kind: "resistor"; sheetOhmPerSq: number; endOhmUm: number; dwUm: number; text: string }
  | { kind: "capacitor"; areaFfPerUm2: number; perimFfPerUm: number; fixedFf?: number; multiplier?: false; tuning?: { vMin: number; vMax: number; ratioAtVMin: number; ratioAtVMax: number }; text: string };

/**
 * A resistor's sheet resistance or a capacitor's density, from the values the package measured
 * from its models (`noise.resistance`, `capacitance`), with a line of text for the properties
 * panel and the device lists; null for any other device, or one without the data.
 */
export function passiveDensity(pdk: Pdk, deviceRef: string): PassiveDensity | null {
  const dev = deviceOf(pdk, deviceRef);
  if (dev?.kind === "resistor" && dev.noise?.kind === "resistor") {
    const r = dev.noise.resistance;
    const own = r.widths?.length ? `; at w ${r.widths.map((x) => x.w).join(", ")} its own fit` : "";
    return { kind: "resistor", sheetOhmPerSq: r.rsh, endOhmUm: r.rc, dwUm: r.dw, text: `${r.rsh} Ω/sq; R = (${r.rsh}·l + ${r.rc}) / (w ${r.dw < 0 ? `+ ${-r.dw}` : `− ${r.dw}`}) / m Ω (w, l in µm)${own}` };
  }
  if (dev?.kind === "capacitor" && dev.capacitance) {
    const c = dev.capacitance;
    const tune = c.tuning ? `; bias-dependent: ${Math.round(c.tuning.ratioAtVMin * 100)} % of it at ${c.tuning.vMin} V, ${Math.round(c.tuning.ratioAtVMax * 100)} % at ${c.tuning.vMax} V` : "";
    const text = `${c.areaFfPerUm2} fF/µm² + ${c.perimFfPerUm} fF/µm of perimeter${c.fixedFf ? ` + ${c.fixedFf} fF` : ""} at 0 V${tune}${c.multiplier === false ? "; the models do not multiply it by m" : ""}`;
    return { kind: "capacitor", areaFfPerUm2: c.areaFfPerUm2, perimFfPerUm: c.perimFfPerUm, ...(c.fixedFf ? { fixedFf: c.fixedFf } : {}), ...(c.multiplier === false ? { multiplier: false as const } : {}), ...(c.tuning ? { tuning: c.tuning } : {}), text };
  }
  return null;
}

/** Two devices that ask the KLayout LVS deck for different values of one process option. */
export interface LvsOptionClash {
  /** The deck's variable, such as `poly_res`. */
  option: string;
  a: { name: string; device: string; value: string };
  b: { name: string; device: string; value: string };
}

/**
 * The first pair of devices (each `{name, device}`) whose package entries ask for different values
 * of one KLayout LVS variable (`layout.devices.<id>.lvsVariables`): the deck extracts one value of
 * such a process option per run, so the two cannot be checked in one layout. Null when none clash.
 */
export function lvsOptionClash(pdk: Pdk, devices: { name: string; device: string }[]): LvsOptionClash | null {
  const first = new Map<string, { name: string; device: string; value: string }>();
  for (const d of devices) {
    for (const [option, value] of Object.entries(pdk.layout?.devices?.[d.device]?.lvsVariables ?? {})) {
      const seen = first.get(option);
      if (!seen) first.set(option, { name: d.name, device: d.device, value });
      else if (seen.value !== value) return { option, a: seen, b: { name: d.name, device: d.device, value } };
    }
  }
  return null;
}

/** Whether `device` asks for no LVS option value other than the ones `taken` already holds. */
export function fitsLvsOptions(pdk: Pdk, device: string, taken: Record<string, string>): boolean {
  return Object.entries(pdk.layout?.devices?.[device]?.lvsVariables ?? {}).every(([k, v]) => taken[k] === undefined || taken[k] === v);
}
