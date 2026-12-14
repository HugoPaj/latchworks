// The sign-off programs bundled with the app (core/signoff-tools.ts): each tool's tool.json is
// read, KLayout's batch arguments become strmrun's, Windows paths become Cygwin paths for a
// Cygwin program, and a tool is found as LATCHWORKS_<TOOL>, then the bundled copy, then PATH.
// The real programs run the decks in test/signoff-engine.test.ts.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectTool, runSignoffJob, runSignoffJobAsync, toolLaunch } from "../core/physical-tools.ts";
import { bundledTool, cygwinPath, launchCommand, signoffToolsDir, strmrunArgs } from "../core/signoff-tools.ts";
import { readSignoffRun, type SignoffJob } from "../core/signoff.ts";

// The stand-in programs' runs stay out of the user's result cache (the reuse test names its own).
process.env.LATCHWORKS_SIGNOFF_CACHE = "0";

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

test("KLayout's batch arguments become strmrun's; Windows paths become Cygwin paths", () => {
  assert.deepEqual(strmrunArgs(["-b", "-r", "/t/deck.drc", "-rd", "input=x.gds", "-rd", "report=r.lyrdb"]), ["-v", "input=x.gds", "-v", "report=r.lyrdb", "/t/deck.drc"]);
  assert.deepEqual(strmrunArgs(["-b", "-r", "C:/t/sg13g2.lvs", "-rd=run_mode=deep"]), ["-v", "run_mode=deep", "C:/t/sg13g2.lvs"]);
  // Decks glob from their own folder: the script's path has forward slashes.
  assert.deepEqual(strmrunArgs(["-b", "-r", "C:\\t\\drc\\deck.drc"]), ["C:/t/drc/deck.drc"]);
  assert.equal(cygwinPath("C:\\Users\\a b\\tech/sky130A.magicrc"), "/cygdrive/c/Users/a b/tech/sky130A.magicrc");
  assert.equal(cygwinPath("d:/x"), "/cygdrive/d/x");
  assert.equal(cygwinPath("layout.spice inv"), "layout.spice inv");
  assert.equal(cygwinPath("-batch"), "-batch");
});

