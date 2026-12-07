// A light Verilog editor: a native textarea with transparent ink over a highlighted copy of the
// same text, so selection, copy and paste, IME, spell-check off and the browser's own undo all
// stay the textarea's. A gutter numbers the lines, marks the caret's line and the line an error
// points at. Tab / Shift+Tab indent the selected lines, Enter keeps the indentation.
// The tokens, error line and indentation are pure logic in model/verilog-highlight.ts.

import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type TextareaHTMLAttributes } from "react";
import { indentVerilogSelection, newlineWithIndent, tokenizeVerilog, type TextEdit } from "../model/verilog-highlight.ts";
import "./verilog-editor.css";

type DataAttributes = { [key: `data-${string}`]: string | undefined };

export interface VerilogEditorProps {
  value: string;
  onChange: (value: string) => void;
  /** 1-based line an error points at (`extractVerilogErrorLine`), marked in the gutter and on the line. */
  errorLine?: number | null;
  /** The error itself, as the marked line's tooltip. */
  errorText?: string | null;
  /** A field-sized editor (Properties) instead of one that fills its panel. */
  compact?: boolean;
  ariaLabel?: string;
  className?: string;
  textareaProps?: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange" | "className"> & DataAttributes;
}

/** Replaces the textarea's text through the browser's editing, so Ctrl+Z undoes it like typing. */
function applyTextEdit(ta: HTMLTextAreaElement, edit: TextEdit, fallback: (value: string) => void) {
  const old = ta.value;
  const next = edit.value;
  let p = 0;
  while (p < old.length && p < next.length && old[p] === next[p]) p++;
  let s = 0;
  while (s < old.length - p && s < next.length - p && old[old.length - 1 - s] === next[next.length - 1 - s]) s++;
  const insert = next.slice(p, next.length - s);
  ta.setSelectionRange(p, old.length - s);
  let done = false;
  try {
    done = insert ? document.execCommand("insertText", false, insert) : document.execCommand("delete", false);
  } catch {
    done = false;
  }
  if (!done || ta.value !== next) {
    fallback(next);
    requestAnimationFrame(() => ta.setSelectionRange(edit.selectionStart, edit.selectionEnd));
    return;
  }
  ta.setSelectionRange(edit.selectionStart, edit.selectionEnd);
}

export function VerilogEditor({ value, onChange, errorLine, errorText, compact, ariaLabel, className, textareaProps }: VerilogEditorProps) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const [caretLine, setCaretLine] = useState<number | null>(null);
  const lines = useMemo(() => tokenizeVerilog(value), [value]);
  const digits = String(lines.length).length;

  const syncScroll = () => {
    const ta = taRef.current;
    if (!ta) return;
    if (codeRef.current) codeRef.current.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
    if (gutterRef.current) gutterRef.current.style.transform = `translateY(${-ta.scrollTop}px)`;
  };
  const syncCaret = () => {
    const ta = taRef.current;
    if (!ta || document.activeElement !== ta) return;
    const line = ta.value.slice(0, ta.selectionStart).split("\n").length;
    setCaretLine((cur) => (cur === line ? cur : line));
  };
  // The highlighted copy follows the textarea after every render (new text can change its scroll).
  useLayoutEffect(syncScroll);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    textareaProps?.onKeyDown?.(e);
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    const ta = e.currentTarget;
    if (e.key === "Tab") {
      e.preventDefault();
      applyTextEdit(ta, indentVerilogSelection(ta.value, ta.selectionStart, ta.selectionEnd, e.shiftKey), onChange);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      applyTextEdit(ta, newlineWithIndent(ta.value, ta.selectionStart, ta.selectionEnd), onChange);
    }
  };

  const error = errorLine && errorLine >= 1 && errorLine <= lines.length ? errorLine : null;
  const rows = { "--vle-rows": lines.length, "--vle-digits": digits } as CSSProperties;
  return (
    <div className={`vle${compact ? " compact" : ""}${className ? ` ${className}` : ""}`} style={rows}>
      <div className="vle-gutter" aria-hidden>
        <div className="vle-gutter-lines" ref={gutterRef}>
          {lines.map((_, i) => (
            <div key={i} className={`vle-ln${i + 1 === caretLine ? " caret" : ""}${i + 1 === error ? " error" : ""}`}>
              {i + 1 === error && <i className="vle-err-dot" />}
              {i + 1}
            </div>
          ))}
        </div>
      </div>
      <div className="vle-body">
        <div className="vle-code" ref={codeRef} aria-hidden>
          {lines.map((tokens, i) => (
            <div key={i} className={`vle-line${i + 1 === caretLine ? " caret" : ""}${i + 1 === error ? " error" : ""}`}>
              {tokens.map((t, j) => (t.kind === "space" || t.kind === "identifier" ? t.text : <span key={j} className={`vt-${t.kind}`}>{t.text}</span>))}
            </div>
          ))}
        </div>
        <textarea
          {...textareaProps}
          ref={taRef}
          className="vle-input"
          value={value}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          wrap="off"
          aria-label={textareaProps?.["aria-label"] ?? ariaLabel ?? "Verilog source"}
          aria-invalid={error ? true : undefined}
          title={error && errorText ? `Line ${error}: ${errorText}` : textareaProps?.title}
          onChange={(e) => {
            onChange(e.target.value);
            syncCaret();
          }}
          onScroll={(e) => {
            syncScroll();
            textareaProps?.onScroll?.(e);
          }}
          onSelect={(e) => {
            syncCaret();
            textareaProps?.onSelect?.(e);
          }}
          onFocus={(e) => {
            syncCaret();
            textareaProps?.onFocus?.(e);
          }}
          onBlur={(e) => {
            setCaretLine(null);
            textareaProps?.onBlur?.(e);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
    </div>
  );
}
