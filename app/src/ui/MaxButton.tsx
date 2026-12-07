import { Icon } from "./Icon.tsx";
import { panelActions, usePanels } from "./panels.ts";
import { Tooltip } from "./Tooltip.tsx";

/** Fills the work area with one panel, or puts it back. */
export function MaxButton(props: { id: "browser" | "sheet" | "results"; label: string; size?: number; small?: boolean; side?: "bottom" | "top" | "left" }) {
  const on = usePanels((s) => s.max === props.id);
  const label = on ? `Restore ${props.label}` : `Maximise ${props.label}`;
  return (
    <Tooltip title={label} hint={on ? "Return all workspace panels to their normal size" : "Expand this pane to fill the editor"} side={props.side}>
      <button className={`icon${props.small ? " small" : ""}`} aria-label={label} aria-pressed={on} onClick={() => panelActions.toggleMax(props.id)}>
        <Icon name={on ? "restore" : "maximize"} size={props.size ?? 13} />
      </button>
    </Tooltip>
  );
}
