// Installs what a simulation needs, with every download pinned by SHA-256:
//   - the ngspice engine for this OS
//   - the sign-off programs (KLayout, Magic, Netgen) for this OS, from the signoff-tools
//     prerelease built by .github/workflows/signoff-tools.yml, and the EM solver FastHenry when
//     the release has it (signoff-tools-v2 on; tools/engines.lock.json pins it)
//   - Yosys as WebAssembly (@yowasp/yosys from npm, pinned in tools/engines.lock.json and by the
//     registry's integrity hash) into <cache>/engines/yosys-wasm-<version>, which the foundry
//     digital flow runs and tools/bundle.ts ships as resources/yosys
//   - each PDK package's model files
//   - each PDK package's simulator plug-ins (OSDI), compiled with OpenVAF
//
//   - each PDK package's mismatch AVt, measured from its models (tools/measure-avt.ts)
//
// Usage: node tools/setup.ts [pdk-id ...] [--update-lock] [--skip-engine] [--skip-avt]
//          [--skip-signoff-tools] [--skip-yosys] [--signoff-tools-from <folder of .tar.zst archives>]
// This is the developer/CI stand-in for the app's one-click PDK installer.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { NGSPICE_VERSION } from "../core/ngspice.ts";
import { BUNDLED_TOOLS, OPTIONAL_BUNDLED_TOOLS, SIGNOFF_TOOLS_RELEASE } from "../core/signoff-tools.ts";
import { gdsSubset } from "../core/gds.ts";
import { emptyLayoutProblems, harnessFrameProblems } from "../core/harness.ts";
import { cacheRoot, loadPdk, pdksDir, platformKey, pluginPath, type LoadedPdk } from "../core/pdk-node.ts";
import { measurePdk, printReport, writeAvt } from "./measure-avt.ts";
import { addonById } from "../core/addons.ts";
import { bundledWasmAddon, wasmContentSha256 } from "../core/addons-node.ts";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const updateLock = args.includes("--update-lock");
const skipEngine = args.includes("--skip-engine");
const skipAvt = args.includes("--skip-avt");
const skipSignoffTools = args.includes("--skip-signoff-tools");
const skipYosys = args.includes("--skip-yosys");
const fromIndex = args.indexOf("--signoff-tools-from");
const signoffToolsFrom = fromIndex >= 0 ? args[fromIndex + 1] : null;
const wanted = args.filter((a, i) => !a.startsWith("--") && !(fromIndex >= 0 && i === fromIndex + 1));
const root = resolve(import.meta.dirname, "..");
const platform = platformKey();

// ---------- pinned downloads ----------

type Lock = Record<string, string>;

function readLock(file: string): Lock {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

/** Archives already fetched in this run (one archive can feed several destinations). */
const fetched = new Map<string, Buffer>();

async function download(url: string, lockFile: string): Promise<Buffer> {
  const again = fetched.get(url);
  if (again) return again;
  const buf = await downloadOnce(url, lockFile);
  fetched.set(url, buf);
  return buf;
}

async function downloadOnce(url: string, lockFile: string): Promise<Buffer> {
  const lock = readLock(lockFile);
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: "follow", headers: { "user-agent": "latchworks-setup" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const sha = createHash("sha256").update(buf).digest("hex");
      if (lock[url] && lock[url] !== sha) {
        throw new Error(`Checksum mismatch for ${url}\n  expected ${lock[url]}\n  got      ${sha}`);
      }
      if (!lock[url]) {
        if (!updateLock) throw new Error(`${url} is not pinned in ${lockFile}. Re-run with --update-lock after reviewing it.`);
        lock[url] = sha;
        writeFileSync(lockFile, JSON.stringify(lock, null, 2) + "\n");
      }
      return buf;
    } catch (e) {
      lastError = e;
      if (String(e).includes("Checksum") || String(e).includes("not pinned")) throw e;
    }
  }
  throw new Error(`Download failed: ${url}: ${lastError}`);
}

