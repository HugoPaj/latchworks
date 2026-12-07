// Live sessions in the interface: the people shown in the title row. The Share dialog is
// ShareDialog.tsx, loaded when it opens.

import { useApp } from "../store.ts";
import { openAgentModal } from "../ui/agent-modal.ts";
import { Icon } from "../ui/Icon.tsx";
import { collab, useCollab, type Peer } from "./session.ts";

export const STATUS: Record<string, string> = {
  local: "AI agents on this computer are editing with you. Nothing leaves this computer.",
  connecting: "Connecting…",
  connected: "Connected",
  offline: "Offline. Your changes are kept and will be merged when the connection returns.",
  refused: "The relay refused the connection.",
};

const initials = (name: string) => (name.trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("") || "?").toUpperCase();

export function Avatar({ name, color, size = 22 }: { name: string; color: string; size?: number }) {
  return <span className="avatar" style={{ background: color, width: size, height: size, fontSize: size * 0.42 }} aria-hidden>{initials(name)}</span>;
}

/** Title row: a Share button, and one chip per person once a session runs. Click a chip to follow that person. */
export function People() {
  const status = useCollab((s) => s.status);
  const peers = useCollab((s) => s.peers);
  const following = useCollab((s) => s.following);
  const joining = useCollab((s) => s.joining);
  const cells = useApp((s) => s.project?.cells);
  const open = () => useApp.setState({ modal: "share" });
  if (status === "off" || joining) {
    return <button className="tb-share" title="Share: edit this project together, live" onClick={open}><Icon name="people" size={15} /> Share</button>;
  }
  const local = status === "local";
  const where = (p: Peer) => cells?.find((c) => c.id === p.cell)?.name;
  return (
    <span className="people" role="group" aria-label="People in this session">
      {peers.map((p) => (
        <button
          key={p.id}
          className={`person${following === p.id ? " following" : ""}`}
          style={{ borderColor: p.color }}
          title={`${p.name}${where(p) ? ` is in “${where(p)}”` : ""}. ${following === p.id ? "Click to stop following." : "Click to follow their view."}`}
          aria-label={`${p.name}${following === p.id ? ", following" : ""}`}
          aria-pressed={following === p.id}
          onClick={() => collab.follow(following === p.id ? null : p.id)}
        >
          <Avatar name={p.name} color={p.color} />
        </button>
      ))}
      <button className={`tb-share live ${local ? "connected" : status}`} title={STATUS[status]} onClick={local ? () => openAgentModal("peers") : open}>
        <span className="live-dot" aria-hidden /> {local ? (peers.length ? `${peers.length === 1 ? peers[0].name : `${peers.length} agents`} editing` : "Agent session") : status === "connected" ? (peers.length ? `${peers.length + 1} here` : "Sharing") : status === "connecting" ? "Connecting…" : "Offline"}
      </button>
    </span>
  );
}
