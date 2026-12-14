// Interactive tuning's pure logic (src/model/tuning.ts): what of a cell can be tuned, slider
// positions to values (linear, log, the package's lists and steps), snapping to what the package
// offers, the overrides a tuned run simulates with (the design untouched) and the debounce /
// latest-wins loop.
//   node --test test/tuning.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pdk } from "../../core/pdk.ts";
import type { Env } from "../../core/model/symbols.ts";
import { defaultSim, type Cell, type Part, type Project } from "../../core/model/types.ts";
import {
  allowedValues,
  applyOverrides,
  buildOverrides,
  changedTunables,
  defaultRange,
  formatTuned,
  idleMachine,
  isEmptyOverrides,
  machinePhase,
  overridesKey,
  parseTuned,
  partTunables,
  refreshTunables,
  setRange,
  SLIDER_STEPS,
  sliderSteps,
  sliderToValue,
  snapTuned,
  tunableCandidates,
  tuneStep,
  valueToSlider,
  widenRange,
  type Tunable,
  type TuneEffect,
  type TuneEvent,
  type TuneMachine,
} from "../src/model/tuning.ts";

const pdk = {
  id: "test",
  defaultDevices: { nmos: "nfet" },
  devices: [
    {
      id: "nfet",
      kind: "nmos",
      label: "NMOS",
      params: {
        w: { label: "W", unit: "um", default: 1, min: 0.42, max: 100, step: 0.005 },
        l: { label: "L", unit: "um", default: 0.15, min: 0.15, max: 20, step: 0.005 },
        m: { label: "m", unit: "", default: 1, min: 1, max: 64, integer: true },
      },
    },
    {
      id: "mim",
      kind: "capacitor",
      label: "MIM",
      params: {
        w: { label: "W", unit: "um", default: 2, choices: [1, 2, 4, 8], withheld: { values: [3], reason: "The layout breaks a rule." } },
        l: { label: "L", unit: "um", default: 2, choices: [1, 2, 4, 8] },
        fixed: { label: "Fixed", unit: "", default: 1, choices: [1] },
      },
      sizePairs: { params: ["w", "l"], pairs: [[1, 1], [2, 2], [2, 4], [4, 4], [8, 8]] },
    },
  ],
} as unknown as Pdk;

const part = (p: Partial<Part> & Pick<Part, "id" | "kind" | "name">): Part => ({ x: 0, y: 0, rot: 0, flip: false, ...p });

function sample(): { project: Project; cell: Cell; env: Env } {
  const cell: Cell = {
    id: "c1",
    name: "amp",
    sim: defaultSim(),
    params: { wn: "2", wide: "2*wn", cl: "100f" },
    parts: [
      part({ id: "m1", kind: "device", name: "M1", device: "nmos", params: { w: 4, l: 0.5 }, paramExprs: { w: "wide" } }),
      part({ id: "m2", kind: "device", name: "M2", device: "nmos", params: { w: 1.5, l: 0.15, m: 2 } }),
      part({ id: "c1p", kind: "device", name: "C1", device: "mim", params: { w: 2, l: 2 } }),
      part({ id: "r1", kind: "res", name: "R1", value: 10e3 }),
      part({ id: "cl", kind: "cap", name: "CL", value: 1e-13, valueExpr: "cl" }),
      part({ id: "g", kind: "gnd", name: "" }),
    ],
    wires: [],
  };
  const project: Project = { format: "latchworks.project/0", name: "t", pdk: { id: "test", version: "1" }, corner: "tt", params: { vdd: "1.8", wn: "5" }, cells: [cell] };
  return { project, cell, env: { pdk, project } };
}

const byId = (list: Tunable[], id: string) => {
  const t = list.find((x) => x.id === id);
  assert.ok(t, `tunable ${id}`);
  return t;
};

// ---------- what can be tuned ----------

