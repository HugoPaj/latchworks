// The digital workspace's RTL as files (model/digital-files.ts): safe names, modules and the top,
// a legacy one-file source shown as one file, the files saved as <project>/rtl/ and read back
// (stale ones removed by a whole-project save, as in the dev backend and the CLI), and
// `Project.digital.files` merged file by file in the shared document.
//   node --test test/digital-files.test.ts   (in app/)

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as Y from "yjs";
import {
  buildDesignHierarchy,
  detectTopModule,
  extractModuleNames,
  hardenInput,
  inlineIncludes,
  isSafeRtlFileName,
  normalizeDigitalFiles,
  previewSource,
  projectHardenInput,
  rtlFileNameProblem,
  uniqueRtlFileName,
  withDigitalFiles,
} from "../src/model/digital-files.ts";
import { fromFiles, toFiles } from "../src/model/files.ts";
import { mergeProjects } from "../src/collab/agent-link.ts";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { readProjectDir, writeProjectDir } from "../../tools/cli.ts";
import { handlers } from "../../tools/dev-backend.ts";
import { hardenRequest } from "../../tools/harden-request.ts";
import type { Project } from "../../core/model/types.ts";

const sim = { tran: false, op: true, stop: 1e-9, step: 1e-12 };
const sample = (digital?: Project["digital"]): Project => ({
  format: "latchworks.project/0",
  name: "rtl",
  pdk: { id: "sky130", version: "1.0.0" },
  corner: "tt",
  cells: [{ id: "c1", name: "top", parts: [], wires: [], sim }],
  ...(digital ? { digital } : {}),
});

const CTR = "// counter\nmodule ctr (input clk, input rst_n, output [3:0] q);\n  reg [3:0] r;\n  always @(posedge clk) r <= rst_n ? r + 1 : 0;\n  assign q = r;\nendmodule\n";
const TOP = '`include "defs.vh"\nmodule chip (input clk, input rst_n, output [3:0] q);\n  ctr #(.W(4)) u_ctr (.clk(clk), .rst_n(rst_n), .q(q));\nendmodule\n';
const DEFS = "`define WIDTH 4\n";
const SDC = "create_clock -name clk -period 10 [get_ports clk]\n";

test("only plain RTL file names are safe", () => {
  for (const ok of ["ctr.v", "spi_rx.sv", "defs.vh", "pkg.svh", "constraints.sdc", "a-b.v", "_x.v", "UP.V"]) assert.ok(isSafeRtlFileName(ok), ok);
  for (const bad of ["../x.v", "rtl/x.v", "a\\b.v", ".hidden.v", "x.txt", "x", "", "a..v", "-x.v", "x.v ", "c:x.v", 3, null]) assert.ok(!isSafeRtlFileName(bad), String(bad));
  assert.match(rtlFileNameProblem("x.txt", {})!, /\.v, \.sv/);
  assert.match(rtlFileNameProblem("ctr.v", { "ctr.v": "" })!, /already exists/);
  assert.match(rtlFileNameProblem("a/b.v", {})!, /no folders/);
  assert.equal(rtlFileNameProblem("spi_rx.v", { "ctr.v": "" }), null);
  assert.equal(uniqueRtlFileName({ "new_module.v": "" }, "new_module", "v"), "new_module_2.v");
});

test("modules are found outside comments, and the top is the one nobody instantiates", () => {
  const files = { "top.v": TOP, "ctr.v": CTR, "notes.v": "/* module ghost(); endmodule */\n// module ghost2\n", "defs.vh": DEFS };
  assert.deepEqual(extractModuleNames(files), ["ctr", "chip"]);
  assert.equal(detectTopModule(files), "chip");
  assert.equal(detectTopModule({ "a.v": CTR }), "ctr");
  assert.equal(detectTopModule({ "a.v": "// nothing here\n" }), null);
});

