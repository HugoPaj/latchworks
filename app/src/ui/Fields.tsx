// Small form controls used by the properties panel.

import { useEffect, useState, type ReactNode } from "react";
import { eng, parseEng } from "../../../core/format.ts";
import { Select } from "./Select.tsx";

/** Number entry with a unit. Accepts engineering suffixes ("5n"); commits on Enter or blur. */
export function NumberField(props: {
  label: string;
  value: number;
  unit?: string;
  /** "plain" shows the number as is (e.g. microns); "eng" shows 5 ns style. */
  mode?: "plain" | "eng";
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  onChange: (v: number) => void;
  disabled?: boolean;
  /** A small button on the input's row, such as fx. */
  action?: ReactNode;
  /** What the field means, as its tooltip. */
  title?: string;
  /** The selected parts hold different values: the box starts empty, reading "Mixed", and an empty commit changes nothing. */
  mixed?: boolean;
}) {
  const show = (v: number) => (props.mode === "eng" ? eng(v, props.unit, 6) : String(v));
  const [text, setText] = useState(props.mixed ? "" : show(props.value));
  const [bad, setBad] = useState<string | null>(null);
  useEffect(() => {
    setText(props.mixed ? "" : show(props.value));
    setBad(null);
  }, [props.value, props.unit, props.mixed]);

  const commit = () => {
    if (props.mixed && !text.trim()) return setBad(null);
    let v = parseEng(text);
    if (v === null) return setBad("Not a number");
    if (props.integer) v = Math.round(v);
    if (props.min !== undefined && v < props.min) return setBad(`Minimum is ${show(props.min)}`);
    if (props.max !== undefined && v > props.max) return setBad(`Maximum is ${show(props.max)}`);
    setBad(null);
    if (props.mixed || v !== props.value) props.onChange(v);
    else setText(show(v));
  };
  const nudge = (dir: number) => {
    if (!props.step || props.mixed) return;
    const v = Number((props.value + dir * props.step).toPrecision(10));
    if ((props.min === undefined || v >= props.min) && (props.max === undefined || v <= props.max)) props.onChange(v);
  };

  return (
    <label className={`field${bad ? " bad" : ""}`} title={props.title}>
      <span className="field-label">{props.label}</span>
      <span className="field-input">
        <input
          value={text}
          placeholder={props.mixed ? "Mixed" : undefined}
          disabled={props.disabled}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "ArrowUp") (e.preventDefault(), nudge(1));
            if (e.key === "ArrowDown") (e.preventDefault(), nudge(-1));
          }}
          inputMode="decimal"
        />
        {props.mode !== "eng" && props.unit && <span className="unit">{props.unit === "um" ? "µm" : props.unit}</span>}
        {props.action}
      </span>
      {bad ? (
        <span className="field-note bad">{bad}</span>
      ) : (
        props.min !== undefined && props.max !== undefined && props.mode !== "eng" && <span className="field-note">{props.min} to {props.max}{props.unit ? ` ${props.unit === "um" ? "µm" : props.unit}` : ""}</span>
      )}
    </label>
  );
}

export function TextField(props: { label: string; value: string; onChange: (v: string) => void; autoFocus?: boolean; note?: string; action?: ReactNode }) {
  const [text, setText] = useState(props.value);
  useEffect(() => setText(props.value), [props.value]);
  // The note explains the field: a tooltip, not a grey line under it (DESIGN.md, Copy).
  return (
    <label className="field" title={props.note}>
      <span className="field-label">{props.label}</span>
      <span className="field-input">
        <input
          value={text}
          autoFocus={props.autoFocus}
          onFocus={(e) => props.autoFocus && e.target.select()}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => text !== props.value && props.onChange(text)}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
        {props.action}
      </span>
    </label>
  );
}

/** A select; an option marked `missing` (a value no longer in the drawing, or none chosen yet) outlines the field in red. */
export function SelectField<T extends string>(props: { label: string; value: T; options: { value: T; label: string; missing?: boolean }[]; onChange: (v: T) => void; title?: string }) {
  const missing = props.options.some((o) => o.missing && o.value === props.value);
  return (
    <label className={`field${missing ? " bad" : ""}`} title={props.title}>
      <span className="field-label">{props.label}</span>
      <span className="field-input">
        <Select value={props.value} onChange={(e) => props.onChange(e.target.value as T)}>
          {props.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
      </span>
    </label>
  );
}