test("candidates: variables (cell ones over the project's), device parameters and passive values", () => {
  const { cell, env } = sample();
  const all = tunableCandidates(cell, env);
  const ids = all.map((t) => t.id);
  // Variables first: the cell's own, then the project's it does not redefine (wn is the cell's).
  assert.deepEqual(ids.slice(0, 4), ["var:wn", "var:wide", "var:cl", "var:vdd"]);
  assert.equal(byId(all, "var:wn").scope, "cell");
  assert.equal(byId(all, "var:wn").base, 2);
  assert.equal(byId(all, "var:vdd").scope, "project");
  // An expression is kept so Apply can say it replaces it; a literal ("100f") is not one.
  assert.equal(byId(all, "var:wide").expr, "2*wn");
  assert.equal(byId(all, "var:wide").base, 4);
  assert.equal(byId(all, "var:cl").expr, undefined);
  assert.ok(Math.abs(byId(all, "var:cl").base - 1e-13) < 1e-25);
  // Device parameters, in the package's units, with its limits and step.
  const w = byId(all, "M1.w");
  assert.equal(w.unit, "µm");
  assert.equal(w.expr, "wide");
  assert.equal(w.step, 0.005);
  assert.equal(w.lo, 0.42);
  assert.equal(byId(all, "M2.m").integer, true);
  assert.equal(byId(all, "M2.m").base, 2);
  assert.equal(byId(all, "M1.m").base, 1, "a parameter left out takes the package default");
  // A parameter with a single offered value has nothing to tune.
  assert.ok(!ids.includes("C1.fixed"));
  // Passives: their value, with the unit.
  assert.equal(byId(all, "R1.value").unit, "Ω");
  assert.equal(byId(all, "CL.value").expr, "cl");
  assert.ok(!ids.some((id) => id.startsWith(".")), "unnamed parts (ground) offer nothing");
  assert.deepEqual(partTunables(cell.parts[5], pdk), []);
});

test("default ranges: a factor of four (ten for passives) inside the package's limits; log across a decade", () => {
  assert.deepEqual(defaultRange(2), { min: 0.5, max: 8, log: true });
  assert.deepEqual(defaultRange(-1), { min: -4, max: -0.25, log: false });
  assert.deepEqual(defaultRange(0), { min: -1, max: 1, log: false });
  const r = defaultRange(10e3, { factor: 10, lo: 0 });
  assert.equal(r.min, 1e3);
  assert.equal(r.max, 1e5);
  assert.ok(r.log);
  // Clipped to the package's minimum: 0.15 µm at 0.15 / 4.
  assert.equal(defaultRange(0.15, { lo: 0.15, hi: 20 }).min, 0.15);
  assert.deepEqual(defaultRange(2, { integer: true, lo: 1 }), { min: 1, max: 10, log: false });
  const { cell, env } = sample();
  const all = tunableCandidates(cell, env);
  assert.ok(byId(all, "R1.value").log, "a passive spans decades");
  assert.equal(byId(all, "M2.m").log, false);
});

// ---------- slider positions and values ----------

test("slider: linear and log mapping round-trip; positions per step, per integer, per allowed value", () => {
  const lin: Tunable = { id: "var:x", kind: "var", label: "x", unit: "", base: 1, min: 0, max: 2, step: null, integer: false, log: false };
  assert.equal(sliderSteps(lin), SLIDER_STEPS);
  assert.equal(sliderToValue(lin, 0), 0);
  assert.equal(sliderToValue(lin, SLIDER_STEPS), 2);
  assert.equal(sliderToValue(lin, SLIDER_STEPS / 2), 1);
  assert.equal(valueToSlider(lin, 1.5), 750);
  assert.equal(valueToSlider(lin, 9), SLIDER_STEPS, "a value past the range sits at the end");
  const log: Tunable = { ...lin, min: 1e-12, max: 1e-10, log: true };
  // The middle of a log slider is the geometric mean.
  assert.ok(Math.abs(sliderToValue(log, SLIDER_STEPS / 2) - 1e-11) / 1e-11 < 1e-9);
  assert.equal(valueToSlider(log, 1e-11), SLIDER_STEPS / 2);
  for (const pos of [0, 137, 500, 999, 1000]) assert.equal(valueToSlider(log, sliderToValue(log, pos)), pos);
  const stepped: Tunable = { ...lin, min: 0.5, max: 1.5, step: 0.005 };
  assert.equal(sliderSteps(stepped), 200);
  const integer: Tunable = { ...lin, min: 1, max: 10, step: 1, integer: true };
  assert.equal(sliderSteps(integer), 9);
  const list = [1, 2, 4, 8];
  assert.equal(sliderSteps(lin, list), 3);
  assert.equal(sliderToValue(lin, 2, list), 4);
  assert.equal(valueToSlider(lin, 8, list), 3);
});

