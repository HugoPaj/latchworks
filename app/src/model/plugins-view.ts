// What the Plug-ins dialog (ui/Plugins.tsx), the start-up notice and Layout → Run script show,
// from the backends' plug-in report (core/plugins.ts `PluginsReport`). Pure.

import type { InstalledPlugin, MarketplaceRow, MarketplaceStatus, PluginsReport } from "../../../core/plugins.ts";

export type Tone = "good" | "warn" | "bad" | "muted";

export interface InstalledRow {
  id: string;
  name: string;
  /** "1.2.0 · Example Foundry · MIT" */
  meta: string;
  state: string;
  tone: Tone;
  /** What it brings, as tags ("PDK sky130", "Tool xyce"). */
  tags: string[];
  /** Why it is off and what to do (one sentence each), shown in a note. */
  problem: string | null;
  /** A marketplace has a newer version. */
  update: string | null;
  canRemove: boolean;
  /** Tooltip: its description and where it is. */
  title: string;
}

const KIND_LABEL: Record<string, string> = { pdks: "PDK", tools: "Tool", symbols: "Symbols", skills: "Skill", scripts: "Script" };

export function contentTags(provides: Partial<Record<string, string[]>>): string[] {
  const out: string[] = [];
  for (const [k, list] of Object.entries(provides)) {
    for (const v of list ?? []) out.push(k === "symbols" ? `Symbols${v === "own" ? "" : ` for ${v}`}` : k === "scripts" ? `Script ${v.replace(/^.*\//, "").replace(/\.tcl$/i, "")}` : `${KIND_LABEL[k] ?? k} ${v}`);
  }
  return out;
}

/** The newest version any marketplace offers of an installed plug-in, when newer. */
function updateOf(p: InstalledPlugin, markets: MarketplaceStatus[]): string | null {
  for (const m of markets) {
    const row = m.plugins.find((x) => x.id === p.id);
    if (row?.update && (!p.marketplace || p.marketplace === m.name || p.bundled)) return row.version;
  }
  return null;
}

export function installedRows(r: PluginsReport): InstalledRow[] {
  return r.installed.map((p) => {
    const state = !p.enabled ? "Off" : p.bundled ? "Bundled" : p.replaces ? "Replaces bundled" : `From ${p.marketplace ?? "a folder"}`;
    return {
      id: p.id,
      name: p.name,
      meta: [p.version, p.publisher, p.license].filter((x) => x && x !== "?").join(" · "),
      state,
      tone: p.enabled ? (p.bundled ? "muted" : "good") : "bad",
      tags: contentTags(p.provides as unknown as Record<string, string[]>),
      problem: p.enabled ? null : [p.problem, p.fix].filter(Boolean).join(" "),
      update: updateOf(p, r.marketplaces),
      canRemove: !p.bundled,
      title: [p.description, p.dir].filter(Boolean).join("\n"),
    };
  });
}

export interface BrowseRow {
  id: string;
  name: string;
  meta: string;
  tags: string[];
  title: string;
  /** The one action this row offers, or null with the state shown instead. */
  action: "install" | "update" | null;
  state: string | null;
}

export function browseRows(m: MarketplaceStatus): BrowseRow[] {
  return m.plugins.map((e: MarketplaceRow) => ({
    id: e.id,
    name: e.name ?? e.id,
    meta: [e.version, e.publisher, e.license].filter(Boolean).join(" · "),
    tags: contentTags(e.provides ?? {}),
    title: e.description ?? "",
    action: e.installedVersion === null ? "install" : e.update ? "update" : null,
    state: e.installedVersion === null ? null : e.update ? `Installed ${e.installedVersion}` : "Installed",
  }));
}

/** Whether a marketplace address is a git address (else a folder on this computer). */
export const isGitAddress = (s: string) => /^(https:\/\/|ssh:\/\/|git@|file:\/\/)\S+$/.test(s.trim());

const OFFICIAL = /^https:\/\/github\.com\/hugopaj\/latchworks-plugins(\.git)?\/?$/i;
/** The note shown while adding a marketplace: every one but the official one is not reviewed by us. */
export function addMarketplaceNote(source: string): string | null {
  const s = source.trim();
  if (!s || OFFICIAL.test(s)) return null;
  return "Plug-ins from this marketplace are not reviewed by the Latchworks maintainers. Install only what you trust.";
}

/** The marketplace's header label: its name, and whether it is reviewed. */
export function marketplaceLabel(m: Pick<MarketplaceStatus, "name" | "official">): { name: string; reviewed: boolean } {
  return { name: m.name, reviewed: m.official };
}

/**
 * The start-up notice when installed plug-ins are off (an update left them behind, a file went
 * missing): one sentence and a short fix, once per app version and set of plug-ins.
 */
export function offNotice(r: Pick<PluginsReport, "installed" | "app">, seen: string | null): { text: string; key: string } | null {
  const off = r.installed.filter((p) => !p.enabled && !p.bundled);
  if (!off.length) return null;
  const key = `${r.app}|${off.map((p) => `${p.id}@${p.version}`).sort().join(",")}`;
  if (seen === key) return null;
  const text = off.length === 1 ? `The plug-in ${off[0].name} is off: ${off[0].problem ?? "it no longer loads."} Open Help → Plug-ins to update it.` : `${off.length} plug-ins are off. Open Help → Plug-ins to update them.`;
  return { text, key };
}

/** Plug-in scripts grouped by plug-in, for Layout → Run script. */
export function scriptGroups(scripts: { plugin: string; pluginName: string; name: string; rel: string }[]): { plugin: string; label: string; scripts: { name: string; rel: string }[] }[] {
  const out = new Map<string, { plugin: string; label: string; scripts: { name: string; rel: string }[] }>();
  for (const s of scripts) {
    const g = out.get(s.plugin) ?? { plugin: s.plugin, label: s.pluginName, scripts: [] };
    g.scripts.push({ name: s.name, rel: s.rel });
    out.set(s.plugin, g);
  }
  return [...out.values()].sort((a, b) => a.label.localeCompare(b.label));
}
