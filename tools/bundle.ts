// Assembles everything the desktop app ships with into app/src-tauri/resources:
// the simulator, every PDK package with its model files and compiled plug-ins, the sign-off
// programs (KLayout, Magic, Netgen: signoff/, and FastHenry beside them when the setup cache has
// it), Yosys as WebAssembly (yosys/, from the setup cache's engines/yosys-wasm-<version>), the self-test circuits, sign-off jobs and EM jobs, the licence notices and the MCP server
// as one executable (tools/build-mcp.ts).
// Run `npm run setup` and `cd app && npm ci` first.
//
// LATCHWORKS_REQUIRE_SIGNOFF_TOOLS=1 makes a missing sign-off tool or Yosys an error (CI); on macOS
// APPLE_SIGNING_IDENTITY (default "-", ad hoc) signs every bundled program and library.
//
//   node tools/bundle.ts

import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { checkInstalled, findNgspice } from "../core/ngspice.ts";
import { cacheRoot, listPdkIds, loadPdk, packLargeFiles, pluginPath } from "../core/pdk-node.ts";
import { BUNDLED_TOOLS, bundledTool, OPTIONAL_BUNDLED_TOOLS, signoffToolsDir } from "../core/signoff-tools.ts";
import { buildEmJob } from "../core/em-job.ts";
import { spiralInductorCell } from "../core/layout.ts";
import { buildSignoffJob, signoffChecks } from "../core/signoff.ts";
import { generateLayoutFromCell } from "../core/layout.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Project } from "../core/model/types.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { buildMcpExecutable } from "./build-mcp.ts";
import { bundledWasmAddon, wasmContentSha256 } from "../core/addons-node.ts";

// Read engines and PDK data from the setup cache, never from a previous bundle.
delete process.env.LATCHWORKS_RESOURCES;

const root = resolve(import.meta.dirname, "..");
const out = join(root, "app", "src-tauri", "resources");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// ---------- simulator ----------

const exe = findNgspice();
const binOut = join(out, "ngspice", "bin");
mkdirSync(binOut, { recursive: true });
const exeName = process.platform === "win32" ? "ngspice_con.exe" : "ngspice";
cpSync(exe, join(binOut, exeName));
if (process.platform !== "win32") chmodSync(join(binOut, exeName), 0o755);

if (process.platform === "win32") {
  // DLLs that ship next to ngspice, plus any Visual C++ runtime DLLs it imports, so the app
  // works on a machine that never had the Visual C++ redistributable installed.
  for (const f of readdirSync(dirname(exe))) {
    if (f.toLowerCase().endsWith(".dll")) cpSync(join(dirname(exe), f), join(binOut, f));
  }
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const importsOf = (file: string): string[] => {
    const dump = spawnSync("objdump", ["-p", file], { encoding: "utf8", maxBuffer: 1 << 26 });
    if (dump.status !== 0) throw new Error(`objdump failed on ${file}: ${dump.error?.message ?? dump.stderr}`);
    return [...dump.stdout.matchAll(/DLL Name:\s*(\S+)/g)].map((m) => m[1]);
  };
  // Follow imports through every bundled file until no new runtime DLL turns up.
  const queue = readdirSync(binOut);
  for (let i = 0; i < queue.length; i++) {
    const imports = importsOf(join(binOut, queue[i]));
    console.log(`${queue[i]} imports: ${imports.join(", ")}`);
    for (const dll of imports) {
      if (!/^(vcruntime|msvcp|vcomp|concrt)\d/i.test(dll) || existsSync(join(binOut, dll))) continue;
      const src = join(system32, dll);
      if (!existsSync(src)) throw new Error(`${queue[i]} needs ${dll}, which was not found in ${system32}`);
      cpSync(src, join(binOut, dll));
      queue.push(dll);
      console.log(`bundled runtime ${dll}`);
    }
  }
}
mkdirSync(join(out, "ngspice", "scripts"), { recursive: true });
writeFileSync(join(out, "ngspice", "scripts", "spinit"), "* latchworks: nothing to load\n");
// XSPICE's digital code models, which a hardened macro's XSPICE view needs (`codeModelPaths` in
// core/ngspice.ts, `xspice_code_models` in the desktop backend load it by path, beside ngspice).
{
  const src = join(dirname(exe), "..", "lib", "ngspice", "digital.cm");
  if (!existsSync(src)) throw new Error(`ngspice's digital.cm is missing from ${dirname(src)}. Remove the ngspice folder from the engines cache and run npm run setup.`);
  const cmOut = join(out, "ngspice", "lib", "ngspice");
  mkdirSync(cmOut, { recursive: true });
  cpSync(src, join(cmOut, "digital.cm"));
  if (process.platform === "darwin") {
    const identity = process.env.APPLE_SIGNING_IDENTITY || "-";
    const r = spawnSync("codesign", ["--force", "--sign", identity, ...(identity === "-" ? [] : ["--timestamp", "--options", "runtime"]), join(cmOut, "digital.cm")], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`codesign failed on digital.cm: ${r.stderr}`);
  }
}

// ---------- sign-off programs ----------