test("snapping: package limits, manufacturing step, integers, offered values and size pairs", () => {
  const { cell, env } = sample();
  const all = tunableCandidates(cell, env);
  const w = byId(all, "M1.w");
  assert.equal(snapTuned(w, 1.2345, pdk).value, 1.235);
  assert.equal(snapTuned(w, 0.1, pdk).value, 0.42, "never under the package's minimum");
  assert.equal(snapTuned(w, 500, pdk).value, 100, "never over its maximum");
  assert.equal(snapTuned(w, 1.2345, pdk).problem, null);
  assert.equal(snapTuned(byId(all, "M2.m"), 2.6, pdk).value, 3);
  assert.equal(snapTuned(byId(all, "M2.m"), -4, pdk).value, 1);
  const r = byId(all, "R1.value");
  assert.equal(snapTuned(r, -5, pdk).value, 0, "a passive stays at or above zero");
  // Offered values: a withheld value (3) is never landed on, and with sizePairs the width is
  // limited to the ones modelled at the tuned length.
  const cw = byId(all, "C1.w");
  assert.deepEqual(allowedValues(cw, pdk, { "C1.l": 4 }), [2, 4]);
  assert.deepEqual(allowedValues(cw, pdk, {}), [2], "the design's own L (2) pairs with W 2 only");
  assert.equal(snapTuned(cw, 3.1, pdk, { "C1.l": 4 }).value, 4);
  assert.equal(snapTuned(cw, 2.9, pdk, { "C1.l": 4 }).value, 2);
  assert.equal(snapTuned(cw, 3, pdk, { "C1.l": 8 }).value, 8);
  // Only W tuned on a part drawn at L 8: W follows the drawn L, not the package's default.
  const c8w = byId(partTunables(part({ id: "c8", kind: "device", name: "C8", device: "mim", params: { w: 8, l: 8 } }), pdk), "C8.w");
  assert.deepEqual(allowedValues(c8w, pdk, {}), [8]);
  assert.equal(allowedValues(byId(all, "var:wn"), pdk), null, "a variable takes any value");
  assert.equal(snapTuned(byId(all, "var:wn"), 1 / 3, pdk).value, 0.333333333);
});

test("ranges: typed values widen them; a bad range is refused with what to do", () => {
  const { cell, env } = sample();
  const w = byId(tunableCandidates(cell, env), "M2.w");
  assert.equal(widenRange(w, w.min), w);
  const wide = widenRange(w, 50);
  assert.equal(wide.max, 50);
  const set = setRange(w, { min: 1, max: 3, step: 0.01, log: false });
  assert.ok(!("error" in set));
  assert.deepEqual([set.min, set.max, set.step, set.log], [1, 3, 0.01, false]);
  const swapped = setRange(w, { min: 3, max: 1 });
  assert.ok("error" in swapped && /above the minimum/.test(swapped.error));
  const under = setRange(w, { min: 0.1 });
  assert.ok("error" in under && /0\.42 µm/.test(under.error));
  const v = { id: "var:x", kind: "var" as const, label: "x", unit: "", base: 0, min: -1, max: 1, step: null, integer: false, log: false };
  const logNeg = setRange(v, { log: true });
  assert.ok("error" in logNeg && /positive minimum/.test(logNeg.error));
  const anyStep = setRange({ ...w, step: 0.005 }, { step: 0 });
  assert.ok(!("error" in anyStep) && anyStep.step === null);
});

test("formatting and parsing the panel's fields", () => {
  assert.equal(formatTuned({ unit: "F" }, 1.5e-13), "150 fF");
  assert.equal(formatTuned({ unit: "Ω" }, 10e3), "10 kΩ");
  assert.equal(formatTuned({ unit: "µm" }, 1.235), "1.235 µm");
  assert.equal(formatTuned({ unit: "" }, 2), "2");
  assert.equal(parseTuned("100p"), 1e-10);
  assert.equal(parseTuned("2.5 µm"), 2.5);
  assert.equal(parseTuned(" 2.5 µm "), 2.5, "spaces around the unit");
  assert.equal(parseTuned("2.5um"), 2.5);
  assert.equal(parseTuned("1.8"), 1.8);
  assert.equal(parseTuned("wide"), null);
});

