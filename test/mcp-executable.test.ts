// The MCP server shipped inside the desktop app as one executable: the client configs that
// start it through the app (`latchworks mcp ...`), how core/ finds ngspice and the PDKs in the app's
// resources folder, and (Node 26, after `npm run setup`) the built executable synthesising with the
// bundled Yosys in resources/yosys.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { findNgspice } from "../core/ngspice.ts";
import { listPdkIds, loadPdk, pdksDir, pluginPath, resourcesRoot } from "../core/pdk-node.ts";
import { buildMcpConfigs, claudeCodeSetup, mcpServerArgs, mcpServerCommand, MCP_CLIENTS, plainLauncherPath, shellQuote, STARTER_PROMPT, trimTrailingSeparators, windowsQuote, windowsShellNote } from "../app/src/ui/agent-brief.ts";
import { agentNameOf } from "../tools/mcp-server.ts";
import { bundledYosysInfo } from "../core/addons-node.ts";
import { writeProjectDir } from "../tools/cli.ts";
import { newProject } from "../tools/mcp-core.ts";

const DIR = "/home/me/My Designs/ota";
const LINK = "wss://relay.example.com#abcdefgh12.0123456789abcdefXYZ";

test("plainLauncherPath: the app's path as shells and config files want it", () => {
  assert.equal(plainLauncherPath("/usr/bin/latchworks"), "/usr/bin/latchworks");
  assert.equal(plainLauncherPath(" /home/me/Apps/Latchworks_0.1.0_amd64.AppImage\n"), "/home/me/Apps/Latchworks_0.1.0_amd64.AppImage");
  assert.equal(plainLauncherPath("\\\\?\\C:\\Users\\Ada Lovelace\\AppData\\Local\\Latchworks\\latchworks.exe"), "C:\\Users\\Ada Lovelace\\AppData\\Local\\Latchworks\\latchworks.exe");
  assert.equal(plainLauncherPath(""), "");
});

test("buildMcpConfigs: with the app's launcher every client starts `<app> mcp`, no node or checkout", () => {
  for (const exe of ["/usr/bin/latchworks", "/Applications/Latchworks.app/Contents/MacOS/latchworks", "/home/me/Apps/Latchworks.AppImage"]) {
    for (const mode of ["project", "session"] as const) {
      const opts = { executable: exe, repoPath: "/old/checkout", projectDir: DIR, sessionLink: LINK, mode, agentName: "Claude" };
      const flags = mode === "project" ? ["mcp", "--project", DIR] : ["mcp", "--session", LINK, "--name", "Claude"];
      assert.deepEqual(mcpServerCommand(opts), { command: exe, args: flags });
      const configs = buildMcpConfigs(opts);
      assert.deepEqual(configs.map((c) => c.client), MCP_CLIENTS.map((c) => c.id));
      for (const c of configs) {
        assert.ok(!c.snippet.includes("mcp-server.ts"), `${c.client} does not name the script`);
        assert.ok(!c.snippet.includes("/old/checkout"), `${c.client} ignores the checkout`);
        assert.ok(!c.snippet.includes("resources"), `${c.client} does not depend on where the server sits inside the app`);
        assert.equal(c.note, undefined);
        if (c.language === "json") assert.deepEqual(JSON.parse(c.snippet).mcpServers.latchworks, { command: exe, args: flags });
      }
      const codex = configs.find((c) => c.client === "codex")!;
      assert.ok(codex.snippet.startsWith(`[mcp_servers.latchworks]\ncommand = "${exe}"\n`));
      assert.deepEqual(JSON.parse(/^args = (\[.*\])$/m.exec(codex.snippet)![1]), flags);
      assert.ok(codex.cli!.startsWith(`codex mcp add latchworks -- ${exe} mcp `));
    }
    const cc = buildMcpConfigs({ executable: exe, projectDir: DIR + "/", mode: "project" }).find((c) => c.client === "claude-code")!;
    assert.equal(cc.snippet, `claude mcp add latchworks -- ${exe} mcp --project '${DIR}'`);
  }
});

