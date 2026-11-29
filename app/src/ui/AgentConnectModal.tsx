// Connect an AI agent: MCP client configs (headless project or live session peer), the
// people and agents in the live session, and a compact design brief to paste into a chat.

import { useEffect, useMemo, useState } from "react";
import { bundledMcpServer, devCheckoutPath, hostLocalRelay } from "../bridge.ts";
import { collab, defaultRelay, useCollab } from "../collab/session.ts";
import { currentLayout, useLayout } from "../model/layout-store.ts";
import { formatValue, limitsText, summarise, unitOf } from "../model/specs.ts";
import { opView } from "../opstate.ts";
import { useSpecs } from "../specs-run.ts";
import { actions, derived, useApp } from "../store.ts";
import {
  BRIEF_TASKS,
  buildAgentBrief,
  buildMcpConfigs,
  claudeCodeSetup,
  DEFAULT_AGENT_NAME,
  STARTER_PROMPT,
  type AgentBriefInput,
  type BriefInclude,
  type BriefTask,
  type McpClient,
} from "./agent-brief.ts";

export type AgentTab = "connect" | "peers" | "brief";

const stored = (key: string, fallback: string) => {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
};
const keep = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private window */
  }
};

/** The tab the agent dialog opens on next; set by the quick "Ask AI" buttons. */
let nextTab: AgentTab | null = null;
let nextTask: BriefTask | null = null;

/** Open the agent dialog, optionally on a tab and task. */
export function openAgentModal(tab: AgentTab = "connect", task?: BriefTask) {
  nextTab = tab;
  nextTask = task ?? null;
  useApp.setState({ modal: "agent" });
}

export async function copyText(text: string, done: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    actions.toast(done);
    return true;
  } catch {
    actions.toast("Could not copy to the clipboard.");
    return false;
  }
}

/** Everything the brief needs, read from the open cell, its checks, specs, OP and layout. */
export function collectBriefInput(task: BriefTask, include?: Partial<BriefInclude>): AgentBriefInput | null {
  const d = derived();
  if (!d) return null;
  const { cell, env, issues } = d;
  const pdk = env.pdk;
  const devices = cell.parts
    .filter((p) => p.kind === "device" && p.device)
    .map((p) => ({ name: p.name, device: p.device!, params: { ...(p.params ?? {}), ...(p.paramExprs ?? {}) } }));

  const specsState = useSpecs.getState();
  const measurements = cell.specs?.measurements ?? [];
  const runs = specsState.cellId === cell.id ? specsState.runs : [];
  const cornerLabel = (id: string) => pdk.simulator.ngspice.corners[id]?.label ?? id;
  let specs: AgentBriefInput["specs"];
  if (measurements.length && runs.length) {
    const { rows } = summarise(measurements, runs);
    specs = measurements.map((m, i) => {
      const s = rows[i];
      const u = unitOf(m);
      return {
        name: m.name,
        status: s.status,
        limits: limitsText(m) || undefined,
        worst: s.worst ? { value: s.worst.value === null ? "no value" : formatValue(s.worst.value, u), at: s.worst.label } : null,
        typ: s.typ === null ? null : formatValue(s.typ, u),
        cpk: s.cpk,
      };
    });
  }

  const view = opView();
  const layout = currentLayout();
  const ls = useLayout.getState();
  const lvs = ls.lvs;
  return {
    task,
    project: env.project.name,
    cell: cell.name,
    pdk: `${pdk.manifest.name} ${pdk.version}`,
    corner: cornerLabel(env.project.corner),
    temperature: cell.sim?.temperature ?? pdk.simulator.ngspice.temperature.default,
    devices,
    checks: issues,
    specs,
    op: view?.all.map((o) => ({ path: o.path, device: o.device, region: o.region, values: o.values })),
    opStale: view?.stale,
    drc: layout && ls.drcAt ? ls.drc.map((v) => ({ rule: v.rule, layer: v.layer, message: v.message })) : undefined,
    lvs: lvs
      ? {
          clean: lvs.clean,
          verdict: lvs.verdict,
          noLayout: lvs.unlaid.chip.map((p) => ({ id: p.id, what: p.what, fix: p.fix })),
          summary: lvs.summary,
          missing: lvs.missingInLayout.length,
          extra: lvs.extraInLayout.length,
          params: lvs.paramMismatches.length,
          nets: lvs.netMismatches.length,
          details: lvs.netMismatches.map((n) => n.message),
        }
      : null,
    include,
    sessionLink: useCollab.getState().link || null,
  };
}

/** Copy the brief for a task straight to the clipboard (used by Checks and Specs). */
export function copyBrief(task: BriefTask, include?: Partial<BriefInclude>) {
  const input = collectBriefInput(task, include);
  if (!input) return actions.toast("Open a schematic first.");
  void copyText(buildAgentBrief(input), "Context packet copied. Paste it into your AI agent.");
}

