// Track 5B: MCP client configs and the AI context brief.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BRIEF_TASKS,
  buildAgentBrief,
  buildMcpConfigs,
  mcpServerArgs,
  MCP_CLIENTS,
  opWarnings,
  shellQuote,
  type AgentBriefInput,
} from "../app/src/ui/agent-brief.ts";

const REPO = "/home/me/latchworks";
const DIR = "/home/me/My Designs/ota";
const LINK = "wss://relay.example.com#abcdefgh12.0123456789abcdefXYZ";

test("buildMcpConfigs: one config per client, in both modes", () => {
  for (const mode of ["project", "session"] as const) {
    const configs = buildMcpConfigs({ repoPath: REPO, projectDir: DIR, sessionLink: LINK, mode, agentName: "Claude" });
    assert.deepEqual(configs.map((c) => c.client), MCP_CLIENTS.map((c) => c.id));
    for (const c of configs) assert.ok(c.snippet.includes(`${REPO}/tools/mcp-server.ts`), `${c.client} names the server`);
  }
});

test("buildMcpConfigs: project mode passes --project and no session flags", () => {
  const args = mcpServerArgs({ repoPath: REPO + "/", projectDir: DIR, mode: "project" });
  assert.deepEqual(args, [`${REPO}/tools/mcp-server.ts`, "--project", DIR]);
  const configs = buildMcpConfigs({ repoPath: REPO, projectDir: DIR, sessionLink: LINK, mode: "project" });
  for (const c of configs) {
    assert.ok(!c.snippet.includes("--session"), c.client);
    assert.ok(!c.snippet.includes("--name"), c.client);
  }
  const cc = configs.find((c) => c.client === "claude-code")!;
  assert.equal(cc.snippet, `claude mcp add latchworks -- node ${REPO}/tools/mcp-server.ts --project '${DIR}'`);
});

test("buildMcpConfigs: session mode passes --session <link> --name <agent>", () => {
  const configs = buildMcpConfigs({ repoPath: REPO, projectDir: DIR, sessionLink: LINK, mode: "session", agentName: "Claude's agent" });
  const expected = [`${REPO}/tools/mcp-server.ts`, "--session", LINK, "--name", "Claude's agent"];
  for (const c of configs) {
    assert.ok(!c.snippet.includes("--project"), c.client);
    if (c.language === "json") {
      const parsed = JSON.parse(c.snippet);
      assert.equal(parsed.mcpServers.latchworks.command, "node");
      assert.deepEqual(parsed.mcpServers.latchworks.args, expected);
    }
  }
  // The '#' of the link and the apostrophe must survive the shell.
  const cc = configs.find((c) => c.client === "claude-code")!;
  assert.ok(cc.snippet.includes(`'${LINK}'`));
  assert.ok(cc.snippet.includes(`'Claude'\\''s agent'`));
  const codex = configs.find((c) => c.client === "codex")!;
  assert.equal(codex.language, "toml");
  assert.ok(codex.snippet.startsWith("[mcp_servers.latchworks]\ncommand = \"node\"\n"));
  const argsLine = /^args = (\[.*\])$/m.exec(codex.snippet)![1];
  assert.deepEqual(JSON.parse(argsLine), expected);
  assert.ok(codex.cli!.startsWith("codex mcp add latchworks -- node "));
});

test("buildMcpConfigs: placeholders and default agent name when details are missing", () => {
  const s = mcpServerArgs({ mode: "session" });
  assert.equal(s[1], "--session");
  assert.match(s[2], /^ws/);
  assert.deepEqual(s.slice(3), ["--name", "AI agent"]);
  const p = mcpServerArgs({ mode: "project", projectDir: null });
  assert.equal(p[1], "--project");
  assert.ok(p[2].length > 0);
});

test("shellQuote", () => {
  assert.equal(shellQuote("/a/b.ts"), "/a/b.ts");
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.equal(shellQuote(""), "''");
});

const INPUT: AgentBriefInput = {
  task: "fix-specs",
  project: "demo",
  cell: "ota5t",
  pdk: "SKY130 1.0",
  corner: "Typical",
  temperature: 27,
  devices: [
    { name: "M1", device: "sky130_fd_pr__nfet_01v8", params: { w: 2, l: 0.15 } },
    { name: "M2", device: "sky130_fd_pr__pfet_01v8", params: { w: 4, l: 0.15 } },
  ],
  checks: [
    { severity: "error", title: "Gate of M3 is floating", fix: "Connect the gate to a net.", parts: ["p3"] },
    { severity: "warning", title: "M2 above its rated voltage", fix: "Use a 3.3 V device.", parts: ["p2"] },
  ],
  specs: [
    { name: "gain", status: "fail", limits: "≥ 60 dB", worst: { value: "52.1 dB", at: "SS 125 °C" }, cpk: 0.42, typ: "58 dB" },
    { name: "ugbw", status: "pass", limits: "≥ 10 MHz", worst: { value: "14 MHz", at: "SS" }, cpk: 1.1 },
    { name: "power", status: "pass", limits: "≤ 1 mW", cpk: 3 },
  ],
  op: [
    { path: "M1", device: "nfet", region: "saturation", values: [["id", 1e-5]] },
    { path: "M3", device: "nfet", region: "cutoff", values: [["vgs", 0.1], ["id", 1e-12]] },
    { path: "X1/M4", device: "pfet", region: "triode", values: [["vds", -0.02]] },
  ],
  drc: [{ rule: "spacing", layer: "met1", message: "met1 spacing 0.12 < 0.14 µm" }],
  lvs: { clean: false, summary: "1 device missing in layout", missing: 1, extra: 0, params: 0, nets: 1, details: ["net out is open"] },
};