// ---------- minimal tar reader (ustar, GNU long names, pax paths) ----------

function untar(tar: Buffer, dest: string, include: (path: string) => boolean): number {
  let pos = 0;
  let longName: string | null = null;
  let count = 0;
  const text = (from: number, len: number) => {
    const s = tar.toString("utf8", from, from + len);
    const nul = s.indexOf("\0");
    return nul < 0 ? s : s.slice(0, nul);
  };
  while (pos + 512 <= tar.length) {
    if (tar[pos] === 0) break;
    const size = parseInt(text(pos + 124, 12).trim() || "0", 8);
    const mode = parseInt(text(pos + 100, 8).trim() || "644", 8);
    const type = String.fromCharCode(tar[pos + 156] || 48);
    const prefix = text(pos + 345, 155);
    let name = longName ?? (prefix ? `${prefix}/${text(pos, 100)}` : text(pos, 100));
    const body = tar.subarray(pos + 512, pos + 512 + size);
    pos += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = text(pos - Math.ceil(size / 512) * 512, size);
      continue;
    }
    if (type === "x") {
      const m = /\d+ path=([^\n]+)\n/.exec(body.toString("utf8"));
      longName = m ? m[1] : null;
      continue;
    }
    longName = null;
    name = name.replace(/^\.\//, "");
    if (type !== "0" || name.includes("..") || !include(name)) continue;
    const out = join(dest, name);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, body);
    if (mode & 0o111) chmodSync(out, 0o755);
    count++;
  }
  return count;
}

function run(cmd: string, cmdArgs: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const res = spawnSync(cmd, cmdArgs, { encoding: "utf8", ...opts });
  const out = (res.stdout ?? "") + (res.stderr ?? "");
  if (res.error || res.status !== 0) {
    throw new Error(`${cmd} ${cmdArgs.join(" ")} failed (${res.error?.message ?? `exit ${res.status}`})\n${out}`);
  }
  return out;
}

function findFile(dir: string, test: (name: string) => boolean): string | null {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      const hit = findFile(full, test);
      if (hit) return hit;
    } else if (test(entry)) return full;
  }
  return null;
}

// ---------- engines ----------

const enginesLock = join(root, "tools", "engines.lock.json");
const enginesDir = join(cacheRoot(), "engines");

async function installNgspice(): Promise<void> {
  const dir = join(enginesDir, `ngspice-${NGSPICE_VERSION}-${platform}`);
  if (existsSync(join(dir, "bin"))) return console.log(`ngspice ${NGSPICE_VERSION}: already installed`);
  const sf = `https://downloads.sourceforge.net/project/ngspice/ng-spice-rework/${NGSPICE_VERSION}`;
  if (process.platform === "win32") {
    const buf = await download(`${sf}/ngspice-${NGSPICE_VERSION}_64.7z`, enginesLock);
    const tmp = join(enginesDir, "ngspice-download");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "ngspice.7z"), buf);
    run("7z", ["x", "-y", "ngspice.7z"], { cwd: tmp });
    renameSync(join(tmp, "Spice64"), dir);
    rmSync(tmp, { recursive: true, force: true });
  } else {
    // Linux and macOS: build from source with as few shared-library dependencies as possible,
    // so the binary can be bundled with the app. (FFTW and OpenMP are not needed. ngspice 47 does not compile with XSPICE disabled.)
    const buf = await download(`${sf}/ngspice-${NGSPICE_VERSION}.tar.gz`, enginesLock);
    const src = join(enginesDir, "ngspice-src");
    rmSync(src, { recursive: true, force: true });
    untar(gunzipSync(buf), src, () => true);
    const build = join(src, `ngspice-${NGSPICE_VERSION}`, "build");
    mkdirSync(build, { recursive: true });
    // configure links libsndfile/libsamplerate whenever it finds them and has no switch for it.
    const noAudio = ["ac_cv_lib_sndfile_sf_command=no", "ac_cv_lib_samplerate_src_process=no", "ac_cv_header_sndfile_h=no", "ac_cv_header_samplerate_h=no"];
    console.log("ngspice: building from source (a few minutes)...");
    run("sh", ["../configure", `--prefix=${dir}`, "--with-x=no", "--enable-osdi", "--enable-klu", "--disable-debug", "--with-readline=no", "--with-fftw3=no", "--disable-openmp", ...noAudio], { cwd: build });
    // Our tar extraction does not keep file times, so stop make from trying to regenerate
    // the autotools files (which would need automake installed).
    const noRegen = ["ACLOCAL=:", "AUTOCONF=:", "AUTOMAKE=:", "AUTOHEADER=:", "MAKEINFO=:"];
    run("make", [`-j${Math.max(1, availableParallelism())}`, ...noRegen], { cwd: build });
    run("make", ["install", ...noRegen], { cwd: build });
    // Smaller download. (macOS `strip` refuses some of ngspice's files, so Linux only.)
    if (process.platform === "linux") run("strip", [join(dir, "bin", "ngspice")]);
    rmSync(src, { recursive: true, force: true });
  }
  console.log(`ngspice ${NGSPICE_VERSION}: installed to ${dir}`);
}

