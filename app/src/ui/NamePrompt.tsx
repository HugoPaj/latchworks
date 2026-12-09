// A small dialog that asks for one name (Rename, Duplicate cell, Create block from selection).
// `onSubmit` returns an error message to show, or nothing when the name was taken.

import { useState } from "react";
import { Dialog } from "./Dialog.tsx";

export interface NamePromptProps {
  title: string;
  label: string;
  initial: string;
  action: string;
  placeholder?: string;
  onSubmit: (name: string) => string | void;
  onClose: () => void;
}

export function NamePrompt({ title, label, initial, action, placeholder, onSubmit, onClose }: NamePromptProps) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState("");
  const ok = name.trim().length > 0;
  const submit = () => {
    if (!ok) return;
    const problem = onSubmit(name.trim());
    if (problem) setError(problem);
    else onClose();
  };
  return (
    <Dialog title={title} className="name-prompt" onClose={onClose}>
      <label className="field">
        <span className="field-label">{label}</span>
        <span className="field-input">
          <input
            autoFocus
            value={name}
            placeholder={placeholder}
            spellCheck={false}
            data-prompt="name"
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => (setName(e.target.value), setError(""))}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
        </span>
        {error && <span className="field-note bad">{error}</span>}
      </label>
      <div className="dialog-foot">
        <button className="ghost" onClick={onClose}>Cancel</button>
        <button className="primary" disabled={!ok} onClick={submit} data-prompt="ok">{action}</button>
      </div>
    </Dialog>
  );
}
