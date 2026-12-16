// Proves a built (or installed) Latchworks works on this machine:
//   1. `--selftest`: the bundled ngspice simulates a NAND2 with every bundled PDK;
//   2. the real window starts, builds and simulates circuits through the UI code,
//      saves and re-opens a project;
//   3. an AI agent edits a project open in the window live: the check starts
//      `<program> mcp --project <folder>` the way the app's setup command does, and the window
//      sees the edit, undoes it and saves both;
//   4. `--selftest-signoff`: the bundled KLayout, Magic and Netgen run an inverter through every
//      PDK's DRC and LVS decks, and each result, read as the app reads it, is clean; when the
//      build bundles FastHenry, it solves each PDK's spiral and the result is a passive network;
//   5. `mcp --selftest-yosys`: the MCP server executable synthesises with the Yosys bundled in
//      resources/yosys (no add-on, no LATCHWORKS_YOSYS), so a broken Yosys package fails here;
//   6. `cli`: the headless CLI from the installed app checks a bundled PDK, starts a project and
//      checks it, with the CLI's exit codes (0, and 2 for a folder with no project).
//
//   node tools/ci-check.ts <path to the latchworks program> [output folder]

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { readSignoffRun } from "../core/signoff.ts";
import { readEmRun } from "../core/em-job.ts";

const exe = resolve(process.argv[2] ?? "");
const out = resolve(process.argv[3] ?? "results");
if (!existsSync(exe)) {
  console.error(`No program at ${exe}`);
  process.exit(2);
}
mkdirSync(out, { recursive: true });
// The app must work from what it ships with: point the build cache somewhere empty. The installed
// app checks for no update here (app/src-tauri/src/updater.rs).
const base = { ...process.env, LATCHWORKS_CACHE: join(out, "no-cache"), LATCHWORKS_NO_UPDATE: "1" };
let failed = false;

function check(name: string, args: string[], env: NodeJS.ProcessEnv, report: string) {
  const started = Date.now();
  const res = spawnSync(exe, args, { env, encoding: "utf8", timeout: 180_000 });
  const text = existsSync(report) ? readFileSync(report, "utf8") : "";
  let ok = false;
  try {
    ok = JSON.parse(text).ok === true;
  } catch {}
  console.log(`--- ${name}: ${ok ? "PASS" : "FAIL"} (exit ${res.status ?? res.signal}, ${((Date.now() - started) / 1000).toFixed(1)} s)`);
  console.log(text || "(no report written)");
  if (!ok) {
    if (res.error) console.log(String(res.error));
    console.log((res.stdout ?? "") + (res.stderr ?? ""));
    failed = true;
  }
}

const selftest = join(out, `selftest-${process.platform}.json`);
check("engine self-test", ["--selftest", selftest], base, selftest);
const smoke = join(out, `window-${process.platform}.json`);
check("window self-check", [], { ...base, LATCHWORKS_UI_SMOKE: smoke }, smoke);
await agentCheck();
signoffCheck();
yosysCheck();
cliCheck();
process.exit(failed ? 1 : 0);

