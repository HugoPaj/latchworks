// The MCP server shipped inside the desktop app as one executable: the client configs that
// start it through the app (`latchworks mcp ...`), and how core/ finds ngspice and the PDKs in the app's resources folder.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { findNgspice } from "../core/ngspice.ts";
import { listPdkIds, loadPdk, pdksDir, pluginPath, resourcesRoot } from "../core/pdk-node.ts";
import { buildMcpConfigs, mcpServerArgs, mcpServerCommand, MCP_CLIENTS, plainLauncherPath, shellQuote, trimTrailingSeparators, windowsQuote, windowsShellNote } from "../app/src/ui/agent-brief.ts";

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