test("a bundled tool starts as its tool.json says, after LATCHWORKS_<TOOL> and before PATH", () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-bundled-"));
  try {
    const dir = join(root, "netgen");
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "tclsh"), "");
    writeFileSync(join(dir, "tool.json"), JSON.stringify({ tool: "netgen", version: "1.5.272", program: "bin/tclsh", args: ["{dir}/netgen.tcl"], env: { TCL_LIBRARY: "{dir}/lib", PATH: "{dir}/bin" }, paths: "cygwin" }));
    // A folder without the program is not a bundled tool.
    mkdirSync(join(root, "magic"));
    writeFileSync(join(root, "magic", "tool.json"), JSON.stringify({ tool: "magic", version: "8.3.709", program: "nope" }));
    withEnv({ LATCHWORKS_SIGNOFF_TOOLS: root, LATCHWORKS_NETGEN: undefined, LATCHWORKS_MAGIC: undefined }, () => {
      assert.equal(signoffToolsDir(), root);
      const l = bundledTool("netgen")!;
      assert.equal(l.source, "bundled");
      assert.equal(l.version, "1.5.272");
      assert.equal(bundledTool("magic"), null);
      assert.equal(toolLaunch("netgen", "")?.source, "bundled");
      assert.deepEqual(detectTool("netgen", { path: "" }), { name: "netgen", available: true, version: "1.5.272", path: l.program, role: "LVS", source: "bundled" });
      const cmd = launchCommand(l, ["-batch", "lvs", "C:\\t\\setup.tcl"], { PDK_ROOT: "C:/pdk/tech" }, { PATH: "/usr/bin" });
      assert.deepEqual(cmd.args.slice(1), ["-batch", "lvs", "/cygdrive/c/t/setup.tcl"]);
      assert.match(cmd.args[0], /netgen\/netgen\.tcl$/);
      assert.equal(cmd.env.PDK_ROOT, "/cygdrive/c/pdk/tech");
      assert.match(cmd.env.TCL_LIBRARY!, /netgen\/lib$/);
      assert.ok(cmd.env.PATH!.endsWith("/usr/bin") && cmd.env.PATH!.includes("netgen"));
      // LATCHWORKS_<TOOL> still comes first.
      const own = join(root, "own-netgen");
      writeFileSync(own, "");
      withEnv({ LATCHWORKS_NETGEN: own }, () => assert.deepEqual([toolLaunch("netgen")?.source, toolLaunch("netgen")?.program], ["env", own]));
    });
    withEnv({ LATCHWORKS_SIGNOFF_TOOLS: "" }, () => assert.equal(signoffToolsDir(), null));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a job runs through the bundled tool with its arguments and variables", { skip: process.platform === "win32" ? "the stand-in tool is a shell script" : false }, () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-bundled-run-"));
  try {
    const dir = join(root, "klayout");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "strmrun"), '#!/bin/sh\necho "args: $*" > out.txt\necho "ruby: $RUBYLIB" >> out.txt\n');
    chmodSync(join(dir, "strmrun"), 0o755);
    writeFileSync(join(dir, "tool.json"), JSON.stringify({ tool: "klayout", version: "0.30.14", program: "strmrun", argStyle: "strmrun", env: { RUBYLIB: "{dir}/lib/ruby" } }));
    const tech = join(root, "tech");
    mkdirSync(tech);
    const job: SignoffJob = { check: "drc-klayout", pdkId: "p", title: "DRC with KLayout", files: [], steps: [{ tool: "klayout", args: ["-b", "-r", "{tech}/deck.drc", "-rd", "input=a.gds"] }], outputs: ["out.txt"] } as unknown as SignoffJob;
    withEnv({ LATCHWORKS_SIGNOFF_TOOLS: root, LATCHWORKS_KLAYOUT: undefined }, () => {
      const run = runSignoffJob(job, { techDir: tech, path: "" });
      assert.equal(run.steps[0].code, 0, run.steps[0].stderr);
      assert.equal(run.outputs["out.txt"], `args: -v input=a.gds ${tech}/deck.drc\nruby: ${dir}/lib/ruby\n`);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a running job is cancelled: its program is stopped, nothing is read back, and the report says cancelled with what to do", { skip: process.platform === "win32" ? "the stand-in tool is a shell script" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-bundled-cancel-"));
  try {
    const dir = join(root, "klayout");
    mkdirSync(dir, { recursive: true });
    // Writes its output, then runs far longer than the test.
    writeFileSync(join(dir, "strmrun"), '#!/bin/sh\necho started > out.txt\nexec sleep 60\n');
    chmodSync(join(dir, "strmrun"), 0o755);
    writeFileSync(join(dir, "tool.json"), JSON.stringify({ tool: "klayout", version: "0.30.14", program: "strmrun", argStyle: "strmrun" }));
    const tech = join(root, "tech");
    mkdirSync(tech);
    const job = { check: "drc-klayout", pdkId: "p", title: "DRC with KLayout", files: [], steps: [{ tool: "klayout", args: ["-b", "-r", "{tech}/deck.drc"] }], outputs: ["out.txt"] } as unknown as SignoffJob;
    const saved = { tools: process.env.LATCHWORKS_SIGNOFF_TOOLS, klayout: process.env.LATCHWORKS_KLAYOUT };
    process.env.LATCHWORKS_SIGNOFF_TOOLS = root;
    delete process.env.LATCHWORKS_KLAYOUT;
    try {
      const stop = new AbortController();
      const t = Date.now();
      const pending = runSignoffJobAsync(job, { techDir: tech, path: "", signal: stop.signal });
      setTimeout(() => stop.abort(), 300);
      const run = await pending;
      assert.ok(Date.now() - t < 20_000, "the program was stopped, not waited for");
      assert.equal(run.cancelled, true);
      assert.deepEqual(run.outputs, {});
      const rep = readSignoffRun(job, run);
      assert.equal(rep.status, "cancelled");
      assert.equal(rep.clean, false);
      assert.match(rep.summary, /cancelled/);
      assert.match(rep.fix ?? "", /Run the check again/);
      // Stopped before it starts: nothing runs at all.
      const early = await runSignoffJobAsync(job, { techDir: tech, path: "", signal: AbortSignal.abort() });
      assert.deepEqual([early.cancelled, early.steps.length], [true, 0]);
    } finally {
      saved.tools === undefined ? delete process.env.LATCHWORKS_SIGNOFF_TOOLS : (process.env.LATCHWORKS_SIGNOFF_TOOLS = saved.tools);
      saved.klayout === undefined ? delete process.env.LATCHWORKS_KLAYOUT : (process.env.LATCHWORKS_KLAYOUT = saved.klayout);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deck stopped at the time limit is reported as such, with how to give it more time", { skip: process.platform === "win32" ? "the stand-in tool is a shell script" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-bundled-timeout-"));
  try {
    const dir = join(root, "klayout");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "strmrun"), '#!/bin/sh\necho started > out.txt\nexec sleep 30\n');
    chmodSync(join(dir, "strmrun"), 0o755);
    writeFileSync(join(dir, "tool.json"), JSON.stringify({ tool: "klayout", version: "0.30.14", program: "strmrun", argStyle: "strmrun" }));
    const tech = join(root, "tech");
    mkdirSync(tech);
    const job = { check: "drc-klayout", pdkId: "p", title: "DRC with KLayout", files: [], steps: [{ tool: "klayout", args: ["-b", "-r", "{tech}/deck.drc"] }], outputs: ["out.txt"] } as unknown as SignoffJob;
    const saved = { tools: process.env.LATCHWORKS_SIGNOFF_TOOLS, klayout: process.env.LATCHWORKS_KLAYOUT };
    process.env.LATCHWORKS_SIGNOFF_TOOLS = root;
    delete process.env.LATCHWORKS_KLAYOUT;
    try {
      for (const run of [runSignoffJob(job, { techDir: tech, path: "", timeoutMs: 300 }), await runSignoffJobAsync(job, { techDir: tech, path: "", timeoutMs: 300 })]) {
        assert.equal(run.steps[0].timedOutMin, 0.005);
        assert.equal(run.steps[0].code, null);
        const rep = readSignoffRun(job, run);
        assert.equal(rep.status, "failed");
        assert.match(rep.summary, /^DRC with KLayout: KLayout did not finish within the 0\.3-second limit, so there is no result\.$/);
        assert.match(rep.fix ?? "", /signoff --timeout <minutes>/);
      }
    } finally {
      saved.tools === undefined ? delete process.env.LATCHWORKS_SIGNOFF_TOOLS : (process.env.LATCHWORKS_SIGNOFF_TOOLS = saved.tools);
      saved.klayout === undefined ? delete process.env.LATCHWORKS_KLAYOUT : (process.env.LATCHWORKS_KLAYOUT = saved.klayout);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deck whose inputs are those of an earlier finished run is not run again; any changed input runs it, and a failed run is never kept", { skip: process.platform === "win32" ? "the stand-in tool is a shell script" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-reuse-"));
  const saved = { magic: process.env.LATCHWORKS_MAGIC, cache: process.env.LATCHWORKS_SIGNOFF_CACHE };
  try {
    const count = join(root, "count.txt");
    const fake = join(root, "fake-magic");
    const stand = (body: string) => {
      writeFileSync(fake, `#!/bin/sh\necho run >> '${count}'\n${body}\n`);
      chmodSync(fake, 0o755);
    };
    stand("cat in.gds > out.txt");
    const tech = join(root, "tech");
    mkdirSync(join(tech, "magic"), { recursive: true });
    writeFileSync(join(tech, "magic", "rules.tech"), "a");
    process.env.LATCHWORKS_MAGIC = fake;
    process.env.LATCHWORKS_SIGNOFF_CACHE = join(root, "cache");
    const job = (gds: string, args = ["{tech}/magic/rules.tech"]) => ({ check: "drc-magic", pdkId: "p", title: "DRC with Magic", files: [{ name: "in.gds", base64: Buffer.from(gds).toString("base64") }], steps: [{ tool: "magic", args }], outputs: ["out.txt"] }) as unknown as SignoffJob;
    const runs = () => (readFileSync(count, "utf8").match(/run/g) ?? []).length;
    const first = runSignoffJob(job("one"), { techDir: tech, path: "" });
    assert.equal(first.outputs["out.txt"], "one");
    assert.equal(first.reused, undefined);
    const again = await runSignoffJobAsync(job("one"), { techDir: tech, path: "" });
    assert.equal(runs(), 1, "the same inputs are not run again");
    assert.deepEqual(again.outputs, first.outputs);
    assert.ok(again.reused && !Number.isNaN(Date.parse(again.reused.at)));
    const rep = readSignoffRun(job("one"), again);
    assert.deepEqual(rep.reused, again.reused);
    assert.match(rep.summary, /\(not run again: same inputs as the run of \d{4}-\d\d-\d\d \d\d:\d\d\)\.$/);
    assert.equal(runSignoffJob(job("one"), { techDir: tech, path: "", cache: false }).reused, undefined);
    assert.equal(runs(), 2, "cache: false runs the deck");
    runSignoffJob(job("two"), { techDir: tech, path: "" });
    assert.equal(runs(), 3, "another GDS runs");
    runSignoffJob(job("two", ["-x", "{tech}/magic/rules.tech"]), { techDir: tech, path: "" });
    assert.equal(runs(), 4, "other arguments run");
    writeFileSync(join(tech, "magic", "rules.tech"), "b");
    runSignoffJob(job("two"), { techDir: tech, path: "" });
    assert.equal(runs(), 5, "another deck runs");
    runSignoffJob(job("two"), { techDir: tech, path: "" });
    assert.equal(runs(), 5);
    stand("echo changed > out.txt\nexit 1");
    for (let i = 0; i < 2; i++) assert.equal(runSignoffJob(job("two"), { techDir: tech, path: "" }).steps[0].code, 1);
    assert.equal(runs(), 7, "another program runs, and a run that failed is not kept");
    process.env.LATCHWORKS_SIGNOFF_CACHE = "off";
    stand("cat in.gds > out.txt");
    runSignoffJob(job("three"), { techDir: tech, path: "" });
    runSignoffJob(job("three"), { techDir: tech, path: "" });
    assert.equal(runs(), 9, "LATCHWORKS_SIGNOFF_CACHE=off runs every deck");
  } finally {
    saved.magic === undefined ? delete process.env.LATCHWORKS_MAGIC : (process.env.LATCHWORKS_MAGIC = saved.magic);
    process.env.LATCHWORKS_SIGNOFF_CACHE = saved.cache;
    rmSync(root, { recursive: true, force: true });
  }
});

