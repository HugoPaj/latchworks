// Connect an AI agent: MCP client configs (headless project or live session peer), the
// people and agents in the live session, and a compact design brief to paste into a chat.

import { useEffect, useMemo, useState } from "react";
import { bundledMcpServer, devCheckoutPath } from "../bridge.ts";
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
  DEFAULT_AGENT_NAME,
  MCP_CLIENTS,
  type AgentBriefInput,
  type BriefInclude,
  type BriefTask,
  type McpClient,
  type McpMode,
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

function ConnectTab() {
  const status = useCollab((s) => s.status);
  const link = useCollab((s) => s.link);
  const me = useCollab((s) => s.me);
  const dir = useApp((s) => s.dir);
  const project = useApp((s) => s.project);
  const [mode, setMode] = useState<McpMode>(status !== "off" ? "session" : "project");
  const [client, setClient] = useState<McpClient>("claude-code");
  const [repo, setRepo] = useState(() => stored("latchworks.agent.repo", ""));
  const [agentName, setAgentName] = useState(() => stored("latchworks.agent.name", DEFAULT_AGENT_NAME));
  const [relay, setRelay] = useState(defaultRelay);
  const [error, setError] = useState("");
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
  const configs = useMemo(
    () => buildMcpConfigs({ executable, repoPath: repo, projectDir: dir, sessionLink: link || null, mode, agentName }),
    [executable, repo, dir, link, mode, agentName],
  );
  const config = configs.find((c) => c.client === client)!;

  const start = () => {
    setError("");
    try {
      collab.start(relay, me.name === "Guest" ? "" : me.name);
      actions.toast("Live session started. The AI agent can join it now.");
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <div className="seg" role="tablist" aria-label="Connection mode" style={{ width: "fit-content", marginBottom: 8 }}>
        <button role="tab" className={mode === "session" ? "on" : ""} onClick={() => setMode("session")}>Live peer</button>
        <button role="tab" className={mode === "project" ? "on" : ""} onClick={() => setMode("project")}>Project folder</button>
      </div>
      <p className="muted small" style={{ marginTop: 0 }}>
        {mode === "session"
          ? "The agent joins your live session like another person: you see its cursor and edits as they happen, and its undo history is separate from yours."
          : "The agent opens the saved project folder headlessly. Reopen the project here to see what it changed."}
      </p>

      {mode === "session" && status === "off" && (
        <div className="field">
          <span className="field-label">No live session is running</span>
          {project ? (
            <>
              <span className="field-input">
                <input value={relay} spellCheck={false} placeholder="wss://relay.example.com" aria-label="Relay address" onChange={(e) => (setRelay(e.target.value), setError(""))} />
                <button className="primary" disabled={!relay.trim()} onClick={start}>Start live session for AI peer</button>
              </span>
              <span className={`field-note${error ? " bad" : ""}`}>{error || "Starts a session on this relay so the agent can join with --session."}</span>
            </>
          ) : (
            <span className="field-note">Open a project first.</span>
          )}
        </div>
      )}
      {mode === "project" && !dir && <p className="field-note bad">This project has not been saved to a folder yet; save it first, or use live-peer mode.</p>}

      {executable ? (
        <p className="muted small" data-agent="executable">
          Starts the MCP server installed with Latchworks (<code>latchworks mcp</code>), so the agent needs no Node or source checkout. Copy the config below into your agent and restart it.
        </p>
      ) : (
        <label className="field">
          <span className="field-label">Latchworks checkout</span>
          <span className="field-input">
            <input value={repo} spellCheck={false} placeholder="/path/to/latchworks" aria-label="Latchworks checkout" onChange={(e) => (setRepo(e.target.value), keep("latchworks.agent.repo", e.target.value))} />
          </span>
          <span className="field-note">Enter the folder holding tools/mcp-server.ts (needs Node 24 or later), or use the desktop app, which ships the server ready to run.</span>
        </label>
      )}
      {mode === "session" && (
        <label className="field">
          <span className="field-label">Agent name</span>
          <span className="field-input">
            <input value={agentName} spellCheck={false} aria-label="Agent name" onChange={(e) => (setAgentName(e.target.value), keep("latchworks.agent.name", e.target.value))} />
          </span>
        </label>
      )}

      <div className="seg" role="tablist" aria-label="MCP client" style={{ width: "fit-content", margin: "8px 0" }}>
        {MCP_CLIENTS.map((c) => (
          <button key={c.id} role="tab" className={client === c.id ? "on" : ""} onClick={() => setClient(c.id)}>{c.label}</button>
        ))}
      </div>
      <p className="muted small" style={{ margin: "0 0 4px" }}>{config.where}</p>
      <pre className="log" data-agent="config" style={{ maxHeight: 220, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{config.snippet}</pre>
      {config.cli && config.cli !== config.snippet && <p className="muted small">Or: <code>{config.cli}</code></p>}
      {config.note && <p className="field-note bad" data-agent="shell-note">{config.note}</p>}
      <div className="dialog-foot left">
        <button className="primary" onClick={() => void copyText(config.snippet, `${config.label} config copied.`)}>Copy</button>
      </div>
    </>
  );
}

function PeersTab() {
  const status = useCollab((s) => s.status);
  const peers = useCollab((s) => s.peers);
  const me = useCollab((s) => s.me);
  const following = useCollab((s) => s.following);
  const cells = useApp((s) => s.project?.cells ?? []);
  const where = (cell: string) => cells.find((c) => c.id === cell)?.name ?? "";
  if (status === "off") return <p className="muted">No live session is running. Start one on the Connect tab, then have the agent join with <code>--session</code>.</p>;
  return (
    <>
      <ul className="people-list">
        <li>
          <span className="peer-swatch" style={{ display: "inline-block", width: 10, height: 10, borderRadius: 5, background: me.color }} />
          <b>{me.name}</b> <span className="muted">you</span>
        </li>
        {peers.map((p) => (
          <li key={p.id} data-agent="peer">
            <span className="peer-swatch" style={{ display: "inline-block", width: 10, height: 10, borderRadius: 5, background: p.color }} />
            <b>{p.name}</b>
            {where(p.cell) && <span className="muted">in “{where(p.cell)}”</span>}
            <span className="muted">· {p.tool}</span>
            <span className="spacer" />
            <button className={`ghost small${following === p.id ? " on" : ""}`} aria-pressed={following === p.id} onClick={() => collab.follow(following === p.id ? null : p.id)}>
              {following === p.id ? "Unfollow" : "Follow"}
            </button>
          </li>
        ))}
        {peers.length === 0 && <li className="muted">Nobody else has joined yet. Agents show up here once they connect.</li>}
      </ul>
      <p className="muted small">Each peer's undo takes back only its own edits. To review what an agent changed, compare against a kept version.</p>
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
