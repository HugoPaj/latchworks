#!/usr/bin/env node
// ChipFoundry's own precheck (chipfoundry/mpw_precheck, `cf-precheck`) on a Caravel analog
// (Caravan) project folder written by Latchworks (`cli export --format tapeout --unpack` of a core
// in the caravel-analog harness): gds/, verilog/rtl/user_defines.v, xschem/ (the LVS netlist) and
// lvs/user_analog_project_wrapper/lvs_config.json, as caravel_user_project_analog lays them out.
//
//   node tools/cf-precheck.ts setup                        install it (needs git, uv)
//   node tools/cf-precheck.ts run <folder> [--magic-drc]   run it; exit 0 pass, 1 a check failed, 2 setup or usage
//
// The install lives in $LATCHWORKS_CF_PRECHECK (default <cache>/cf-precheck): `mpw_precheck` at the
// pinned commit, a Python `venv` with it and ciel, and `pdk` (ciel's PDK_ROOT) with the pinned
// open_pdks build. The precheck calls magic, klayout, netgen and cvc_rv (CVC, the ERC its LVS and
// OEB checks run) from PATH, as ChipFoundry's image has them; `LATCHWORKS_CF_PRECHECK_PATH` puts a
// folder before PATH. The golden empty wrapper its XOR compares with is the package's own copy
// (`emptyLayout` of the caravel-analog harness, installed and checked by `npm run setup`). Each run
// works on a copy of the folder, so the precheck writes nothing into it.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { cacheRoot, loadPdk } from "../core/pdk-node.ts";
import { parseLyrdb, type TtPrecheckFinding } from "./tt-precheck.ts";

/** The mpw_precheck commit, and the open_pdks build ChipFoundry's precheck runs on. */
export const CF_PRECHECK = { repo: "https://github.com/chipfoundry/mpw_precheck", commit: "053b6d269a4dab940318fbb1c856d2f409d82340" };
export const CF_TECH: Record<string, { tech: string; family: string; version: string; harness: string }> = {
  sky130: { tech: "sky130A", family: "sky130", version: "3e0e31dcce8519a7dbb82590346db16d91b7244f", harness: "caravel-analog" },
};
/** Where ciel finds ChipFoundry's PDK builds. */
const CIEL_SOURCE = "static-web:https://chipfoundry.github.io/ciel-releases";
/** The programs the precheck runs from PATH. */
const PROGRAMS = ["magic", "klayout", "netgen", "cvc_rv"];

export const cfPrecheckHome = () => process.env.LATCHWORKS_CF_PRECHECK || join(cacheRoot(), "cf-precheck");

export interface CfPrecheckItem {
  /** The precheck's check id (`xor`, `lvs`, `gpio_defines`, …). */
  id: string;
  status: "pass" | "fail" | "skip";
  /** Why it failed or was skipped, as the precheck said. */
  message: string;
}

export interface CfPrecheckResult {
  /** "ran" when the precheck ran to its result; "missing" when it (or a program it needs) is not installed. */
  status: "ran" | "missing";
  pass: boolean;
  items: CfPrecheckItem[];
  tech: string;
  /** What is missing and how to install it, when status is "missing". */
  note?: string;
  /** A failed run's KLayout findings by report and rule. */
  findings?: TtPrecheckFinding[];
  /** Where a failed run's logs and reports were kept (beside the project folder). */
  reports?: string;
  log: string;
}

const onPath = (prog: string, path: string) => path.split(delimiter).some((d) => d && existsSync(join(d, prog)));
const searchPath = () => [process.env.LATCHWORKS_CF_PRECHECK_PATH, process.env.PATH].filter(Boolean).join(delimiter);

/** The package's copy of the shuttle's empty wrapper, gzipped as the shuttle ships it. */
function goldenFile(pdkId: string): string | null {
  const t = CF_TECH[pdkId];
  const pdk = loadPdk(pdkId);
  const e = pdk.layout?.harnesses?.[t.harness]?.emptyLayout;
  return e ? join(pdk.dataDir, "tech", e.file) : null;
}

/** What is missing for a run on `pdkId` (empty when everything is installed). */
export function cfPrecheckMissing(pdkId: string, home = cfPrecheckHome()): string[] {
  const t = CF_TECH[pdkId];
  if (!t) return [`no ChipFoundry precheck target for the ${pdkId} package (known: ${Object.keys(CF_TECH).join(", ")})`];
  const out: string[] = [];
  if (!existsSync(join(home, "venv", "bin", "cf-precheck"))) out.push(`cf-precheck in ${join(home, "venv")}`);
  if (!existsSync(join(home, "pdk", t.tech, "libs.tech"))) out.push(`the ${t.tech} PDK in ${join(home, "pdk")}`);
  const golden = goldenFile(pdkId);
  if (!golden || !existsSync(golden)) out.push(`the package's empty wrapper ${golden ?? "(none declared)"} (npm run setup installs it)`);
  for (const p of PROGRAMS) if (!onPath(p, searchPath())) out.push(`${p} on PATH${p === "cvc_rv" ? " (CVC, github.com/d-m-bailey/cvc)" : ""}`);
  return out;
}