test("from a tech folder with a space in its path, Magic and Netgen get a link without one", { skip: process.platform === "win32" ? "the stand-in tools are shell scripts" : false }, () => {
  const root = mkdtempSync(join(tmpdir(), "latchworks-spaced-"));
  try {
    for (const t of ["magic", "klayout"]) {
      mkdirSync(join(root, "tools", t), { recursive: true });
      writeFileSync(join(root, "tools", t, t), `#!/bin/sh\necho "$*|$PDK_ROOT" > ${t}.txt\n[ -f "$4" ] && cat "$4" >> ${t}.txt\nexit 0\n`);
      chmodSync(join(root, "tools", t, t), 0o755);
      writeFileSync(join(root, "tools", t, "tool.json"), JSON.stringify({ tool: t, version: "1", program: t }));
    }
    const tech = join(root, "my cache", "tech");
    mkdirSync(tech, { recursive: true });
    writeFileSync(join(tech, "x.magicrc"), "rc\n");
    const job = {
      check: "drc-magic", pdkId: "p", title: "DRC with Magic", files: [],
      steps: [{ tool: "magic", args: ["-dnull", "-noconsole", "-rcfile", "{tech}/x.magicrc", "drc.tcl"], env: { PDK_ROOT: "{tech}" } }, { tool: "klayout", args: ["{tech}/deck.drc"] }],
      outputs: ["magic.txt", "klayout.txt"],
    } as unknown as SignoffJob;
    withEnv({ LATCHWORKS_SIGNOFF_TOOLS: join(root, "tools"), LATCHWORKS_MAGIC: undefined, LATCHWORKS_KLAYOUT: undefined }, () => {
      const run = runSignoffJob(job, { techDir: tech, path: "" });
      // Magic reads the tech files through `tech` in its own folder; KLayout keeps the full path.
      assert.equal(run.outputs["magic.txt"], "-dnull -noconsole -rcfile tech/x.magicrc drc.tcl|tech\nrc\n");
      assert.equal(run.outputs["klayout.txt"], `${tech}/deck.drc|\n`);
    });
    assert.equal(readFileSync(join(tech, "x.magicrc"), "utf8"), "rc\n", "the tech folder is left alone");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
