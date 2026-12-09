// The schematic cell tabs inside the Schematic pane header: one closable pill per open cell,
// double-click to rename, middle-click or × to hide (nothing is deleted), and + to create a new
// cell or reopen a hidden one.

import { useEffect, useState } from "react";
import { command, formatShortcut } from "../shortcuts.ts";
import { actions, useApp } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Icon } from "./Icon.tsx";
import { Tooltip } from "./Tooltip.tsx";

// Closed tabs only hide a schematic from the row (nothing is deleted); remembered per project on this computer.
const closedKey = (dir: string | null, name: string) => `latchworks.closedTabs:${dir ?? name}`;
function readClosed(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function CellTabs() {
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const dir = useApp((s) => s.dir);
  const [renaming, setRenaming] = useState<string | null>(null);
  const key = project ? closedKey(dir, project.name) : "";
  const [closed, setClosedState] = useState<string[]>(() => (key ? readClosed(key) : []));
  useEffect(() => setClosedState(key ? readClosed(key) : []), [key]);

  const setClosed = (next: string[]) => {
    setClosedState(next);
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* private window: tabs just reopen next time */
    }
  };

  // Opening a closed schematic from anywhere (the browser, descending into a block) brings its tab back.
  useEffect(() => {
    if (cellId && closed.includes(cellId)) setClosed(closed.filter((id) => id !== cellId));
  }, [cellId]);

  if (!project || project.cells.length < 2) return null;
  const open = project.cells.filter((c) => !closed.includes(c.id) || c.id === cellId);
  const hidden = project.cells.filter((c) => !open.includes(c));
  const closeTab = (id: string) => {
    if (open.length <= 1) return;
    if (id === cellId) {
      const i = open.findIndex((c) => c.id === id);
      actions.openCell((open[i + 1] ?? open[i - 1]).id);
    }
    setClosed([...closed.filter((x) => project.cells.some((c) => c.id === x)), id]);
  };
  const newCellCmd = command("new-cell");

  return (
    <div className="sheet-head" data-sheet-tabs="">
      <nav className="tabs sheet-cell-tabs" aria-label="Schematics">
        {open.map((c) =>
          renaming === c.id ? (
            <input
              key={c.id}
              className="tab-rename"
              autoFocus
              defaultValue={c.name}
              onBlur={(e) => (actions.renameCell(c.id, e.target.value), setRenaming(null))}
              onKeyDown={(e) => (e.key === "Enter" || e.key === "Escape") && (e.target as HTMLInputElement).blur()}
            />
          ) : (
            <span key={c.id} className={`tab${open.length > 1 ? " closable" : ""}${c.id === cellId ? " on" : ""}`}>
              <button
                className="tab-name"
                onClick={() => actions.openCell(c.id)}
                onDoubleClick={() => setRenaming(c.id)}
                onAuxClick={(e) => e.button === 1 && closeTab(c.id)}
                title="Double-click to rename"
              >
                <Icon name="sheet" size={13} />
                <span>{c.name}</span>
              </button>
              {open.length > 1 && (
                <button className="tab-close" title={`Close ${c.name} (it stays in the project)`} aria-label={`Close ${c.name}`} onClick={() => closeTab(c.id)}>
                  <Icon name="close" size={10} />
                </button>
              )}
            </span>
          ),
        )}
      </nav>
      {hidden.length ? (
        <Dropdown className="icon small" tip={{ title: "New or closed schematics", hint: "Create a new cell or reopen a hidden schematic tab" }} tutId="new-cell" button={<Icon name="plus" size={13} />}>
          {(close) => (
            <>
              <button role="menuitem" onClick={() => (close(), newCellCmd.run())}>
                <span className="menu-grow">New schematic…</span>
                {newCellCmd.keys && <kbd>{formatShortcut(newCellCmd.keys)}</kbd>}
              </button>
              <hr />
              <p className="menu-title">Closed</p>
              {hidden.map((c) => (
                <button key={c.id} role="menuitem" onClick={() => (close(), actions.openCell(c.id))}>
                  {c.name}
                </button>
              ))}
            </>
          )}
        </Dropdown>
      ) : (
        <Tooltip title="New schematic" hint="Add a new cell schematic to this project">
          <button className="icon small" aria-label="New schematic" data-tut-id="new-cell" onClick={newCellCmd.run}>
            <Icon name="plus" size={13} />
          </button>
        </Tooltip>
      )}
    </div>
  );
}