// ---------- tabs ----------

/** A command or prompt with a Copy button beside it. */
function CopyLine({ text, label, done, testId }: { text: string; label: string; done: string; testId: string }) {
  return (
    <div className="copy-line">
      <pre className="log" data-agent={testId}>{text}</pre>
      <button className="primary small" aria-label={label} onClick={() => void copyText(text, done)}>Copy</button>
    </div>
  );
}

/** The one-step setup: a command for Claude Code, and what to ask it first. */
function QuickSetup({ executable, repo }: { executable: string | null; repo: string }) {
  const dir = useApp((s) => s.dir);
  const agents = useCollab((s) => s.agents);
  const agentLink = useCollab((s) => s.agentLink);
  const lines = useMemo(() => claudeCodeSetup({ executable, repoPath: repo, projectDir: dir }), [executable, repo, dir]);
  const [shell, setShell] = useState(() => stored("latchworks.agent.shell", lines[0].shell));
  const line = lines.find((l) => l.shell === shell) ?? lines[0];
  if (!dir) return <p className="field-note bad">Save this project to a folder first (or open one); the agent works on the project folder.</p>;
  return (
    <div className="agent-quick">
      <h4>1. Run this once in a terminal</h4>
      {lines.length > 1 && (
        <div className="seg" role="tablist" aria-label="Shell" style={{ width: "fit-content", marginBottom: 6 }}>
          {lines.map((l) => (
            <button key={l.shell} role="tab" className={line.shell === l.shell ? "on" : ""} onClick={() => (setShell(l.shell), keep("latchworks.agent.shell", l.shell))}>{l.label}</button>
          ))}
        </div>
      )}
      <CopyLine text={line.command} label="Copy the setup command" done="Command copied. Paste it into a terminal and press Enter." testId="setup-command" />
      {line.note && <p className="field-note bad" data-agent="shell-note">{line.note}</p>}
      <p className="muted small">Adds Latchworks to Claude Code for every folder (already added? run <code>claude mcp remove latchworks -s user</code> first).</p>
      <h4>2. Start Claude Code and ask it something</h4>
      <CopyLine text={STARTER_PROMPT} label="Copy the starter prompt" done="Prompt copied. Paste it into Claude Code." testId="starter-prompt" />
      <p className="muted small" data-agent="link-status">
        {agents.length
          ? `${agents.map((a) => a.name).join(", ")} ${agents.length === 1 ? "is" : "are"} connected: edits appear here as they are made, and Ctrl+Z undoes them.`
          : agentLink
            ? "While this window has the project open, the agent's edits appear here live and Ctrl+Z undoes them. With the app closed it works on the folder, and you see its changes when you open the project."
            : "This build cannot host agents live; the agent works on the folder and this window reloads it when it changes."}
      </p>
    </div>
  );
}

