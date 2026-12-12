#!/usr/bin/env node
// Tiny Tapeout's own precheck (tt-support-tools/precheck) on a submission folder written by
// Latchworks (`cli export --format tapeout --unpack`, or `harnessSubmission`), staged the way
// Tiny Tapeout's custom_gds action stages it (`tt_submission/<top>.gds|.lef|.v` beside info.yaml).
//
//   node tools/tt-precheck.ts setup                       install it (needs git, uv or python3 >= 3.11)
//   node tools/tt-precheck.ts run <folder> --pdk sky130   run it; exit 0 pass, 1 a check failed, 2 setup or usage
//
// The install lives in $LATCHWORKS_TT_PRECHECK (default <cache>/tt-precheck): `tt-support-tools`
// at the pinned commit, a Python `venv` with the precheck's requirements and ciel, and `pdk`
// (ciel's PDK_ROOT) with the pinned open_pdks builds. The precheck calls `magic` and `klayout`
// from PATH, as Tiny Tapeout's CI does; `LATCHWORKS_TT_PRECHECK_PATH` puts a folder before PATH.
// Each run copies the precheck into a temporary folder, so runs never share its reports.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheRoot } from "../core/pdk-node.ts";

/** The tt-support-tools commit the packages pin their harness template to, and the PDK builds its precheck CI runs on. */
export const TT_TOOLS = { repo: "https://github.com/TinyTapeout/tt-support-tools", commit: "53ac72e47ea11d042505263ca35e0a7683d12a86" };
export const TT_TECH: Record<string, { tech: string; family: string; version: string }> = {
  sky130: { tech: "sky130A", family: "sky130", version: "d56f8a8ea0f9171cbdc5273035907b93f3f3bed7" },
  gf180mcu: { tech: "gf180mcuD", family: "gf180mcu", version: "e8daeda73ca8f5814dbc0b11d1d05802251a3750" },
};

export const precheckHome = () => process.env.LATCHWORKS_TT_PRECHECK || join(cacheRoot(), "tt-precheck");

export interface TtPrecheckItem {
  name: string;
  pass: boolean;
  message: string;
}

export interface TtPrecheckResult {
  /** "ran" when the precheck ran to its report; "missing" when it (or a program it needs) is not installed. */
  status: "ran" | "missing";
  pass: boolean;
  items: TtPrecheckItem[];
  tech: string;
  top?: string;
  /** What is missing and how to install it, when status is "missing". */
  note?: string;
  /** A failed run's findings by report and rule, read from the KLayout report databases it wrote. */
  findings?: TtPrecheckFinding[];
  /** Where a failed run's reports were kept (beside the submission folder). */
  reports?: string;
  log: string;
}

export interface TtPrecheckFinding {
  report: string;
  rule: string;
  count: number;
  description: string;
}

/** Counts a KLayout report database's items by rule (category), with each rule's description. */
export function parseLyrdb(text: string, report: string): TtPrecheckFinding[] {
  const desc = new Map<string, string>();
  for (const m of text.matchAll(/<category>\s*<name>([^<]+)<\/name>\s*<description>([^<]*)<\/description>/g)) desc.set(m[1].trim(), m[2].trim());
  const counts = new Map<string, number>();
  const items = text.split("<items>")[1] ?? "";
  for (const m of items.matchAll(/<item>\s*(?:<tags\/>\s*|<tags>[\s\S]*?<\/tags>\s*)?<category>'?([^<']+)'?<\/category>/g)) counts.set(m[1].trim(), (counts.get(m[1].trim()) ?? 0) + 1);
  const unescape = (t: string) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([rule, count]) => ({ report, rule, count, description: unescape(desc.get(rule) ?? "") }));
}

const lyrdbFiles = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? lyrdbFiles(join(dir, e.name)) : /\.(lyrdb|xml)$/.test(e.name) ? [join(dir, e.name)] : [])) : [];

const onPath = (prog: string, path: string) => path.split(delimiter).some((d) => d && existsSync(join(d, prog)));

/** What is missing for a run on `pdkId` (empty when everything is installed). */
export function precheckMissing(pdkId: string, home = precheckHome()): string[] {
  const t = TT_TECH[pdkId];
  if (!t) return [`no Tiny Tapeout precheck target for the ${pdkId} package (known: ${Object.keys(TT_TECH).join(", ")})`];
  const out: string[] = [];
  if (!existsSync(join(home, "tt-support-tools", "precheck", "precheck.py"))) out.push(`tt-support-tools in ${home}`);
  if (!existsSync(join(home, "venv", "bin", "python"))) out.push(`the Python environment ${join(home, "venv")}`);
  if (!existsSync(join(home, "pdk", t.tech, "libs.tech"))) out.push(`the ${t.tech} PDK in ${join(home, "pdk")}`);
  const path = [process.env.LATCHWORKS_TT_PRECHECK_PATH, process.env.PATH].filter(Boolean).join(delimiter);
  for (const p of ["magic", "klayout"]) if (!onPath(p, path)) out.push(`${p} on PATH`);
  return out;
}

