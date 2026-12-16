// The Digital workspace's LibreLane export (src/model/librelane-export.ts): the zip the ribbon's
// Digital → Output → LibreLane saves holds the same design folder as `cli export --format librelane`,
// under the top module's name, and a project with no module or no top says what to do.

import assert from "node:assert/strict";
import { test } from "node:test";
import { librelaneDesign } from "../../core/librelane.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { unpackZip } from "../../core/tapeout.ts";
import { normalizeDigitalFiles } from "../src/model/digital-files.ts";
import { librelaneExport } from "../src/model/librelane-export.ts";

const COUNTER = `module counter (input clk, input rst, input en, output reg [3:0] q);
  always @(posedge clk or posedge rst) if (rst) q <= 0; else if (en) q <= q + 1;
endmodule
`;
const sky = loadPdk("sky130");

test("the zip holds the CLI's LibreLane design under the top module's folder", () => {
  const rtl = normalizeDigitalFiles({ files: { "counter.v": COUNTER, "counter.sdc": "create_clock -name clk -period 20 [get_ports clk]\n" } }, "");
  const r = librelaneExport(rtl, sky, 50);
  assert.ok(r.ok, !r.ok ? r.error : "");
  assert.equal(r.fileName, "counter-librelane.zip");
  const want = librelaneDesign({ pdk: sky, verilog: { "counter.v": COUNTER }, top: "counter", sdc: rtl.sdcText!, clockMHz: 50 }).files;
  const got = Object.fromEntries(Object.entries(unpackZip(r.zip)).map(([k, v]) => [k, new TextDecoder().decode(v)]));
  assert.deepEqual(Object.keys(got).sort(), Object.keys(want).map((k) => `counter/${k}`).sort());
  for (const [k, v] of Object.entries(want)) assert.equal(got[`counter/${k}`], v, k);
  assert.match(r.run, /librelane/);
  const cfg = JSON.parse(got["counter/config.json"]);
  assert.equal(cfg.DESIGN_NAME, "counter");
  assert.equal(cfg.PDK, "sky130A");
});

test("no module, or a package with no standard cells, is refused with what to do", () => {
  const none = librelaneExport(normalizeDigitalFiles({ files: { "notes.v": "// nothing yet\n" } }, ""), sky);
  assert.ok(!none.ok && /no module/i.test(none.error) && /Verilog/.test(none.fix));
  const bare = { ...sky, layout: { ...sky.layout!, stdCells: undefined } };
  const r = librelaneExport(normalizeDigitalFiles({ files: { "counter.v": COUNTER } }, ""), bare);
  assert.ok(!r.ok && /standard-cell/.test(r.error), JSON.stringify(r));
  assert.ok(!r.ok && r.fix.length > 0);
});