// ---------- overrides ----------

test("overrides: only changed values, written into a copy; the design stays as drawn", () => {
  const { project, cell, env } = sample();
  const items = tunableCandidates(cell, env);
  const values = Object.fromEntries(items.map((t) => [t.id, t.base]));
  assert.ok(isEmptyOverrides(buildOverrides(items, values)));
  assert.equal(applyOverrides(project, "c1", buildOverrides(items, values)), project, "nothing tuned: the same project");
  const snapshot = JSON.stringify(project);
  values["var:wn"] = 3;
  values["var:vdd"] = 1.5;
  values["M1.w"] = 6;
  values["M2.l"] = 0.3;
  values["CL.value"] = 2e-13;
  const changed = changedTunables(items, values).map((t) => t.id).sort();
  assert.deepEqual(changed, ["CL.value", "M1.w", "M2.l", "var:vdd", "var:wn"]);
  const o = buildOverrides(items, values);
  assert.deepEqual(o.cellVars, { wn: "3" });
  assert.deepEqual(o.projectVars, { vdd: "1.5" });
  assert.deepEqual(o.parts, { M1: { params: { w: 6 } }, M2: { params: { l: 0.3 } }, CL: { value: 2e-13 } });
  const tuned = applyOverrides(project, "c1", o);
  assert.equal(JSON.stringify(project), snapshot, "the design is not touched");
  const tc = tuned.cells[0];
  assert.equal(tc.params?.wn, "3");
  assert.equal(tuned.params?.vdd, "1.5");
  assert.equal(tuned.params?.wn, "5", "the project's wn stays: the cell's own is tuned");
  const m1 = tc.parts.find((p) => p.name === "M1")!;
  assert.equal(m1.params?.w, 6);
  assert.equal(m1.paramExprs, undefined, "a tuned parameter drops its expression");
  const m2 = tc.parts.find((p) => p.name === "M2")!;
  assert.deepEqual(m2.params, { w: 1.5, l: 0.3, m: 2 });
  const cl = tc.parts.find((p) => p.name === "CL")!;
  assert.equal(cl.value, 2e-13);
  assert.equal(cl.valueExpr, undefined);
  // The same values give the same key; other values another.
  assert.equal(overridesKey(o), overridesKey(buildOverrides(items, { ...values })));
  assert.notEqual(overridesKey(o), overridesKey(buildOverrides(items, { ...values, "M1.w": 7 })));
});

test("overrides: a tuned variable moves the numbers stored beside the expressions that read it", () => {
  const { project, cell, env } = sample();
  const items = tunableCandidates(cell, env);
  const values = Object.fromEntries(items.map((t) => [t.id, t.base]));
  values["var:wn"] = 3;
  const tuned = applyOverrides(project, "c1", buildOverrides(items, values));
  const m1 = tuned.cells[0].parts.find((p) => p.name === "M1")!;
  assert.equal(m1.paramExprs?.w, "wide", "the expression stays");
  assert.equal(m1.params?.w, 6, "wide = 2*wn = 6");
});

test("refreshing after an edit or Apply: design values read again, gone parts dropped", () => {
  const { project, cell, env } = sample();
  const items = tunableCandidates(cell, env).filter((t) => ["M2.w", "R1.value", "var:wn"].includes(t.id));
  const values = Object.fromEntries(items.map((t) => [t.id, t.base]));
  values["M2.w"] = 3;
  const applied = applyOverrides(project, "c1", buildOverrides(items, values));
  const appliedEnv: Env = { pdk, project: applied };
  const after = refreshTunables(items, applied.cells[0], appliedEnv);
  assert.equal(byId(after, "M2.w").base, 3);
  assert.deepEqual(changedTunables(after, values), [], "after Apply nothing differs from the design");
  assert.equal(byId(after, "R1.value"), byId(items, "R1.value"), "an unchanged one is the same object");
  const withoutR1: Cell = { ...cell, parts: cell.parts.filter((p) => p.name !== "R1") };
  assert.deepEqual(refreshTunables(items, withoutR1, env).map((t) => t.id), ["var:wn", "M2.w"]);
});