const OPENVAF_TAG = "v24.0.2mob";
const OPENVAF_ASSET: Record<string, string> = {
  "linux-x64": "linux-x86_64.tar.gz",
  "darwin-arm64": "macos-aarch64.tar.gz",
  "darwin-x64": "macos-x86_64.tar.gz",
  "win32-x64": "windows-x86_64-ucrt.zip",
};

async function installOpenvaf(): Promise<string> {
  const dir = join(enginesDir, `openvaf-${OPENVAF_TAG}-${platform}`);
  const isExe = (n: string) => n === "openvaf-r" || n === "openvaf-r.exe";
  if (existsSync(dir)) {
    const hit = findFile(dir, isExe);
    if (hit) return hit;
  }
  const asset = OPENVAF_ASSET[platform];
  if (!asset) throw new Error(`No OpenVAF build is published for ${platform}`);
  const url = `https://github.com/OpenVAF/OpenVAF-Reloaded/releases/download/${OPENVAF_TAG}/openvaf-r-${OPENVAF_TAG}-${asset}`;
  const buf = await download(url, enginesLock);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (asset.endsWith(".zip")) {
    writeFileSync(join(dir, "openvaf.zip"), buf);
    run(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", "openvaf.zip"], { cwd: dir });
    rmSync(join(dir, "openvaf.zip"));
  } else {
    untar(gunzipSync(buf), dir, () => true);
  }
  const exe = findFile(dir, isExe);
  if (!exe) throw new Error(`OpenVAF archive did not contain openvaf-r (${url})`);
  if (process.platform !== "win32") chmodSync(exe, 0o755);
  console.log(`OpenVAF ${OPENVAF_TAG}: installed to ${dir}`);
  return exe;
}

// ---------- sign-off programs ----------

const SIGNOFF_TOOLS_URL = `https://github.com/HugoPaj/latchworks/releases/download/${SIGNOFF_TOOLS_RELEASE}`;
/** The archives of one platform, as .github/workflows/signoff-tools.yml names them. */
const signoffArchives = (p: string) => [`klayout-${p}.tar.zst`, `magic-netgen-${p}.tar.zst`];
/**
 * Archives a release may have beside them (FastHenry, from signoff-tools-v2 on): installed when
 * tools/engines.lock.json pins them (or --signoff-tools-from has them, or --update-lock finds them).
 */
const optionalArchives = (p: string) => OPTIONAL_BUNDLED_TOOLS.map((t) => ({ tool: t, file: `${t}-${p}.tar.zst` }));

async function installSignoffTools(): Promise<void> {
  const dir = join(enginesDir, `${SIGNOFF_TOOLS_RELEASE}-${platform}`);
  const complete = () => BUNDLED_TOOLS.every((t) => existsSync(join(dir, t, "tool.json")));
  const lock = readLock(enginesLock);
  const optional = optionalArchives(platform).filter(({ file }) => (signoffToolsFrom ? existsSync(join(signoffToolsFrom, file)) : !!lock[`${SIGNOFF_TOOLS_URL}/${file}`] || updateLock));
  /** Unpacks an optional archive into `into`; an unpinned one that is not published is skipped. */
  const addOptional = async (into: string, { tool, file }: { tool: string; file: string }) => {
    let buf: Buffer;
    try {
      buf = signoffToolsFrom ? readFileSync(join(signoffToolsFrom, file)) : await download(`${SIGNOFF_TOOLS_URL}/${file}`, enginesLock);
    } catch (e) {
      if (lock[`${SIGNOFF_TOOLS_URL}/${file}`]) throw e;
      return console.log(`${file}: not in ${SIGNOFF_TOOLS_RELEASE} (${(e as Error).message.split("\n")[0]}); ${tool} is left to the user (LATCHWORKS_${tool.toUpperCase()} or PATH)`);
    }
    if (signoffToolsFrom) console.log(`${file}: SHA-256 ${createHash("sha256").update(buf).digest("hex")} (from ${signoffToolsFrom}, not checked)`);
    console.log(`${file}: ${untar(zstdDecompressSync(buf), into, () => true)} files`);
  };
  if (!signoffToolsFrom && complete()) {
    // An install from before the lock pinned an optional program (FastHenry) gets it added.
    for (const o of optional) if (!existsSync(join(dir, o.tool, "tool.json"))) await addOptional(dir, o);
    return console.log(`sign-off tools (${SIGNOFF_TOOLS_RELEASE}): already installed`);
  }
  const files = signoffArchives(platform);
  if (!signoffToolsFrom && !files.every((f) => lock[`${SIGNOFF_TOOLS_URL}/${f}`]) && !updateLock) {
    console.log(`sign-off tools: none are published for ${platform}; DRC and LVS with the foundry decks need KLayout, Magic and Netgen installed by hand`);
    return;
  }
  const tmp = `${dir}.partial`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  for (const f of files) {
    const buf = signoffToolsFrom ? readFileSync(join(signoffToolsFrom, f)) : await download(`${SIGNOFF_TOOLS_URL}/${f}`, enginesLock);
    if (signoffToolsFrom) console.log(`${f}: SHA-256 ${createHash("sha256").update(buf).digest("hex")} (from ${signoffToolsFrom}, not checked)`);
    const n = untar(zstdDecompressSync(buf), tmp, () => true);
    console.log(`${f}: ${n} files`);
  }
  for (const o of optional) await addOptional(tmp, o);
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  if (!complete()) throw new Error(`The sign-off tool archives for ${platform} lack a tool.json for one of ${BUNDLED_TOOLS.join(", ")}.`);
  console.log(`sign-off tools: installed to ${dir}${OPTIONAL_BUNDLED_TOOLS.filter((t) => existsSync(join(dir, t, "tool.json"))).map((t) => ` (with ${t})`).join("")}`);
}

// ---------- Yosys (WebAssembly) ----------

/** The @yowasp/yosys release the `yosys` add-on and the bundled copy are (core/addons.json), and npm's integrity hash of it. */
const YOSYS_WASM = { version: addonById("yosys")!.version, integrity: "sha512-sEqbe2F1XgBk/pkykD8YBAF1/3BvyT6DgeJjzZEubo+piXAkFq/ih9WmXuplrpXtTQ6iHkQg6BbBxBgZYFfHWg==" };

/** Synthesises a two-input AND with the loader in `dir`; throws when Yosys does not run. */
async function smokeYosysWasm(entry: string): Promise<string> {
  const m = (await import(pathToFileURL(entry).href)) as { version: string; runYosys: (a: string[], f: Record<string, string>, o: Record<string, unknown>) => Promise<Record<string, unknown>> };
  const sink = () => {};
  const files = await m.runYosys(["-q", "-p", "read_verilog top.v; synth -top top; write_json out.json"], { "top.v": "module top(input a, b, output y); assign y = a & b; endmodule\n" }, { stdout: sink, stderr: sink, fetchProgress: () => {} });
  const raw = files["out.json"];
  const json = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw as Uint8Array));
  if (!json.modules?.top) throw new Error("Yosys ran but wrote no module top");
  return `Yosys ${m.version}: synthesised top with ${Object.keys(json.modules.top.cells).length} cell(s)`;
}