/** Reads the top module's name from an info.yaml (`project.top_module`). */
export function infoTopModule(text: string): string | undefined {
  return /^\s*top_module:\s*"?([A-Za-z0-9_$-]+)"?/m.exec(text)?.[1];
}

/** Parses the precheck's results.md table. */
export function parseResultsMd(text: string): TtPrecheckItem[] {
  const out: TtPrecheckItem[] = [];
  for (const line of text.split("\n")) {
    const m = /^\|\s*(.+?)\s*\|\s*(✅|❌.*?)\s*\|\s*$/.exec(line);
    if (m) out.push({ name: m[1], pass: m[2] === "✅", message: m[2] === "✅" ? "" : m[2].replace(/^❌\s*(Fail:\s*)?/, "") });
  }
  return out;
}

/**
 * Runs Tiny Tapeout's precheck on a submission folder (info.yaml at its root and the GDS, LEF and
 * Verilog at the paths `gds`, `lef`, `verilog` name, `{top}` standing for the top module).
 */
export function runTtPrecheck(folder: string, pdkId: string, opts: { home?: string; paths?: { gds: string; lef: string; verilog: string }; timeoutMs?: number } = {}): TtPrecheckResult {
  const home = opts.home ?? precheckHome();
  const t = TT_TECH[pdkId];
  const missing = precheckMissing(pdkId, home);
  if (missing.length) return { status: "missing", pass: false, items: [], tech: t?.tech ?? pdkId, note: `Not installed: ${missing.join("; ")}. Run node tools/tt-precheck.ts setup (and put magic and klayout on PATH), then run again.`, log: "" };
  const info = readFileSync(join(folder, "info.yaml"), "utf8");
  const top = infoTopModule(info);
  if (!top) throw new Error(`${join(folder, "info.yaml")} names no project.top_module. Write the submission again (cli export --format tapeout --unpack).`);
  const paths = opts.paths ?? { gds: "gds/{top}.gds", lef: "lef/{top}.lef", verilog: "src/project.v" };
  const run = mkdtempSync(join(tmpdir(), "lw-ttpre-"));
  try {
    // The precheck as Tiny Tapeout runs it: its own folder (with its reports) and the tech's DEF templates beside it.
    const src = join(home, "tt-support-tools");
    cpSync(join(src, "precheck"), join(run, "tools", "precheck"), { recursive: true, filter: (p) => !/[\\/]reports([\\/]|$)/.test(p.slice(src.length)) });
    mkdirSync(join(run, "tools", "precheck", "reports"), { recursive: true });
    cpSync(join(src, "tech", t.tech), join(run, "tools", "tech", t.tech), { recursive: true });
    // The submission as tt-gds-action's custom_gds stages it.
    const repo = join(run, "repo");
    mkdirSync(join(repo, "tt_submission"), { recursive: true });
    writeFileSync(join(repo, "info.yaml"), info);
    for (const [kind, ext] of [["gds", "gds"], ["lef", "lef"], ["verilog", "v"]] as const) {
      const from = join(folder, paths[kind].replace(/\{top\}/g, top));
      if (existsSync(from)) cpSync(from, join(repo, "tt_submission", `${top}.${ext}`));
      else if (kind === "verilog") writeFileSync(join(repo, "tt_submission", `${top}.v`), "");
    }
    const venvBin = join(home, "venv", "bin");
    const env = { ...process.env, PDK_ROOT: join(home, "pdk"), PDK: t.tech, PATH: [venvBin, process.env.LATCHWORKS_TT_PRECHECK_PATH, process.env.PATH].filter(Boolean).join(delimiter) };
    const r = spawnSync(join(venvBin, "python"), ["precheck.py", "--gds", join(repo, "tt_submission", `${top}.gds`), "--tech", t.tech], { cwd: join(run, "tools", "precheck"), env, encoding: "utf8", input: "", timeout: opts.timeoutMs ?? 3_600_000, maxBuffer: 256 * 1024 * 1024 });
    const log = (r.stdout ?? "") + (r.stderr ?? "") + (r.error ? `\n${r.error.message}` : "");
    const md = join(run, "tools", "precheck", "reports", "results.md");
    const items = existsSync(md) ? parseResultsMd(readFileSync(md, "utf8")) : [];
    if (!items.length) items.push({ name: "Precheck", pass: false, message: `The precheck stopped before its report (exit ${r.status ?? r.signal}): ${log.trim().split("\n").slice(-3).join(" ")}` });
    const pass = r.status === 0 && items.every((i) => i.pass);
    if (pass) return { status: "ran", pass, items, tech: t.tech, top, log };
    // A failed run keeps its reports beside the submission (`<folder>-precheck`) and says what the DRC found.
    const reportsDir = join(run, "tools", "precheck", "reports");
    const findings = lyrdbFiles(reportsDir).flatMap((f) => parseLyrdb(readFileSync(f, "utf8"), f.slice(reportsDir.length + 1)));
    const kept = join(dirname(folder), `${basename(folder)}-precheck`);
    rmSync(kept, { recursive: true, force: true });
    cpSync(reportsDir, kept, { recursive: true });
    return { status: "ran", pass, items, tech: t.tech, top, log, findings, reports: kept };
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
}

function sh(cmd: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv): void {
  const r = spawnSync(cmd, args, { cwd, env: env ?? process.env, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.status ?? r.error?.message}).`);
}

/** Installs tt-support-tools at the pinned commit, its Python requirements and ciel, and the pinned PDKs. */
export function setupTtPrecheck(home = precheckHome(), pdks = Object.keys(TT_TECH)): void {
  mkdirSync(home, { recursive: true });
  const src = join(home, "tt-support-tools");
  if (!existsSync(join(src, ".git"))) sh("git", ["clone", "--quiet", TT_TOOLS.repo, src]);
  sh("git", ["-C", src, "fetch", "--quiet", "origin", TT_TOOLS.commit]);
  sh("git", ["-C", src, "checkout", "--quiet", TT_TOOLS.commit]);
  const venv = join(home, "venv");
  const uv = spawnSync("uv", ["--version"]).status === 0;
  if (!existsSync(join(venv, "bin", "python"))) {
    if (uv) sh("uv", ["venv", "--quiet", "--python", "3.11", venv]);
    else sh("python3", ["-m", "venv", venv]);
  }
  const py = join(venv, "bin", "python");
  if (uv) sh("uv", ["pip", "install", "--quiet", "--python", py, "-r", join(src, "precheck", "requirements.txt"), "ciel"]);
  else sh(py, ["-m", "pip", "install", "--quiet", "-r", join(src, "precheck", "requirements.txt"), "ciel"]);
  for (const id of pdks) {
    const t = TT_TECH[id];
    sh(join(venv, "bin", "ciel"), ["enable", "--pdk-root", join(home, "pdk"), "--pdk-family", t.family, t.version]);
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
      setupTtPrecheck(precheckHome(), flag("pdk") ? [flag("pdk")!] : undefined);
      console.log(`Installed in ${precheckHome()}. Put magic and klayout on PATH, then: node tools/tt-precheck.ts run <folder> --pdk <id>`);
      return 0;
    }
    if (cmd === "run") {
      const folder = rest.find((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"));
      const pdk = flag("pdk");
      if (!folder || !pdk) {
        console.error("Usage: node tools/tt-precheck.ts run <submission folder> --pdk sky130|gf180mcu [--json]");
        return 2;
      }
      if (!existsSync(join(folder, "info.yaml"))) {
        console.error(`${resolve(folder)} has no info.yaml. Write the submission with node tools/cli.ts export <project> --format tapeout --unpack --out <folder>, then run again.`);
        return 2;
      }
      const r = runTtPrecheck(resolve(folder), pdk);
      if (rest.includes("--json")) console.log(JSON.stringify({ ...r, log: undefined }, null, 2));
      else if (r.status === "missing") console.log(r.note);
      else {
        console.log(`Tiny Tapeout precheck (tt-support-tools ${TT_TOOLS.commit.slice(0, 7)}, ${r.tech}) on ${r.top}:`);
        for (const i of r.items) console.log(`  ${i.pass ? "pass" : "FAIL"}  ${i.name}${i.message ? `: ${i.message}` : ""}`);
        for (const f of r.findings ?? []) console.log(`        ${f.rule} × ${f.count}${f.description ? `: ${f.description.split("\n")[0].slice(0, 140)}` : ""} (${f.report})`);
        if (r.reports) console.log(`  Reports: ${r.reports}`);
        console.log(r.pass ? "Passed." : "Failed: fix the items above in Latchworks, export again and run again.");
      }
      return r.status === "missing" ? 2 : r.pass ? 0 : 1;
    }
    console.error("Usage: node tools/tt-precheck.ts setup | run <folder> --pdk <id> [--json]");
    return 2;
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
