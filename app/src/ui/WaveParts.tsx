// Small pieces of the result viewer (Waveforms.tsx): the in-app choice menu, the "Add" button
// face, and the pole-zero table shown for a pole-zero run.

import type { PoleZeroResult, PzRoot } from "../../../core/pole-zero.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Icon } from "./Icon.tsx";
import { fmtValue } from "./waveview.ts";

/** A small choice in the app's own menu: the current value on a button, the options beneath. */
export function Choice<T extends string | number>(props: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <Dropdown className="ghost wave-choice" title={props.label} button={<>{props.options.find((o) => o.value === props.value)?.label ?? ""}<Icon name="down" size={12} /></>}>
      {(close) => props.options.map((o) => (
        <button key={String(o.value)} role="menuitemradio" aria-checked={o.value === props.value} className={o.value === props.value ? "on" : ""} onClick={() => (close(), props.onChange(o.value))}>{o.label}</button>
      ))}
    </Dropdown>
  );
}
export const addButton = <><Icon name="plus" size={12} />Add<Icon name="down" size={12} /></>;

/** The poles and zeros of a pole-zero run, with frequency, Q and the half plane they sit in. */
export function PoleZeroTable(props: { result: PoleZeroResult }) {
  const r = props.result;
  const row = (kind: string, x: PzRoot, i: number) => (
    <tr key={`${kind}${i}`} className={x.rhp && kind === "Pole" ? "bad" : undefined}>
      <td>{kind} {i + 1}</td>
      <td>{fmtValue(x.hz, "Hz", 4)}</td>
      <td>{x.im === 0 ? "real" : Number.isFinite(x.q) ? x.q.toFixed(3) : "∞"}</td>
      <td>{fmtValue(x.re, "", 4)}{x.im !== 0 ? ` ${x.im < 0 ? "−" : "+"} j${fmtValue(Math.abs(x.im), "", 4)}` : ""}</td>
      <td>{x.rhp ? "right (unstable for a pole)" : x.re === 0 ? "on the jω axis" : "left"}</td>
    </tr>
  );
  return (
    <div data-results="pz" style={{ padding: 12, width: "100%" }}>
      <b className="wave-title">Pole-zero</b>
      <p className={r.stable ? "muted" : "form-error"}>{r.summary}</p>
      <table className="trace-table meas" style={{ width: "100%" }}>
        <thead>
          <tr><th></th><th>Frequency |s|/2π</th><th>Q</th><th>s (rad/s)</th><th>Half plane</th></tr>
        </thead>
        <tbody>
          {r.poles.map((x, i) => row("Pole", x, i))}
          {r.zeros.map((x, i) => row("Zero", x, i))}
        </tbody>
      </table>
    </div>
  );
}