// ---------- the loop ----------

/** Drives the machine through events, collecting its effects. */
function drive(events: TuneEvent[], from: TuneMachine = idleMachine) {
  let m = from;
  const effects: TuneEffect[][] = [];
  for (const e of events) {
    const r = tuneStep(m, e);
    m = r.m;
    effects.push(r.effects);
  }
  return { m, effects };
}

test("loop: debounced after the last change, one run for a burst of moves", () => {
  const { m, effects } = drive(["change", "change", "change", "timer"]);
  assert.deepEqual(effects, [["arm"], ["arm"], ["arm"], ["start"]]);
  assert.ok(m.running && !m.timer);
  assert.equal(machinePhase(m), "running");
  assert.equal(machinePhase(drive(["change"]).m), "waiting");
  const done = drive(["done"], m);
  assert.deepEqual(done.effects, [[]]);
  assert.deepEqual(done.m, idleMachine);
  assert.equal(machinePhase(done.m), "idle");
});

test("loop: a new value cancels the run in flight, and the newest run starts once it has stopped", () => {
  const running = drive(["change", "timer"]).m;
  // Moving again: the run in flight is cancelled once, the timer re-armed.
  const r = drive(["change", "change"], running);
  assert.deepEqual(r.effects, [["arm", "cancel"], ["arm"]]);
  assert.ok(r.m.cancelling);
  // The timer fires before the cancelled run has ended: the next run waits for it.
  const t = drive(["timer"], r.m);
  assert.deepEqual(t.effects, [[]]);
  assert.ok(t.m.due);
  const d = drive(["done"], t.m);
  assert.deepEqual(d.effects, [["start"]]);
  assert.ok(d.m.running && !d.m.cancelling && !d.m.due);
  // Or the cancelled run ends first: the timer then starts the newest run.
  const early = drive(["change", "done", "timer"], running);
  assert.deepEqual(early.effects, [["arm", "cancel"], [], ["start"]]);
  // A stray timer or done does nothing.
  assert.deepEqual(drive(["timer", "done"]).effects, [[], []]);
});

test("loop: stop clears the timer and cancels a run; nothing starts after", () => {
  const waiting = drive(["change"]).m;
  const s1 = drive(["stop", "timer"], waiting);
  assert.deepEqual(s1.effects, [["disarm"], []]);
  assert.deepEqual(s1.m, idleMachine);
  const running = drive(["change", "timer"]).m;
  const s2 = drive(["stop", "done"], running);
  assert.deepEqual(s2.effects, [["cancel"], []]);
  assert.deepEqual(s2.m, idleMachine);
  // Moving again after a stop starts the loop over.
  assert.deepEqual(drive(["change", "timer"], s2.m).effects, [["arm"], ["start"]]);
});

test("loop: latest wins over a random burst of moves and completions", () => {
  // Every start is matched by exactly one done, and the last change is always followed by a start.
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let trial = 0; trial < 200; trial++) {
    let m = idleMachine;
    let inFlight = 0;
    let startedAfterLastChange = false;
    let anyChange = false;
    const step = (e: TuneEvent) => {
      const r = tuneStep(m, e);
      m = r.m;
      for (const eff of r.effects) if (eff === "start") (inFlight++, (startedAfterLastChange = true));
      if (e === "change") (startedAfterLastChange = false), (anyChange = true);
    };
    for (let i = 0; i < 30; i++) {
      const x = rand();
      if (x < 0.4) step("change");
      else if (x < 0.7) m.timer && step("timer");
      else if (inFlight > 0) (inFlight--, step("done"));
      assert.ok(inFlight <= 1, "never two tuning runs at once");
    }
    // Settle: the timer fires, runs finish.
    for (let i = 0; i < 5; i++) {
      if (m.timer) step("timer");
      if (inFlight > 0) (inFlight--, step("done"));
    }
    if (m.timer || inFlight) continue;
    assert.ok(!anyChange || startedAfterLastChange, `trial ${trial}: the newest values ran`);
    assert.deepEqual(m, idleMachine);
  }
});