test("buildAgentBrief: includes checks, failing specs, OP warnings and DRC/LVS", () => {
  const md = buildAgentBrief(INPUT);
  assert.match(md, /^# Latchworks brief: Fix failing specs/);
  assert.match(md, /cell \*\*ota5t\*\*/);
  assert.match(md, /PDK SKY130 1\.0 · corner Typical · 27 °C/);
  assert.match(md, /M1: sky130_fd_pr__nfet_01v8 \(w=2 l=0\.15\)/);
  assert.match(md, /Design checks: 1 error, 1 warning/);
  assert.match(md, /\[error\] Gate of M3 is floating \(p3\) — Connect the gate/);
  assert.match(md, /Specs: 1 failing, 2 passing of 3/);
  assert.match(md, /FAIL gain: limit ≥ 60 dB; worst 52\.1 dB at SS 125 °C; typ 58 dB; Cpk 0\.42/);
  assert.match(md, /marginal ugbw: Cpk 1\.10/);
  assert.ok(!md.includes("power"), "a comfortably passing spec is left out");
  assert.match(md, /2 devices out of saturation/);
  assert.match(md, /- M3 \(nfet\): cutoff — vgs=0\.1 id=1\.00e-12/);
  assert.match(md, /- X1\/M4 \(pfet\): triode/);
  assert.ok(!/- M1 \(nfet\)/.test(md), "saturated devices are not warnings");
  assert.match(md, /DRC 1 violation; LVS mismatch/);
  assert.match(md, /DRC spacing on met1/);
  assert.match(md, /LVS: 1 device missing in layout \(1 missing in layout, 1 net mismatches\)/);
  assert.match(md, /net out is open/);
  assert.match(md, /## Task\nMake every failing spec pass/);
});

test("buildAgentBrief: every task has its own prompt", () => {
  const prompts = new Set<string>();
  for (const t of BRIEF_TASKS) {
    const md = buildAgentBrief({ ...INPUT, task: t.id });
    assert.ok(md.startsWith(`# Latchworks brief: ${t.label}`), t.id);
    prompts.add(md.split("## Task\n")[1].split("\n")[0]);
  }
  assert.equal(prompts.size, BRIEF_TASKS.length);
});

test("buildAgentBrief: sections can be left out", () => {
  const md = buildAgentBrief({ ...INPUT, task: "general", include: { checks: false, specs: false, op: false, drc: false } });
  assert.ok(!md.includes("Design checks"));
  assert.ok(!md.includes("## Specs"));
  assert.ok(!md.includes("Operating point"));
  assert.ok(!md.includes("DRC"));
  assert.ok(md.includes("## Devices (2)"));
});

test("buildAgentBrief: stays compact on a big design", () => {
  const many = Array.from({ length: 400 }, (_, i) => i);
  const md = buildAgentBrief({
    ...INPUT,
    devices: many.map((i) => ({ name: `M${i}`, device: "nfet", params: { w: 1, l: 0.15 } })),
    checks: many.map((i) => ({ severity: "warning" as const, title: `Issue ${i}`, fix: "Fix it.", parts: [`p${i}`] })),
    op: many.map((i) => ({ path: `M${i}`, region: "triode" as const })),
    drc: many.map((i) => ({ rule: "width", layer: "poly", message: `too narrow ${i}` })),
  });
  assert.ok(md.length < 6000, `brief is ${md.length} characters`);
  assert.match(md, /… and 388 more/);
  assert.match(md, /Design checks: 0 errors, 400 warnings/);
});

test("buildAgentBrief: clean design, and the live-session hint", () => {
  const md = buildAgentBrief({ task: "layout-pex", cell: "inv", pdk: "GF180", checks: [], drc: [], lvs: { clean: true, summary: "LVS clean" }, sessionLink: LINK });
  assert.match(md, /Design checks: clean/);
  assert.match(md, /DRC clean; LVS clean/);
  assert.match(md, /--session/);
});

test("opWarnings keeps only cutoff and triode", () => {
  assert.deepEqual(opWarnings(INPUT.op).map((o) => o.path), ["M3", "X1/M4"]);
});
