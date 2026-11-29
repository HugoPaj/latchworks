// Bottom panel tab: live design checks. Click one to jump to it.

import { addPart } from "../model/edit.ts";
import type { Issue } from "../model/checks.ts";
import { actions, derived, useApp } from "../store.ts";
import { copyBrief } from "./AgentConnectModal.tsx";

export function useIssues(): Issue[] {
  useApp((s) => s.project);
  useApp((s) => s.cellId);
  return derived()?.issues ?? [];
}

export function Checks() {
  const issues = useIssues();
  const empty = useApp((s) => (derived(s)?.cell.parts.length ?? 0) === 0);
  if (empty) return <div className="checks-empty muted">Checks appear here while you draw. Start by placing a transistor from the list on the left.</div>;
  if (issues.length === 0) return <div className="checks-empty good">No problems found. Ready to simulate.</div>;
  return (
    <>
    <div className="checks-ai" style={{ display: "flex", justifyContent: "flex-end", padding: "4px 8px 0" }}>
      <button className="ghost small" data-agent="copy-checks" title="Copy a compact context packet about these issues for an AI agent" onClick={() => copyBrief("general", { checks: true, specs: false, op: true, drc: false })}>Copy for AI</button>
    </div>
    <ul className="checks">
      {issues.map((issue) => (
        <li key={issue.id} className={issue.severity}>
          <button
            className="check-main"
            onClick={() => {
              actions.select(issue.parts, issue.wires);
              if (issue.at) actions.zoomTo(issue.at);
            }}
          >
            <span className="badge">{issue.severity === "error" ? "Must fix" : "Check"}</span>
            <span className="check-text">
              <b>{issue.title}</b>
              <span>{issue.fix}</span>
            </span>
          </button>
          {issue.autofix && (
            <button
              className="primary small"
              onClick={() => {
                const fix = issue.autofix!;
                actions.edit((c) => addPart(c, { ...fix.place, rot: 0, flip: false }).cell);
              }}
            >
              {issue.autofix.label}
            </button>
          )}
        </li>
      ))}
    </ul>
    </>
  );
}
