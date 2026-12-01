// Proves an MCP server executable works where it is installed: for every PDK it starts the
// server on a fresh project folder, speaks MCP over stdio (initialize, tools/list), inserts a
// template and simulates it. CI runs it against the copy inside each installed app. The setup
// cache is hidden from the server, so it must bring its own ngspice and PDK data.
//
//   node tools/mcp-smoke.ts [--signoff] <executable> [args before --project...]
//
// Agent configs start the server through the app, so CI checks that way in too:
//   node tools/mcp-smoke.ts /usr/bin/latchworks mcp

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// --signoff: also run every PDK's foundry decks through the server (generate_and_verify_layout).
const signoff = process.argv.includes("--signoff");
const [command, ...pre] = process.argv.slice(2).filter((a) => a !== "--signoff");
if (!command) {
  console.error("Usage: node tools/mcp-smoke.ts <executable> [args], for example: node tools/mcp-smoke.ts /usr/bin/latchworks mcp");
  process.exit(2);
}
const dir = mkdtempSync(join(tmpdir(), "latchworks-mcp-smoke-"));
// An empty cache: the server must use what it was installed with.
const env = { ...process.env, LATCHWORKS_CACHE: join(dir, "no-cache") };

/** Starts the server on a new project for `pdk` (or the default); returns an MCP caller. */
function start(pdk?: string) {
  const args = [...pre, "--project", join(dir, pdk ?? "default"), ...(pdk ? ["--pdk", pdk] : [])];
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], env, windowsHide: true });
  const waiting = new Map<number, (m: any) => void>();
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) {
        try {
          const m = JSON.parse(line);
          waiting.get(m.id)?.(m);
        } catch {
          // Ignore non-JSON diagnostic lines from the child process.
        }
      }
    }
  });
  let id = 0;
  const call = (method: string, params: unknown): Promise<any> =>
    new Promise((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => reject(new Error(`${method}: no answer within 120 s`)), 120_000);
      waiting.set(n, (m) => (clearTimeout(timer), m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    });
  const tool = async (name: string, a: unknown) => {
    const r = await call("tools/call", { name, arguments: a });
    if (r.isError) throw new Error(`${name}: ${r.content?.[0]?.text}`);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  const stop = async () => {
    child.stdin.end();
    if (child.exitCode === null) await new Promise((r) => child.once("exit", r));
  };
  return { call, tool, stop, notify: (method: string) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n") };
}

let code = 0;
try {
  const first = start();
  const init = await first.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "latchworks-mcp-smoke", version: "0" } });
  first.notify("notifications/initialized");
  const { tools } = await first.call("tools/list", {});
  const ids = (await first.tool("list_pdks", {})).pdks.map((p: { id: string }) => p.id) as string[];
  await first.stop();
  console.log(`${init.serverInfo.name} ${init.serverInfo.version}: ${tools.length} tools, PDKs ${ids.join(", ")}`);
  for (const pdk of ids) {
    const s = start(pdk);
    try {
      await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "latchworks-mcp-smoke", version: "0" } });
      await s.tool("patch_schematic", { ops: [{ op: "insert_template", templateId: "miller_opamp", mode: "replace" }] });
      const sim = await s.tool("run_sim", {});
      const failing = (sim.measurements as { name: string; pass?: boolean }[]).filter((m) => m.pass === false).map((m) => m.name);
      console.log(`${pdk}: ${sim.engine} ${sim.analyses.join("+")} in ${sim.seconds} s, ${sim.measurements.length} specs${failing.length ? `, failing ${failing.join(", ")}` : ", all pass"}`);
      if (signoff) {
        // The foundry decks through the server, with the sign-off programs it was installed with.
        const lay = await s.tool("generate_and_verify_layout", { signoff: true });
        const runs = (lay.signoff ?? []) as { check: string; status: string; clean: boolean; summary: string }[];
        for (const r of runs) console.log(`${pdk}: ${r.check}: ${r.status}${r.status === "ran" ? (r.clean ? ", clean" : ", findings") : ""}: ${r.summary}`);
        const notRun = runs.filter((r) => r.status !== "ran");
        if (!runs.length || notRun.length) throw new Error(`${pdk}: the decks did not run (${notRun.map((r) => `${r.check}: ${r.summary}`).join("; ") || "none declared"})`);
      }
    } finally {
      await s.stop();
    }
  }
} catch (e) {
  console.error(`MCP smoke test failed: ${(e as Error).message}`);
  code = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
