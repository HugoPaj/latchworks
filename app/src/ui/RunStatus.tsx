// What a running simulation shows: time spent, how far it has got, and a Stop button.

import { actions, useApp, type SimState } from "../store.ts";
import { eng } from "../../../core/format.ts";
import { toggleDock } from "./ReviewDock.tsx";

/** "2.4 s" below a minute, "1:05" above. */
export function elapsedText(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** Text and completed share (0..1, or null when unknown) of a running simulation. */
export function runReadout(sim: SimState): { text: string; detail: string; fraction: number | null } {
  const time = elapsedText(sim.live?.seconds ?? 0);
  if (sim.stopping) return { text: "Stopping…", detail: time, fraction: null };
  const p = sim.progress;
  if (p) return { text: "Simulating…", detail: `${p.done} of ${p.total} runs · ${time}`, fraction: p.total ? p.done / p.total : null };
  const live = sim.live;
  const stop = sim.ran?.tran ? sim.ran.stop : 0;
  // ngspice names the plot it is writing; for a transient run its sweep value is the simulated time.
  if (live && live.value !== null && stop > 0 && /^transient/i.test(live.plot ?? "")) {
    const fraction = Math.min(1, Math.max(0, live.value / stop));
    const percent = fraction * 100;
    // Early in a long run a whole-number percentage would sit at 0 for minutes.
    const share = percent >= 10 ? String(Math.floor(percent)) : percent >= 1 ? (Math.floor(percent * 10) / 10).toFixed(1) : (Math.floor(percent * 100) / 100).toFixed(2);
    return { text: "Simulating…", detail: `${eng(live.value, "s", 3)} of ${eng(stop, "s", 3)} (${share} %) · ${time}`, fraction };
  }
  const what = live?.plot ? `${live.plot.replace(/ Analysis$/i, "").toLowerCase()} · ` : "";
  return { text: "Simulating…", detail: `${what}${time}`, fraction: null };
}

export function RunStatus({ compact = false }: { compact?: boolean }) {
  const sim = useApp((s) => s.sim);
  if (sim.status !== "running") return null;
  const r = runReadout(sim);
  return (
    <div className={`run-status${compact ? " compact" : ""}`} role="status">
      <div className="run-status-line">
        <span><b>{r.text}</b> {r.detail}</span>
        <button className="ghost small" onClick={() => toggleDock("jobs")} title="The job queue: every run with its progress, cancel and log (Ctrl+Alt+J)">Jobs</button>
        <button className="run-stop" onClick={() => actions.stopSimulation()} disabled={sim.stopping} title="Stop the simulation (Esc)">Stop</button>
      </div>
      <div className={`wave-progress${r.fraction === null ? " unknown" : ""}`}><div style={r.fraction === null ? undefined : { width: `${100 * r.fraction}%` }} /></div>
    </div>
  );
}
