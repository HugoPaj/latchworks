// The sign-off programs that ship with Latchworks (KLayout, Magic, Netgen; built by
// .github/workflows/signoff-tools.yml, installed by `npm run setup`, bundled by tools/bundle.ts),
// and the EM solver FastHenry beside them (`fasthenry/`, from signoff-tools-v2 on: optional, a
// build without it runs EM jobs only with a FastHenry the user installs).
// Each tool's folder holds a `tool.json` saying how to start it:
//
//   { "tool": "magic", "version": "8.3.709",
//     "program": "magic/tcl/magicdnull",            relative to the tool's folder
//     "args": ["-nowrapper"],                       put before the job's own arguments
//     "env": { "CAD_ROOT": "{dir}" },               {dir}: the tool's folder
//     "argStyle": "strmrun",                        optional: translate KLayout's -b -r -rd
//     "paths": "cygwin" }                           optional: hand Cygwin paths to the program
//
// The Rust backend reads the same files (app/src-tauri/src/signoff.rs, `bundled_tool`).
// Node only (reads files); pure helpers are exported for tests.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cacheRoot, platformKey, resourcesRoot } from "./pdk-node.ts";

// Once signoff-tools-v2 (with fasthenry-<platform>.tar.zst) is published: set "signoff-tools-v2"
// here and run `node tools/setup.ts --update-lock` to pin its archives in tools/engines.lock.json.
export const SIGNOFF_TOOLS_RELEASE = "signoff-tools-v1";
export type BundledToolName = "klayout" | "magic" | "netgen";
export const BUNDLED_TOOLS: BundledToolName[] = ["klayout", "magic", "netgen"];
/** Programs that may sit beside the sign-off tools but that a release need not have. */
export type OptionalToolName = "fasthenry";
export const OPTIONAL_BUNDLED_TOOLS: OptionalToolName[] = ["fasthenry"];

export interface ToolSpec {
  tool: string;
  version: string;
  program: string;
  args?: string[];
  env?: Record<string, string>;
  argStyle?: "strmrun";
  paths?: "native" | "cygwin";
}

/** How to start one program: the executable, the arguments before the job's, the variables. */
export interface ToolLaunch {
  program: string;
  version: string | null;
  /** Where it came from: the bundled folder, LATCHWORKS_<TOOL>, an add-on (core/addons.ts), a plug-in (core/plugins.ts), or PATH. */
  source: "bundled" | "env" | "path" | "addon" | "plugin";
  prefixArgs: string[];
  env: Record<string, string>;
  argStyle?: "strmrun";
  paths: "native" | "cygwin";
}

/**
 * The folder holding the bundled tools: LATCHWORKS_SIGNOFF_TOOLS when set, else `signoff/` in
 * the app's resources, else the setup cache (`engines/signoff-tools-<platform>`). Null when none
 * of them exists.
 */
export function signoffToolsDir(): string | null {
  const forced = process.env.LATCHWORKS_SIGNOFF_TOOLS;
  if (forced !== undefined) return forced && existsSync(forced) ? resolve(forced) : null;
  const res = resourcesRoot();
  if (res) {
    const dir = join(res, "signoff");
    return existsSync(dir) ? dir : null;
  }
  const dir = join(cacheRoot(), "engines", `${SIGNOFF_TOOLS_RELEASE}-${platformKey()}`);
  return existsSync(dir) ? dir : null;
}

/** A bundled tool's start-up, read from `<signoff>/<tool>/tool.json`; null when it is not bundled. */
export function bundledTool(name: string, root = signoffToolsDir()): ToolLaunch | null {
  if (!root || !([...BUNDLED_TOOLS, ...OPTIONAL_BUNDLED_TOOLS] as string[]).includes(name)) return null;
  const dir = join(root, name);
  let spec: ToolSpec;
  try {
    spec = JSON.parse(readFileSync(join(dir, "tool.json"), "utf8"));
  } catch {
    return null;
  }
  const program = resolve(dir, spec.program);
  if (!existsSync(program)) return null;
  const fill = (s: string) => s.replaceAll("{dir}", dir.replace(/\\/g, "/"));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec.env ?? {})) env[k] = fill(v);
  return { program, version: spec.version ?? null, source: "bundled", prefixArgs: (spec.args ?? []).map(fill), env, argStyle: spec.argStyle, paths: spec.paths ?? "native" };
}

/**
 * KLayout's batch arguments (`-b -r <script> -rd name=value ...`) for strmrun, which takes
 * `-v name=value ... <script>`. Anything else is passed on before the script. The script's path
 * is given with forward slashes: decks build glob patterns from their own folder
 * (`Dir[File.join(__dir__, ...)]`), and Ruby's glob matches nothing on a path with backslashes.
 */
export function strmrunArgs(args: string[]): string[] {
  const vars: string[] = [];
  const other: string[] = [];
  let script: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-b" || a === "-zz" || a === "-nc" || a === "-rx") continue;
    if (a === "-r" && i + 1 < args.length) script = args[++i].replace(/\\/g, "/");
    else if (a === "-rd" && i + 1 < args.length) vars.push("-v", args[++i]);
    else if (a.startsWith("-rd=")) vars.push("-v", a.slice(4));
    else other.push(a);
  }
  return [...vars, ...other, ...(script ? [script] : [])];
}

/** `C:\Users\x` or `C:/Users/x` as `/cygdrive/c/Users/x`; anything else unchanged. */
export function cygwinPath(s: string): string {
  const m = /^([A-Za-z]):[\\/](.*)$/s.exec(s);
  return m ? `/cygdrive/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}` : s;
}

/**
 * The command line and variables for one step: the launch's own arguments first, then the
 * job's (translated for strmrun), with Windows paths made Cygwin paths for a Cygwin program.
 * The launch's variables are set on top of the step's, except PATH, which they put in front.
 */
export function launchCommand(launch: ToolLaunch, args: string[], stepEnv: Record<string, string> = {}, baseEnv: NodeJS.ProcessEnv = process.env): { program: string; args: string[]; env: NodeJS.ProcessEnv } {
  let full = [...launch.prefixArgs, ...(launch.argStyle === "strmrun" ? strmrunArgs(args) : args)];
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...stepEnv };
  const conv = launch.paths === "cygwin" ? cygwinPath : (s: string) => s;
  full = full.map(conv);
  for (const [k, v] of Object.entries(stepEnv)) env[k] = conv(v);
  for (const [k, v] of Object.entries(launch.env)) {
    if (k.toUpperCase() === "PATH") {
      const key = Object.keys(env).find((e) => e.toUpperCase() === "PATH") ?? "PATH";
      const sep = process.platform === "win32" ? ";" : ":";
      env[key] = env[key] ? `${v.replace(/\//g, process.platform === "win32" ? "\\" : "/")}${sep}${env[key]}` : v;
    } else env[k] = conv(v);
  }
  return { program: launch.program, args: full, env };
}

/**
 * Magic and Netgen split their search paths (the tech file's `include`s, `addpath`) at spaces,
 * so from a tech folder whose path has one, Magic finds none of the tech file's parts and checks
 * nothing. Their steps then reach the tech folder as `TECH_LINK` in the job's own folder, by that
 * relative name: real folders down to Magic's rc file with the files on the way copied (a rc file
 * may find its folder with `file normalize`, which follows links), the other folders linked
 * (junctions on Windows) or copied.
 */
export const TECH_LINK = "tech";
export const techNeedsLink = (techDir: string, tool: string) => /\s/.test(techDir) && (tool === "magic" || tool === "netgen");