/** The checks' results from the `.cf/project.json` the precheck writes into the project folder. */
export function parseCfResults(json: string): { passed: boolean; items: CfPrecheckItem[] } {
  const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
  const root: unknown = JSON.parse(json);
  const p = obj(root) && obj(root.precheck) ? root.precheck : undefined;
  if (!p || !obj(p.checks)) return { passed: false, items: [] };
  const items = Object.entries(p.checks).map(([id, c]) => {
    const status = obj(c) && (c.status === "pass" || c.status === "skip") ? (c.status as "pass" | "skip") : "fail";
    return { id, status, message: obj(c) && typeof c.reason === "string" ? c.reason : "" };
  });
  return { passed: p.passed === true, items };
}

/** The lines the precheck printed under each failed check (`[n/m] Name ..... FAIL`), by the check's printed name. */
export function failMessages(log: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = log.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\[\s*\d+\/\d+\]\s+(.+?)\s+\.{2,}\s+FAIL\b/.exec(lines[i]);
    if (!m) continue;
    const said: string[] = [];
    for (let j = i + 1; j < lines.length && !/^\s*\[\s*\d+\/\d+\]/.test(lines[j]) && /^\s{4,}\S/.test(lines[j]); j++) said.push(lines[j].trim());
    out.set(m[1], said.join(" "));
  }
  return out;
}

const lyrdbFiles = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? lyrdbFiles(join(dir, e.name)) : /\.(lyrdb|xml)$/.test(e.name) ? [join(dir, e.name)] : [])) : [];

