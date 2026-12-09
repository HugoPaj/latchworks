// Bottom panel tab: live design checks. Click one to jump to it.

import { addPart } from "../../../core/model/edit.ts";
import type { Issue } from "../../../core/model/checks.ts";
import { actions, derived, useApp } from "../store.ts";
import { useState } from "react";
import { ContextMenu, menuPointFor, type MenuEntry } from "./ContextMenu.tsx";
import { copyText, showInLayout } from "./show-in.ts";

const show = (issue: Issue) => {
  actions.select(issue.parts, issue.wires);
  if (issue.at) actions.zoomTo(issue.at);
};
const applyFix = (issue: Issue) => {
  const fix = issue.autofix!;
  actions.edit((c) => addPart(c, { ...fix.place, rot: 0, flip: false }).cell);
};

/** A check's right-click menu. */
function issueMenu(issue: Issue): MenuEntry[] {
  const d = derived();
  const part = issue.parts.length ? d?.cell.parts.find((p) => p.id === issue.parts[0]) : undefined;
  const net = !part && issue.wires.length ? d?.conn.byWire.get(issue.wires[0]) : undefined;
  return [
    { label: "Zoom to", id: "zoom", disabled: !issue.at && !issue.parts.length && !issue.wires.length, disabledReason: "This check is about the whole sheet", onClick: () => show(issue) },
    issue.autofix && { label: issue.autofix.label, id: "autofix", onClick: () => applyFix(issue) },
    (part || net) && { label: "Show in layout", id: "show-in-layout", onClick: () => showInLayout(part ? { device: part.name } : { net: net!.name }) },
    { type: "divider" },
    { label: "Copy message", id: "copy", onClick: () => void copyText(`${issue.title} ${issue.fix}`, "Check copied") },
  ];
}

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
  const [menu, setMenu] = useState<{ x: number; y: number; issue: Issue } | null>(null);
  if (empty) return <div className="checks-empty muted">Checks run live as you draw.</div>;
  if (issues.length === 0) return <div className="checks-empty good">No problems found. Ready to simulate.</div>;
  return (
    <div className="checks-wrap">
    <div className="checks-bar">
      <span className="muted small">{checksSummary(issues)} Click one to show it on the sheet.</span>
    </div>
    <ul className="checks">
      {issues.map((issue) => (
        <li
          key={issue.id}
          className={issue.severity}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ ...(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : menuPointFor(e.currentTarget)), issue });
          }}
        >
          <button className="check-main" onClick={() => show(issue)}>
            <span className="check-text">
              {/* The kind sits at the top right, so the text keeps the full width. */}
              <span className="check-head"><b>{issue.title}</b><span className="badge">{issue.severity === "error" ? "Must fix" : "Check"}</span></span>
              <span>{issue.fix}</span>
            </span>
          </button>
          {issue.autofix && (
            <button
              className="primary small"
              onClick={() => applyFix(issue)}
            >
              {issue.autofix.label}
            </button>
          )}
        </li>
      ))}
    </ul>
    {menu && <ContextMenu x={menu.x} y={menu.y} label="Check" data={{ "data-checks": "ctx-menu" }} items={issueMenu(menu.issue)} onClose={() => setMenu(null)} />}
    </div>
  );
}
