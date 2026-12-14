// The Tune panel (Simulate → Tune): a slider per design variable, device parameter or passive
// value of the open cell. Moving one re-runs the cell's analyses a moment later, with the
// previous run ghosted in the viewer; Apply writes the values into the design (one undo step),
// Revert discards them. State and runs are tuning-store.ts; the mapping is model/tuning.ts.

import { useEffect, useState } from "react";
import { allowedValues, formatTuned, parseTuned, partTunables, sliderSteps, tunableShortLabel, valueToSlider, variableTunables, type Tunable } from "../model/tuning.ts";
import { tuneActions, useTuning } from "../tuning-store.ts";
import { derived, useApp } from "../store.ts";
import { Dropdown } from "./Dropdown.tsx";
import { Icon } from "./Icon.tsx";
import { Switch } from "./Switch.tsx";
import "./tune.css";

/** A compact number entry: engineering suffixes ("100p"), commits on Enter or blur, Escape restores. */
function TuneInput(props: { value: number; text: (v: number) => string; onCommit: (v: number) => void; label: string; className?: string; title?: string }) {
  const [text, setText] = useState(props.text(props.value));
  const [bad, setBad] = useState(false);
  useEffect(() => {
    setText(props.text(props.value));
    setBad(false);
  }, [props.value]);
  const commit = () => {
    const v = parseTuned(text);
    if (v === null) return setBad(true);
    setBad(false);
    if (v !== props.value) props.onCommit(v);
    else setText(props.text(props.value));
  };
  return (
    <input
      className={`tune-input${props.className ? ` ${props.className}` : ""}${bad ? " bad" : ""}`}
      value={text}
      aria-label={props.label}
      aria-invalid={bad || undefined}
      title={bad ? "Not a number. Enter a value such as 2.5, 100p or 1.8." : props.title}
      spellCheck={false}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") (setText(props.text(props.value)), setBad(false));
      }}
    />
  );
}

/** A value without its unit, for the range fields ("0.5", "10 p"). */
const bare = (t: Tunable, v: number) => (t.unit === "µm" ? String(Number(v.toPrecision(5))) : formatTuned({ unit: "" }, v, 4).trim());