test("buildMcpConfigs: a Windows launcher is quoted for cmd and PowerShell and escaped in JSON and TOML", () => {
  const exe = "C:\\Users\\Ada Lovelace\\AppData\\Local\\Latchworks\\latchworks.exe";
  const dir = "C:\\Users\\Ada Lovelace\\Documents\\ota";
  // The `\\?\` prefix and a trailing separator on the project folder are dropped.
  const configs = buildMcpConfigs({ executable: `\\\\?\\${exe}`, projectDir: `${dir}\\`, mode: "project" });
  const cc = configs.find((c) => c.client === "claude-code")!;
  assert.equal(cc.snippet, `claude mcp add latchworks -- "${exe}" mcp --project "${dir}"`);
  assert.equal(cc.note, undefined);
  assert.deepEqual(JSON.parse(configs.find((c) => c.client === "claude-desktop")!.snippet).mcpServers.latchworks, { command: exe, args: ["mcp", "--project", dir] });
  const codex = configs.find((c) => c.client === "codex")!.snippet;
  assert.equal(JSON.parse(/^command = (".*")$/m.exec(codex)![1]), exe);
});

test("trimTrailingSeparators: no separator is left before a closing quote, roots are kept", () => {
  assert.equal(trimTrailingSeparators("C:\\Users\\Ada Lovelace\\ota\\"), "C:\\Users\\Ada Lovelace\\ota");
  assert.equal(trimTrailingSeparators("C:\\ota\\\\"), "C:\\ota");
  assert.equal(trimTrailingSeparators("/home/me/ota//"), "/home/me/ota");
  assert.equal(trimTrailingSeparators("/home/me/ota"), "/home/me/ota");
  assert.equal(trimTrailingSeparators("C:\\"), "C:\\");
  assert.equal(trimTrailingSeparators("/"), "/");
  assert.deepEqual(mcpServerArgs({ executable: "C:\\L\\latchworks.exe", projectDir: "D:\\chips\\my ota\\", mode: "project" }), ["mcp", "--project", "D:\\chips\\my ota"]);
});

test("windowsQuote: bare when safe, double quotes otherwise, never a backslash escaping the closing quote", () => {
  assert.equal(windowsQuote("C:\\a\\b.exe"), "C:\\a\\b.exe");
  assert.equal(windowsQuote("C:\\"), "C:\\");
  assert.equal(windowsQuote("C:\\my chips"), '"C:\\my chips"');
  assert.equal(windowsQuote("C:\\my chips\\"), '"C:\\my chips\\\\"');
  assert.equal(windowsQuote('say "hi"'), '"say \\"hi\\""');
  assert.equal(windowsQuote(""), '""');
  // % is never left bare: cmd expands %NAME% wherever it stands.
  assert.equal(windowsQuote("C:\\100%\\ota"), '"C:\\100%\\ota"');
});

test("buildMcpConfigs: a Windows path that one shell would rewrite says which shell to paste into", () => {
  const exe = "C:\\Latchworks\\latchworks.exe";
  const oneLiners = (projectDir: string) => buildMcpConfigs({ executable: exe, projectDir, mode: "project" }).filter((c) => c.cli);
  for (const c of oneLiners("C:\\chips\\%TEMP%\\ota")) {
    assert.match(c.note!, /Paste it into PowerShell, not cmd\./, c.client);
    assert.ok(c.cli!.endsWith('--project "C:\\chips\\%TEMP%\\ota"'), c.client);
  }
  for (const c of oneLiners("C:\\chips\\$new\\ota")) assert.match(c.note!, /Paste it into cmd, not PowerShell\./, c.client);
  for (const c of oneLiners("C:\\chips\\%a%\\$b")) assert.match(c.note!, /Do not paste it; .*config file/, c.client);
  for (const c of oneLiners("C:\\chips\\ota")) assert.equal(c.note, undefined);
  assert.equal(windowsShellNote(["C:\\a b\\latchworks.exe", "mcp", "--project", "C:\\ota"]), undefined);
  // The JSON and TOML configs carry the path untouched and need no note.
  for (const c of buildMcpConfigs({ executable: exe, projectDir: "C:\\chips\\%TEMP%\\ota", mode: "project" }).filter((c) => !c.cli)) {
    assert.equal(c.note, undefined);
    assert.equal(JSON.parse(c.snippet).mcpServers.latchworks.args[2], "C:\\chips\\%TEMP%\\ota");
  }
  // POSIX shells get single quotes, which leave % and $ alone.
  const posix = buildMcpConfigs({ executable: "/usr/bin/latchworks", projectDir: "/home/me/$new/100%", mode: "project" }).find((c) => c.client === "claude-code")!;
  assert.equal(posix.snippet, "claude mcp add latchworks -- /usr/bin/latchworks mcp --project '/home/me/$new/100%'");
  assert.equal(posix.note, undefined);
});