const signoffSrc = signoffToolsDir();
const signoffOut = join(out, "signoff");
const missingTools = BUNDLED_TOOLS.filter((t) => !bundledTool(t, signoffSrc));
if (missingTools.length) {
  const msg = `The sign-off programs ${missingTools.join(", ")} are not installed in ${signoffSrc ?? join(cacheRoot(), "engines")}: run \`npm run setup\`. This build will run the foundry decks only with programs the user installs.`;
  if (process.env.LATCHWORKS_REQUIRE_SIGNOFF_TOOLS) throw new Error(msg);
  console.warn(msg);
}
if (signoffSrc && missingTools.length < BUNDLED_TOOLS.length) {
  cpSync(signoffSrc, signoffOut, { recursive: true, filter: (src) => !src.endsWith(".partial") });
  // Their licences go with the others.
  if (existsSync(join(signoffOut, "licenses"))) {
    cpSync(join(signoffOut, "licenses"), join(out, "licenses", "signoff"), { recursive: true });
    rmSync(join(signoffOut, "licenses"), { recursive: true, force: true });
  }
  if (process.platform === "darwin") {
    // Every program and library is signed with the app's identity, so the app's signature holds.
    const identity = process.env.APPLE_SIGNING_IDENTITY || "-";
    const machos: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) {
          // Short files (an empty gem stub) cannot be programs.
          const bytes = readFileSync(full);
          const head = bytes.length >= 4 ? bytes.readUInt32BE(0) : 0;
          if ([0xcffaedfe, 0xcefaedfe, 0xcafebabe, 0xfeedfacf].includes(head)) machos.push(full);
        }
      }
    };
    walk(signoffOut);
    for (const f of machos) {
      const args = ["--force", "--sign", identity, ...(identity === "-" ? [] : ["--timestamp", "--options", "runtime"]), f];
      const r = spawnSync("codesign", args, { encoding: "utf8" });
      if (r.status !== 0) throw new Error(`codesign failed on ${f}: ${r.stderr}`);
    }
    console.log(`signed ${machos.length} sign-off programs and libraries (${identity === "-" ? "ad hoc" : identity})`);
  }
  for (const t of [...BUNDLED_TOOLS, ...OPTIONAL_BUNDLED_TOOLS]) {
    const l = bundledTool(t, signoffOut);
    console.log(`${t}: ${l ? `${l.version} (${l.program})` : "not bundled"}`);
  }
}

// ---------- Yosys (WebAssembly) ----------

// The foundry digital flow synthesises with it in the app's window, the CLI and the MCP server's
// executable (core/yosys-wasm-node.ts finds it as <resources>/yosys after an installed add-on).
const yosysSrc = bundledWasmAddon("yosys", { resources: null });
if (!yosysSrc) {
  const msg = `Yosys (WebAssembly) is not in the setup cache (${join(cacheRoot(), "engines", "yosys-wasm-<version>")}): run \`npm run setup\`. This build will harden Verilog only with the Yosys add-on or a Yosys the user installs.`;
  if (process.env.LATCHWORKS_REQUIRE_SIGNOFF_TOOLS) throw new Error(msg);
  console.warn(msg);
} else {
  const content = wasmContentSha256(yosysSrc.dir);
  if (yosysSrc.contentSha256 !== content) throw new Error(`The cached Yosys in ${yosysSrc.dir} has content SHA-256 ${content}, but its tool.json says ${yosysSrc.contentSha256}: its files changed. Delete the folder and run \`npm run setup\` again.`);
  const yosysOut = join(out, "yosys");
  cpSync(yosysSrc.dir, yosysOut, { recursive: true });
  mkdirSync(join(out, "licenses"), { recursive: true });
  cpSync(join(yosysSrc.dir, "LICENSE"), join(out, "licenses", "yosys-license.txt"));
  const copied = wasmContentSha256(yosysOut);
  if (copied !== content) throw new Error(`The bundled Yosys's content SHA-256 is ${copied}, not ${content}.`);
  console.log(`yosys: ${yosysSrc.version} (WebAssembly, content SHA-256 ${content})`);
}

// ---------- PDK packages ----------

