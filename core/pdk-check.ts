// Checks a PDK package (pdk.json) the way the tools will use it, so a lab can bring its own
// package without debugging it by hand: the loader's own validation (`validateCustomPdk`), then
// the references between its parts (device templates, the layout's layers, rules, devices,
// foundry cells, decks, pad ring, harnesses, standard cells) and the files it names. Pure: the
// files are listed here (`pdkFileReferences`) and looked for by core/pdk-check-node.ts.

import { SHUTTLE_TEMPLATES } from "./digital-flow.ts";
import { evalExpr } from "./expr.ts";
import { isLayer, LAYER } from "./layout-types.ts";
import { PCELL_ENGINES, type Pdk } from "./pdk.ts";
import { validateCustomPdk } from "./pdk-migrate.ts";
import { symbolProblems } from "./model/pdk-symbol.ts";
import { SIGNOFF_CHECKS, signoffChecks } from "./signoff-checks.ts";

export interface PdkFinding {
  severity: "error" | "warning";
  /** Where in pdk.json, as a JSON path ("devices[3].spice", "layout.devices.rsil.cell"); "" for the whole file. */
  path: string;
  message: string;
  fix: string;
}

export interface PdkCheckReport {
  /** The package's id, when the file says it. */
  id?: string;
  findings: PdkFinding[];
  errors: number;
  warnings: number;
  /** No errors (warnings allowed). */
  ok: boolean;
}

/** A file the package names: below the installed models folder, the tech folder, or a compiled plug-in. */
export interface PdkFileReference {
  path: string;
  base: "models" | "tech" | "plugin";
  /** Below `base` (the plug-in's id for "plugin"). */
  file: string;
}

const DOCS = "docs/pdk-package-format.md";
const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isBox = (v: unknown): v is [number, number, number, number] => Array.isArray(v) && v.length === 4 && v.every(isNum) && v[0] < v[2] && v[1] < v[3];
const isGds = (v: unknown): boolean => Array.isArray(v) && v.length === 2 && v.every((x) => Number.isInteger(x) && x >= 0);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const entries = (v: unknown): [string, any][] => (isObj(v) ? Object.entries(v) : []);

/** A JSON path step: `.key`, or `["key"]` when the key has other characters. */
export const pathKey = (k: string): string => (/^[A-Za-z0-9_$-]+$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`);

/** Collects findings; `ref` checks a name against a set and says what the set holds. */
class Findings {
  out: PdkFinding[] = [];
  error(path: string, message: string, fix: string) {
    this.out.push({ severity: "error", path, message, fix });
  }
  warn(path: string, message: string, fix: string) {
    this.out.push({ severity: "warning", path, message, fix });
  }
  ref(path: string, name: unknown, known: Iterable<string>, what: string, severity: "error" | "warning" = "error") {
    const all = [...known];
    if (typeof name === "string" && all.includes(name)) return;
    const shown = all.length > 8 ? `${all.slice(0, 8).join(", ")}, …` : `${all.join(", ")}.`;
    this.out.push({ severity, path, message: `"${String(name)}" is not ${what}.`, fix: all.length ? `Use one of: ${shown}` : `Declare it first (see ${DOCS}).` });
  }
}

/** The loader's validation messages ("devices[3] (nfet).spice: must contain {name}") as findings. */
function validatorFindings(errors: string[]): PdkFinding[] {
  return errors.map((e) => {
    if (/^Not valid JSON/.test(e) || !/: /.test(e)) return { severity: "error" as const, path: "", message: e.endsWith(".") ? e : `${e}.`, fix: "Make pdk.json a JSON object that parses (a JSON linter shows where it breaks)." };
    const cut = e.indexOf(": ");
    const where = e.slice(0, cut);
    const id = /\(([^)]*)\)/.exec(where)?.[1];
    const path = where.replace(/ \([^)]*\)/, "");
    const what = e.slice(cut + 2);
    const message = `${id ? `${id}: ` : ""}${what}${/[.)]$/.test(what) ? "" : "."}`;
    const fix = /required/.test(what) ? `Add ${path} as ${DOCS} describes.` : `Correct ${path} as ${DOCS} describes.`;
    return { severity: "error" as const, path, message, fix };
  });
}

/**
 * Checks a package: parses `text` (or takes an object), runs the loader's validation, then the
 * references between its parts. Never throws.
 */
export function checkPdk(raw: unknown): PdkCheckReport {
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return report(undefined, [{ severity: "error", path: "", message: `pdk.json is not valid JSON: ${(e as Error).message}.`, fix: "Fix the syntax where the message points (a JSON linter shows it)." }]);
    }
  }
  const checked = validateCustomPdk(data);
  const f = new Findings();
  if (!checked.ok) f.out.push(...validatorFindings(checked.errors));
  const id = isObj(data) && typeof data.id === "string" ? data.id : undefined;
  if (isObj(data)) {
    // The deeper checks read a package that may be half broken: each part on its own.
    const parts: [string, (p: Record<string, any>, f: Findings) => void][] = [
      ["devices", checkDevices],
      ["layout", checkLayout],
      ["xschem", checkXschem],
      // The symbols pdk.json holds; core/pdk-check-node.ts adds the symbols/ folder's files.
      ["symbols", (p, f) => f.out.push(...symbolProblems({ symbols: isObj(p.symbols) ? p.symbols : undefined, devices: list(p.devices).filter(isObj).filter((d) => isStr(d.id) && Array.isArray(d.pins)) as Pdk["devices"] }))],
    ];
    for (const [where, fn] of parts) {
      try {
        fn(data, f);
      } catch (e) {
        f.error(where, `Could not check ${where}: ${(e as Error).message}.`, `Fix the errors above first, then check again.`);
      }
    }
  }
  return report(id, f.out);
}

function report(id: string | undefined, findings: PdkFinding[]): PdkCheckReport {
  const errors = findings.filter((x) => x.severity === "error").length;
  return { ...(id ? { id } : {}), findings, errors, warnings: findings.length - errors, ok: errors === 0 };
}

const deviceIds = (p: Record<string, any>): string[] => list(p.devices).filter(isObj).map((d) => d.id).filter(isStr);
const layoutDevices = (p: Record<string, any>): Record<string, any> => (isObj(p.layout) && isObj(p.layout.devices) ? p.layout.devices : {});

/** Device templates: every placeholder names a pin, a parameter expression or a package value. */
function checkDevices(p: Record<string, any>, f: Findings) {
  const laid = layoutDevices(p);
  const hasLayout = isObj(p.layout);
  list(p.devices).forEach((dev, i) => {
    if (!isObj(dev)) return;
    const at = `devices[${i}]`;
    const name = isStr(dev.id) ? dev.id : at;
    const pins = list(dev.pins).filter(isObj).map((x) => x.name).filter(isStr);
    const params = isObj(dev.params) ? dev.params : {};
    const defaults: Record<string, number> = {};
    for (const [k, v] of Object.entries(params)) defaults[k] = isObj(v) && isNum(v.default) ? v.default : 1;
    for (const key of ["spice", "lvs"] as const) {
      const t = dev[key];
      if (!isStr(t)) continue;
      if (key === "lvs" && !t.includes("{name}")) f.error(`${at}.lvs`, `${name}: the LVS line has no {name}.`, "Start the line with the element letter and {name}, as the spice line does.");
      for (const m of t.matchAll(/\{([^}]*)\}/g)) {
        const body = m[1];
        if (body === "name") continue;
        if (body === "spiral") {
          if (dev.kind !== "inductor" || !isObj(laid[name]?.spiral)) f.error(`${at}.${key}`, `${name}: {spiral} is only for an inductor drawn as a spiral.`, `Give layout.devices.${name}.spiral, or write the model's name instead of {spiral}.`);
          continue;
        }
        if (body.startsWith("pin.")) {
          // The validator checks the simulation line's pins.
          if (key === "lvs" && !pins.includes(body.slice(4))) f.error(`${at}.lvs`, `${name}: {${body}} is not one of the pins (${pins.join(", ")}).`, "Use {pin.<name>} with a name from the device's pins.");
          continue;
        }
        const expr = /^(.+)\|p(\d)$/.exec(body)?.[1] ?? body;
        try {
          evalExpr(expr, defaults);
        } catch (e) {
          f.error(`${at}.${key}`, `${name}: {${body}}: ${(e as Error).message}.`, `Use only the device's parameters (${Object.keys(params).join(", ") || "none"}) and int, floor, ceil, min, max, abs, sqrt, exp, ln, log10, pow.`);
        }
      }
    }
    if (isStr(dev.display)) {
      for (const m of dev.display.matchAll(/\{(\w+)\}/g)) if (!(m[1] in params)) f.warn(`${at}.display`, `${name}: {${m[1]}} is not one of the parameters.`, `Name a parameter: ${Object.keys(params).join(", ") || "the device has none"}.`);
    }
    if (isObj(dev.op) && isObj(dev.op.terminals)) {
      for (const pin of Object.keys(dev.op.terminals)) if (!pins.includes(pin)) f.error(`${at}.op.terminals${pathKey(pin)}`, `${name}: "${pin}" is not one of the pins (${pins.join(", ")}).`, "Key op.terminals by the device's pin names.");
    }
    if (dev.multiplierCopies && !("m" in params)) f.warn(`${at}.multiplierCopies`, `${name}: multiplierCopies writes m copies, but the device has no parameter m.`, "Add an m parameter, or remove multiplierCopies.");
    if (hasLayout && isStr(dev.id)) {
      const l = laid[dev.id];
      if (!isObj(l)) f.warn(`${at}`, `${name} has no layout.devices entry, so it is not marked signed off and has no signoffNote.`, `Add layout.devices.${dev.id} with "signoff": true once every deck passes on it, else a "signoffNote" saying which deck fails.`);
      else if (l.signoff !== true && !isStr(l.signoffNote)) f.warn(`layout.devices${pathKey(dev.id)}`, `${name} is neither "signoff": true nor has a signoffNote.`, `Set "signoff": true once every deck passes on it, else a "signoffNote" saying which deck fails, and on what.`);
    }
  });
}

