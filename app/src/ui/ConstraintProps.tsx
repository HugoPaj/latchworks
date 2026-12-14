// The Layout intent section of Properties: the matched group and symmetric pair a device is in
// (pattern, dummies, guard ring; select or remove), Match and Symmetric for a selection, and a
// net's rule (width, shield, differential partner). The same Cell.layoutConstraints the Layout
// Inspector edits; every change is one undo step (model/schematic-constraints-actions.ts).

import type { Net } from "../../../core/model/connectivity.ts";
import type { MatchedGroupConstraint, ModgenPattern } from "../../../core/layout-constraints.ts";
import type { Part } from "../../../core/model/types.ts";
import { actions, currentCell, derived, useApp } from "../store.ts";
import { constraintActions } from "../model/schematic-constraints-actions.ts";
import { constraintNet, constraintsOfPart, groupOfSelection, layoutIdsOf, matchProblem, netConstraintOf, pairOf, partOfLayoutId, PATTERN_LABEL, patternsFor, ruleNets, selectionTargets, targetKind } from "../model/schematic-constraints.ts";
import { NumberField, SelectField } from "./Fields.tsx";
import { Switch } from "./Switch.tsx";

const useConstraints = () => useApp((s) => currentCell(s)?.layoutConstraints);

function GroupEditor({ g }: { g: MatchedGroupConstraint }) {
  const d = derived();
  if (!d) return null;
  const kind = targetKind(d.cell, d.env, g.devices[0]);
  const parts = [...new Set(g.devices.map((id) => partOfLayoutId(d.cell, id)?.id).filter((x): x is string => !!x))];
  return (
    <div data-props="matched-group" data-constraint={g.id}>
      <div className="kv"><span>Matched group</span><b title={g.devices.join(", ")}>{g.id} · {g.devices.length} devices</b></div>
      <SelectField<ModgenPattern>
        label="Pattern"
        value={g.pattern}
        options={patternsFor(kind).map((p) => ({ value: p, label: PATTERN_LABEL[p] }))}
        onChange={(p) => constraintActions.editGroup(g.id, { pattern: p })}
        title="How the generator interleaves the group's fingers or units"
      />
      <Switch label="Dummies" checked={!!g.dummies} onChange={(on) => constraintActions.editGroup(g.id, { dummies: on })} title="Dummy fingers or units at the ends of the group" />
      {kind !== "resistor" && kind !== "capacitor" && <Switch label="Guard ring" checked={!!g.guardRing} onChange={(on) => constraintActions.editGroup(g.id, { guardRing: on })} title="A guard ring around the group's transistors" />}
      <div className="row">
        <button className="ghost" onClick={() => actions.select(parts)} title="Select every device of the group">Select group</button>
        <button className="ghost danger" onClick={() => constraintActions.remove(g.id)} title={`Remove ${g.id}; its devices are laid out on their own`}>Remove group</button>
      </div>
    </div>
  );
}

function PairRow({ id, partner, constraint }: { id: string; partner: string | null; constraint: string }) {
  const d = derived();
  if (!d) return null;
  const mate = partner ? partOfLayoutId(d.cell, partner) : undefined;
  const self = partOfLayoutId(d.cell, id);
  return (
    <div data-props="symmetry" data-constraint={constraint}>
      <div className="kv"><span>{partner ? "Mirrored with" : "Symmetry"}</span><b>{partner ?? "On the axis"}</b></div>
      <div className="row">
        {mate && self && <button className="ghost" onClick={() => actions.select([self.id, mate.id])} title="Select both devices of the pair">Select pair</button>}
        <button className="ghost danger" onClick={() => constraintActions.leave(constraint, partner ? [id, partner] : [id])} title={`Take ${partner ? "the pair" : id} out of ${constraint}`}>{partner ? "Remove pair" : "Remove"}</button>
      </div>
    </div>
  );
}

