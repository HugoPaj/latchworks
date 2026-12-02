// The on/off control of DESIGN.md: a row with its label on the left and the switch at the right
// end. A real checkbox (role="switch") sits under the drawn track, so the label, the keyboard and
// assistive technology work as with any checkbox.

import type { InputHTMLAttributes, ReactNode } from "react";

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "checked" | "onChange" | "children">;

export function Switch({ label, checked, onChange, className, title, ...input }: InputProps & {
  label: ReactNode;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className={`switch-row${input.disabled ? " disabled" : ""}${className ? ` ${className}` : ""}`} title={title}>
      <span className="switch-label">{label}</span>
      <input {...input} type="checkbox" role="switch" className="switch-input" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="switch" aria-hidden="true" />
    </label>
  );
}
