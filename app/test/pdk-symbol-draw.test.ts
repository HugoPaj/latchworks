// The schematic canvas draws a device with the package's own symbol (core/model/pdk-symbol.ts)
// and keeps its kind's drawing without one: drawPart (src/model/symbols-draw.ts) on a recording
// canvas context.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPdk } from "../../core/pdk-node.ts";
import type { Part, Project } from "../../core/model/types.ts";
import { drawPart } from "../src/model/symbols-draw.ts";

/** A 2D context that records every path point and text, and does nothing else. */
function recorder() {
  const calls: string[] = [];
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "measureText") return (t: string) => ({ width: t.length * 6 });
      return (...args: unknown[]) => void calls.push(`${String(key)} ${args.map((a) => (typeof a === "number" ? Math.round(a * 10) / 10 : String(a))).join(" ")}`);
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

const sky = loadPdk("sky130");
const colors = { ink: "#000", dim: "#666", accent: "#00f", pin: "#f00", bg: "#fff", good: "#0a0" };
const nfet: Part = { id: "m1", kind: "device", device: "nfet_01v8", x: 0, y: 0, rot: 0, flip: false, name: "M1", params: { w: 1, l: 0.15, nf: 1, m: 1 } };

test("a device naming a package symbol is drawn with its shapes; without one, with its kind's", () => {
  const sym = { shapes: [{ type: "line", x1: 5, y1: -27.5, x2: 5, y2: 27.5 }, { type: "circle", cx: 0, cy: 0, r: 7 }], pins: [{ name: "d", x: 20, y: -30 }, { name: "g", x: -20, y: 0 }, { name: "s", x: 20, y: 30 }, { name: "b", x: 20, y: 0 }], text: { name: [27.5, -12.5] } };
  const pdk = { ...sky, symbols: { nch: sym }, devices: sky.devices.map((d) => (d.id === "nfet_01v8" ? { ...d, symbol: "nch" } : d)) } as unknown as typeof sky;
  const project = { format: "latchworks.project/0", name: "p", pdk: { id: pdk.id, version: pdk.version }, corner: "tt", cells: [] } as unknown as Project;
  const own = recorder();
  drawPart(own.ctx, nfet, { pdk, project }, colors);
  assert.ok(own.calls.includes("moveTo 5 -27.5") && own.calls.includes("lineTo 5 27.5"), own.calls.join("\n"));
  assert.ok(own.calls.some((c) => c.startsWith("arc 0 0 7")));
  assert.ok(!own.calls.includes("moveTo -12 -14"), "not the kind's gate");
  assert.ok(own.calls.some((c) => c.startsWith("fillText M1")), "the name is written");
  const kind = recorder();
  drawPart(kind.ctx, nfet, { pdk: sky, project }, colors);
  assert.ok(!kind.calls.includes("moveTo 5 -27.5"));
  assert.ok(kind.calls.length > 10);
});
