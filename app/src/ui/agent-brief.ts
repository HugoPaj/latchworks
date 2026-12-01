// Handing the design to an AI agent: ready-to-paste MCP client configs for the Latchworks
// MCP server, and a compact Markdown context packet ("brief") describing what is wrong with
// the open cell. Pure functions only, so the app, the CLI and the tests share them.

import type { Issue } from "../../../core/model/checks.ts";

// ---------- MCP client configs ----------

export type McpClient = "claude-code" | "claude-desktop" | "codex" | "cursor" | "antigravity";
export type McpMode = "project" | "session";

export interface McpConfigOptions {
  /**
   * The desktop app's own program (or its AppImage file), which runs the MCP server it ships
   * as `<executable> mcp ...`. When set, no checkout or Node is needed.
   */
  executable?: string | null;
  /** Folder of the Latchworks checkout (holds tools/mcp-server.ts); used without `executable`. */
  repoPath?: string;
  /** Project folder for headless mode. */
  projectDir?: string | null;
  /** Live session link (ws://relay#room.key) for live-peer mode. */
  sessionLink?: string | null;
  mode: McpMode;
  /** Name the agent shows to the other people in the session. */
  agentName?: string;
}

export interface McpConfig {
  client: McpClient;
  label: string;
  /** Where the snippet goes. */
  where: string;
  language: "shell" | "json" | "toml";
  snippet: string;
  /** Equivalent one-line CLI, when the client has one. */
  cli?: string;
  /** What to watch for when pasting the one-liner, when a path needs a particular shell. */
  note?: string;
}

export const MCP_CLIENTS: { id: McpClient; label: string }[] = [
  { id: "claude-code", label: "Claude Code" },
  { id: "claude-desktop", label: "Claude Desktop" },
  { id: "codex", label: "Codex" },
  { id: "cursor", label: "Cursor" },
  { id: "antigravity", label: "Antigravity" },
];

export const REPO_PLACEHOLDER = "/path/to/latchworks";
export const PROJECT_PLACEHOLDER = "/path/to/project";
export const SESSION_PLACEHOLDER = "ws://relay.example.com#ROOM.KEY";
export const DEFAULT_AGENT_NAME = "AI agent";

const joinPath = (dir: string, rel: string) => `${dir.replace(/[\\/]+$/, "")}/${rel}`;

/** The subcommand of the desktop app that runs its MCP server: `latchworks mcp --project <dir>`. */
export const MCP_SUBCOMMAND = "mcp";

/** Drops the `\\?\` prefix Windows may put on the app's path; shells and JSON configs want the plain one. */
export function plainLauncherPath(path: string): string {
  return path.trim().replace(/^\\\\\?\\/, "");
}

/**
 * A folder path without trailing separators (`C:\\ota\\` → `C:\\ota`): a backslash before the
 * closing quote would swallow it on Windows. A bare root (`/`, `C:\\`) is kept.
 */
export function trimTrailingSeparators(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed === "" || /^[A-Za-z]:$/.test(trimmed) ? path : trimmed;
}

/** The program MCP clients start and its arguments. */
export function mcpServerCommand(opts: McpConfigOptions): { command: string; args: string[] } {
  const exe = plainLauncherPath(opts.executable ?? "");
  return { command: exe || "node", args: mcpServerArgs(opts) };
}

/**
 * The arguments the MCP server is started with: `mcp` (the app's subcommand) or the script
 * (when run by `node` from a checkout), then the mode flags.
 */
export function mcpServerArgs(opts: McpConfigOptions): string[] {
  const args = opts.executable?.trim() ? [MCP_SUBCOMMAND] : [joinPath(opts.repoPath?.trim() || REPO_PLACEHOLDER, "tools/mcp-server.ts")];
  if (opts.mode === "session") {
    args.push("--session", opts.sessionLink?.trim() || SESSION_PLACEHOLDER, "--name", opts.agentName?.trim() || DEFAULT_AGENT_NAME);
  } else {
    args.push("--project", trimTrailingSeparators(opts.projectDir?.trim() || PROJECT_PLACEHOLDER));
  }
  return args;
}

