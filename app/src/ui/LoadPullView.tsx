// Load-pull results on a Smith chart: every load point, the Pout contours (−1, −2, −3 dB
// from the best) and the PAE contours, with markers on the optimum loads and their figures.
// The numbers come from core/rf-loadpull.ts through model/rf-results.ts.

import { useEffect, useState } from "react";
import type { PlotData } from "../bridge.ts";
import type { SimSettings } from "../../../core/model/types.ts";
import type { LoadPullAnalysis, LoadPullPointResult } from "../../../core/rf-loadpull.ts";
import { loadPullOfPlots } from "../model/rf-results.ts";
import { derived } from "../store.ts";
import { loadPullChart } from "./wave-rf.ts";

function Figures(props: { title: string; p: LoadPullPointResult }) {
  const { p } = props;
  const mag = Math.hypot(p.gamma.re, p.gamma.im);
  const ang = (Math.atan2(p.gamma.im, p.gamma.re) * 180) / Math.PI;
  return (
    <div className="lp-figures">
      <b>{props.title}</b>
      <span>Γ {mag.toFixed(2)}∠{ang.toFixed(0)}° · Z {p.z.re.toFixed(1)} {p.z.im < 0 ? "−" : "+"} j{Math.abs(p.z.im).toFixed(1)} Ω</span>
      <span>Pout {p.poutDbm.toFixed(2)} dBm · G<sub>T</sub> {p.gainDb.toFixed(2)} dB</span>
      {p.paePct !== null && <span>PAE {p.paePct.toFixed(1)} % · η {p.drainEffPct!.toFixed(1)} % · P<sub>DC</sub> {(p.pdcW! * 1e3).toFixed(2)} mW</span>}
    </div>
  );
}

export function LoadPullView(props: { plots: PlotData[]; sim: SimSettings | null | undefined }) {
  const [result, setResult] = useState<LoadPullAnalysis | { error: string } | null>(null);
  useEffect(() => {
    let live = true;
    const d = derived();
    if (!d || !props.sim?.loadPull) return;
    setResult(null);
    loadPullOfPlots(props.plots, d.cell, d.env, props.sim)
      .then((a) => live && setResult(a))
      .catch((e) => live && setResult({ error: (e as Error).message }));
    return () => {
      live = false;
    };
  }, [props.plots, props.sim]);
  if (!result) return <p className="muted small" data-wave="loadpull">Reading the load-pull…</p>;
  if ("error" in result) return <p className="notice" data-wave="loadpull">{result.error}</p>;
  const ch = loadPullChart(result, 260);
  return (
    <div className="lp-view" data-wave="loadpull">
      <div className="wave-head"><b>Load-pull</b><span>{result.points.length} loads</span></div>
      <svg width={ch.size} height={ch.size} viewBox={`0 0 ${ch.size} ${ch.size}`} role="img" aria-label="Load-pull contours on the Smith chart">
        {ch.grid.map((d, i) => <path key={i} d={d} fill="none" stroke="var(--grid)" strokeWidth={i === 0 ? 1.2 : 0.7} />)}
        {ch.pae.map((c, i) => (
          <g key={`pae${i}`}>
            <path d={c.d} fill="none" stroke="var(--ok, #2e9d5b)" strokeWidth={1.3} strokeDasharray="4 3" />
            {c.label && <text x={c.label.x + 3} y={c.label.y} fontSize={9} fill="var(--ink-dim)">{c.level.toFixed(0)} %</text>}
          </g>
        ))}
        {ch.pout.map((c, i) => (
          <g key={`pout${i}`}>
            <path d={c.d} fill="none" stroke="var(--accent)" strokeWidth={1.4} />
            {c.label && <text x={c.label.x + 3} y={c.label.y} fontSize={9} fill="var(--ink)">{c.level.toFixed(1)} dBm</text>}
          </g>
        ))}
        {ch.points.map((p, i) => (
          <circle key={i} cx={p.x} cy={p.y} r={1.8} fill="var(--ink-dim)">
            <title>{p.title}</title>
          </circle>
        ))}
        {ch.optPae && <rect x={ch.optPae.x - 4} y={ch.optPae.y - 4} width={8} height={8} fill="var(--ok, #2e9d5b)"><title>Best PAE</title></rect>}
        {ch.optPout && <path d={`M ${ch.optPout.x} ${ch.optPout.y - 5} L ${ch.optPout.x + 5} ${ch.optPout.y} L ${ch.optPout.x} ${ch.optPout.y + 5} L ${ch.optPout.x - 5} ${ch.optPout.y} Z`} fill="var(--accent)"><title>Best Pout</title></path>}
      </svg>
      <p className="muted small">Solid: Pout 1, 2 and 3 dB below the best (◆). Dashed: PAE 2, 5 and 10 points below the best (■).</p>
      {result.optPout && <Figures title="Best output power" p={result.optPout} />}
      {result.optPae && <Figures title="Best PAE" p={result.optPae} />}
    </div>
  );
}
