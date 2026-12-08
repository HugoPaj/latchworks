// The one tree layout of the app's side panels (the schematic Browser, the Digital Files panel and
// its Macros): plain section labels over rows that sit straight on the card, a filter that appears
// once there is something to filter, and nested rows joined by curved guides. Styles: `.tree*` in
// styles.css.

import { Children, useState, type HTMLAttributes, type MouseEvent, type ReactNode } from "react";
import { Icon, type IconName } from "./Icon.tsx";

/** Rows a panel holds before its filter field appears. */
export const TREE_FILTER_ROWS = 8;
/** Rows shown in a section before "Show all": a sheet can hold thousands of parts and nets. */
const SECTION_ROWS = 200;

type DataAttrs = { [key: `data-${string}`]: string | undefined };

/** The filter field over a tree. Escape clears it. */
export function TreeFilter({ value, onChange, label, placeholder = "Filter…" }: { value: string; onChange: (v: string) => void; label: string; placeholder?: string }) {
  return (
    <div className="browser-search">
      <Icon name="search" size={13} />
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && value && onChange("")}
        placeholder={placeholder}
        aria-label={label}
        spellCheck={false}
      />
      {value && (
        <button className="browser-search-clear" title="Clear filter" aria-label="Clear filter" onClick={() => onChange("")}>
          ×
        </button>
      )}
    </div>
  );
}

/**
 * A plain label over its rows. Click the label to close or open the section (its chevron shows on
 * hover, and always while closed); `forceOpen` keeps it open, as while filtering. Past 200 rows the
 * rest wait behind "Show all".
 */
export function TreeSection(props: {
  label: string;
  open?: boolean;
  forceOpen?: boolean;
  onContextMenu?: (e: MouseEvent) => void;
  /** The body's role ("listbox" for a list of selectable files); "group" by default. */
  role?: string;
  data?: DataAttrs;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(props.open ?? true);
  const [all, setAll] = useState(false);
  const expanded = props.forceOpen ?? open;
  const rows = Children.toArray(props.children);
  const hidden = !all && rows.length > SECTION_ROWS ? rows.length - SECTION_ROWS : 0;
  return (
    <>
      <button className="tree-sec" aria-expanded={expanded} onClick={() => setOpen(!expanded)} onContextMenu={props.onContextMenu}>
        {props.label}
        <Icon name={expanded ? "down" : "right"} size={10} />
      </button>
      {expanded && (
        <div role={props.role ?? "group"} aria-label={props.label} {...props.data}>
          {hidden ? rows.slice(0, SECTION_ROWS) : rows}
          {hidden > 0 && <TreeRow name={<span className="tree-detail">Show all {rows.length} ({hidden} more)</span>} onClick={() => setAll(true)} />}
        </div>
      )}
    </>
  );
}

/**
 * One row: a chevron slot (a toggle, or empty so every icon lines up), an optional control before
 * the main button (a net's eye), the main button (icon, name, detail, tag), `end` (always shown)
 * and `actions` (shown on hover or keyboard focus only).
 */
export function TreeRow(props: {
  icon?: IconName;
  name: ReactNode;
  detail?: ReactNode;
  tag?: ReactNode;
  /** Selected: the accent highlight. */
  selected?: boolean;
  /** The open or top item: its name in bold. */
  strong?: boolean;
  disabled?: boolean;
  title?: string;
  onClick?: () => void;
  onContextMenu?: (e: MouseEvent) => void;
  toggle?: { expanded: boolean; label: string; onToggle: () => void };
  before?: ReactNode;
  end?: ReactNode;
  actions?: ReactNode;
  /** Attributes for the main button (role, aria-selected, data-*). */
  main?: HTMLAttributes<HTMLButtonElement> & DataAttrs;
}) {
  // A row without a chevron ("leaf") starts its highlight at its icon, not at the empty chevron slot.
  const cls = `tree-row${props.toggle ? "" : " leaf"}${props.selected ? " on" : ""}${props.strong ? " strong" : ""}`;
  return (
    <div className={cls} onContextMenu={props.onContextMenu}>
      {props.toggle ? (
        <button
          className="tree-chev"
          aria-label={`${props.toggle.expanded ? "Collapse" : "Expand"} ${props.toggle.label}`}
          aria-expanded={props.toggle.expanded}
          onClick={props.toggle.onToggle}
        >
          <Icon name={props.toggle.expanded ? "down" : "right"} size={11} />
        </button>
      ) : (
        <span className="tree-chev" aria-hidden="true" />
      )}
      {props.before}
      <button className="tree-main" title={props.title} disabled={props.disabled} onClick={props.onClick} {...props.main}>
        {props.icon && <Icon name={props.icon} size={15} />}
        <span className="tree-name">{props.name}</span>
        {props.detail !== undefined && props.detail !== "" && <span className="tree-detail">{props.detail}</span>}
        {props.tag}
      </button>
      {props.end}
      {props.actions && <span className="tree-actions">{props.actions}</span>}
    </div>
  );
}

/** A hover-only icon button for a row's `actions` (delete, and the like). */
export function TreeAction({ icon, label, onClick }: { icon: IconName; label: string; onClick: () => void }) {
  return (
    <button className="icon small" aria-label={label} title={label} onClick={onClick}>
      <Icon name={icon} size={13} />
    </button>
  );
}

/** A row asking to confirm a destructive action in place, with Keep beside it. */
export function TreeConfirm({ name, action, onConfirm, onCancel, data }: { name: string; action: string; onConfirm: () => void; onCancel: () => void; data?: DataAttrs }) {
  return (
    <div className="tree-row tree-confirm">
      <span className="tree-name">{name}</span>
      <button className="ghost small danger" onClick={onConfirm} {...data}>
        {action}
      </button>
      <button className="icon small" title="Keep it" aria-label="Keep it" onClick={onCancel}>
        <Icon name="close" size={12} />
      </button>
    </div>
  );
}

/** A short line in place of rows ("No matching sources"). */
export function TreeNote({ children }: { children: ReactNode }) {
  return (
    <div className="tree-row tree-note">
      <span className="tree-chev" aria-hidden="true" />
      <span className="tree-detail">{children}</span>
    </div>
  );
}

/**
 * A row with its children under it, joined by curved guides: a trunk under the row's chevron and a
 * rounded branch into each child. A nested row's highlight starts where its branch ends.
 */
export function TreeBranch({ row, expanded = true, children }: { row: ReactNode; expanded?: boolean; children?: ReactNode }) {
  const kids = Children.toArray(children);
  return (
    <div className={`tree-branch${kids.length ? "" : " tree-leaf"}`}>
      {row}
      {expanded && kids.length > 0 && <div className="tree-kids">{kids}</div>}
    </div>
  );
}