/** POSIX shell quoting: bare when safe, otherwise single quotes. */
export function shellQuote(arg: string): string {
  if (arg !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Quoting that both cmd.exe and PowerShell accept: bare when safe, otherwise double quotes.
 * A trailing backslash is doubled so it does not escape the closing quote. Neither shell
 * leaves every character alone inside double quotes; see `windowsShellNote`.
 */
export function windowsQuote(arg: string): string {
  if (arg !== "" && /^[A-Za-z0-9_@+=:,./\\-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * Which Windows shell a one-liner with these arguments is safe in. Inside double quotes cmd
 * still expands `%NAME%` and PowerShell still expands `$name` and backticks and ends the string at `\"`; no quoting works
 * in both, so the user is told which shell to paste into (or to use the config file).
 */
export function windowsShellNote(args: string[]): string | undefined {
  const percent = args.some((a) => a.includes("%"));
  const dollar = args.some((a) => /[$`"]/.test(a));
  if (percent && dollar) return "This line contains % and also $, a backtick or a quote, which cmd and PowerShell each rewrite. Do not paste it; rename the folder or agent, or add the server through your agent's config file instead.";
  if (percent) return "This line contains %, which cmd would expand. Paste it into PowerShell, not cmd.";
  if (dollar) return "This line contains $, a backtick or a quote, which PowerShell would rewrite. Paste it into cmd, not PowerShell.";
  return undefined;
}

const tomlString = (s: string) => JSON.stringify(s);

function mcpServersJson(command: string, args: string[]): string {
  return JSON.stringify({ mcpServers: { latchworks: { command, args } } }, null, 2);
}

export function buildMcpConfigs(opts: McpConfigOptions): McpConfig[] {
  const { command, args } = mcpServerCommand(opts);
  // The app's .exe means the user is on Windows, where the shell is cmd or PowerShell.
  const windows = /\.exe$/i.test(command);
  const line = [command, ...args].map(windows ? windowsQuote : shellQuote).join(" ");
  const note = windows ? windowsShellNote([command, ...args]) : undefined;
  const json = mcpServersJson(command, args);
  return [
    {
      client: "claude-code",
      label: "Claude Code",
      where: "Run in a terminal (add --scope project to share it via .mcp.json)",
      language: "shell",
      snippet: `claude mcp add latchworks -- ${line}`,
      cli: `claude mcp add latchworks -- ${line}`,
      note,
    },
    {
      client: "claude-desktop",
      label: "Claude Desktop",
      where: "claude_desktop_config.json (Settings → Developer → Edit Config)",
      language: "json",
      snippet: json,
    },
    {
      client: "codex",
      label: "Codex",
      where: "~/.codex/config.toml",
      language: "toml",
      snippet: `[mcp_servers.latchworks]\ncommand = ${tomlString(command)}\nargs = [${args.map(tomlString).join(", ")}]\n`,
      cli: `codex mcp add latchworks -- ${line}`,
      note,
    },
    {
      client: "cursor",
      label: "Cursor",
      where: ".cursor/mcp.json in your workspace (or ~/.cursor/mcp.json)",
      language: "json",
      snippet: json,
    },
    {
      client: "antigravity",
      label: "Antigravity",
      where: "mcp_config.json (Agent panel → MCP Servers → Manage → View raw config)",
      language: "json",
      snippet: json,
    },
  ];
}

// ---------- one-step Claude Code setup ----------

/** What to ask the agent first, once it is connected. */
export const STARTER_PROMPT = "Use the latchworks tools to describe the open circuit.";

export interface SetupCommand {
  shell: "powershell" | "bash";
  /** "PowerShell", "Git Bash" or "Terminal". */
  label: string;
  command: string;
  /** When this shell would rewrite part of the line. */
  note?: string;
}

/**
 * The one line that connects Claude Code to Latchworks, for each shell the user may paste it
 * into. User scope, so it works from whatever folder Claude Code is started in. The server
 * edits the project live while the app has it open, and the folder otherwise.
 */
export function claudeCodeSetup(opts: { executable?: string | null; repoPath?: string; projectDir?: string | null }): SetupCommand[] {
  const { command, args } = mcpServerCommand({ ...opts, mode: "project" });
  const head = "claude mcp add --scope user latchworks --";
  const bash = { shell: "bash" as const, label: "Terminal", command: `${head} ${[command, ...args].map(shellQuote).join(" ")}` };
  const windows = /\.exe$/i.test(command) || [command, ...args].some((a) => /^[A-Za-z]:\\/.test(a));
  if (!windows) return [bash];
  const all = [command, ...args];
  return [
    {
      shell: "powershell",
      label: "PowerShell",
      command: `${head} ${all.map(windowsQuote).join(" ")}`,
      ...(all.some((a) => /[$`"]/.test(a)) ? { note: "A path here contains $, a backtick or a quote, which PowerShell would rewrite. Use the Git Bash line instead." } : {}),
    },
    { ...bash, label: "Git Bash" },
  ];
}

// ---------- the context packet ----------

export type BriefTask = "fix-specs" | "optimize" | "soa-tapeout" | "layout-pex" | "general";

export const BRIEF_TASKS: { id: BriefTask; label: string }[] = [
  { id: "fix-specs", label: "Fix failing specs" },
  { id: "optimize", label: "Optimize sizing" },
  { id: "soa-tapeout", label: "SOA & tapeout review" },
  { id: "layout-pex", label: "Layout & post-layout PEX" },
  { id: "general", label: "General debug" },
];

export interface BriefDevice {
  name: string;
  /** PDK device or part kind, e.g. "sky130_fd_pr__nfet_01v8" or "res". */
  device: string;
  params?: Record<string, number | string>;
}

export interface BriefSpec {
  name: string;
  status: "pass" | "fail" | "none" | "unknown";
  /** Already formatted, e.g. "≥ 60 dB". */
  limits?: string;
  /** Worst run: formatted value and the condition it was found at. */
  worst?: { value: string; at: string } | null;
  cpk?: number | null;
  /** Typical value, formatted. */
  typ?: string | null;
}

export interface BriefOp {
  path: string;
  device?: string;
  region?: "cutoff" | "subthreshold" | "triode" | "saturation";
  values?: [string, number][];
}

export interface BriefDrc {
  rule: string;
  layer: string;
  message: string;
}

export interface BriefLvs {
  clean: boolean;
  /** "incomplete": the laid-out devices match, but parts inside the cell have no layout. */
  verdict?: "clean" | "incomplete" | "mismatch";
  /** Parts inside the cell with no layout, with what to do. */
  noLayout?: { id: string; what: string; fix: string }[];
  summary: string;
  missing?: number;
  extra?: number;
  params?: number;
  nets?: number;
  details?: string[];
}

export interface BriefInclude {
  checks: boolean;
  specs: boolean;
  op: boolean;
  drc: boolean;
}

export interface AgentBriefInput {
  task: BriefTask;
  project?: string;
  cell: string;
  pdk: string;
  corner?: string;
  temperature?: number;
  devices?: BriefDevice[];
  checks?: Pick<Issue, "severity" | "title" | "fix" | "parts">[];
  specs?: BriefSpec[];
  op?: BriefOp[];
  /** True when the operating point is older than the drawing. */
  opStale?: boolean;
  drc?: BriefDrc[];
  lvs?: BriefLvs | null;
  include?: Partial<BriefInclude>;
  /** Items listed per section before "… and N more". */
  maxItems?: number;
  /** Live session link, when the agent should join as a peer. */
  sessionLink?: string | null;
}

const TASK_PROMPT: Record<BriefTask, string> = {
  "fix-specs":
    "Make every failing spec pass at its worst corner without breaking the passing ones. Read the netlist and specs over MCP, change sizing/biasing in small steps, re-run the spec matrix after each change, and report before/after worst-case values and Cpk.",
  optimize:
    "Improve sizing toward the specs with margin (target Cpk ≥ 1.33). Use the gm/ID and optimizer tools, keep devices in saturation, minimise area and power, and justify each change with simulated numbers.",
  "soa-tapeout":
    "Review the design for tapeout: safe-operating-area and voltage-rating violations, devices outside saturation, floating nodes, EM/current density, and open DRC/LVS items. List each finding with severity and a concrete fix; apply only safe fixes.",
  "layout-pex":
    "Bring the layout to DRC- and LVS-clean, then extract parasitics and compare pre- vs post-layout specs. Fix routing/spacing issues first, then report which specs degrade after PEX and why.",
  general:
    "Diagnose what is wrong with this cell and propose the smallest set of changes that fixes it. Verify every claim with a simulation or check before reporting.",
};

const TASK_TITLE: Record<BriefTask, string> = Object.fromEntries(BRIEF_TASKS.map((t) => [t.id, t.label])) as Record<BriefTask, string>;

const OP_WARN = new Set(["cutoff", "triode"]);

function capped<T>(items: T[], max: number, line: (item: T) => string): string[] {
  const out = items.slice(0, max).map(line);
  if (items.length > max) out.push(`- … and ${items.length - max} more`);
  return out;
}

const fmtNum = (v: number) => (Math.abs(v) >= 1e4 || (v !== 0 && Math.abs(v) < 1e-3) ? v.toExponential(2) : String(Number(v.toPrecision(3))));

/** Devices whose operating region is a likely mistake for an analog cell. */
export function opWarnings(op: BriefOp[] = []): BriefOp[] {
  return op.filter((o) => o.region && OP_WARN.has(o.region));
}

export function buildAgentBrief(input: AgentBriefInput): string {
  const inc: BriefInclude = { checks: true, specs: true, op: true, drc: true, ...input.include };
  const max = Math.max(1, input.maxItems ?? 12);
  const L: string[] = [];
  const where = [input.project && `project **${input.project}**`, `cell **${input.cell}**`].filter(Boolean).join(", ");
  L.push(`# Latchworks brief: ${TASK_TITLE[input.task]}`);
  L.push("");
  const cond = [`PDK ${input.pdk}`, input.corner && `corner ${input.corner}`, input.temperature !== undefined && `${input.temperature} °C`].filter(Boolean).join(" · ");
  L.push(`${where[0].toUpperCase()}${where.slice(1)} · ${cond}`);

  const devices = input.devices ?? [];
  if (devices.length) {
    L.push("", `## Devices (${devices.length})`);
    L.push(
      ...capped(devices, max, (d) => {
        const p = Object.entries(d.params ?? {}).map(([k, v]) => `${k}=${typeof v === "number" ? fmtNum(v) : v}`).join(" ");
        return `- ${d.name}: ${d.device}${p ? ` (${p})` : ""}`;
      }),
    );
  }

  if (inc.checks && input.checks) {
    const errors = input.checks.filter((c) => c.severity === "error").length;
    L.push("", `## Design checks: ${input.checks.length ? `${errors} error${errors === 1 ? "" : "s"}, ${input.checks.length - errors} warning${input.checks.length - errors === 1 ? "" : "s"}` : "clean"}`);
    L.push(...capped(input.checks, max, (c) => `- [${c.severity}] ${c.title}${c.parts.length ? ` (${c.parts.join(", ")})` : ""} — ${c.fix}`));
  }

  if (inc.specs && input.specs) {
    const failing = input.specs.filter((s) => s.status === "fail");
    const passing = input.specs.filter((s) => s.status === "pass").length;
    L.push("", `## Specs: ${failing.length} failing, ${passing} passing of ${input.specs.length}`);
    L.push(
      ...capped(failing, max, (s) => {
        const bits = [s.limits && `limit ${s.limits}`, s.worst && `worst ${s.worst.value} at ${s.worst.at}`, s.typ && `typ ${s.typ}`, s.cpk !== undefined && s.cpk !== null && `Cpk ${s.cpk.toFixed(2)}`].filter(Boolean);
        return `- FAIL ${s.name}: ${bits.join("; ")}`;
      }),
    );
    const marginal = input.specs.filter((s) => s.status === "pass" && s.cpk !== undefined && s.cpk !== null && s.cpk < 1.33);
    if (marginal.length) L.push(...capped(marginal, max, (s) => `- marginal ${s.name}: Cpk ${s.cpk!.toFixed(2)}${s.limits ? ` vs ${s.limits}` : ""}`));
  }

  if (inc.op && input.op) {
    const warn = opWarnings(input.op);
    L.push("", `## Operating point${input.opStale ? " (stale: drawing changed since it was computed)" : ""}: ${warn.length ? `${warn.length} device${warn.length === 1 ? "" : "s"} out of saturation` : "all MOS devices in saturation/subthreshold"}`);
    L.push(
      ...capped(warn, max, (o) => {
        const vals = (o.values ?? []).filter(([k]) => /^(id|vgs|vds|vth|vov|vdsat|gm)$/i.test(k)).map(([k, v]) => `${k}=${fmtNum(v)}`).join(" ");
        return `- ${o.path}${o.device ? ` (${o.device})` : ""}: ${o.region}${vals ? ` — ${vals}` : ""}`;
      }),
    );
  }

  if (inc.drc && (input.drc || input.lvs)) {
    const drc = input.drc ?? [];
    const lvsWord = !input.lvs ? "not run" : input.lvs.clean ? "clean" : input.lvs.verdict === "incomplete" ? "incomplete (parts without layout)" : "mismatch";
    L.push("", `## Layout: DRC ${drc.length ? `${drc.length} violation${drc.length === 1 ? "" : "s"}` : input.drc ? "clean" : "not run"}; LVS ${lvsWord}`);
    L.push(...capped(drc, max, (v) => `- DRC ${v.rule} on ${v.layer}: ${v.message}`));
    if (input.lvs && !input.lvs.clean) {
      const lv = input.lvs;
      const counts = [lv.missing && `${lv.missing} missing in layout`, lv.extra && `${lv.extra} extra in layout`, lv.params && `${lv.params} parameter mismatches`, lv.nets && `${lv.nets} net mismatches`].filter(Boolean).join(", ");
      L.push(`- LVS: ${lv.summary}${counts ? ` (${counts})` : ""}`);
      L.push(...capped(lv.details ?? [], max, (d) => `  - ${d}`));
      L.push(...capped(lv.noLayout ?? [], max, (p) => `  - ${p.id} (${p.what}) has no layout: ${p.fix}`));
    }
  }

  L.push("", "## Task", TASK_PROMPT[input.task]);
  L.push(
    "",
    input.sessionLink
      ? `Work through the Latchworks MCP server joined to the live session (\`--session\`); your edits appear in the designer's editor with your own cursor and undo history.`
      : "Work through the Latchworks MCP server (`tools/mcp-server.ts`); see skills/latchworks-ic-design/SKILL.md for the workflow.",
  );
  return L.join("\n") + "\n";
}