/** Runs ChipFoundry's precheck on a Caravel analog project folder (gds/user_analog_project_wrapper.gds at its root). */
export function runCfPrecheck(folderIn: string, pdkId: string, opts: { home?: string; magicDrc?: boolean; timeoutMs?: number } = {}): CfPrecheckResult {
  const folder = resolve(folderIn);
  const home = opts.home ?? cfPrecheckHome();
  const t = CF_TECH[pdkId];
  const missing = cfPrecheckMissing(pdkId, home);
  if (missing.length) return { status: "missing", pass: false, items: [], tech: t?.tech ?? pdkId, note: `Not installed: ${missing.join("; ")}. Run node tools/cf-precheck.ts setup (and put magic, klayout, netgen and cvc_rv on PATH), then run again.`, log: "" };
  const run = mkdtempSync(join(tmpdir(), "lw-cfpre-"));
  try {
    // The project as the precheck reads it, without results of an earlier run; the golden wrapper unzipped in a Caravel root.
    const project = join(run, "project");
    cpSync(folder, project, { recursive: true, filter: (p) => !/[\\/](\.cf|precheck_results)([\\/]|$)/.test(p.slice(folder.length)) });
    const caravel = join(run, "caravel");
    mkdirSync(join(caravel, "gds"), { recursive: true });
    const golden = readFileSync(goldenFile(pdkId)!);
    writeFileSync(join(caravel, "gds", "user_analog_project_wrapper_empty.gds"), golden[0] === 0x1f && golden[1] === 0x8b ? gunzipSync(golden) : golden);
    const out = join(run, "out");
    const env = { ...process.env, PDK_ROOT: join(home, "pdk"), PATH: searchPath(), NO_COLOR: "1", COLUMNS: "400", TERM: "dumb" };
    const args = ["-i", project, "-p", join(home, "pdk", t.tech), "-c", caravel, "-o", out, ...(opts.magicDrc ? ["--magic-drc"] : [])];
    // In the run's folder: the precheck and CVC leave files (parser tables, default.cvcrc) where they start.
    const r = spawnSync(join(home, "venv", "bin", "cf-precheck"), args, { cwd: run, env, encoding: "utf8", input: "", timeout: opts.timeoutMs ?? 3_600_000, maxBuffer: 256 * 1024 * 1024 });
    const log = (r.stdout ?? "") + (r.stderr ?? "") + (r.error ? `\n${r.error.message}` : "");
    const resultFile = join(project, ".cf", "project.json");
    let parsed: { passed: boolean; items: CfPrecheckItem[] } = { passed: false, items: [] };
    try {
      if (existsSync(resultFile)) parsed = parseCfResults(readFileSync(resultFile, "utf8"));
    } catch {
      // A result cut short (a run stopped while writing it) is no result: the run is reported as stopped below.
    }
    const said = failMessages(log);
    const items = parsed.items.map((i) => (i.status === "fail" && !i.message ? { ...i, message: [...said].find(([name]) => name.toLowerCase().replace(/\s+/g, "_").startsWith(i.id.replace(/_check$/, "")))?.[1] ?? "" } : i));
    if (!items.length) items.push({ id: "precheck", status: "fail", message: `The precheck stopped before its result (exit ${r.status ?? r.signal}): ${log.trim().split("\n").slice(-3).join(" ")}` });
    const pass = r.status === 0 && parsed.passed && items.every((i) => i.status !== "fail");
    if (pass) return { status: "ran", pass, items, tech: t.tech, log };
    // A failed run keeps its logs and reports beside the project (`<folder>-precheck`) and says what KLayout found.
    const findings = lyrdbFiles(join(out, "outputs", "reports")).flatMap((f) => parseLyrdb(readFileSync(f, "utf8"), basename(f)));
    const kept = join(dirname(folder), `${basename(folder)}-precheck`);
    rmSync(kept, { recursive: true, force: true });
    if (!existsSync(out)) return { status: "ran", pass, items, tech: t.tech, log, findings };
    cpSync(out, kept, { recursive: true });
    const there = (m: string) => m.split(out).join(kept);
    return { status: "ran", pass, items: items.map((i) => ({ ...i, message: there(i.message) })), tech: t.tech, log: there(log), findings, reports: kept };
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
}

function sh(cmd: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv): void {
  const r = spawnSync(cmd, args, { cwd, env: env ?? process.env, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.status ?? r.error?.message}).`);
}

/** Installs mpw_precheck at the pinned commit with ciel in a Python environment, and the pinned PDKs. */
export function setupCfPrecheck(home = cfPrecheckHome(), pdks = Object.keys(CF_TECH)): void {
  const unknown = pdks.filter((id) => !CF_TECH[id]);
  if (unknown.length) throw new Error(`ChipFoundry's precheck has no target for ${unknown.join(", ")}. Use --pdk ${Object.keys(CF_TECH).join(" or ")}.`);
  mkdirSync(home, { recursive: true });
  const src = join(home, "mpw_precheck");
  if (!existsSync(join(src, ".git"))) sh("git", ["clone", "--quiet", CF_PRECHECK.repo, src]);
  sh("git", ["-C", src, "fetch", "--quiet", "origin", CF_PRECHECK.commit]);
  sh("git", ["-C", src, "checkout", "--quiet", CF_PRECHECK.commit]);
  const venv = join(home, "venv");
  if (spawnSync("uv", ["--version"]).status !== 0) throw new Error("uv is not on PATH: install it (https://docs.astral.sh/uv/), then run setup again.");
  if (!existsSync(join(venv, "bin", "python"))) sh("uv", ["venv", "--quiet", "--python", "3.12", venv]);
  const py = join(venv, "bin", "python");
  sh("uv", ["pip", "install", "--quiet", "--python", py, src, "ciel"]);
  // ciel reads a GitHub token from the environment when one is set; ChipFoundry's builds need none.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GH_TOKEN|GITHUB_TOKEN)$/.test(k)));
  for (const id of pdks) {
    const t = CF_TECH[id];
    sh(join(venv, "bin", "ciel"), ["enable", "--pdk-root", join(home, "pdk"), "--pdk-family", t.family, t.version], undefined, { ...env, CIEL_DATA_SOURCE: CIEL_SOURCE });
  }
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  const flag = (n: string) => {
    const i = rest.indexOf(`--${n}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  try {
    if (cmd === "setup") {
      setupCfPrecheck(cfPrecheckHome(), flag("pdk") ? [flag("pdk")!] : undefined);
      console.log(`Installed in ${cfPrecheckHome()}. Put magic, klayout, netgen and cvc_rv on PATH, then: node tools/cf-precheck.ts run <folder>`);
      return 0;
    }
    if (cmd === "run") {
      const folder = rest.find((a, i) => !a.startsWith("--") && rest[i - 1] !== "--pdk");
      const pdk = flag("pdk") ?? "sky130";
      if (!folder) {
        console.error("Usage: node tools/cf-precheck.ts run <project folder> [--pdk sky130] [--magic-drc] [--json]");
        return 2;
      }
      if (!existsSync(join(folder, "gds", "user_analog_project_wrapper.gds"))) {
        console.error(`${resolve(folder)} has no gds/user_analog_project_wrapper.gds. Place the core in the caravel-analog harness, write the project with node tools/cli.ts export <project> --format tapeout --unpack --out <folder>, then run again.`);
        return 2;
      }
      const r = runCfPrecheck(resolve(folder), pdk, { magicDrc: rest.includes("--magic-drc") });
      if (rest.includes("--json")) console.log(JSON.stringify({ ...r, log: undefined }, null, 2));
      else if (r.status === "missing") console.log(r.note);
      else {
        console.log(`ChipFoundry precheck (mpw_precheck ${CF_PRECHECK.commit.slice(0, 7)}, ${r.tech}):`);
        for (const i of r.items) console.log(`  ${i.status === "pass" ? "pass" : i.status === "skip" ? "skip" : "FAIL"}  ${i.id}${i.message ? `: ${i.message}` : ""}`);
        for (const f of r.findings ?? []) console.log(`        ${f.rule} × ${f.count}${f.description ? `: ${f.description.split("\n")[0].slice(0, 140)}` : ""} (${f.report})`);
        if (r.reports) console.log(`  Logs and reports: ${r.reports}`);
        console.log(r.pass ? "Passed." : "Failed: fix the items above in Latchworks, export again and run again.");
      }
      return r.status === "missing" ? 2 : r.pass ? 0 : 1;
    }
    console.error("Usage: node tools/cf-precheck.ts setup | run <folder> [--pdk sky130] [--magic-drc] [--json]");
    return 2;
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