/** Remote collaboration through a relay: for people (or agents) on other computers. */
function RelaySetup({ executable, repo, agentName, setAgentName }: { executable: string | null; repo: string; agentName: string; setAgentName: (v: string) => void }) {
  const status = useCollab((s) => s.status);
  const link = useCollab((s) => s.link);
  const me = useCollab((s) => s.me);
  const project = useApp((s) => s.project);
  const [relay, setRelay] = useState(defaultRelay);
  const [error, setError] = useState("");
  const [hosting, setHosting] = useState(false);
  const sharing = status !== "off" && status !== "local";
  const start = (url = relay) => {
    setError("");
    try {
      collab.start(url, me.name === "Guest" ? "" : me.name);
      actions.toast("Live session started. Give the agent the config below.");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const host = async () => {
    setHosting(true);
    setError("");
    try {
      const url = await hostLocalRelay();
      setRelay(url);
      start(url);
    } catch (e) {
      setError((e as Error).message);
    }
    setHosting(false);
  };
  const config = buildMcpConfigs({ executable, repoPath: repo, sessionLink: link || null, mode: "session", agentName }).find((c) => c.client === "claude-code")!;
  return (
    <>
      <p className="muted small">For an agent on another computer: it joins a live session through a relay, like a person. On this computer you do not need this.</p>
      {!sharing ? (
        project ? (
          <div className="field">
            <span className="field-label">Relay</span>
            <span className="field-input">
              <button className="primary" disabled={hosting} onClick={() => void host()}>{hosting ? "Starting…" : "Host a relay on this computer"}</button>
            </span>
            <span className="field-input" style={{ marginTop: 6 }}>
              <input value={relay} spellCheck={false} placeholder="ws://192.168.1.20:5245" aria-label="Relay address" onChange={(e) => (setRelay(e.target.value), setError(""))} />
              <button className="ghost" disabled={!relay.trim()} onClick={() => start()}>Use this relay</button>
            </span>
            <span className={`field-note${error ? " bad" : ""}`}>{error || "Hosting starts a relay inside Latchworks that computers on your network can reach. Or enter one your lab runs (see the relay folder of the Latchworks source)."}</span>
          </div>
        ) : (
          <p className="field-note">Open a project first.</p>
        )
      ) : (
        <>
          <label className="field">
            <span className="field-label">Agent name</span>
            <span className="field-input">
              <input value={agentName} spellCheck={false} aria-label="Agent name" onChange={(e) => setAgentName(e.target.value)} />
            </span>
          </label>
          <CopyLine text={config.snippet} label="Copy the remote agent command" done="Command copied." testId="config" />
        </>
      )}
    </>
  );
}

function ConnectTab() {
  const [client, setClient] = useState<McpClient>("claude-desktop");
  const [repo, setRepo] = useState(() => stored("latchworks.agent.repo", ""));
  const [agentName, setAgentName] = useState(() => stored("latchworks.agent.name", DEFAULT_AGENT_NAME));
  const dir = useApp((s) => s.dir);
  // The desktop app ships the server as one executable; a browser build falls back to a checkout.
  const [executable, setExecutable] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void bundledMcpServer().then((path) => live && setExecutable(path));
    // A browser build runs beside a checkout: fill it in unless the user already chose one.
    void devCheckoutPath().then((path) => live && path && setRepo((current) => current || path));
    return () => {
      live = false;
    };
  }, []);
  const configs = useMemo(() => buildMcpConfigs({ executable, repoPath: repo, projectDir: dir, mode: "project" }).filter((c) => c.client !== "claude-code"), [executable, repo, dir]);
  const config = configs.find((c) => c.client === client) ?? configs[0];

  return (
    <>
      {!executable && (
        <label className="field">
          <span className="field-label">Latchworks checkout</span>
          <span className="field-input">
            <input value={repo} spellCheck={false} placeholder="/path/to/latchworks" aria-label="Latchworks checkout" onChange={(e) => (setRepo(e.target.value), keep("latchworks.agent.repo", e.target.value))} />
          </span>
          <span className="field-note">The folder holding tools/mcp-server.ts (Node 24 or later). The desktop app needs none of this: it ships the server.</span>
        </label>
      )}
      <QuickSetup executable={executable} repo={repo} />

      <details className="agent-more">
        <summary>Other agents (Claude Desktop, Codex, Cursor, Antigravity)</summary>
        <div className="seg" role="tablist" aria-label="MCP client" style={{ width: "fit-content", margin: "8px 0" }}>
          {configs.map((c) => (
            <button key={c.client} role="tab" className={config.client === c.client ? "on" : ""} onClick={() => setClient(c.client)}>{c.label}</button>
          ))}
        </div>
        <p className="muted small" style={{ margin: "0 0 4px" }}>{config.where}</p>
        <pre className="log" data-agent="other-config" style={{ maxHeight: 220, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{config.snippet}</pre>
        {config.cli && <p className="muted small">Or: <code>{config.cli}</code></p>}
        {config.note && <p className="field-note bad">{config.note}</p>}
        <div className="dialog-foot left">
          <button className="ghost" onClick={() => void copyText(config.snippet, `${config.label} config copied.`)}>Copy</button>
        </div>
      </details>

      <details className="agent-more">
        <summary>Advanced: an agent on another computer (live session through a relay)</summary>
        <RelaySetup executable={executable} repo={repo} agentName={agentName} setAgentName={(v) => (setAgentName(v), keep("latchworks.agent.name", v))} />
      </details>
    </>
  );
}

const ago = (at: number) => {
  const s = Math.round((Date.now() - at) / 1000);
  return s < 5 ? "just now" : s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

function PeersTab() {
  const status = useCollab((s) => s.status);
  const peers = useCollab((s) => s.peers);
  const me = useCollab((s) => s.me);
  const following = useCollab((s) => s.following);
  const changes = useCollab((s) => s.agentChanges);
  const cells = useApp((s) => s.project?.cells ?? []);
  const where = (cell: string) => cells.find((c) => c.id === cell)?.name ?? "";
  if (status === "off" && !changes.length) return <p className="muted">No agent is connected. Set one up on the Connect tab; it shows up here as soon as it connects to this project.</p>;
  return (
    <>
      <ul className="people-list">
        <li>
          <span className="peer-swatch" style={{ display: "inline-block", width: 10, height: 10, borderRadius: 5, background: me.color }} />
          <b>{me.name}</b> <span className="muted">you</span>
        </li>
        {peers.map((p) => {
          const last = changes.find((c) => c.name === p.name);
          return (
            <li key={p.id} data-agent="peer">
              <span className="peer-swatch" style={{ display: "inline-block", width: 10, height: 10, borderRadius: 5, background: p.color }} />
              <b>{p.name}</b>
              {p.agent && <span className="muted">AI agent</span>}
              {where(p.cell) && <span className="muted">in “{where(p.cell)}”</span>}
              {last && <span className="muted" data-agent="last-change">· {last.text} ({ago(last.at)})</span>}
              <span className="spacer" />
              <button className={`ghost small${following === p.id ? " on" : ""}`} aria-pressed={following === p.id} onClick={() => collab.follow(following === p.id ? null : p.id)}>
                {following === p.id ? "Unfollow" : "Follow"}
              </button>
            </li>
          );
        })}
        {peers.length === 0 && <li className="muted">No agent is connected right now.</li>}
      </ul>
      {changes.length > 0 && (
        <>
          <h4>Recent agent edits</h4>
          <ul className="people-list" data-agent="changes">
            {changes.slice(0, 8).map((c, i) => (
              <li key={i}>
                <span className="peer-swatch" style={{ display: "inline-block", width: 8, height: 8, borderRadius: 4, background: c.color }} />
                <b>{c.name}</b> <span>{c.text}</span> <span className="muted">{ago(c.at)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="muted small">{status === "local" ? "Agents on this computer work for you: Ctrl+Z undoes their edits too." : "In a session through a relay, each person's undo takes back only their own edits."} To review everything an agent changed, compare against a kept version.</p>
      <div className="dialog-foot left">
        <button className="ghost" onClick={() => useApp.setState({ modal: "compare" })}>Compare with a kept version…</button>
      </div>
    </>
  );
}

function BriefTab({ initialTask }: { initialTask: BriefTask }) {
  useApp((s) => s.project);
  useApp((s) => s.cellId);
  useSpecs((s) => s.runs);
  useLayout((s) => s.drc);
  useLayout((s) => s.lvs);
  const [task, setTask] = useState<BriefTask>(initialTask);
  const [include, setInclude] = useState<BriefInclude>({ checks: true, specs: true, op: true, drc: true });
  const input = collectBriefInput(task, include);
  if (!input) return <p className="muted">Open a schematic first.</p>;
  const text = buildAgentBrief(input);
  const box = (key: keyof BriefInclude, label: string) => (
    <label key={key} style={{ display: "inline-flex", alignItems: "center", gap: 4, marginRight: 12 }}>
      <input type="checkbox" checked={include[key]} onChange={(e) => setInclude({ ...include, [key]: e.target.checked })} /> {label}
    </label>
  );
  return (
    <>
      <div className="seg" role="tablist" aria-label="Task" style={{ width: "fit-content", marginBottom: 8, flexWrap: "wrap" }}>
        {BRIEF_TASKS.map((t) => (
          <button key={t.id} role="tab" className={task === t.id ? "on" : ""} onClick={() => setTask(t.id)}>{t.label}</button>
        ))}
      </div>
      <div className="small" style={{ marginBottom: 6 }}>
        {box("checks", "Checks")}
        {box("specs", "Specs")}
        {box("op", "OP warnings")}
        {box("drc", "DRC/LVS")}
      </div>
      <pre className="log" data-agent="brief" style={{ maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap" }}>{text}</pre>
      <div className="dialog-foot left">
        <button className="primary" onClick={() => void copyText(text, "Context packet copied. Paste it into your AI agent.")}>Copy context packet</button>
        <span className="muted small">{text.length} characters</span>
      </div>
    </>
  );
}

export function AgentConnectBody(props: { initialTab?: AgentTab; onClose?: () => void } = {}) {
  const [tab, setTab] = useState<AgentTab>(() => {
    const t = nextTab ?? props.initialTab ?? "connect";
    nextTab = null;
    return t;
  });
  const [task] = useState<BriefTask>(() => {
    const t = nextTask ?? "general";
    nextTask = null;
    return t;
  });
  const peers = useCollab((s) => s.peers.length);
  const close = () => (props.onClose ? props.onClose() : useApp.setState({ modal: null }));
  return (
    <div className="agent-connect">
      <div className="seg" role="tablist" aria-label="Agent" style={{ marginBottom: 10, width: "fit-content" }}>
        <button role="tab" className={tab === "connect" ? "on" : ""} onClick={() => setTab("connect")}>Connect MCP</button>
        <button role="tab" className={tab === "peers" ? "on" : ""} onClick={() => setTab("peers")}>Live peers{peers ? ` (${peers})` : ""}</button>
        <button role="tab" className={tab === "brief" ? "on" : ""} onClick={() => setTab("brief")}>Design brief</button>
      </div>
      {tab === "connect" && <ConnectTab />}
      {tab === "peers" && <PeersTab />}
      {tab === "brief" && <BriefTab initialTask={task} />}
      <div className="dialog-foot">
        <button className="ghost" onClick={close}>Close</button>
      </div>
    </div>
  );
}
