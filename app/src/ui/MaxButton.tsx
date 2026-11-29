import { Icon } from "./Icon.tsx";
import { panelActions, usePanels } from "./panels.ts";

/** Fills the work area with one panel, or puts it back. */
export function MaxButton(props: { id: "browser" | "sheet" | "results"; label: string; size?: number; small?: boolean }) {
  const on = usePanels((s) => s.max === props.id);
  const title = on ? `Restore the ${props.label} (double-click its header too)` : `Maximise the ${props.label}`;
  return (
    <button className={`icon${props.small ? " small" : ""}`} title={title} aria-label={on ? `Restore ${props.label}` : `Maximise ${props.label}`} aria-pressed={on} onClick={() => panelActions.toggleMax(props.id)}>
      <Icon name={on ? "restore" : "maximize"} size={props.size ?? 13} />
    </button>
  );
}
