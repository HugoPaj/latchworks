// Compiles the MCP server (tools/mcp-server.ts and everything it imports) into one
// self-contained executable for this platform, so the desktop app can ship it and users can
// connect an AI agent without a checkout or Node. tools/bundle.ts runs this as its last step;
// the executable lands in app/src-tauri/resources/mcp/, next to the bundled ngspice and PDKs,
// which it finds relative to its own location.
//
//   node tools/build-mcp.ts [--out <file>]
//
// How: esbuild bundles the TypeScript into one ES module, then Node's single executable
// application support (`node --build-sea`, Node 26 or later) embeds it into a copy of the
// running Node binary. Needs `npm ci` in app/ first (esbuild and Yjs come from there).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const appDir = join(root, "app");

/** The app's version (app/package.json), built into the executable. */
const APP_VERSION = String(JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")).version);

export const MCP_EXECUTABLE = process.platform === "win32" ? "latchworks-mcp.exe" : "latchworks-mcp";

/** Where tools/bundle.ts puts the executable inside the app's resources. */
export function defaultMcpOutput(): string {
  return join(appDir, "src-tauri", "resources", "mcp", MCP_EXECUTABLE);
}

// Node-only modules that core/ loads through computed specifiers (so the browser build never
// pulls them in). In the executable they are bundled and handed out from this table instead.
const COMPUTED_SPECIFIERS = ["./ngspice.ts", "./pdk-node.ts", "./rawfile.ts", "./addons-node.ts"];

// Runs first in the executable: point core/ at the app's resources, which sit one folder up
// (resources/mcp/latchworks-mcp next to resources/ngspice, resources/pdks, resources/pdk-data).
const ENTRY = `
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { main } from "./tools/mcp-server.ts";
import { runCli } from "./tools/cli.ts";
import { describeYosys, findYosys, runYosysScript } from "./core/yosys-wasm-node.ts";
const args = process.argv.slice(2);
// The version a hardened macro's toolchain records (core/digital-harden-node.ts appVersion): the
// app's, as the desktop window stamps it, not "dev" (the executable has no app/package.json to read).
process.env.LATCHWORKS_APP_VERSION ||= ${JSON.stringify(APP_VERSION)};
const resources = resolve(dirname(process.execPath), "..");
process.env.LATCHWORKS_RESOURCES ||= resources;
process.env.LATCHWORKS_MCP_EXECUTABLE ??= process.execPath;
if (args[0] === "--selftest-yosys") {
  // tools/bundle.ts: the Yosys this executable finds (resources/yosys) synthesises from inside it.
  const engine = findYosys();
  const r = await runYosysScript({ engine, script: "read_verilog top.v; synth -top top; write_json out.json", files: { "top.v": "module top(input a, b, output y); assign y = a & b; endmodule\\n" }, outputs: ["out.json"] });
  const cells = r.ok ? Object.keys(JSON.parse(r.files["out.json"]).modules?.top?.cells ?? {}).length : 0;
  process.stdout.write(JSON.stringify({ ok: r.ok && cells > 0, engine: engine ? describeYosys(engine) : null, source: engine?.kind === "wasm" ? engine.info.source : engine?.launch.source ?? null, dir: engine?.kind === "wasm" ? engine.info.dir : null, contentSha256: engine?.kind === "wasm" ? engine.info.contentSha256 : null, cells, ...(r.ok ? {} : { error: r.error, fix: r.fix }) }) + "\\n");
  process.exit(r.ok && cells > 0 ? 0 : 1);
}
const isCli = args[0] === "cli";
if (!existsSync(join(process.env.LATCHWORKS_RESOURCES, "pdks")) && !args.includes("--help") && !args.includes("-h")) {
  process.stderr.write((isCli ? "" : "[latchworks-mcp] ") + "No PDKs found in " + process.env.LATCHWORKS_RESOURCES + ". Start the copy installed with Latchworks (in its resources/mcp folder), or set LATCHWORKS_RESOURCES to the app's resources folder.\\n");
  process.exit(2);
}
if (isCli) {
  // \`latchworks cli <command> …\` (E1): the headless CLI (tools/cli.ts), the same commands, flags and exit codes.
  const r = await runCli(args.slice(1));
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
} else await main(args);
`;

type Esbuild = typeof import("esbuild");

function loadEsbuild(): Esbuild {
  try {
    return createRequire(join(appDir, "package.json"))("esbuild") as Esbuild;
  } catch {
    throw new Error("esbuild is not installed. Run: cd app && npm ci");
  }
}

/** esbuild plugin: static stand-ins for the dynamic imports the executable cannot resolve at run time. */
function staticImports(): import("esbuild").Plugin {
  return {
    name: "latchworks-static-imports",
    setup(build) {
      // Yjs from the app's node_modules, bundled once so shared.ts and the protocols share it.
      build.onLoad({ filter: /[\\/]tools[\\/]mcp-yjs\.ts$/ }, () => ({
        loader: "ts",
        resolveDir: appDir,
        contents: [
          `import * as Y from "yjs";`,
          `import * as syncProtocol from "y-protocols/sync";`,
          `import * as awarenessProtocol from "y-protocols/awareness";`,
          `import * as encoding from "lib0/encoding";`,
          `import * as decoding from "lib0/decoding";`,
          `export async function loadYjs() { return { Y, syncProtocol, awarenessProtocol, encoding, decoding }; }`,
        ].join("\n"),
      }));
      // core/: `import(/* @vite-ignore */ spec)` becomes a lookup in a table of bundled modules.
      build.onLoad({ filter: /[\\/]core[\\/][^\\/]+\.ts$/ }, (args) => {
        const source = readFileSync(args.path, "utf8");
        if (!source.includes("/* @vite-ignore */")) return undefined;
        const unknown = [...source.matchAll(/(?<!from\s|import\()["'](\.\/[\w.-]+\.ts)["']/g)].map((m) => m[1]).filter((s) => !COMPUTED_SPECIFIERS.includes(s));
        if (unknown.length) {
          throw new Error(`${relative(root, args.path)} loads ${unknown.join(", ")} by a computed specifier; add it to COMPUTED_SPECIFIERS in tools/build-mcp.ts.`);
        }
        const self = `./${args.path.split(/[\\/]/).pop()}`;
        const table = COMPUTED_SPECIFIERS.filter((s) => s !== self);
        const header = table.map((s, i) => `import * as __lw${i} from "${s}";`).join("\n");
        const lookup = `const __lwModules: Record<string, unknown> = { ${table.map((s, i) => `"${s}": __lw${i}`).join(", ")} };\n`
          + `const __lwImport = async (spec: string): Promise<any> => __lwModules[spec] ?? import(spec);\n`;
        return { loader: "ts", contents: `${header}\n${lookup}${source.replaceAll("import(/* @vite-ignore */", "__lwImport(")}` };
      });
    },
  };
}

/** The relay (relay/relay.js) gets the app's Yjs, so the executable holds one copy of it. */
function oneYjs(): import("esbuild").Plugin {
  return {
    name: "latchworks-one-yjs",
    setup(build) {
      build.onResolve({ filter: /^(yjs|y-protocols|lib0)(\/|$)/ }, async (args) => {
        if (args.resolveDir.startsWith(appDir) || args.pluginData === "one-yjs") return undefined;
        const r = await build.resolve(args.path, { resolveDir: appDir, kind: args.kind, pluginData: "one-yjs" });
        return r.errors.length ? undefined : { path: r.path };
      });
    },
  };
}

/** Bundles the server into one ES module; returns its text. */
export async function bundleMcpServer(): Promise<string> {
  const esbuild = loadEsbuild();
  const result = await esbuild.build({
    stdin: { contents: ENTRY, loader: "ts", resolveDir: root, sourcefile: "mcp-executable.ts" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    write: false,
    legalComments: "none",
    // Whitespace and syntax only: names stay, so error messages and anything keyed on a
    // function or class name read the same as from a checkout.
    minifyWhitespace: true,
    minifySyntax: true,
    // The executable is one module whose import.meta.url is the executable itself; a value no
    // file URL can match keeps the `if (import.meta.url === argv[1])` entry blocks of cli.ts
    // and mcp-server.ts from running a second time.
    define: { "import.meta.url": JSON.stringify("latchworks:mcp-executable") },
    plugins: [staticImports(), oneYjs()],
    // ws (in the relay) loads these speed-ups when installed and works without them.
    external: ["bufferutil", "utf-8-validate"],
    // ws is CommonJS and requires Node's own modules; an ES module bundle has no `require`.
    banner: { js: `import { createRequire as __lwCreateRequire } from "node:module"; const require = __lwCreateRequire(process.execPath);` },
    logLevel: "silent",
  });
  for (const w of result.warnings) console.warn(`warning: ${w.text}${w.location ? ` (${w.location.file}:${w.location.line})` : ""}`);
  return result.outputFiles[0].text;
}

/** Builds the executable at `out` (default: the app's resources). Returns its path. */
export async function buildMcpExecutable(out = defaultMcpOutput()): Promise<string> {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 26) throw new Error(`Building the MCP server executable needs Node 26 or later (this is ${process.version}). Install Node 26, then run: node tools/build-mcp.ts`);
  const work = mkdtempSync(join(tmpdir(), "latchworks-mcp-build-"));
  try {
    const main = join(work, "mcp-server.mjs");
    writeFileSync(main, await bundleMcpServer());
    mkdirSync(dirname(out), { recursive: true });
    rmSync(out, { force: true });
    const config = join(work, "sea-config.json");
    writeFileSync(config, JSON.stringify({ main, mainFormat: "module", output: out, disableExperimentalSEAWarning: true }));
    const sea = spawnSync(process.execPath, ["--build-sea", config], { encoding: "utf8" });
    if (sea.status !== 0 || !existsSync(out)) throw new Error(`node --build-sea failed: ${sea.stderr || sea.stdout || sea.error?.message}`);
    if (process.platform === "darwin") {
      // Embedding invalidates Node's signature; macOS refuses to run an unsigned arm64 binary.
      const sign = spawnSync("codesign", ["--sign", "-", "--force", out], { encoding: "utf8" });
      if (sign.status !== 0) throw new Error(`codesign failed on ${out}: ${sign.stderr}`);
    }
    // Smoke test: the executable starts and prints its usage.
    const help = spawnSync(out, ["--help"], { encoding: "utf8", timeout: 60_000 });
    if (help.status !== 0 || !help.stdout.includes("Latchworks MCP server")) {
      throw new Error(`The built MCP server does not start (exit ${help.status}): ${help.stderr || help.error?.message}`);
    }
    console.log(`MCP server executable: ${out} (${(statSync(out).size / 1e6).toFixed(1)} MB)`);
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const i = process.argv.indexOf("--out");
  try {
    await buildMcpExecutable(i > 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : undefined);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}