/**
 * Yosys as WebAssembly, laid out as the `yosys` add-on is (tools/addons/pack-yosys-wasm.sh):
 * gen/ (loader, modules, share/ resources), lib/api.d.ts, package.json, tool.json with its
 * `contentSha256`, MANIFEST and LICENSE. Pure JavaScript and WebAssembly: the same on every OS.
 */
async function installYosysWasm(): Promise<void> {
  const { version, integrity } = YOSYS_WASM;
  const dir = join(enginesDir, `yosys-wasm-${version}`);
  const have = bundledWasmAddon("yosys", { resources: null });
  if (have && have.dir === resolve(dir) && have.contentSha256 && have.contentSha256 === wasmContentSha256(dir)) return console.log(`Yosys ${version} (WebAssembly): already installed (content SHA-256 ${have.contentSha256})`);
  const url = `https://registry.npmjs.org/@yowasp/yosys/-/yosys-${version}.tgz`;
  const buf = await download(url, enginesLock);
  const got = `sha512-${createHash("sha512").update(buf).digest("base64")}`;
  if (got !== integrity) throw new Error(`@yowasp/yosys ${version} does not match npm's integrity hash (${got}, expected ${integrity}). Nothing was installed.`);
  const tmp = `${dir}.partial`;
  const unpacked = `${dir}.npm`;
  rmSync(tmp, { recursive: true, force: true });
  rmSync(unpacked, { recursive: true, force: true });
  untar(gunzipSync(buf), unpacked, () => true);
  const pkg = join(unpacked, "package");
  const pkgVersion = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
  if (pkgVersion !== version) throw new Error(`The @yowasp/yosys package is version ${pkgVersion}, not ${version}.`);
  const gen = readdirSync(join(pkg, "gen")).filter((f) => f === "bundle.js" || f.endsWith(".wasm") || /-resources.*\.tar$/.test(f));
  if (!gen.includes("bundle.js") || !gen.includes("yosys.core.wasm")) throw new Error("The @yowasp/yosys package has no gen/bundle.js or gen/yosys.core.wasm: its layout changed; update tools/setup.ts and tools/addons/pack-yosys-wasm.sh.");
  mkdirSync(join(tmp, "gen"), { recursive: true });
  mkdirSync(join(tmp, "lib"), { recursive: true });
  for (const f of gen) writeFileSync(join(tmp, "gen", f), readFileSync(join(pkg, "gen", f)));
  writeFileSync(join(tmp, "lib", "api.d.ts"), readFileSync(join(pkg, "lib", "api.d.ts")));
  writeFileSync(join(tmp, "package.json"), readFileSync(join(pkg, "package.json")));
  writeFileSync(join(tmp, "LICENSE"), readFileSync(join(root, "tools", "addons", "yosys-LICENSE.txt")));
  const content = wasmContentSha256(tmp);
  writeFileSync(join(tmp, "tool.json"), JSON.stringify({ tool: "yosys", kind: "wasm", version, wasm: "gen/yosys.core.wasm", entry: "gen/bundle.js", capabilities: ["synthesis", "equiv"], contentSha256: content }) + "\n");
  const files = [...gen.map((f) => `gen/${f}`), "lib/api.d.ts", "package.json", "LICENSE", "tool.json"].sort();
  writeFileSync(join(tmp, "MANIFEST"), [`Yosys (WebAssembly) for Latchworks, from npm by tools/setup.ts`, `@yowasp/yosys@${version} ${integrity} (https://codeberg.org/YoWASP/yosys)`, `content SHA-256 ${content}`, "", ...files.map((f) => `${sha256(readFileSync(join(tmp, f)))}  ./${f}`), ""].join("\n"));
  console.log(await smokeYosysWasm(join(tmp, "gen", "bundle.js")));
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  rmSync(unpacked, { recursive: true, force: true });
  console.log(`Yosys ${version} (WebAssembly): installed to ${dir} (content SHA-256 ${content})`);
}