const nand2 = JSON.parse(readFileSync(join(root, "examples", "nand2.circuit.json"), "utf8")) as Circuit;
// The packages of this checkout only: plug-ins installed on this computer are not bundled.
process.env.LATCHWORKS_PLUGINS = join(out, ".no-plugins");
const ids = listPdkIds();
mkdirSync(join(out, "selftest"), { recursive: true });
for (const id of ids) {
  const pdk = loadPdk(id);
  checkInstalled(pdk);
  mkdirSync(join(out, "pdks", id), { recursive: true });
  cpSync(join(pdk.packageDir, "pdk.json"), join(out, "pdks", id, "pdk.json"));
  // Its plug-in manifest: the bundled packages are pre-installed plug-ins (core/plugins-node.ts `bundledPlugins`).
  if (existsSync(join(pdk.packageDir, "latchworks-plugin.json"))) cpSync(join(pdk.packageDir, "latchworks-plugin.json"), join(out, "pdks", id, "latchworks-plugin.json"));
  // The package's device symbols (core/model/pdk-symbol.ts), read in by the app's list_pdks.
  if (existsSync(join(pdk.packageDir, "symbols"))) cpSync(join(pdk.packageDir, "symbols"), join(out, "pdks", id, "symbols"), { recursive: true });
  cpSync(join(pdk.dataDir, "models"), join(out, "pdk-data", id, "models"), {
    recursive: true,
    filter: (src) => !src.endsWith(".installed"),
  });
  // Sign-off decks (Magic, KLayout, Netgen), for PDKs that ship them.
  if (existsSync(join(pdk.dataDir, "tech"))) cpSync(join(pdk.dataDir, "tech"), join(out, "pdk-data", id, "tech"), { recursive: true });
  // Large foundry cell files (the pad library) ship compressed; every reader unpacks them.
  if (existsSync(join(out, "pdk-data", id, "tech", "cells"))) {
    for (const p of packLargeFiles(join(out, "pdk-data", id, "tech", "cells"), join(cacheRoot(), "packed"))) console.log(`${id}: packed ${p.file}, ${(p.bytes / 1e6).toFixed(1)} MB -> ${(p.packed / 1e6).toFixed(2)} MB`);
  }
  for (const plugin of pdk.simulator.ngspice.plugins) {
    const dest = join(out, "pdk-data", id, "plugins", `${plugin.id}.osdi`);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(pluginPath(pdk, plugin), dest);
  }
  // Reference circuit for `latchworks --selftest`; the app fills in {models}.
  writeFileSync(join(out, "selftest", `${id}.cir`), buildNetlist(nand2, pdk));
  // Reference sign-off jobs for `latchworks --selftest-signoff`: an inverter through each DRC and LVS deck.
  if (existsSync(join(pdk.dataDir, "tech"))) {
    const project: Project = { format: "latchworks.project/0", name: "selftest", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
    const cell = inverterCell(pdk);
    project.cells.push(cell);
    const circuit = toCircuit(cell, { pdk, project }).circuit;
    const layout = generateLayoutFromCell(circuit, { pdk });
    mkdirSync(join(out, "selftest", "signoff"), { recursive: true });
    for (const c of signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs")) {
      writeFileSync(join(out, "selftest", "signoff", `${id}.${c.check}.json`), JSON.stringify(buildSignoffJob(c.check, { pdk, layout, circuit })));
    }
  }
  // Reference EM job for `latchworks --selftest-signoff` when FastHenry is bundled: the default spiral, 11 frequencies.
  if (bundledTool("fasthenry", signoffOut)) {
    mkdirSync(join(out, "selftest", "em"), { recursive: true });
    const job = buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "fasthenry", fStartGhz: 0.1, fStopGhz: 10, points: 11 });
    writeFileSync(join(out, "selftest", "em", `${id}.fasthenry.json`), JSON.stringify(job));
  }
}
writeFileSync(join(out, "pdks", "index.json"), JSON.stringify(ids) + "\n");

mkdirSync(join(out, "licenses"), { recursive: true });
cpSync(join(root, "THIRD-PARTY-NOTICES.md"), join(out, "licenses", "THIRD-PARTY-NOTICES.md"));
cpSync(join(root, "LICENSE"), join(out, "licenses", "LICENSE"));

// ---------- MCP server ----------

const mcpExe = await buildMcpExecutable(join(out, "mcp", process.platform === "win32" ? "latchworks-mcp.exe" : "latchworks-mcp"));

// The bundled Yosys runs from inside the executable (its loader comes from resources/yosys, not
// the executable's own bundle), found before any add-on or Yosys of this computer.
if (yosysSrc) {
  const noAddons = mkdtempSync(join(tmpdir(), "latchworks-no-addons-"));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, LATCHWORKS_RESOURCES: out, LATCHWORKS_ADDONS: noAddons };
    delete env.LATCHWORKS_YOSYS;
    const r = spawnSync(mcpExe, ["--selftest-yosys"], { encoding: "utf8", env, timeout: 300_000 });
    let got: { ok?: boolean; source?: string; dir?: string; contentSha256?: string; engine?: string; error?: string } = {};
    try {
      got = JSON.parse(r.stdout);
    } catch {
      // reported below
    }
    if (r.status !== 0 || !got.ok || got.source !== "bundled" || resolve(got.dir ?? "") !== resolve(out, "yosys")) throw new Error(`The MCP server executable could not synthesise with the bundled Yosys (exit ${r.status}): ${got.error ?? (r.stderr || r.stdout || r.error?.message)}`);
    console.log(`mcp: ${got.engine} synthesises from inside the executable (content SHA-256 ${got.contentSha256})`);
  } finally {
    rmSync(noAddons, { recursive: true, force: true });
  }
}

function size(dir: string): number {
  let n = 0;
  for (const e of readdirSync(dir)) {
    const full = join(dir, e);
    n += statSync(full).isDirectory() ? size(full) : statSync(full).size;
  }
  return n;
}
for (const d of readdirSync(out)) console.log(`${d.padEnd(10)} ${(size(join(out, d)) / 1e6).toFixed(2)} MB`);
console.log(`bundled ${ids.join(", ")} into ${out}`);