test("a legacy one-file source is shown as one file until it is edited", () => {
  const legacy = normalizeDigitalFiles({ source: CTR, clockMHz: 25 }, "module example(); endmodule");
  assert.equal(legacy.legacy, true);
  assert.deepEqual(legacy.fileList, ["ctr.v"]);
  assert.equal(legacy.activeFile, "ctr.v");
  assert.equal(legacy.activeText, CTR);
  assert.equal(legacy.top, "ctr");
  // No RTL at all: the shuttle's example.
  assert.equal(normalizeDigitalFiles(undefined, "module example(); endmodule").activeText, "module example(); endmodule");
  // Its first edit writes files and drops the legacy source.
  const edited = withDigitalFiles({ source: CTR, clockMHz: 25, templateId: "tt" }, { "ctr.v": CTR + "\n" }, "ctr.v");
  assert.deepEqual(edited, { clockMHz: 25, templateId: "tt", files: { "ctr.v": CTR + "\n" }, activeFile: "ctr.v" });
});

test("files are normalized: listed sources first, the open file, the SDC and the chosen top", () => {
  const d = normalizeDigitalFiles({ files: { "constraints.sdc": SDC, "top.v": TOP, "ctr.v": CTR, "defs.vh": DEFS, "../evil.v": "x" }, activeFile: "gone.v", top: "ctr" }, "");
  assert.equal(d.legacy, false);
  assert.deepEqual(d.fileList, ["ctr.v", "top.v", "defs.vh", "constraints.sdc"], "unsafe names are dropped");
  assert.equal(d.activeFile, "ctr.v", "a missing open file falls back to the first source");
  assert.deepEqual(Object.keys(d.verilogFiles), ["ctr.v", "top.v", "defs.vh"]);
  assert.equal(d.sdcText, SDC);
  assert.deepEqual([d.top, d.topChosen], ["ctr", true]);
  // A chosen top no longer declared falls back to the detected one.
  const stale = normalizeDigitalFiles({ files: { "top.v": TOP, "ctr.v": CTR }, top: "removed" }, "");
  assert.deepEqual([stale.top, stale.topChosen], ["chip", false]);
});

test("the harden takes every source with headers inlined, the SDC and the top; the preview one module", () => {
  const d = normalizeDigitalFiles({ files: { "top.v": TOP, "ctr.v": CTR, "defs.vh": DEFS, "constraints.sdc": SDC }, activeFile: "constraints.sdc" }, "");
  const inlined = inlineIncludes(d.verilogFiles);
  assert.deepEqual(Object.keys(inlined), ["ctr.v", "top.v"], "headers are not compiled alone");
  assert.ok(inlined["top.v"].startsWith(DEFS), "the include is replaced by the header");
  const h = hardenInput(d.verilogFiles, { sdc: d.sdcText, top: d.top });
  assert.deepEqual([Object.keys(h!.verilog), h!.sdc, h!.top], [["ctr.v", "top.v"], SDC, "chip"]);
  assert.equal(hardenInput({ "defs.vh": DEFS }), null, "headers alone are nothing to harden");
  // The open file is SDC: the preview maps the top's file.
  assert.ok(previewSource(d).includes("module chip"));
  assert.equal(previewSource({ ...d, activeFile: "ctr.v" }), CTR);
  assert.deepEqual(projectHardenInput({ source: CTR }), { verilog: { "ctr.v": CTR }, top: "ctr" });
  assert.equal(projectHardenInput({}), null);
});

test("the RTL is saved as rtl/<name>, read back from there, and project.json keeps only settings", () => {
  const p = sample({ templateId: "tt", clockMHz: 40, files: { "ctr.v": CTR, "constraints.sdc": SDC }, activeFile: "ctr.v", top: "ctr", source: "stale legacy" });
  const files = toFiles(p);
  assert.equal(files["rtl/ctr.v"], CTR);
  assert.equal(files["rtl/constraints.sdc"], SDC);
  assert.deepEqual(JSON.parse(files["project.json"]).digital, { templateId: "tt", clockMHz: 40, activeFile: "ctr.v", top: "ctr" }, "no file text and no legacy source in project.json");
  const back = fromFiles(files);
  assert.deepEqual(back.digital, { templateId: "tt", clockMHz: 40, activeFile: "ctr.v", top: "ctr", files: { "ctr.v": CTR, "constraints.sdc": SDC } });
  // A file added by another editor loads; an unsafe path is ignored.
  const more = fromFiles({ ...files, "rtl/spi_rx.sv": "module spi_rx(); endmodule\n", "rtl/sub/x.v": "x", "rtl/.x.v": "x" });
  assert.deepEqual(Object.keys(more.digital!.files!).sort(), ["constraints.sdc", "ctr.v", "spi_rx.sv"]);
  // A legacy project still saves and reads its one source in project.json, and writes no rtl/.
  const legacy = toFiles(sample({ source: CTR }));
  assert.ok(!Object.keys(legacy).some((k) => k.startsWith("rtl/")));
  assert.deepEqual(fromFiles(legacy).digital, { source: CTR });
  // An rtl/ folder beside a legacy source wins.
  assert.deepEqual(fromFiles({ ...legacy, "rtl/ctr.v": "module ctr(); endmodule\n" }).digital, { files: { "ctr.v": "module ctr(); endmodule\n" } });
});

