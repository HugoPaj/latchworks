// Editing in place on the sheet: what a double-click edits, the text it opens with, and the change
// typed text makes (net and pin names, engineering-notation values), with bad input refused.
//   node --test test/schematic-inline.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import { compactEng, inlineEditFor, inlinePatch, netNameConfig } from "../src/canvas/schematic-inline.ts";

test("labels and pins edit their name; ideal passives their value; anything else opens Properties", () => {
  assert.deepEqual(inlineEditFor({ kind: "label", name: "vout" })?.kind, "net");
  assert.equal(inlineEditFor({ kind: "label", name: "vout" })?.initial, "vout");
  assert.equal(inlineEditFor({ kind: "pin", name: "in" })?.kind, "pin");
  assert.equal(inlineEditFor({ kind: "res", name: "R1", value: 4700 })?.initial, "4.7k");
  assert.equal(inlineEditFor({ kind: "cap", name: "C1" })?.initial, "1p", "a passive without a value shows its default");
  assert.equal(inlineEditFor({ kind: "ind", name: "L1", value: 2.2e-9 })?.initial, "2.2n");
  assert.equal(inlineEditFor({ kind: "res", name: "R1", value: 1, valueExpr: "r_bias" })?.initial, "r_bias", "an expression is shown as written");
  for (const kind of ["device", "vsource", "block", "gnd", "vdd", "iprobe"] as const) assert.equal(inlineEditFor({ kind, name: "X" }), null, kind);
});

test("names are cleaned and an empty one is refused", () => {
  const net = inlineEditFor({ kind: "label", name: "vout" })!;
  assert.deepEqual(inlinePatch(net, "  V Bias "), { patch: { name: "v_bias" } });
  assert.deepEqual(inlinePatch(net, "vout"), { unchanged: true });
  assert.ok("error" in inlinePatch(net, "  "));
  assert.ok("error" in inlinePatch(net, "!!!"));
  const pin = inlineEditFor({ kind: "pin", name: "a" })!;
  assert.deepEqual(inlinePatch(pin, "CLK"), { patch: { name: "clk" } });
  // Name net… on an unnamed net: any valid name is new.
  assert.deepEqual(inlinePatch(netNameConfig(undefined), "bias"), { patch: { name: "bias" } });
  assert.deepEqual(inlinePatch(netNameConfig("vout"), "vout"), { unchanged: true });
});

test("values take engineering notation, clear an expression, and refuse anything else", () => {
  const r = inlineEditFor({ kind: "res", name: "R1", value: 1000 })!;
  assert.deepEqual(inlinePatch(r, "1k"), { unchanged: true });
  assert.deepEqual(inlinePatch(r, "10k"), { patch: { value: 10000, valueExpr: undefined } });
  assert.deepEqual(inlinePatch(r, "2meg"), { patch: { value: 2e6, valueExpr: undefined } });
  const c = inlineEditFor({ kind: "cap", name: "C1", value: 1e-12 })!;
  const p = inlinePatch(c, "10p");
  assert.ok("patch" in p && Math.abs(p.patch.value! - 1e-11) < 1e-24);
  assert.ok("patch" in inlinePatch(c, "2.2 nF"));
  for (const bad of ["", "abc", "-1k", "0", "1k2x"]) assert.ok("error" in inlinePatch(c, bad), bad);
  const e = inlineEditFor({ kind: "res", name: "R1", valueExpr: "r_bias" })!;
  assert.deepEqual(inlinePatch(e, "1k"), { patch: { value: 1000, valueExpr: undefined } });
  assert.equal(compactEng(4.7e-6), "4.7µ");
});