/** One device or block: the group and pair it is in. Nothing when it has none. */
export function PartIntent({ part }: { part: Part }) {
  const list = useConstraints();
  if (!layoutIdsOf(part).length) return null;
  const { groups, pairs } = constraintsOfPart(list, part);
  if (!groups.length && !pairs.length) return null;
  return (
    <div data-props="layout-intent">
      <h4>Layout intent</h4>
      {groups.map((g) => <GroupEditor key={g.id} g={g} />)}
      {pairs.map((p) => <PairRow key={`${p.constraint.id}:${p.id}`} id={p.id} partner={p.partner} constraint={p.constraint.id} />)}
    </div>
  );
}

/** Several parts: their group when they are exactly one, else Match and Symmetric. */
export function SelectionIntent({ parts }: { parts: Part[] }) {
  const list = useConstraints();
  const d = derived();
  if (!d) return null;
  const ids = parts.map((p) => p.id);
  const group = groupOfSelection(list, d.cell, d.env, ids);
  if (group) {
    return (
      <div data-props="layout-intent">
        <h4>Layout intent</h4>
        <GroupEditor g={group} />
      </div>
    );
  }
  const { targets, skipped } = selectionTargets(d.cell, d.env, ids);
  if (targets.length < 2) return null;
  const matchWhy = matchProblem(targets, skipped);
  const constrained = parts.some((p) => { const c = constraintsOfPart(list, p); return c.groups.length > 0 || c.pairs.length > 0; });
  return (
    <div data-props="layout-intent">
      <h4>Layout intent</h4>
      <div className="row">
        <button className="ghost" disabled={!!matchWhy} title={matchWhy ?? "Lay the devices out as one matched group"} onClick={() => constraintActions.match()} data-props="match">Match</button>
        <button className="ghost" disabled={skipped.length > 0} title={skipped.length ? "Select devices and blocks only" : "Mirror the devices about one axis, paired as drawn"} onClick={() => constraintActions.symmetric()} data-props="symmetric">Symmetric</button>
        {constrained && <button className="ghost danger" onClick={() => constraintActions.clearSelection()} title="Take the selected devices out of their groups and pairs">Clear</button>}
      </div>
    </div>
  );
}

/** A wire's net: its width, shield and differential partner. */
export function NetIntent({ net }: { net: Net }) {
  const list = useConstraints();
  const d = derived();
  const which = constraintNet(net);
  if (!d || "error" in which) return null;
  const name = which.net;
  const rule = netConstraintOf(list, name);
  const pair = pairOf(list, name);
  const others = ruleNets(d.conn).filter((n) => n.net !== name);
  const none = { value: "", label: "None" };
  const shield = rule?.role === "shielded" ? rule.shieldNet ?? "" : "";
  const missing = (v: string) => (v && !others.some((n) => n.net === v) ? [{ value: v, label: v, missing: true }] : []);
  return (
    <div data-props="net-rule" data-constraint={rule?.id ?? pair?.constraint.id}>
      <h4>Layout intent</h4>
      <NumberField
        label="Min width"
        unit="um"
        value={rule?.minWidthNm ? rule.minWidthNm / 1000 : 0}
        min={0}
        step={0.1}
        onChange={(v) => constraintActions.setNetRule(name, { minWidthNm: v > 0 ? v * 1000 : null })}
        title="Every routed wire of the net at least this wide: the generator and the router draw it, LVS-clean. 0 for no rule."
      />
      <SelectField
        label="Shield"
        value={shield}
        options={[none, ...others.map((n) => ({ value: n.net, label: n.label })), ...missing(shield)]}
        onChange={(v) => constraintActions.setNetRule(name, { shieldNet: v || null })}
        title="The net whose wires run along both sides of this one (Shield routing mode, and the constraint check)"
      />
      <SelectField
        label="Differential pair"
        value={pair?.partner ?? ""}
        options={[none, ...others.map((n) => ({ value: n.net, label: n.label })), ...missing(pair?.partner ?? "")]}
        onChange={(v) => constraintActions.setNetRule(name, { partnerNet: v || null })}
        title="The pair's other net: Symmetric routing mirrors one onto the other, and the check compares their lengths"
      />
    </div>
  );
}