test("the dev backend and the CLI write rtl/, read it back, and remove a deleted file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lw-rtl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = sample({ files: { "ctr.v": CTR, "top.v": TOP, "constraints.sdc": SDC } });
  await handlers.writeProject({ dir, files: toFiles(p) });
  assert.equal(readFileSync(join(dir, "rtl", "top.v"), "utf8"), TOP);
  // Edited in another editor, and a file the project does not own.
  writeFileSync(join(dir, "rtl", "ctr.v"), CTR.replace("counter", "edited"));
  writeFileSync(join(dir, "rtl", "README.txt"), "notes");
  mkdirSync(join(dir, "rtl", "sub"));
  const read = (await handlers.readProject({ dir })) as Record<string, string>;
  assert.ok(read["rtl/ctr.v"].includes("edited"));
  assert.equal(read["rtl/README.txt"], undefined);
  const loaded = fromFiles(read);
  assert.deepEqual(Object.keys(loaded.digital!.files!).sort(), ["constraints.sdc", "ctr.v", "top.v"]);
  // top.v deleted in the app: the whole-project save removes it and leaves other files alone.
  const { "top.v": _gone, ...rest } = loaded.digital!.files!;
  await handlers.writeProject({ dir, files: toFiles({ ...loaded, digital: { ...loaded.digital, files: rest } }) });
  assert.equal(existsSync(join(dir, "rtl", "top.v")), false);
  assert.ok(existsSync(join(dir, "rtl", "ctr.v")) && existsSync(join(dir, "rtl", "README.txt")));
  // A save of a few files prunes nothing.
  await handlers.writeProject({ dir, files: { "results/x.json": "{}" } });
  assert.ok(existsSync(join(dir, "rtl", "ctr.v")));
  // The CLI's folder read and write do the same.
  const cli = readProjectDir(dir);
  assert.deepEqual(Object.keys(cli.digital!.files!).sort(), ["constraints.sdc", "ctr.v"]);
  writeProjectDir(dir, { ...cli, digital: { ...cli.digital, files: { "ctr.v": CTR } } });
  assert.equal(existsSync(join(dir, "rtl", "constraints.sdc")), false);
  assert.equal(readFileSync(join(dir, "rtl", "ctr.v"), "utf8"), CTR);
});

test("project.digital.files sync through the shared document file by file", () => {
  const base = sample({ clockMHz: 50, files: { "ctr.v": CTR, "top.v": TOP } });
  const doc = new Y.Doc();
  doc.transact(() => writeProject(doc, null, base));
  const shared = new SharedProject(doc);
  assert.deepEqual(shared.read().digital, base.digital);
  const files = (doc.getMap("project").get("digital") as Y.Map<unknown>).get("files");
  assert.ok(files instanceof Y.Map, "each file is its own entry");
  // Two people edit different files (and one adds a file) at once: both keep their change.
  const ours = { ...base, digital: { ...base.digital, files: { ...base.digital!.files, "ctr.v": CTR + "// ours\n" } } };
  const theirs = { ...base, digital: { ...base.digital, activeFile: "top.v", files: { ...base.digital!.files, "top.v": TOP + "// theirs\n", "constraints.sdc": SDC } } };
  const merged = mergeProjects(base, ours, theirs);
  assert.deepEqual(merged.digital, { clockMHz: 50, activeFile: "top.v", files: { "ctr.v": CTR + "// ours\n", "top.v": TOP + "// theirs\n", "constraints.sdc": SDC } });
  // A deleted file goes for everyone; reads see the change.
  const prev = shared.read();
  const next = { ...prev, digital: { ...prev.digital, files: { "ctr.v": CTR } } };
  doc.transact(() => writeProject(doc, prev, next));
  assert.deepEqual(shared.read().digital!.files, { "ctr.v": CTR });
  // A document from before (digital as one plain value) still reads, and is upgraded on write.
  const old = new Y.Doc();
  old.transact(() => {
    writeProject(old, null, sample());
    old.getMap("project").set("digital", { source: CTR });
  });
  const oldShared = new SharedProject(old);
  assert.deepEqual(oldShared.read().digital, { source: CTR });
  const was = oldShared.read();
  old.transact(() => writeProject(old, was, { ...was, digital: withDigitalFiles(was.digital, { "ctr.v": CTR }, "ctr.v") }));
  assert.deepEqual(oldShared.read().digital, { files: { "ctr.v": CTR }, activeFile: "ctr.v" });
});

