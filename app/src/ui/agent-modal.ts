// Opening the Connect an AI agent dialog on a tab and task, kept apart from the dialog
// (AgentConnectModal.tsx, loaded when it opens) so the buttons that open it do not load it.

import type { BriefTask } from "./agent-brief.ts";
import { useApp } from "../store.ts";

export type AgentTab = "connect" | "peers" | "brief";

/** The tab and task the agent dialog opens on next; set by the quick "Ask AI" buttons. */
let next: { tab: AgentTab | null; task: BriefTask | null } = { tab: null, task: null };

/** Open the agent dialog, optionally on a tab and task. */
export function openAgentModal(tab: AgentTab = "connect", task?: BriefTask) {
  next = { tab, task: task ?? null };
  useApp.setState({ modal: "agent" });
}

/** The tab and task asked for by the last `openAgentModal`, once: the dialog reads them as it opens. */
export function takeAgentModalRequest(): { tab: AgentTab | null; task: BriefTask | null } {
  const r = next;
  next = { tab: null, task: null };
  return r;
}