/** `latchworks cli …` runs the CLI (tools/cli.ts) from the installed app: same commands, flags, JSON and exit codes. */
function cliCheck() {
  const started = Date.now();
  const env: NodeJS.ProcessEnv = { ...base };
  delete env.LATCHWORKS_RESOURCES;
  const folder = join(out, "cli-project");
  rmSync(folder, { recursive: true, force: true });
  const run = (args: string[]) => spawnSync(exe, ["cli", ...args], { env, encoding: "utf8", timeout: 300_000 });
  const json = (text: string | null) => {
    try {
      return JSON.parse(text ?? "");
    } catch {
      return null;
    }
  };
  const steps: { name: string; ok: boolean; res: ReturnType<typeof run> }[] = [];
  const pdk = run(["pdk", "check", "sky130", "--json"]);
  steps.push({ name: "cli pdk check sky130 --json", ok: pdk.status === 0 && json(pdk.stdout)?.ok === true, res: pdk });
  const made = run(["new", folder, "--pdk", "sky130"]);
  steps.push({ name: "cli new --pdk sky130", ok: made.status === 0 && existsSync(join(folder, "project.json")), res: made });
  const checked = run(["check", folder, "--json"]);
  steps.push({ name: "cli check --json", ok: checked.status === 0 && json(checked.stdout)?.ok === true, res: checked });
  const missing = run(["check", join(out, "no-such-project")]);
  steps.push({ name: "cli check on a folder with no project exits 2", ok: missing.status === 2 && /no project\.json/.test(missing.stderr ?? ""), res: missing });
  const ok = steps.every((s) => s.ok);
  console.log(`--- CLI in the app: ${ok ? "PASS" : "FAIL"} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  for (const s of steps) {
    console.log(`${s.ok ? "ok  " : "FAIL"} ${s.name} (exit ${s.res.status ?? s.res.signal})`);
    if (!s.ok) {
      if (s.res.error) console.log(String(s.res.error));
      console.log(((s.res.stdout ?? "") + (s.res.stderr ?? "")).slice(-4000));
    }
  }
  if (!ok) failed = true;
}

/** The bundled Yosys synthesises from inside the installed MCP server executable (`latchworks mcp --selftest-yosys`). */
function yosysCheck() {
  const started = Date.now();
  const noAddons = join(out, "no-addons");
  mkdirSync(noAddons, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...base, LATCHWORKS_ADDONS: noAddons };
  delete env.LATCHWORKS_YOSYS;
  delete env.LATCHWORKS_RESOURCES;
  const res = spawnSync(exe, ["mcp", "--selftest-yosys"], { env, encoding: "utf8", timeout: 600_000 });
  let got: { ok?: boolean; source?: string; engine?: string; dir?: string; contentSha256?: string; cells?: number; error?: string; fix?: string } = {};
  try {
    got = JSON.parse((res.stdout ?? "").trim().split("\n").pop() ?? "");
  } catch {}
  const ok = res.status === 0 && got.ok === true && got.source === "bundled";
  console.log(`--- bundled Yosys: ${ok ? "PASS" : "FAIL"} (exit ${res.status ?? res.signal}, ${((Date.now() - started) / 1000).toFixed(1)} s)`);
  console.log(`${got.engine ?? "no engine"} (${got.source ?? "not found"}) ${got.dir ?? ""} content SHA-256 ${got.contentSha256 ?? "?"}, ${got.cells ?? 0} cell(s)`);
  if (!ok) {
    if (got.error) console.log(`${got.error} ${got.fix ?? ""}`);
    if (got.source && got.source !== "bundled") console.log(`Yosys came from ${got.source}, not resources/yosys: the build does not ship it. Run tools/bundle.ts with LATCHWORKS_REQUIRE_SIGNOFF_TOOLS=1.`);
    console.log(((res.stdout ?? "") + (res.stderr ?? "")).slice(-4000));
    failed = true;
  }
}

function signoffCheck() {
  const started = Date.now();
  const report = join(out, `signoff-${process.platform}.json`);
  rmSync(report, { force: true });
  const res = spawnSync(exe, ["--selftest-signoff", report], { env: base, encoding: "utf8", timeout: 3_600_000, maxBuffer: 1 << 28 });
  let ok = false;
  const lines: string[] = [];
  try {
    const r = JSON.parse(readFileSync(report, "utf8"));
    for (const t of ["klayout", "magic", "netgen"]) lines.push(`${t}: ${r.tools[t]?.version ?? "?"} (${r.tools[t]?.source ?? "not found"}) ${r.tools[t]?.path ?? ""}`);
    ok = r.ok === true && r.results.length > 0;
    for (const x of r.results) {
      const rep = readSignoffRun(x.job, x.run);
      const clean = rep.status === "ran" && rep.clean;
      ok &&= clean;
      lines.push(`${x.job.pdkId} ${x.job.check}: ${clean ? "clean" : "NOT CLEAN"} in ${x.seconds.toFixed(1)} s: ${rep.summary}`);
      if (!clean) lines.push(rep.log.slice(-2000));
    }
    if (r.emTools?.fasthenry) lines.push(`fasthenry: ${r.emTools.fasthenry.version ?? "?"} (${r.emTools.fasthenry.source ?? "not found"}) ${r.emTools.fasthenry.path ?? ""}`);
    for (const x of r.em ?? []) {
      const rep = readEmRun(x.job, x.run, { model: false });
      ok &&= rep.ok;
      lines.push(`${x.job.pdkId} EM ${x.job.solver}: ${rep.ok ? "solved" : "FAILED"} in ${x.seconds.toFixed(1)} s: ${rep.summary}`);
      if (!rep.ok) lines.push(rep.log.slice(-2000));
    }
  } catch (e) {
    lines.push(`no readable report: ${(e as Error).message}`);
  }
  console.log(`--- bundled sign-off decks: ${ok ? "PASS" : "FAIL"} (exit ${res.status ?? res.signal}, ${((Date.now() - started) / 1000).toFixed(1)} s)`);
  console.log(lines.join("\n"));
  if (!ok) {
    console.log(((res.stdout ?? "") + (res.stderr ?? "")).slice(-4000));
    failed = true;
  }
}

async function agentCheck() {
  const started = Date.now();
  const report = join(out, `agent-${process.platform}.json`);
  const live = join(out, "live");
  rmSync(report, { force: true });
  rmSync(live, { recursive: true, force: true });
  const env = { ...base, LATCHWORKS_UI_SMOKE: report, LATCHWORKS_UI_SMOKE_MODE: "agent", LATCHWORKS_LIVE_DIR: live };
  const app = spawn(exe, [], { env, stdio: "ignore" });
  const exited = new Promise<number | null>((r) => app.once("exit", (code) => r(code)));
  const notes: string[] = [];
  let agentLog = "";
  try {
    // The window advertises the project it has open.
    let project = "";
    for (const end = Date.now() + 120_000; !project && Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
      for (const f of existsSync(live) ? readdirSync(live).filter((n) => n.endsWith(".json")) : []) {
        try {
          const j = JSON.parse(readFileSync(join(live, f), "utf8"));
          if (typeof j.project === "string" && j.project.includes("agent project")) project = j.project;
        } catch {}
      }
    }
    if (!project) throw new Error("the window never advertised its project");
    notes.push(`project: ${project}`);
    // The agent, started as Claude Code starts it.
    const agent = spawn(exe, ["mcp", "--project", project], { env, stdio: ["pipe", "pipe", "pipe"] });
    agent.stderr.on("data", (d) => (agentLog += d));
    let buf = "";
    const replies = new Map<number, (m: any) => void>();
    agent.stdout.on("data", (d) => {
      buf += d;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const m = JSON.parse(line);
          replies.get(m.id)?.(m);
        } catch {
          // Ignore non-JSON diagnostic lines from the child process.
        }
      }
    });
    const rpc = (id: number, method: string, params: unknown) =>
      new Promise<any>((ok, fail) => {
        const t = setTimeout(() => fail(new Error(`no answer to ${method}`)), 90_000);
        replies.set(id, (m) => (clearTimeout(t), ok(m)));
        agent.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "ci" } });
    const res = await rpc(2, "tools/call", { name: "patch_schematic", arguments: { cell: "miller_opamp", ops: [{ op: "set_params", name: "CC", params: { value: "2p" } }] } });
    notes.push(`patch_schematic: ${JSON.stringify(res.result?.content?.[0]?.text ?? res.error).slice(0, 200)}`);
    // The window undoes the edit and reports; the agent stays connected until then.
    const code = await Promise.race([exited, new Promise<null>((r) => setTimeout(() => r(null), 150_000))]);
    agent.stdin.end();
    notes.push(`window exit: ${code}`);
  } catch (e) {
    notes.push(String((e as Error).message ?? e));
    app.kill();
  }
  const text = existsSync(report) ? readFileSync(report, "utf8") : "";
  let ok = false;
  try {
    ok = JSON.parse(text).ok === true;
  } catch {}
  console.log(`--- agent live edit: ${ok ? "PASS" : "FAIL"} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  console.log(text || "(no report written)");
  console.log(notes.join("\n"));
  if (!ok) {
    console.log(agentLog);
    failed = true;
  }
}