test("buildMcpConfigs: the one-liner reaches the program intact through this platform's shells", () => {
  // A stand-in for `claude` that prints the arguments it was started with.
  const dir = mkdtempSync(join(tmpdir(), "latchworks-argv-"));
  const echo = join(dir, "argv.mjs");
  writeFileSync(echo, "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
  const win = process.platform === "win32";
  const exe = win ? "C:\\Users\\Ada Lovelace\\AppData\\Local\\Latchworks\\latchworks.exe" : "/opt/My Apps/Latchworks_0.1.0_amd64.AppImage";
  const quote = win ? windowsQuote : shellQuote;
  const shells: Record<string, (line: string) => ReturnType<typeof spawnSync>> = win
    ? {
        cmd: (line) => spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { windowsVerbatimArguments: true, encoding: "utf8" }),
        powershell: (line) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`& ${line}`, "utf16le").toString("base64")], { encoding: "utf8" }),
        pwsh: (line) => spawnSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`& ${line}`, "utf16le").toString("base64")], { encoding: "utf8" }),
      }
    : { sh: (line) => spawnSync("sh", ["-c", line], { encoding: "utf8" }) };
  const sep = win ? "\\" : "/";
  const base = win ? "C:\\Users\\Ada Lovelace\\My Chips" : "/home/ada/My Chips";
  // [project folder as entered, folder the server must receive, shells it is safe in (all when omitted)]
  const cases: [string, string, string[]?][] = [
    [`${base}${sep}ota`, `${base}${sep}ota`],
    [`${base}${sep}ota${sep}`, `${base}${sep}ota`],
    [`${base}${sep}(v2) & more${sep}ota`, `${base}${sep}(v2) & more${sep}ota`],
    ...(win
      ? ([
          [`${base}\\%TEMP%\\ota`, `${base}\\%TEMP%\\ota`, ["powershell", "pwsh"]],
          [`${base}\\$HOME\\ota`, `${base}\\$HOME\\ota`, ["cmd"]],
        ] as [string, string, string[]][])
      : ([[`${base}/$HOME/100%`, `${base}/$HOME/100%`]] as [string, string][])),
  ];
  let ran = 0;
  try {
    for (const [name, shell] of Object.entries(shells)) {
      for (const [entered, expected, only] of cases) {
        if (only && !only.includes(name)) continue;
        for (const mode of ["project", "session"] as const) {
          const cc = buildMcpConfigs({ executable: exe, projectDir: entered, sessionLink: LINK, mode, agentName: "Claude Code" }).find((c) => c.client === "claude-code")!;
          const line = cc.cli!.replace(/^claude mcp add latchworks/, `${quote(process.execPath)} ${quote(echo)}`);
          const r = shell(line);
          if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") continue; // this shell is not installed
          const flags = mode === "project" ? ["--project", expected] : ["--session", LINK, "--name", "Claude Code"];
          let got: string[] = [];
          try {
            got = JSON.parse(String(r.stdout));
          } catch {
            assert.fail(`${name} did not run: ${line}\n${r.stderr || r.error?.message}`);
          }
          assert.deepEqual(got.filter((a, i) => !(i === 0 && a === "--")), [exe, "mcp", ...flags], `${name}: ${line}`);
          ran++;
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(ran > 0, "at least one shell ran the one-liner");
});

test("claudeCodeSetup: one user-scoped line per shell; PowerShell and Git Bash on Windows", () => {
  const posix = claudeCodeSetup({ executable: "/opt/Latchworks.AppImage", projectDir: "/home/ada/My Chips/ota/" });
  assert.deepEqual(posix, [{ shell: "bash", label: "Terminal", command: "claude mcp add --scope user latchworks -- /opt/Latchworks.AppImage mcp --project '/home/ada/My Chips/ota'" }]);
  const exe = "C:\\Users\\Ada Lovelace\\AppData\\Local\\Latchworks\\latchworks.exe";
  const win = claudeCodeSetup({ executable: `\\\\?\\${exe}`, projectDir: "D:\\chips\\my ota\\" });
  assert.deepEqual(win.map((l) => l.label), ["PowerShell", "Git Bash"]);
  assert.equal(win[0].command, `claude mcp add --scope user latchworks -- "${exe}" mcp --project "D:\\chips\\my ota"`);
  assert.equal(win[1].command, `claude mcp add --scope user latchworks -- '${exe}' mcp --project 'D:\\chips\\my ota'`);
  assert.equal(win[0].note, undefined);
  assert.match(claudeCodeSetup({ executable: exe, projectDir: "C:\\$money\\ota" })[0].note!, /Git Bash/);
  assert.equal(STARTER_PROMPT, "Use the latchworks tools to describe the open circuit.");
});

test("claudeCodeSetup: each line reaches the program intact through the shells installed here", () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-argv-"));
  const echo = join(dir, "argv.mjs");
  writeFileSync(echo, "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
  const win = process.platform === "win32";
  const exe = win ? "C:\\Users\\Ada Lovelace\\AppData\\Local\\Latchworks\\latchworks.exe" : "/opt/My Apps/Latchworks.AppImage";
  const project = win ? "C:\\Users\\Ada Lovelace\\My Chips\\(v2) & more\\ota" : "/home/ada/My Chips/(v2) & more/$HOME/100%";
  const gitBash = ["C:\\Program Files\\Git\\bin\\bash.exe"].find((p) => win && existsSync(p));
  const run: Record<string, (line: string) => ReturnType<typeof spawnSync>> = {
    powershell: (line) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`& ${line}`, "utf16le").toString("base64")], { encoding: "utf8" }),
    pwsh: (line) => spawnSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`& ${line}`, "utf16le").toString("base64")], { encoding: "utf8" }),
    bash: (line) => spawnSync(gitBash ?? "sh", ["-c", line], { encoding: "utf8" }),
  };
  let ran = 0;
  try {
    for (const l of claudeCodeSetup({ executable: exe, projectDir: project })) {
      const quote = l.shell === "bash" ? shellQuote : windowsQuote;
      const line = l.command.replace(/^claude mcp add --scope user latchworks --/, `${quote(process.execPath.replaceAll("\\", "/"))} ${quote(echo.replaceAll("\\", "/"))}`);
      for (const name of l.shell === "bash" ? ["bash"] : ["powershell", "pwsh"]) {
        if (name === "bash" && win && !gitBash) continue;
        const r = run[name](line);
        if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") continue;
        let got: string[] = [];
        try {
          got = JSON.parse(String(r.stdout));
        } catch {
          assert.fail(`${name} did not run: ${line}\n${r.stderr || r.error?.message}`);
        }
        assert.deepEqual(got, [exe, "mcp", "--project", project], `${name}: ${line}`);
        ran++;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(ran > 0, "at least one shell ran a setup line");
});

test("agentNameOf: the agent is named after its MCP client", () => {
  assert.equal(agentNameOf({ name: "claude-code", version: "2.0.0" }), "Claude");
  assert.equal(agentNameOf({ name: "codex-mcp-client" }), "Codex");
  assert.equal(agentNameOf({ name: "cursor-vscode" }), "Cursor");
  assert.equal(agentNameOf({ name: "my-bot" }), "my-bot");
  assert.equal(agentNameOf(undefined), undefined);
});

test("buildMcpConfigs: without an executable (browser build) the checkout and node are used as before", () => {
  for (const executable of [undefined, null, "", "  "]) {
    const { command, args } = mcpServerCommand({ executable, repoPath: "/src/latchworks", projectDir: DIR, mode: "project" });
    assert.equal(command, "node");
    assert.deepEqual(args, ["/src/latchworks/tools/mcp-server.ts", "--project", DIR]);
  }
});

// ---------- resources layout (tools/bundle.ts) ----------

const saved = { res: process.env.LATCHWORKS_RESOURCES, ng: process.env.LATCHWORKS_NGSPICE };
const fake = mkdtempSync(join(tmpdir(), "latchworks-resources-"));
after(() => {
  if (saved.res === undefined) delete process.env.LATCHWORKS_RESOURCES;
  else process.env.LATCHWORKS_RESOURCES = saved.res;
  if (saved.ng === undefined) delete process.env.LATCHWORKS_NGSPICE;
  else process.env.LATCHWORKS_NGSPICE = saved.ng;
  rmSync(fake, { recursive: true, force: true });
});

test("resources mode: PDKs, model data, plug-ins and ngspice come from the app's resources folder", () => {
  delete process.env.LATCHWORKS_NGSPICE;
  delete process.env.LATCHWORKS_RESOURCES;
  const repoPdks = pdksDir();
  assert.equal(resourcesRoot(), null);
  assert.equal(repoPdks, resolve(import.meta.dirname, "..", "pdks"));

  // The layout tools/bundle.ts writes: pdks/<id>/pdk.json, pdk-data/<id>/{models,plugins}, ngspice/bin.
  const ihp = JSON.parse(readFileSync(join(repoPdks, "ihp-sg13g2", "pdk.json"), "utf8"));
  mkdirSync(join(fake, "pdks", "ihp-sg13g2"), { recursive: true });
  writeFileSync(join(fake, "pdks", "ihp-sg13g2", "pdk.json"), JSON.stringify(ihp));
  mkdirSync(join(fake, "ngspice", "bin"), { recursive: true });
  const exe = join(fake, "ngspice", "bin", process.platform === "win32" ? "ngspice_con.exe" : "ngspice");

  process.env.LATCHWORKS_RESOURCES = fake;
  assert.equal(resourcesRoot(), fake);
  assert.equal(pdksDir(), join(fake, "pdks"));
  assert.ok(listPdkIds().includes("ihp-sg13g2"));
  assert.ok(!listPdkIds().includes("sky130"), "only PDKs in the bundle are listed");
  const pdk = loadPdk("ihp-sg13g2");
  assert.equal(pdk.dataDir, join(fake, "pdk-data", "ihp-sg13g2"));
  const plugin = pdk.simulator.ngspice.plugins[0];
  assert.ok(plugin, "IHP has a compiled plug-in");
  assert.equal(pluginPath(pdk, plugin), join(fake, "pdk-data", "ihp-sg13g2", "plugins", `${plugin.id}.osdi`));

  assert.throws(() => findNgspice(), /bundled ngspice is missing.*Reinstall Latchworks/);
  writeFileSync(exe, "");
  assert.equal(findNgspice(), exe);
  process.env.LATCHWORKS_NGSPICE = "/opt/ngspice";
  assert.equal(findNgspice(), "/opt/ngspice", "an explicit ngspice still wins");

  delete process.env.LATCHWORKS_RESOURCES;
  delete process.env.LATCHWORKS_NGSPICE;
  assert.equal(pdksDir(), repoPdks, "a checkout is unaffected once the variable is gone");
  assert.notEqual(loadPdk("ihp-sg13g2").dataDir, join(fake, "pdk-data", "ihp-sg13g2"));
});

// ---------- the bundled Yosys inside the executable (tools/build-mcp.ts, tools/bundle.ts) ----------

// Node's single executable refuses import() of a file, which YoWASP's loader is: the executable
// must load it from resources/yosys anyway, and harden_digital_block must synthesise with it.
const seaSkip = (() => {
  if (Number(process.versions.node.split(".")[0]) < 26) return "building the executable needs Node 26";
  if (!existsSync(join(import.meta.dirname, "..", "app", "node_modules", "esbuild"))) return "esbuild is not installed (cd app && npm ci)";
  if (!bundledYosysInfo({ resources: null })) return "no bundled Yosys in the setup cache (npm run setup)";
  return false;
})();

test("the MCP executable synthesises with the Yosys in its resources folder, and harden_digital_block stamps its content hash", { skip: seaSkip, timeout: 600_000 }, async () => {
  const { buildMcpExecutable } = await import("../tools/build-mcp.ts");
  const res = mkdtempSync(join(tmpdir(), "latchworks-sea-"));
  try {
    const exe = await buildMcpExecutable(join(res, "mcp", process.platform === "win32" ? "latchworks-mcp.exe" : "latchworks-mcp"));
    const yosys = bundledYosysInfo({ resources: null })!;
    symlinkSync(yosys.dir, join(res, "yosys"), "junction");
    const env: NodeJS.ProcessEnv = { ...process.env, LATCHWORKS_RESOURCES: res, LATCHWORKS_ADDONS: join(res, "no-addons"), LATCHWORKS_CACHE: join(res, "no-cache") };
    delete env.LATCHWORKS_YOSYS;
    const self = spawnSync(exe, ["--selftest-yosys"], { env, encoding: "utf8", timeout: 300_000 });
    assert.equal(self.status, 0, self.stderr + self.stdout);
    const got = JSON.parse(self.stdout);
    assert.deepEqual([got.ok, got.source, got.dir, got.contentSha256, got.cells], [true, "bundled", join(res, "yosys"), yosys.contentSha256, 1]);

    // harden_digital_block over stdio, on SKY130's real cells when they are installed
    const sky = loadPdk("sky130");
    const cfg = sky.layout?.stdCells;
    if (!cfg || !existsSync(join(sky.dataDir, "tech", cfg.lef.cells))) return;
    mkdirSync(join(res, "pdks", "sky130"), { recursive: true });
    writeFileSync(join(res, "pdks", "sky130", "pdk.json"), readFileSync(join(sky.packageDir, "pdk.json")));
    mkdirSync(join(res, "pdk-data"), { recursive: true });
    symlinkSync(sky.dataDir, join(res, "pdk-data", "sky130"), "junction");
    const proj = join(res, "proj");
    mkdirSync(proj, { recursive: true });
    writeProjectDir(proj, newProject("sky130"));
    const verilog = "module ctr (input clk, input rst, input en, output reg [3:0] q);\n  always @(posedge clk) if (rst) q <= 4'd0; else if (en) q <= q + 4'd1;\nendmodule\n";
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "harden_digital_block", arguments: { verilog, top: "ctr", clockMHz: 50, utilization: 0.3, outDir: join(proj, "out") } } },
    ];
    const reply = await new Promise<{ result?: { content?: { text: string }[] } }>((ok, fail) => {
      const child = spawn(exe, ["--project", proj, "--no-app"], { env, stdio: ["pipe", "pipe", "pipe"] });
      let out = "", err = "";
      child.stderr.on("data", (d) => (err += d));
      child.stdout.on("data", (d) => {
        out += d;
        const m = out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).find((m) => m.id === 2);
        if (m) {
          child.kill();
          ok(m);
        }
      });
      child.on("exit", (code) => fail(new Error(`the server stopped (${code}) before answering: ${err}`)));
      for (const l of lines) child.stdin.write(JSON.stringify(l) + "\n");
    });
    const r = JSON.parse(reply.result!.content![0].text);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.engine, "Yosys 0.71.1284 (WebAssembly, bundled)");
    assert.equal(r.equivalence, "proven");
    const manifest = JSON.parse(readFileSync(join(proj, "out", "macro.json"), "utf8"));
    assert.equal(manifest.toolchain.yosysAddonSha256, yosys.contentSha256, "the bundled copy's content hash");
    assert.equal(manifest.toolchain.appVersion, JSON.parse(readFileSync(join(import.meta.dirname, "..", "app", "package.json"), "utf8")).version, "the app's version, as the desktop window stamps it");
  } finally {
    rmSync(res, { recursive: true, force: true });
  }
});