/** Layers the generator draws every transistor with. */
const CORE_LAYERS = ["DIFF", "POLY", "CONT", "MET1"];
const AROUND = ["active", "island", "cell", "body", "unit", "heads", "gate", "well", "marker"];

function checkLayout(p: Record<string, any>, f: Findings) {
  const L = p.layout;
  if (L === undefined) return;
  if (!isObj(L)) return f.error("layout", "layout must be an object.", `Write the layout section as ${DOCS} describes, or leave it out.`);
  const ids = deviceIds(p);
  const kinds = new Map(list(p.devices).filter(isObj).filter((d) => isStr(d.id)).map((d) => [d.id as string, d]));
  const declared = isObj(L.layers) ? Object.keys(L.layers) : [];
  const cells = isObj(L.cells) ? L.cells : {};
  const cellIds = Object.keys(cells);
  const offered = (() => {
    try {
      return signoffChecks(p as Pdk).map((c) => c.check as string);
    } catch {
      return [];
    }
  })();
  /** A layout layer name the package maps (drawn layers must be exported). */
  const drawn = (path: string, v: unknown) => {
    if (!isLayer(String(v))) return f.ref(path, v, declared, "a layout layer");
    if (!declared.includes(v as string)) f.error(path, `${String(v)} is not one of the package's layout layers.`, `Map it under layout.layers, or use one of: ${declared.join(", ")}.`);
  };
  /** Any layout layer name (markers need no mask of their own). */
  const named = (path: string, v: unknown) => {
    if (!isLayer(String(v))) f.error(path, `"${String(v)}" is not a layout layer.`, `Use a layout layer name (${Object.keys(LAYER).slice(0, 10).join(", ")}, …).`);
  };
  const checkId = (path: string, check: string) => {
    if (!(SIGNOFF_CHECKS as string[]).includes(check) && check !== "pex-magic") return f.error(path, `"${check}" is not a sign-off check.`, `Use one of: ${SIGNOFF_CHECKS.join(", ")}.`);
    if (!offered.includes(check)) f.warn(path, `The package declares no deck for ${check}.`, `Add its deck under layout.signoff, or remove this entry.`);
  };

  if (!isNum(L.grid) || L.grid <= 0) f.error("layout.grid", "The manufacturing grid must be a number above zero (nm).", "Set layout.grid to the foundry's grid in nm (5 on SKY130).");
  if (!isNum(L.unit) || L.unit <= 0) f.error("layout.unit", "The routing unit must be a number above zero (nm).", "Set layout.unit in nm.");
  else if (isNum(L.grid) && L.grid > 0 && L.unit % L.grid !== 0) f.warn("layout.unit", `The routing unit ${L.unit} nm is not a multiple of the grid ${L.grid} nm.`, "Make layout.unit a multiple of layout.grid.");

  // Layers.
  if (!isObj(L.layers) || !declared.length) f.error("layout.layers", "The layout maps no layers.", "Map each layout layer (DIFF, POLY, MET1, …) to its GDS layer and datatype.");
  for (const [name, m] of entries(L.layers)) {
    const at = `layout.layers${pathKey(name)}`;
    if (!isLayer(name)) f.error(at, `"${name}" is not a layout layer.`, `Use a layout layer name (${Object.keys(LAYER).slice(0, 10).join(", ")}, …).`);
    if (!isObj(m) || !isGds(m.gds)) f.error(at, `${name} needs "gds": [layer, datatype].`, "Give the foundry's GDS layer and datatype.");
    else {
      if (m.pin !== undefined && !isGds(m.pin)) f.error(`${at}.pin`, `${name}'s pin must be [layer, datatype].`, "Give two whole numbers.");
      if (m.label !== undefined && !isGds(m.label)) f.error(`${at}.label`, `${name}'s label must be [layer, texttype].`, "Give two whole numbers.");
    }
  }
  if (declared.length) for (const l of CORE_LAYERS) if (!declared.includes(l)) f.warn("layout.layers", `The package maps no ${l}; the generator draws every transistor with it.`, `Map ${l} under layout.layers.`);
  if (L.tap !== undefined && (!isObj(L.tap) || !isGds(L.tap.gds))) f.error("layout.tap", "The tap mask needs \"gds\": [layer, datatype].", "Give the tie diffusion's GDS layer and datatype.");

  // Rules.
  const R = isObj(L.rules) ? L.rules : null;
  if (!R) f.error("layout.rules", "The layout has no design rules.", "Add layout.rules with width, spacing and enclosure.");
  else {
    for (const table of ["width", "spacing", "cut", "area"]) {
      for (const [k, v] of entries(R[table])) {
        const at = `layout.rules.${table}${pathKey(k)}`;
        if (!isLayer(k)) f.error(at, `"${k}" is not a layout layer.`, "Key the rule by a layout layer name.");
        else if (!declared.includes(k)) f.warn(at, `A ${table} rule for ${k}, which the package does not map.`, `Map ${k} under layout.layers, or remove the rule.`);
        if (!isNum(v) || v <= 0) f.error(at, `The ${table} rule for ${k} must be a number above zero.`, "Give it in nm (nm² for area).");
      }
    }
    const has = (table: string, l: string) => isObj(R[table]) && isNum(R[table][l]);
    const enclosed = new Set(list(R.enclosure).filter(isObj).map((r) => r.inner));
    for (const l of declared.filter(isLayer)) {
      const kind = LAYER[l].kind;
      const at = `layout.rules`;
      if (kind === "metal" || kind === "poly" || kind === "diff" || kind === "well") {
        if (!has("width", l)) f.error(`${at}.width`, `${l} is drawn but has no width rule.`, `Add layout.rules.width.${l} (nm).`);
        if (!has("spacing", l)) f.error(`${at}.spacing`, `${l} is drawn but has no spacing rule.`, `Add layout.rules.spacing.${l} (nm).`);
      } else if (kind === "cut") {
        if (!has("cut", l) && !has("width", l)) f.error(`${at}.cut`, `${l} is drawn but has no cut size.`, `Add layout.rules.cut.${l} (nm).`);
        if (!has("spacing", l)) f.error(`${at}.spacing`, `${l} is drawn but has no spacing rule.`, `Add layout.rules.spacing.${l} (nm).`);
        if (!enclosed.has(l)) f.warn(`${at}.enclosure`, `No enclosure rule keeps metal around ${l}.`, `Add an enclosure rule with "inner": "${l}".`);
      } else if (kind === "implant") {
        if (!has("width", l) || !has("spacing", l)) f.warn(`${at}.width`, `${l} is drawn without a width or spacing rule.`, `Add layout.rules.width.${l} and spacing.${l} (nm).`);
      }
    }
    if (!Array.isArray(R.enclosure)) f.error("layout.rules.enclosure", "The enclosure rules must be a list.", "Write them as [{ inner, outer, value, note }, …].");
    list(R.enclosure).forEach((r, i) => {
      const at = `layout.rules.enclosure[${i}]`;
      if (!isObj(r)) return f.error(at, "Each enclosure rule is an object.", "Write { inner, outer, value, note }.");
      named(`${at}.inner`, r.inner);
      if (!Array.isArray(r.outer) || !r.outer.length) f.error(`${at}.outer`, "outer must list the layers around inner.", "Give a list of layout layers.");
      else r.outer.forEach((o: unknown, j: number) => named(`${at}.outer[${j}]`, o));
      for (const k of ["where", "bareIn"]) if (r[k] !== undefined) named(`${at}.${k}`, r[k]);
      if (!isNum(r.value)) f.error(`${at}.value`, "The enclosure must be a number (nm).", "Give the value in nm.");
    });
    list(R.tapDistance).forEach((r, i) => {
      if (!isObj(r)) return;
      if (r.tie !== "well" && r.tie !== "substrate") f.error(`layout.rules.tapDistance[${i}].tie`, `"${String(r.tie)}" is not a tie.`, 'Use "well" or "substrate".');
      list(r.devices).forEach((d, j) => f.ref(`layout.rules.tapDistance[${i}].devices[${j}]`, d, ids, "a device of the package"));
    });
    list(R.layerSpacing).forEach((r, i) => {
      if (!isObj(r)) return;
      for (const k of ["a", "b", "aOn", "bOutside"]) if (r[k] !== undefined) named(`layout.rules.layerSpacing[${i}].${k}`, r[k]);
    });
    list(R.wideSpacing).forEach((r, i) => isObj(r) && named(`layout.rules.wideSpacing[${i}].layer`, r.layer));
    list(R.antenna).forEach((r, i) => isObj(r) && named(`layout.rules.antenna[${i}].layer`, r.layer));
  }
  list(L.derived).forEach((d, i) => {
    if (!isObj(d)) return;
    named(`layout.derived[${i}].from`, d.from);
    if (d.over !== undefined) named(`layout.derived[${i}].over`, d.over);
    if (!isGds(d.gds)) f.error(`layout.derived[${i}].gds`, "A derived layer needs \"gds\": [layer, datatype].", "Give two whole numbers.");
  });

  // Foundry PCell libraries (docs/pdk-package-format.md, PCells).
  const libs = isObj(L.pcellLibraries) ? Object.keys(L.pcellLibraries) : [];
  if (L.pcellLibraries !== undefined && !isObj(L.pcellLibraries)) f.error("layout.pcellLibraries", "pcellLibraries must be an object of libraries by name.", `Write it as ${DOCS} describes (PCells), or leave it out.`);
  for (const [name, lib] of entries(L.pcellLibraries)) {
    const at = `layout.pcellLibraries${pathKey(name)}`;
    if (!isObj(lib)) {
      f.error(at, `The PCell library ${name} must be an object.`, "Give its engine, paths, import and version.");
      continue;
    }
    if (!(PCELL_ENGINES as readonly unknown[]).includes(lib.engine)) f.error(`${at}.engine`, `"${String(lib.engine)}" is not a PCell engine.`, `Use one of: ${PCELL_ENGINES.join(", ")}.`);
    const paths = list(lib.paths);
    if (!paths.length) f.error(`${at}.paths`, `${name} names no folder to import it from.`, "List its Python folders, below the package's tech folder, in paths.");
    paths.forEach((x, i) => {
      if (!isStr(x) || /^([\\/]|[A-Za-z]:)/.test(x) || x.split(/[\\/]/).includes("..")) f.error(`${at}.paths[${i}]`, `A library folder must be a path below the tech folder (got ${JSON.stringify(x)}).`, "Give a relative path without .., as setup installs it under tech/.");
    });
    if (!isStr(lib.import) || !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(lib.import)) f.error(`${at}.import`, `${name} needs the Python module to import (got ${JSON.stringify(lib.import)}).`, "Give the module's dotted name, e.g. sg13g2_pycell_lib.");
    if (lib.init !== undefined && (!isStr(lib.init) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(lib.init))) f.error(`${at}.init`, `${name}'s init must name a function of the module.`, "Give the function's name, or leave init out.");
    if (!isStr(lib.version)) f.error(`${at}.version`, `${name} has no version.`, "Give the library's version (the commits it was installed from): a cell drawn by another version is kept with a note.");
    if (lib.technology !== undefined && !isStr(lib.technology)) f.error(`${at}.technology`, `${name}'s technology must be a name.`, "Give the KLayout technology it registers under, or leave it out.");
    for (const [k, v] of entries(lib.env)) if (typeof v !== "string") f.error(`${at}.env${pathKey(k)}`, `The variable ${k} must be text.`, "Give it as a string.");
  }

  // Devices as drawn.
  for (const [id, d] of entries(L.devices)) {
    const at = `layout.devices${pathKey(id)}`;
    if (!ids.includes(id)) {
      f.ref(at, id, ids, "a device of the package");
      continue;
    }
    if (!isObj(d)) continue;
    const dev = kinds.get(id)!;
    if (d.cell !== undefined) f.ref(`${at}.cell`, d.cell, cellIds, "a foundry cell (a key of layout.cells)");
    if (isObj(d.mim)) for (const k of ["bottom", "top", "via"]) drawn(`${at}.mim.${k}`, d.mim[k]);
    if (isObj(d.contactSlot)) drawn(`${at}.contactSlot.layer`, d.contactSlot.layer);
    if (d.spiral !== undefined && dev.kind !== "inductor") f.error(`${at}.spiral`, `${id} is a ${dev.kind}; only an inductor is drawn as a spiral.`, "Remove spiral, or make the device an inductor.");
    list(d.layers).forEach((m, i) => {
      if (!isObj(m)) return;
      if (!isGds(m.gds)) f.error(`${at}.layers[${i}].gds`, `${id}: a mask needs "gds": [layer, datatype].`, "Give two whole numbers.");
      if (m.around !== undefined && !AROUND.includes(m.around)) f.error(`${at}.layers[${i}].around`, `"${String(m.around)}" is not a place to draw a mask around.`, `Use one of: ${AROUND.join(", ")}.`);
    });
    for (const table of ["uncompared", "markerExempt", "foundryFindings"]) for (const check of Object.keys(isObj(d[table]) ? d[table] : {})) checkId(`${at}.${table}${pathKey(check)}`, check);
    for (const [check, e] of entries(d.markerExempt)) if (isObj(e) && e.layer !== undefined) named(`${at}.markerExempt${pathKey(check)}.layer`, e.layer);
    if (d.foundryFindings !== undefined && d.cell === undefined) f.warn(`${at}.foundryFindings`, `${id} records findings inside its foundry cell but is not drawn as one.`, "Give the device its cell, or remove foundryFindings.");
    const params = isObj(dev.params) ? Object.keys(dev.params) : [];
    for (const k of Object.keys(isObj(d.signoffExcept) ? d.signoffExcept : {})) f.ref(`${at}.signoffExcept${pathKey(k)}`, k, params, `a parameter of ${id}`);
    if (d.pcell !== undefined) checkDevicePcell(`${at}.pcell`, id, d, dev, params, libs, f);
  }

  // Foundry cells.
  for (const [id, c] of entries(L.cells)) {
    const at = `layout.cells${pathKey(id)}`;
    if (!isObj(c)) {
      f.error(at, `${id} must be an object.`, "Give file, structure, bbox, pins and keepout.");
      continue;
    }
    if (!isStr(c.file)) f.error(`${at}.file`, `${id} names no GDS file.`, "Give the GDS file below the installed tech folder.");
    if (!isStr(c.structure)) f.error(`${at}.structure`, `${id} names no GDS structure.`, "Give the structure's name in that file.");
    if (!isBox(c.bbox)) f.error(`${at}.bbox`, `${id}'s bbox must be [x1, y1, x2, y2] with x1 < x2 and y1 < y2.`, "Give the structure's extent in nm.");
    list(c.pins).forEach((pin, i) => {
      if (!isObj(pin) || !isStr(pin.name)) return f.error(`${at}.pins[${i}]`, `${id}: each pin needs a name, layer and box.`, "Give { name, layer, box }.");
      drawn(`${at}.pins[${i}].layer`, pin.layer);
      if (!isBox(pin.box)) f.error(`${at}.pins[${i}].box`, `${id}: pin ${pin.name}'s box must be [x1, y1, x2, y2] with x1 < x2 and y1 < y2.`, "Give it in nm in the cell's coordinates.");
    });
    for (const k of Object.keys(isObj(c.keepout) ? c.keepout : {})) named(`${at}.keepout${pathKey(k)}`, k);
    if (c.device !== undefined) {
      f.ref(`${at}.device`, c.device, ids, "a device of the package");
      const pins = list(kinds.get(c.device)?.pins).filter(isObj).map((x) => x.name);
      if (kinds.has(c.device)) list(c.pins).filter(isObj).forEach((pin, i) => !pins.includes(pin.name) && f.error(`${at}.pins[${i}].name`, `${id}: "${String(pin.name)}" is not a pin of ${c.device} (${pins.join(", ")}).`, "Name the cell's pins after the device's pins."));
    }
    for (const check of Object.keys(isObj(c.foundryFindings) ? c.foundryFindings : {})) checkId(`${at}.foundryFindings${pathKey(check)}`, check);
  }

  // Sign-off decks.
  const S = isObj(L.signoff) ? L.signoff : null;
  if (S) {
    for (const [tool, t] of entries(S)) {
      const at = `layout.signoff${pathKey(tool)}`;
      if (!["magic", "klayout", "netgen", "klayoutLvs", "magicAntenna", "klayoutAntenna", "klayoutDensity"].includes(tool)) f.warn(at, `"${tool}" is not a deck the tools run.`, "Use magic, klayout, netgen, klayoutLvs, magicAntenna, klayoutAntenna or klayoutDensity.");
      else if (tool !== "magicAntenna" && (!isObj(t) || !isStr(t.file))) f.error(`${at}.file`, `The ${tool} deck names no file.`, "Give its start-up file or rule deck below the installed tech folder.");
      if (isObj(t) && isObj(t.elements)) for (const k of Object.keys(t.elements)) f.ref(`${at}.elements${pathKey(k)}`, k, ["nmos", "pmos", "resistor", "capacitor", "inductor", "diode", "npn", "pnp"], "a device kind");
    }
    if (S.magicAntenna !== undefined && !S.magic) f.warn("layout.signoff.magicAntenna", "Magic's antenna check needs the magic deck, which the package does not declare.", "Add layout.signoff.magic, or remove magicAntenna.");
    if (S.netgen !== undefined && !S.magic) f.warn("layout.signoff.netgen", "Netgen LVS compares Magic's extraction, but the package declares no magic deck.", "Add layout.signoff.magic, or remove netgen.");
  }

  // Closed boxes for Netgen LVS.
  const B = L.lvsBlackBox;
  if (isObj(B)) {
    list(B.cells).forEach((c, i) => f.ref(`layout.lvsBlackBox.cells[${i}]`, c, cellIds, "a foundry cell (a key of layout.cells)"));
    list(B.fromPins).forEach((c, i) => f.ref(`layout.lvsBlackBox.fromPins[${i}]`, c, cellIds, "a foundry cell (a key of layout.cells)"));
    if (B.magicOpaque !== undefined && B.magicFlatten !== undefined) f.error("layout.lvsBlackBox", "magicOpaque and magicFlatten cannot both be set.", "Keep the one that says how Magic reads the cells.");
    if (B.cells !== undefined && list(B.cells).length && !isStr(B.lef)) f.warn("layout.lvsBlackBox.lef", "No LEF gives the closed boxes' abstracts.", "Give the foundry's LEF below the installed tech folder.");
  }

  // Pad ring.
  const P = L.padRing;
  if (isObj(P)) {
    const at = "layout.padRing";
    f.ref(`${at}.corner`, P.corner, cellIds, "a foundry cell (a key of layout.cells)");
    list(P.fillers).forEach((c, i) => f.ref(`${at}.fillers[${i}]`, c, cellIds, "a foundry cell (a key of layout.cells)"));
    list(P.links).forEach((c, i) => f.ref(`${at}.links[${i}]`, c, cellIds, "a foundry cell (a key of layout.cells)"));
    if (!list(P.fillers).length) f.error(`${at}.fillers`, "The pad ring has no filler cells.", "List the library's fillers, widest first.");
    const rails = isObj(P.rails) ? Object.keys(P.rails) : [];
    for (const [r, v] of entries(P.rails)) if (!isObj(v) || !["core-supply", "core-ground", "io-supply", "io-ground", "bus"].includes(v.role)) f.error(`${at}.rails${pathKey(r)}.role`, `Rail ${r} has no valid role.`, "Use core-supply, core-ground, io-supply, io-ground or bus.");
    const kindIds = isObj(P.kinds) ? Object.keys(P.kinds) : [];
    if (!kindIds.length) f.error(`${at}.kinds`, "The pad ring offers no pad kinds.", "Declare at least the supply, ground and one signal pad.");
    for (const [k, v] of entries(P.kinds)) {
      const kat = `${at}.kinds${pathKey(k)}`;
      if (!isObj(v)) continue;
      f.ref(`${kat}.cell`, v.cell, cellIds, "a foundry cell (a key of layout.cells)");
      if (!["signal", "core-supply", "core-ground", "io-supply", "io-ground"].includes(v.role)) f.error(`${kat}.role`, `"${String(v.role)}" is not a pad role.`, "Use signal, core-supply, core-ground, io-supply or io-ground.");
      const cellPins = list(cells[v.cell]?.pins).filter(isObj).map((x) => x.name);
      const ports = list(v.ports).filter(isStr);
      const used: [string, unknown][] = [["bond", v.bond], ...list(v.core).map((c, i): [string, unknown] => [`core[${i}]`, c]), ...(v.tie !== undefined ? [["tie", v.tie] as [string, unknown]] : [])];
      for (const [key, pin] of used) {
        if (isObj(cells[v.cell])) f.ref(`${kat}.${key}`, pin, cellPins, `a pin of ${v.cell}`);
        if (ports.length && !ports.includes(pin as string)) f.warn(`${kat}.${key}`, `${String(pin)} is not one of the pad's ports (${ports.join(", ")}).`, "List it in ports, in the netlist's order.");
      }
      if (v.rail !== undefined) f.ref(`${kat}.rail`, v.rail, rails, "a rail of the pad ring");
    }
    list(P.required).forEach((k, i) => f.ref(`${at}.required[${i}]`, k, kindIds, "a pad kind"));
    if (P.domainPad !== undefined) f.ref(`${at}.domainPad`, P.domainPad, kindIds, "a pad kind");
    if (isObj(P.route)) for (const k of ["horizontal", "vertical"]) drawn(`${at}.route.${k}`, P.route[k]);
    else f.error(`${at}.route`, "The pad ring has no routing layers.", "Give route { horizontal, vertical, width, spacing, margin }.");
    if (isObj(P.bondpad)) drawn(`${at}.bondpad.conductor`, P.bondpad.conductor);
  }

  // Shuttle harnesses.
  const shuttles = SHUTTLE_TEMPLATES.map((s) => s.id);
  for (const [id, h] of entries(L.harnesses)) {
    const at = `layout.harnesses${pathKey(id)}`;
    if (!isObj(h)) continue;
    if (!isBox(h.die)) f.error(`${at}.die`, `${id}'s outline must be [x1, y1, x2, y2] with x1 < x2 and y1 < y2.`, "Copy it from the template.");
    if (!isObj(h.source) || !isStr(h.source.file)) f.error(`${at}.source.file`, `${id} names no template file.`, "Give the template below the installed tech folder.");
    list(h.shuttles).forEach((s, i) => f.ref(`${at}.shuttles[${i}]`, s, shuttles, "a shuttle template"));
    list(h.pins).forEach((pin, i) => {
      if (!isObj(pin)) return;
      drawn(`${at}.pins[${i}].layer`, pin.layer);
      if (!["input", "output", "inout"].includes(pin.direction)) f.error(`${at}.pins[${i}].direction`, `Pin ${String(pin.name)} has no valid direction.`, "Use input, output or inout.");
    });
    if (isObj(h.route)) for (const k of ["horizontal", "vertical"]) drawn(`${at}.route.${k}`, h.route[k]);
    if (isObj(h.stripes)) drawn(`${at}.stripes.layer`, h.stripes.layer);
    list(h.forbiddenLayers).forEach((l, i) => named(`${at}.forbiddenLayers[${i}]`, l));
    if (isObj(h.tie)) f.ref(`${at}.tie.net`, h.tie.net, list(h.power).filter(isObj).map((x) => x.net), `a supply of ${id}`);
    if (isObj(h.emptyLayout)) {
      const e = h.emptyLayout;
      if (!isStr(e.file) || !isStr(e.url)) f.error(`${at}.emptyLayout.file`, `${id}'s empty layout names no file and url.`, "Give the shuttle's empty layout below the installed tech folder, with the URL a files source downloads it from.");
      if (!isNum(e.reach) || e.reach < 0) f.error(`${at}.emptyLayout.reach`, `${id}'s empty layout needs reach, how far (nm, 0 or more) it draws a pin ending on the outline past it.`, "Measure it on the shuttle's empty layout.");
      list(e.pins).forEach((pin, i) => {
        if (!isObj(pin)) return;
        if (!isStr(pin.name) || !pin.name) f.error(`${at}.emptyLayout.pins[${i}].name`, `${id}'s empty layout pin ${i} has no name.`, "Name it after the frame pin it is drawn for.");
        if (!["input", "output", "inout"].includes(pin.direction)) f.error(`${at}.emptyLayout.pins[${i}].direction`, `Pin ${String(pin.name)} has no valid direction.`, "Use input, output or inout.");
        drawn(`${at}.emptyLayout.pins[${i}].layer`, pin.layer);
        if (!isBox(pin.box)) f.error(`${at}.emptyLayout.pins[${i}].box`, `Pin ${String(pin.name)}'s box must be [x1, y1, x2, y2] with x1 < x2 and y1 < y2.`, "Copy it from the empty layout.");
      });
    }
    const sub = h.submission;
    if (isObj(sub)) {
      // The ports, pads and wirable pins the submission names are the frame's.
      const names = new Set<string>([...list(h.pins).filter(isObj).map((p) => String(p.name)), ...list(h.power).filter(isObj).map((p) => String(p.net))]);
      const bases = new Set([...names].map((n) => n.replace(/\[\d+\]$/, "")));
      list(sub.ports).forEach((p, i) => f.ref(`${at}.submission.ports[${i}]`, p, [...bases], `a pin, bus or supply of ${id}`));
      list(sub.wirable).forEach((p, i) => {
        if (!isStr(p) || ![...names].some((n) => n.startsWith(p))) f.error(`${at}.submission.wirable[${i}]`, `No pin of ${id} starts with ${JSON.stringify(p)}.`, "Give the start of frame pins' names (gpio_analog[).");
      });
      if (isObj(sub.gpio)) {
        for (const k of ["wired", "unwired"]) if (!isStr(sub.gpio[k])) f.error(`${at}.submission.gpio.${k}`, `${id}'s pad modes need ${k}.`, "Give the mode the template writes for such a pad.");
        for (const [pad, pins] of entries(sub.gpio.pads)) list(pins).forEach((p, i) => f.ref(`${at}.submission.gpio.pads${pathKey(pad)}[${i}]`, p, [...names], `a pin of ${id}`));
      }
      // A pad's mode in a template names a pad gpio.pads lists, or one the design can never wire (left unwired).
      for (const [path, lines] of entries(sub.text)) {
        if (!Array.isArray(lines)) {
          f.error(`${at}.submission.text${pathKey(path)}`, `${path}'s template must be a list of lines.`, "Give the file's lines as a list of strings.");
          continue;
        }
        const used = [...lines.join("\n").matchAll(/\{gpio:(\w+)\}/g)].map((m) => m[1]);
        if (used.length && !isObj(sub.gpio)) f.error(`${at}.submission.text${pathKey(path)}`, `${path} uses {gpio:${used[0]}} but ${id} declares no gpio pad modes.`, "Declare submission.gpio (wired, unwired, pads), or write the mode itself.");
        else for (const n of used) if (isObj(sub.gpio) && !(isObj(sub.gpio.pads) && n in sub.gpio.pads)) f.warn(`${at}.submission.text${pathKey(path)}`, `${path} uses {gpio:${n}}, a pad gpio.pads does not list: it is always written unwired.`, `List pad ${n}'s pins under gpio.pads, or write its mode itself.`);
      }
      if (isObj(sub.files) && isStr(sub.files.spice) && !Array.isArray(sub.ports)) f.warn(`${at}.submission.ports`, `${id} writes a netlist (files.spice) in the frame's own port order.`, "List the shuttle wrapper's ports in ports, so the netlist and the black box read as its own do.");
    }
  }

  // Standard cells.
  const C = L.stdCells;
  if (isObj(C)) {
    const at = "layout.stdCells";
    for (const k of ["pinAccessLayer", "accessViaLayer", "firstRouteLayer", "defaultMaxRouteLayer"]) drawn(`${at}.${k}`, C[k]);
    list(C.routeLayers).forEach((r, i) => isObj(r) && drawn(`${at}.routeLayers[${i}].layer`, r.layer));
    if (isObj(C.powerGrid)) {
      drawn(`${at}.powerGrid.railLayer`, C.powerGrid.railLayer);
      list(C.powerGrid.strapLayers).forEach((l, i) => drawn(`${at}.powerGrid.strapLayers[${i}]`, l));
    }
    if (!["periodic", "endcap_and_filltie", "self_tapped"].includes(C.tapPolicy)) f.error(`${at}.tapPolicy`, `"${String(C.tapPolicy)}" is not a tap policy.`, "Use periodic, endcap_and_filltie or self_tapped.");
    if (C.tapPolicy === "periodic" && (!isStr(C.tapCell) || !isNum(C.tapPitchNm))) f.error(`${at}.tapCell`, "A periodic tap policy needs tapCell and tapPitchNm.", "Name the tap cell and the largest distance between taps.");
    if (C.tapPolicy === "endcap_and_filltie" && (!isStr(C.endcapLeft) || !isStr(C.endcapRight) || !isStr(C.tapCell))) f.error(`${at}.tapPolicy`, "An end-capped row needs endcapLeft, endcapRight and tapCell (the tie filler).", "Name the three cells.");
    for (const k of ["ss", "tt", "ff"]) if (!isObj(C.corners) || !isStr(C.corners[k])) f.error(`${at}.corners.${k}`, `No Liberty file for the ${k} corner.`, "Give the Liberty file below the installed tech folder.");
    for (const k of ["gds", "cdl"]) if (!isStr(C[k])) f.error(`${at}.${k}`, `The standard cells name no ${k.toUpperCase()} file.`, "Give it below the installed tech folder.");
    if (!isObj(C.lef) || !isStr(C.lef.tech) || !isStr(C.lef.cells)) f.error(`${at}.lef`, "The standard cells need lef { tech, cells }.", "Give both LEF files below the installed tech folder.");
  }

  // Density, stackup, parasitics, electromigration.
  for (const [k, d] of entries(L.density)) {
    const at = `layout.density${pathKey(k)}`;
    named(at, k);
    if (!isObj(d)) continue;
    if (isNum(d.min) && isNum(d.max) && d.min > d.max) f.error(at, `${k}: the least density ${d.min} is above the most ${d.max}.`, "Give min ≤ max, as fractions 0..1.");
    if (isObj(d.fill)) {
      if (d.fill.over !== undefined) named(`${at}.fill.over`, d.fill.over);
      for (const l of Object.keys(isObj(d.fill.keepoutLayers) ? d.fill.keepoutLayers : {})) named(`${at}.fill.keepoutLayers${pathKey(l)}`, l);
      // A mask fill keeps clear of is one the package writes: a device's extra layer or a derived one.
      const masks = new Set<string>([...entries(L.devices).flatMap(([, v]) => (isObj(v) && Array.isArray(v.layers) ? v.layers.map((m: any) => m?.name) : [])), ...(Array.isArray(L.derived) ? L.derived.map((m: any) => m?.name) : [])]);
      for (const m of Object.keys(isObj(d.fill.keepoutMasks) ? d.fill.keepoutMasks : {}))
        if (!masks.has(m)) f.error(`${at}.fill.keepoutMasks${pathKey(m)}`, `${k}'s fill keeps clear of the mask ${m}, which no device's "layers" nor "derived" writes.`, `Name a mask from layout.devices.<id>.layers or layout.derived (${[...masks].slice(0, 6).join(", ")}${masks.size > 6 ? ", …" : ""}).`);
      if (!isGds(d.fill.gds)) f.error(`${at}.fill.gds`, `${k}'s fill needs "gds": [layer, datatype].`, "Give the foundry's fill mask.");
    }
  }
  for (const k of Object.keys(isObj(L.stackup) && isObj(L.stackup.layers) ? L.stackup.layers : {})) named(`layout.stackup.layers${pathKey(k)}`, k);
  for (const k of Object.keys(isObj(L.parasitics) && isObj(L.parasitics.layers) ? L.parasitics.layers : {})) named(`layout.parasitics.layers${pathKey(k)}`, k);
  for (const table of ["overlapCap", "sideOverlapCap"]) {
    for (const k of Object.keys(isObj(L.parasitics) && isObj(L.parasitics[table]) ? L.parasitics[table] : {})) k.split("/").forEach((l) => named(`layout.parasitics.${table}${pathKey(k)}`, l));
  }
  for (const k of Object.keys(isObj(L.em) && isObj(L.em.layers) ? L.em.layers : {})) named(`layout.em.layers${pathKey(k)}`, k);
}

