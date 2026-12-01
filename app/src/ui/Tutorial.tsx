// The built-in first tutorial: build an inverter and simulate it. Steps complete by
// watching the drawing itself, not by pressing Next, and work on whichever PDK was picked.

import { useEffect } from "react";
import type { Connectivity } from "../../../core/model/connectivity.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell, Part } from "../../../core/model/types.ts";
import { derived, useApp } from "../store.ts";
import { Icon } from "./Icon.tsx";

interface Ctx {
  cell: Cell;
  env: Env;
  conn: Connectivity;
  simDone: boolean;
  traces: string[];
}

interface Step {
  title: string;
  body: string;
  target?: string;
  done: (c: Ctx) => boolean;
}

const fets = (c: Ctx, kind: "nmos" | "pmos"): Part[] => c.cell.parts.filter((p) => p.kind === "device" && c.env.pdk.devices.find((d) => d.id === p.device)?.kind === kind);
const net = (c: Ctx, part: Part | undefined, pin: string) => (part ? c.conn.byPin.get(`${part.id}.${pin}`) : undefined);

const STEPS: Step[] = [
  {
    title: "Place an NMOS transistor",
    body: "Click NMOS in the Draw tab of the toolbar (or press N), then click on the sheet. This transistor pulls the output down to ground.",
    target: "rb-nmos",
    done: (c) => fets(c, "nmos").length > 0,
  },
  {
    title: "Place a PMOS above it",
    body: "Click PMOS (or press P) and place it above the NMOS. It pulls the output up to the supply.",
    target: "rb-pmos",
    done: (c) => fets(c, "pmos").length > 0,
  },
  {
    title: "Add the supply and ground",
    body: "Place a Supply (D) above the PMOS and a Ground (G) below the NMOS. The supply voltage is provided for you.",
    target: "rb-vdd",
    done: (c) => c.cell.parts.some((p) => p.kind === "vdd") && c.cell.parts.some((p) => p.kind === "gnd"),
  },
  {
    title: "Wire up power",
    body: "Click a pin to start a wire, click another pin to finish. Connect the PMOS source (top) and its bulk (right) to the supply, and the NMOS source (bottom) and bulk to ground. The red squares show pins that still need a connection.",
    target: "rb-wire",
    done: (c) => {
      const n = fets(c, "nmos")[0];
      const p = fets(c, "pmos")[0];
      return !!net(c, n, "s")?.isGround && !!net(c, n, "b")?.isGround && !!net(c, p, "s")?.supply && !!net(c, p, "b")?.supply;
    },
  },
  {
    title: "Join the gates and the drains",
    body: "Wire the two gates (left pins) together: that is the input. Wire the two drains (the pins facing each other) together: that is the output.",
    target: "rb-wire",
    done: (c) => {
      const n = fets(c, "nmos")[0];
      const p = fets(c, "pmos")[0];
      const g = net(c, n, "g");
      const d = net(c, n, "d");
      return !!g && g === net(c, p, "g") && !!d && d === net(c, p, "d") && g !== d;
    },
  },
  {
    title: "Name the input and output",
    body: "Place an Input pin (I) on the gate wire and an Output pin (O) on the drain wire. Their names become the names of those nets.",
    target: "rb-in",
    done: (c) => {
      const n = fets(c, "nmos")[0];
      return !!net(c, n, "g")?.pins.some((x) => x.part.kind === "pin") && !!net(c, n, "d")?.pins.some((x) => x.part.kind === "pin");
    },
  },
  {
    title: "Drive the input",
    body: "Place a Pulse source (U). Connect its top pin to the input wire and its bottom pin to ground. It switches the input between 0 V and the supply.",
    target: "rb-pulse",
    done: (c) => {
      const n = fets(c, "nmos")[0];
      const g = net(c, n, "g");
      return c.cell.parts.some((p) => p.kind === "vsource" && net(c, p, "p") === g && !!net(c, p, "n")?.isGround);
    },
  },
  {
    title: "Simulate",
    body: "Open the Simulate tab and press Simulate (or F5). If something is still wrong, the Checks list at the bottom says exactly what to fix.",
    target: "rb-simulate",
    done: (c) => c.simDone,
  },
];

export function Tutorial() {
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const sim = useApp((s) => s.sim);
  const traces = useApp((s) => s.traces);
  const d = derived();
  void project;
  void cellId;
  const ctx: Ctx | null = d ? { cell: d.cell, env: d.env, conn: d.conn, simDone: sim.status === "done" && sim.cellId === d.cell.id, traces } : null;
  const current = ctx ? STEPS.findIndex((s) => !s.done(ctx)) : 0;
  const finished = current === -1;
  const target = finished ? "" : STEPS[current].target ?? "";

  // Bring the ribbon tab holding the control for this step to the front.
  useEffect(() => {
    if (target) useApp.setState({ ribbonTab: target === "rb-simulate" ? "simulate" : "draw" });
  }, [target]);

  // Point at the control the current step uses.
  useEffect(() => {
    const style = document.createElement("style");
    if (target) style.textContent = `[data-tut-id="${target}"]{box-shadow:0 0 0 2px var(--accent);animation:tut-pulse 1.6s ease-in-out infinite}`;
    document.head.appendChild(style);
    return () => style.remove();
  }, [target]);

  return (
    <aside className="tutorial" aria-label="Tutorial">
      <div className="tut-head">
        <b>Guided tour: build an inverter</b>
        <button className="x" title="Close the tutorial" onClick={() => useApp.setState({ tutorial: false })}>×</button>
      </div>
      <div className="tut-progress"><span style={{ width: `${((finished ? STEPS.length : current) / STEPS.length) * 100}%` }} /></div>
      {finished ? (
        <div className="tut-done">
          <h4>It works.</h4>
          <p>The plot shows the output going low whenever the input goes high: that is an inverter. Click the plot to place a cursor and read values.</p>
          <p className="muted small">Next: double-click the PMOS (or select it and press <kbd>Q</kbd>), change its width in the Properties panel and simulate again, or turn on <b>Live</b> to see the plot update as you edit.</p>
          <button className="primary" onClick={() => useApp.setState({ tutorial: false })}>Finish</button>
        </div>
      ) : (
        <ol className="tut-steps">
          {STEPS.map((step, i) => (
            <li key={i} className={i < current ? "done" : i === current ? "now" : ""}>
              <span className="dot">{i < current ? <Icon name="check" size={11} /> : i + 1}</span>
              <div>
                <b>{step.title}</b>
                {i === current && <p>{step.body}</p>}
              </div>
            </li>
          ))}
        </ol>
      )}
    </aside>
  );
}
