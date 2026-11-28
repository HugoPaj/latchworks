// Main screen: palette, sheet, properties, and the bottom panel with checks and waveforms.

import { useEffect, useRef, useState } from "react";
import { SchematicCanvas } from "../canvas/SchematicCanvas.tsx";
import { installShortcuts } from "../shortcuts.ts";
import { useApp } from "../store.ts";
import { Checks, useIssues } from "../ui/Checks.tsx";
import { Modals } from "../ui/Modals.tsx";
import { Palette } from "../ui/Palette.tsx";
import { Properties } from "../ui/Properties.tsx";
import { TopBar } from "../ui/TopBar.tsx";
import { Tutorial } from "../ui/Tutorial.tsx";
import { Waveforms } from "../ui/Waveforms.tsx";
import { Icon } from "../ui/Icon.tsx";

const TOOL_HINT: Record<string, string> = {
  wire: "Wire: click to start, click to add corners, click a pin or wire to finish. Esc to stop.",
  probe: "Probe: click a wire or pin to add it to the plot. Esc to stop.",
  place: "Click on the sheet to place. R rotates, M mirrors, Shift-click places several. Esc to cancel.",
};

export function Editor() {
  const bottomTab = useApp((s) => s.bottomTab);
  const bottomOpen = useApp((s) => s.bottomOpen);
  const tutorial = useApp((s) => s.tutorial);
  const tool = useApp((s) => s.tool);
  const simStatus = useApp((s) => s.sim.status);
  const issues = useIssues();
  const [height, setHeight] = useState(280);
  const drag = useRef<{ y: number; h: number } | null>(null);
  useEffect(() => installShortcuts(), []);

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;

  return (
    <div className="editor">
      <TopBar />
      <div className="work">
        <Palette />
        <main className="center">
          <div className="sheet-wrap">
            <SchematicCanvas />
            {TOOL_HINT[tool.type] && <div className="tool-hint">{TOOL_HINT[tool.type]}</div>}
            {tutorial && <Tutorial />}
          </div>
          <div className="bottom" style={{ height: bottomOpen ? height : 34 }}>
            <div
              className="bottom-bar"
              onPointerDown={(e) => {
                if ((e.target as HTMLElement).closest("button")) return;
                drag.current = { y: e.clientY, h: height };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => drag.current && setHeight(Math.max(120, Math.min(window.innerHeight - 220, drag.current.h + drag.current.y - e.clientY)))}
              onPointerUp={() => (drag.current = null)}
            >
              <button className={`btab${bottomTab === "checks" && bottomOpen ? " on" : ""}`} onClick={() => useApp.setState({ bottomTab: "checks", bottomOpen: true })}>
                Checks
                {errors > 0 && <span className="count error">{errors}</span>}
                {warnings > 0 && <span className="count warn">{warnings}</span>}
                {issues.length === 0 && <span className="count ok"><Icon name="check" size={11} /></span>}
              </button>
              <button className={`btab${bottomTab === "waves" && bottomOpen ? " on" : ""}`} onClick={() => useApp.setState({ bottomTab: "waves", bottomOpen: true })}>
                Waveforms
                {simStatus === "error" && <span className="count error">!</span>}
              </button>
              <span className="spacer" />
              <button className="icon small" title={bottomOpen ? "Hide panel (B)" : "Show panel (B)"} onClick={() => useApp.setState({ bottomOpen: !bottomOpen })}><Icon name={bottomOpen ? "down" : "up"} size={13} /></button>
            </div>
            {bottomOpen && <div className="bottom-body">{bottomTab === "checks" ? <Checks /> : <Waveforms />}</div>}
          </div>
        </main>
        <Properties />
      </div>
      <Modals />
    </div>
  );
}