/** A device drawn by a foundry PCell (`layout.devices.<id>.pcell`): its library, parameters and pins. */
function checkDevicePcell(at: string, id: string, d: Record<string, any>, dev: Record<string, any>, params: string[], libs: string[], f: Findings) {
  const pc = d.pcell;
  if (!isObj(pc)) return f.error(at, `${id}'s pcell must be an object.`, "Give its engine, library, cell, params and pins.");
  if (d.cell !== undefined) f.error(at, `${id} is both a fixed foundry cell and a PCell.`, "Keep one of cell and pcell.");
  if (!(PCELL_ENGINES as readonly unknown[]).includes(pc.engine)) f.error(`${at}.engine`, `"${String(pc.engine)}" is not a PCell engine.`, `Use one of: ${PCELL_ENGINES.join(", ")}.`);
  f.ref(`${at}.library`, pc.library, libs, "a PCell library (a key of layout.pcellLibraries)");
  if (!isStr(pc.cell)) f.error(`${at}.cell`, `${id} names no PCell.`, "Give the PCell's name in its library.");
  if (!isObj(pc.params) || !Object.keys(pc.params).length) f.error(`${at}.params`, `${id} passes no parameters to its PCell.`, "Map the PCell's parameters to the device's, e.g. \"w\": \"{w}u\".");
  for (const [k, v] of entries(pc.params)) {
    if (!["string", "number", "boolean"].includes(typeof v)) f.error(`${at}.params${pathKey(k)}`, `The parameter ${k} must be text, a number or true/false.`, "Give a value, or a template such as \"{w}u\".");
    else if (typeof v === "string") for (const m of v.matchAll(/\{([^{}]*)\}/g)) f.ref(`${at}.params${pathKey(k)}`, m[1], params, `a parameter of ${id}`);
  }
  const pins = list(dev.pins).filter(isObj);
  if (!isObj(pc.pins)) f.error(`${at}.pins`, `${id} does not say which of the PCell's terminals is which pin.`, "Map each device pin to the PCell's terminal name, e.g. \"p\": \"PLUS0\".");
  else {
    for (const k of Object.keys(pc.pins)) {
      f.ref(`${at}.pins${pathKey(k)}`, k, pins.map((x) => x.name).filter(isStr), `a pin of ${id}`);
      if (!isStr(pc.pins[k])) f.error(`${at}.pins${pathKey(k)}`, `${id}'s pin ${k} names no PCell terminal.`, "Give the terminal's name in the PCell, or leave the pin out (a substrate or bulk pin may be left out).");
    }
    for (const pin of pins) {
      if (!isStr(pin.name) || pin.role === "substrate" || pin.role === "bulk") continue;
      if (!isStr(pc.pins[pin.name])) f.error(`${at}.pins`, `${id}'s pin ${pin.name} has no PCell terminal.`, `Add "${pin.name}": the terminal's name in the PCell.`);
    }
  }
  if (pc.upright !== undefined && !isStr(pc.upright)) f.error(`${at}.upright`, "upright must say why the cell may not be turned a quarter.", "Give the reason as text (its decks measure it along its own axes), or leave it out.");
  for (const [k, v] of entries(pc.keepout)) {
    if (!isLayer(k)) f.error(`${at}.keepout${pathKey(k)}`, `"${k}" is not a layout layer.`, "Key the clearance by a layout layer name.");
    if (!isNum(v) || v < 0) f.error(`${at}.keepout${pathKey(k)}`, `The clearance on ${k} must be a number of nm, 0 or more.`, "Give it in nm.");
  }
}