// ---------- PDK packages ----------

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A foundry cell file cut by `subset` must match the SHA-256 the package pins for it. */
function checkSubset(pdk: LoadedPdk, sub: { to: string; sha256?: string }, bytes: Uint8Array): void {
  const got = sha256(bytes);
  if (!sub.sha256) {
    console.log(`${pdk.id}: ${sub.to} is not pinned; add "sha256": "${got}" to its subset in pdks/${pdk.id}/pdk.json after reviewing it`);
    return;
  }
  if (got !== sub.sha256.toLowerCase()) throw new Error(`${pdk.id}: ${sub.to} came out with SHA-256 ${got}, but pdks/${pdk.id}/pdk.json pins ${sub.sha256}. Check that the source and its structure list are unchanged; if the package was updated on purpose, pin the new hash.`);
}

async function installPdk(pdk: LoadedPdk): Promise<void> {
  const lockFile = join(pdk.packageDir, "sources.lock.json");
  const stamp = join(pdk.dataDir, ".installed");
  // A destination added to a package later (the sign-off decks in `tech`) is fetched on its
  // own, so an existing install of the model files is completed rather than repeated.
  // So is a file added to a "files" source later (a file a subset cut down counts as there when its cut is).
  const cutFrom = (src: (typeof pdk.sources)[number], f: string) => (src.subset ?? []).find((sub) => sub.from === f);
  const missingFiles = (src: (typeof pdk.sources)[number]) =>
    (src.files ?? []).filter((f) => !existsSync(join(pdk.dataDir, src.dest, f)) && !(cutFrom(src, f) && existsSync(join(pdk.dataDir, src.dest, cutFrom(src, f)!.to))));
  const wanted = pdk.sources.filter((src) => !existsSync(stamp) || !existsSync(join(pdk.dataDir, src.dest)) || (src.type === "files" && missingFiles(src).length > 0));
  if (!wanted.length) {
    console.log(`${pdk.id}: model files and sign-off decks already installed`);
  } else {
    for (const src of wanted) {
      const dest = join(pdk.dataDir, src.dest);
      let fresh: Set<string> | null = null;
      if (src.type === "tar.zst") {
        const buf = await download(src.url!, lockFile);
        const n = untar(zstdDecompressSync(buf, { maxOutputLength: 2 ** 31 - 1 }), dest, (p) => src.include!.some((i) => p.startsWith(i)));
        console.log(`${pdk.id}: ${n} files from ${src.url!.split("/").pop()}`);
      } else {
        mkdirSync(dest, { recursive: true });
        // An install that has this source already gets only the files it lacks.
        const partial = existsSync(stamp) && existsSync(dest);
        const list = partial ? missingFiles(src) : src.files!;
        if (partial) fresh = new Set(list);
        for (const f of list) {
          const out = join(dest, f);
          mkdirSync(dirname(out), { recursive: true });
          writeFileSync(out, await download(src.baseUrl + f, lockFile));
        }
        console.log(`${pdk.id}: ${list.length} files from ${src.baseUrl}`);
      }
      for (const p of (src.patches ?? []).filter((p) => !fresh || fresh.has(p.file))) {
        const file = join(dest, p.file);
        const text = readFileSync(file, "utf8");
        if (!text.includes(p.find)) throw new Error(`${pdk.id}: the patch for ${p.file} (${p.why}) no longer applies. Update or remove it in pdks/${pdk.id}/pdk.json.`);
        writeFileSync(file, text.split(p.find).join(p.replace));
        console.log(`${pdk.id}: patched ${p.file} (${p.why})`);
      }
      // Foundry cells: keep only the structures the package places, byte for byte.
      for (const sub of src.subset ?? []) {
        const from = join(dest, sub.from);
        if (!existsSync(from)) continue;
        // A library whose cells place those of other files (`also`) is cut from all of them together.
        const more = (sub.also ?? []).map((f) => join(dest, f));
        const lacking = more.find((f) => !existsSync(f));
        if (lacking) throw new Error(`${pdk.id}: ${sub.to} is cut from ${sub.from} and ${(sub.also ?? []).join(", ")}, but ${lacking} was not installed. List it in the source's files in pdks/${pdk.id}/pdk.json.`);
        const inputs = [from, ...more].map((f) => new Uint8Array(readFileSync(f)));
        const bytes = gdsSubset(inputs.length > 1 ? inputs : inputs[0], sub.structures, sub.to.replace(/\.gds$/i, ""));
        checkSubset(pdk, sub, bytes);
        writeFileSync(join(dest, sub.to), bytes);
        for (const f of [from, ...more]) {
          if (resolve(f) === resolve(join(dest, sub.to))) continue;
          rmSync(f);
          // Drop the folders the large file came in, when nothing else is left in them.
          for (let dir = dirname(f); resolve(dir).startsWith(resolve(dest)) && resolve(dir) !== resolve(dest) && !readdirSync(dir).length; dir = dirname(dir)) rmSync(dir, { recursive: true });
        }
        console.log(`${pdk.id}: ${sub.structures.length} foundry cells into ${sub.to} (${bytes.length} bytes)`);
      }
    }
    writeFileSync(stamp, new Date().toISOString() + "\n");
  }
  // A cut made before the package pinned its SHA-256 carried the install's date: cut it again
  // from itself (the same structures, byte for byte, with the fixed date) and check the pin.
  for (const src of pdk.sources) {
    for (const sub of src.subset ?? []) {
      const file = join(pdk.dataDir, src.dest, sub.to);
      if (!sub.sha256 || !existsSync(file)) continue;
      const have = new Uint8Array(readFileSync(file));
      if (sha256(have) === sub.sha256) continue;
      const again = gdsSubset(have, sub.structures, sub.to.replace(/\.gds$/i, ""));
      checkSubset(pdk, sub, again);
      writeFileSync(file, again);
      console.log(`${pdk.id}: ${sub.to} cut again with the fixed date; it matches the pinned SHA-256`);
    }
  }
  // Shuttle harnesses: the package's pin frame must be exactly the downloaded template's.
  for (const [id, h] of Object.entries(pdk.layout?.harnesses ?? {})) {
    const file = join(pdk.dataDir, "tech", h.source.file);
    if (!existsSync(file)) throw new Error(`${pdk.id}: the ${h.label} template ${h.source.file} is missing after setup. Check the "files" source for it in pdks/${pdk.id}/pdk.json and run setup again.`);
    const problems = harnessFrameProblems(pdk, id, readFileSync(file, "utf8"));
    if (problems.length) throw new Error(`${pdk.id}: the ${h.label} declared in pdks/${pdk.id}/pdk.json differs from its template ${h.source.file}: ${problems.slice(0, 6).join("; ")}${problems.length > 6 ? `; and ${problems.length - 6} more` : ""}. Copy the frame from the template again (docs/pdk-package-format.md, Harnesses).`);
    console.log(`${pdk.id}: ${h.label}: the package's frame matches ${h.source.file} (${h.pins.length} pins)`);
    // The shuttle's own empty layout of the area, which its precheck XORs the design with outside the outline.
    if (h.emptyLayout) {
      const gz = join(pdk.dataDir, "tech", h.emptyLayout.file);
      if (!existsSync(gz)) throw new Error(`${pdk.id}: the ${h.label}'s empty layout ${h.emptyLayout.file} is missing after setup. Check the "files" source for it in pdks/${pdk.id}/pdk.json and run setup again.`);
      const raw = readFileSync(gz);
      const empty = emptyLayoutProblems(pdk, id, new Uint8Array(raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw));
      if (empty.length) throw new Error(`${pdk.id}: the ${h.label}'s frame in pdks/${pdk.id}/pdk.json differs from the shuttle's empty layout ${h.emptyLayout.file}: ${empty.slice(0, 6).join("; ")}${empty.length > 6 ? `; and ${empty.length - 6} more` : ""}. Copy the pins' reach and the extra pins from it again (docs/pdk-package-format.md, Harnesses).`);
      console.log(`${pdk.id}: ${h.label}: the package's frame matches the shuttle's empty layout ${h.emptyLayout.file}`);
    }
  }
  for (const plugin of pdk.simulator.ngspice.plugins) {
    const out = pluginPath(pdk, plugin);
    if (existsSync(out)) {
      console.log(`${pdk.id}: plug-in ${plugin.id} already built for ${platform}`);
      continue;
    }
    const openvaf = await installOpenvaf();
    mkdirSync(dirname(out), { recursive: true });
    const source = join(pdk.dataDir, "src", plugin.source);
    console.log(`${pdk.id}: compiling plug-in ${plugin.id} for ${platform}...`);
    // On Windows OpenVAF links through MinGW gcc, which it only selects when MSYSTEM is set;
    // otherwise it calls a bare `ld` with gcc-style flags and fails.
    const env = process.platform === "win32" ? { ...process.env, MSYSTEM: process.env.MSYSTEM ?? "UCRT64" } : process.env;
    const log = run(openvaf, [...plugin.compilerArgs, "-o", out, source], { cwd: dirname(source), env });
    if (!existsSync(out)) throw new Error(`OpenVAF produced no output for ${plugin.id}\n${log}`);
    console.log(`${pdk.id}: built ${out} (${statSync(out).size} bytes)`);
  }
}