test("a harden request takes files: unsafe names are refused, headers inlined, the top detected", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lw-rtl-harden-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bad = await hardenRequest({ projectDir: dir, pdkId: "sky130", verilogFiles: { "../x.v": CTR } });
  assert.deepEqual([bad.ok, !bad.ok && bad.step], [false, "input"]);
  const sdcAsRtl = await hardenRequest({ projectDir: dir, pdkId: "sky130", verilogFiles: { "c.sdc": SDC } });
  assert.deepEqual([sdcAsRtl.ok, !sdcAsRtl.ok && sdcAsRtl.step], [false, "input"]);
  const headersOnly = await hardenRequest({ projectDir: dir, pdkId: "sky130", verilogFiles: { "defs.vh": DEFS } });
  assert.match(!headersOnly.ok ? headersOnly.error : "", /no RTL/);
  // Good files get past the input checks (to a package this test makes sure is not installed).
  const r = await hardenRequest({ projectDir: dir, pdkId: "no-such-pdk-for-rtl-test", verilogFiles: { "top.v": TOP, "ctr.v": CTR, "defs.vh": DEFS }, sdc: SDC });
  assert.deepEqual([r.ok, !r.ok && r.step], [false, "library"]);
});

test("buildDesignHierarchy builds Vivado-style module trees, separates constraints, and keeps every module reachable", () => {
  const INC = "module inc4(input [3:0] a, output [3:0] y); assign y = a + 1; endmodule\n";
  const CTR_WITH_INC = "module ctr(input clk, output [3:0] q); inc4 u_inc (.a(q), .y(q)); endmodule\n";
  const ORPHAN = "module spi_rx(input clk); endmodule\n";
  const files = {
    "top.v": TOP,
    "ctr.v": CTR_WITH_INC,
    "inc4.v": INC,
    "spi_rx.v": ORPHAN,
    "defs.vh": DEFS,
    "draft.v": "// not a module yet\n",
    "constraints.sdc": SDC,
  };
  const h = buildDesignHierarchy(files, "chip");
  assert.deepEqual(h.constraints, ["constraints.sdc"]);
  assert.deepEqual(h.extraFiles, ["draft.v", "defs.vh"]);
  assert.deepEqual(h.roots.map((r) => [r.module, r.isTop]), [["chip", true], ["spi_rx", false]]);
  assert.equal(h.roots[0].children.length, 1);
  assert.deepEqual([h.roots[0].children[0].instance, h.roots[0].children[0].module, h.roots[0].children[0].file], ["u_ctr", "ctr", "ctr.v"]);
  assert.deepEqual([h.roots[0].children[0].children[0].instance, h.roots[0].children[0].children[0].module], ["u_inc", "inc4"]);

  // Promoting a submodule as Top keeps its parent accessible as a second root.
  const sub = buildDesignHierarchy(files, "ctr");
  assert.deepEqual(sub.roots.map((r) => [r.module, r.isTop]), [["ctr", true], ["spi_rx", false], ["chip", false]]);
  assert.equal(sub.roots[0].children[0].module, "inc4");

  // Cyclic instantiations terminate cleanly without dropping modules.
  const cyc = buildDesignHierarchy(
    { "a.v": "module a(); b u_b(); endmodule\n", "b.v": "module b(); a u_a(); endmodule\n" },
    "a",
  );
  assert.equal(cyc.roots.length, 1);
  assert.equal(cyc.roots[0].children[0].module, "b");
  assert.equal(cyc.roots[0].children[0].children.length, 0);
});