function checkXschem(p: Record<string, any>, f: Findings) {
  if (!isObj(p.xschem)) return;
  const ids = deviceIds(p);
  for (const k of Object.keys(isObj(p.xschem.devices) ? p.xschem.devices : {})) f.ref(`xschem.devices${pathKey(k)}`, k, ids, "a device of the package", "warning");
}

/**
 * Every file the package names, with where: model files in its simulator lines (`{models}/…`),
 * compiled plug-ins, and below the tech folder its decks (`file`, and `{tech}/…` in their
 * settings), foundry cells, LEF, pad netlists, harness templates and the standard cells' files.
 */
export function pdkFileReferences(pdk: Pdk): PdkFileReference[] {
  const out: PdkFileReference[] = [];
  const seen = new Set<string>();
  const add = (path: string, base: PdkFileReference["base"], file: unknown) => {
    if (!isStr(file)) return;
    const key = `${base}:${file}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path, base, file });
  };
  // `{models}/…` and `{tech}/…` anywhere in a part of the package.
  const walk = (v: unknown, path: string, token: string, base: PdkFileReference["base"]) => {
    if (typeof v === "string") {
      for (const m of v.matchAll(new RegExp(`\\{${token}\\}/([^"'\\s]+)`, "g"))) add(path, base, m[1]);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, token, base));
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) walk(x, `${path}${pathKey(k)}`, token, base);
  };
  const ng = pdk.simulator?.ngspice;
  walk(ng, "simulator.ngspice", "models", "models");
  list(ng?.plugins).forEach((pl, i) => isObj(pl) && add(`simulator.ngspice.plugins[${i}]`, "plugin", pl.id));
  const L = pdk.layout;
  if (!isObj(L)) return out;
  for (const [tool, t] of entries(L.signoff)) {
    if (isObj(t)) add(`layout.signoff${pathKey(tool)}.file`, "tech", t.file);
    walk(t, `layout.signoff${pathKey(tool)}`, "tech", "tech");
  }
  for (const [id, c] of entries(L.cells)) if (isObj(c)) add(`layout.cells${pathKey(id)}.file`, "tech", c.file);
  for (const [name, lib] of entries(L.pcellLibraries)) list(isObj(lib) ? lib.paths : []).forEach((x, i) => add(`layout.pcellLibraries${pathKey(name)}.paths[${i}]`, "tech", x));
  if (isObj(L.lvsBlackBox)) add("layout.lvsBlackBox.lef", "tech", L.lvsBlackBox.lef);
  if (isObj(L.padRing)) {
    add("layout.padRing.netlist", "tech", L.padRing.netlist);
    list(L.padRing.netlists).forEach((n, i) => add(`layout.padRing.netlists[${i}]`, "tech", n));
  }
  for (const [id, h] of entries(L.harnesses)) {
    if (isObj(h) && isObj(h.source)) add(`layout.harnesses${pathKey(id)}.source.file`, "tech", h.source.file);
    if (isObj(h) && isObj(h.emptyLayout)) add(`layout.harnesses${pathKey(id)}.emptyLayout.file`, "tech", h.emptyLayout.file);
  }
  const C = L.stdCells as Record<string, any> | undefined;
  if (isObj(C)) {
    for (const k of ["ss", "tt", "ff"]) if (isObj(C.corners)) add(`layout.stdCells.corners.${k}`, "tech", C.corners[k]);
    if (isObj(C.lef)) for (const k of ["tech", "cells"]) add(`layout.stdCells.lef.${k}`, "tech", C.lef[k]);
    add("layout.stdCells.gds", "tech", C.gds);
    add("layout.stdCells.cdl", "tech", C.cdl);
  }
  return out;
}

/** The standard-cell names the package uses (taps, fillers, buffers, qualified cells…), each with where. */
export function stdCellNames(pdk: Pdk): { path: string; cell: string }[] {
  const C = pdk.layout?.stdCells as Record<string, any> | undefined;
  if (!isObj(C)) return [];
  const out: { path: string; cell: string }[] = [];
  for (const k of ["tapCell", "endcapLeft", "endcapRight", "tieHiCell", "tieLoCell", "antennaDiodeCell"]) if (isStr(C[k])) out.push({ path: `layout.stdCells.${k}`, cell: C[k] });
  for (const k of ["fillCells", "decapCells", "delayCells", "clockBufferCells", "bufferCells", "qualifiedCells", "flatLvsCells"]) list(C[k]).forEach((c, i) => isStr(c) && out.push({ path: `layout.stdCells.${k}[${i}]`, cell: c }));
  return out;
}

/** Sorts errors first, then by path; and counts. */
export function pdkCheckReport(id: string | undefined, findings: PdkFinding[]): PdkCheckReport {
  return report(id, [...findings].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1)));
}