const ids = wanted.length ? wanted : readdirSync(pdksDir()).filter((d) => existsSync(join(pdksDir(), d, "pdk.json")));
mkdirSync(enginesDir, { recursive: true });
if (!skipEngine) await installNgspice();
if (!skipSignoffTools) await installSignoffTools();
if (!skipYosys) await installYosysWasm();
let failed = false;
for (const id of ids) {
  try {
    await installPdk(loadPdk(id));
  } catch (e) {
    failed = true;
    console.error(`${id}: SETUP FAILED\n${(e as Error).message}`);
    continue;
  }
  if (skipAvt) continue;
  // Each transistor's Pelgrom AVt from the models just installed, kept in pdk.json (a run gives the same numbers again: fixed seeds).
  try {
    const pdk = loadPdk(id);
    const report = await measurePdk(pdk);
    printReport(report);
    const file = join(pdk.packageDir, "pdk.json");
    const before = readFileSync(file, "utf8");
    const after = writeAvt(before, report);
    if (after !== before) {
      JSON.parse(after);
      writeFileSync(file, after);
      console.log(`${id}: wrote the measured mismatch AVt into ${file}`);
    }
  } catch (e) {
    console.error(`${id}: the mismatch AVt could not be measured (${(e as Error).message}). The mismatch analysis uses the oxide estimate until it is.`);
  }
}
process.exit(failed ? 1 : 0);