function TuneRow({ t, value, allowed }: { t: Tunable; value: number; allowed: number[] | null }) {
  const [more, setMore] = useState(false);
  const changed = value !== t.base;
  const steps = sliderSteps(t, allowed);
  // The value field reads in the tunable's own unit (µm sizes plain, SI units with a prefix).
  const show = (v: number) => (t.unit === "µm" ? String(Number(v.toPrecision(6))) : formatTuned({ unit: "" }, v, 6).trim());
  return (
    <div className={`tune-row${changed ? " changed" : ""}`} data-tune={t.id}>
      <div className="tune-head">
        <button className="icon small tune-disc" aria-expanded={more} title={more ? "Hide the range settings" : "Range, step and scale"} onClick={() => setMore(!more)}>
          <Icon name={more ? "down" : "right"} size={12} />
        </button>
        <span className="tune-name" title={t.expr ? `${t.label}: the design writes ${t.expr}. Apply replaces it with the tuned number.` : t.label}>
          <span className="tune-label">{t.label}</span>
          {t.expr && <span className="tag">fx</span>}
        </span>
        {changed && (
          <button className="icon small" title={`Back to the design value, ${formatTuned(t, t.base)}`} aria-label="Back to the design value" onClick={() => tuneActions.reset(t.id)}>
            <Icon name="undo" size={13} />
          </button>
        )}
        <span className="tune-value" title={`Design value: ${formatTuned(t, t.base)}`}>
          <TuneInput value={value} text={show} label={`${t.label} value`} onCommit={(v) => tuneActions.setValue(t.id, v)} />
          {t.unit && <i>{t.unit}</i>}
        </span>
        <button className="icon small tune-remove" title="Remove from tuning" aria-label={`Stop tuning ${t.label}`} onClick={() => tuneActions.remove(t.id)}>
          <Icon name="close" size={12} />
        </button>
      </div>
      <div className="tune-slide">
        {allowed ? <span className="tune-lim fixed">{bare(t, allowed[0])}</span> : <TuneInput className="tune-lim" value={t.min} text={(v) => bare(t, v)} label={`${t.label} minimum`} title="Slider minimum" onCommit={(min) => tuneActions.setRange(t.id, { min })} />}
        <input
          type="range"
          min={0}
          max={steps}
          step={1}
          value={valueToSlider(t, value, allowed)}
          aria-label={t.label}
          aria-valuetext={formatTuned(t, value)}
          onChange={(e) => tuneActions.setSlider(t.id, Number(e.target.value))}
        />
        {allowed ? <span className="tune-lim fixed">{bare(t, allowed[allowed.length - 1])}</span> : <TuneInput className="tune-lim" value={t.max} text={(v) => bare(t, v)} label={`${t.label} maximum`} title="Slider maximum" onCommit={(max) => tuneActions.setRange(t.id, { max })} />}
      </div>
      {more && (
        <div className="tune-more">
          {allowed ? (
            <div className="tune-set" title="The package offers only these values">
              <span>Values</span>
              <b>{allowed.length > 6 ? `${allowed.length} from the package` : allowed.map((v) => bare(t, v)).join(", ")}</b>
            </div>
          ) : (
            <>
              <div className="tune-set">
                <span>Step</span>
                {t.integer ? <b>1</b> : <TuneInput className="tune-lim" value={t.step ?? 0} text={(v) => (v ? bare(t, v) : "Any")} label={`${t.label} step`} title="The value lands on multiples of this; 0 for any value" onCommit={(step) => tuneActions.setRange(t.id, { step: step > 0 ? step : null })} />}
              </div>
              {!t.integer && (
                <Switch
                  label="Log scale"
                  checked={t.log}
                  disabled={t.min <= 0}
                  title={t.min <= 0 ? "A log scale needs a range above zero" : "Space the slider by ratio instead of by difference"}
                  onChange={(log) => tuneActions.setRange(t.id, { log })}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** "Add" menu: the open cell's variables and each part's parameters not tuned yet. */
function AddMenu() {
  useApp((s) => s.project);
  useApp((s) => s.cellId);
  const items = useTuning((s) => s.items);
  const d = derived();
  if (!d) return null;
  const taken = new Set(items.map((t) => t.id));
  const vars = variableTunables(d.cell, d.env).filter((t) => !taken.has(t.id));
  const parts = d.cell.parts
    .map((p) => ({ part: p, list: partTunables(p, d.env.pdk).filter((t) => !taken.has(t.id)) }))
    .filter((x) => x.list.length > 0)
    .sort((a, b) => a.part.name.localeCompare(b.part.name, undefined, { numeric: true }));
  const none = !vars.length && !parts.length;
  return (
    <Dropdown
      className="ghost small tune-add-btn"
      title={none ? "Everything this cell offers is being tuned" : "Add a variable or a device parameter"}
      ariaLabel="Add to tuning"
      align="left"
      disabled={none}
      button={
        <>
          <Icon name="plus" size={13} />
          Add value
        </>
      }
    >
      {(close) => (
        <div className="menu-scroll" data-tune="add-menu">
          {vars.length > 0 && <div className="menu-title">Variables</div>}
          {vars.map((t) => (
            <button key={t.id} role="menuitem" onClick={() => (close(), tuneActions.addIds([t.id]))}>
              {t.label}
              <span className="tune-menu-val">{formatTuned(t, t.base)}</span>
            </button>
          ))}
          {parts.length > 0 && <div className="menu-title">Parts</div>}
          {parts.map(({ part, list }) =>
            list.map((t) => (
              <button key={t.id} role="menuitem" onClick={() => (close(), tuneActions.addIds([t.id]))}>
                {part.name} {tunableShortLabel(t, part)}
                <span className="tune-menu-val">{formatTuned(t, t.base)}</span>
              </button>
            )),
          )}
        </div>
      )}
    </Dropdown>
  );
}

export function TunePanel() {
  const s = useTuning();
  useApp((a) => a.project);
  const cellId = useApp((a) => a.cellId);
  const d = derived();
  const pdk = d?.env.pdk ?? null;
  const mine = s.cellId === cellId;
  const items = mine ? s.items : [];
  const changed = items.filter((t) => s.values[t.id] !== undefined && s.values[t.id] !== t.base).length;
  const busy = s.phase !== "idle";
  return (
    <aside className="tune card" aria-label="Tune" data-panel="tune">
      <div className="tune-body">
        <div className="tune-scroll">
          {items.length === 0 && <p className="tune-none">Nothing tuned yet. Right-click a device and choose Tune, or add a value.</p>}
          {items.map((t) => <TuneRow key={t.id} t={t} value={s.values[t.id] ?? t.base} allowed={allowedValues(t, pdk, s.values)} />)}
          <div className="tune-add">
            <AddMenu />
          </div>
        </div>
        {items.length > 0 && (
          <div className="tune-foot">
            <span className="tune-status" data-tune-phase={s.phase}>{busy ? "Simulating…" : changed ? `${changed} changed` : ""}</span>
            <span className="spacer" />
            <button className="ghost" disabled={!changed} title={changed ? "Discard the tuned values and simulate the design again" : "Nothing is tuned yet"} onClick={() => tuneActions.revert()}>Revert</button>
            <button className="primary" disabled={!changed} title={changed ? "Write the tuned values into the design (one undo step)" : "Move a slider first"} onClick={() => tuneActions.apply()}>Apply</button>
          </div>
        )}
      </div>
    </aside>
  );
}

/** The Tune panel's close control, in its dock header beside Pop out. */
export function TuneCloseButton() {
  return (
    <button className="icon small" title="Close Tune; values not applied are discarded" aria-label="Close Tune" data-tune="close" onClick={() => tuneActions.close()}>
      <Icon name="close" size={13} />
    </button>
  );
}
