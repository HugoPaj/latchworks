// Bottom panel tab: live design checks. Click one to jump to it.

import { Icon } from "./Icon.tsx";
import { addPart } from "../../../core/model/edit.ts";
import type { Issue } from "../../../core/model/checks.ts";
import { actions, derived, useApp } from "../store.ts";
import { copyBrief } from "./AgentConnectModal.tsx";

export function useIssues(): Issue[] {
  useApp((s) => s.project);
  useApp((s) => s.cellId);
  return derived()?.issues ?? [];
}

function checksSummary(issues: { severity: string }[]): string {
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;
  const part = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return [errors && part(errors, "problem to fix", "problems to fix"), warnings && part(warnings, "warning", "warnings")].filter(Boolean).join(", ") + ".";
}

export function Checks() {
  const issues = useIssues();
  const empty = useApp((s) => (derived(s)?.cell.parts.length ?? 0) === 0);
  if (empty) return <div className="checks-empty muted">Checks appear here while you draw. Start by placing a transistor from the list on the left.</div>;
  if (issues.length === 0) return <div className="checks-empty good">No problems found. Ready to simulate.</div>;
  return (
    <div className="checks-wrap">
    <div className="checks-bar">
      <span className="muted small">{checksSummary(issues)} Click one to show it on the sheet.</span>
      <button className="ghost small with-ico" data-agent="copy-checks" title="Copy a compact context packet about these issues to paste into an AI agent" onClick={() => copyBrief("general", { checks: true, specs: false, op: true, drc: false })}>
        <Icon name="copy" size={13} /> Copy for AI
      </button>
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
            <span className="check-text">
              {/* The kind sits at the top right, so the text keeps the full width. */}
              <span className="check-head"><b>{issue.title}</b><span className="badge">{issue.severity === "error" ? "Must fix" : "Check"}</span></span>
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
    </div>
  );
}
