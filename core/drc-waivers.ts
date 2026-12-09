// DRC waivers: findings the designer has looked at and accepted, kept with the cell
// (`Cell.drcWaivers`, saved in its file). A waiver names a finding by its rule, layer and place,
// so it outlives a rerun of the check and lapses by itself when the geometry under it changes.
// Pure; shared by the app, the CLI and tests.

/** What a waiver needs from a finding: the built-in DRC's and a foundry deck's both have it. */
export interface WaivableFinding {
  rule: string;
  layer?: string;
  bbox?: { x1: number; y1: number; x2: number; y2: number };
  message: string;
}

export interface DrcWaiver {
  /** `drcWaiverKey` of the finding. */
  key: string;
  rule: string;
  layer?: string;
  /** The finding's message when it was waived, for the list of waivers. */
  message: string;
  /** Why it is acceptable. */
  reason?: string;
  /** When it was waived (ISO time). */
  at?: string;
}

/** A finding's identity: its rule, layer and box (nm). Findings without a place cannot be waived. */
export function drcWaiverKey(f: WaivableFinding): string | null {
  if (!f.bbox) return null;
  const b = f.bbox;
  return `${f.rule}|${f.layer ?? ""}|${Math.round(b.x1)},${Math.round(b.y1)},${Math.round(b.x2)},${Math.round(b.y2)}`;
}

export function isWaived(f: WaivableFinding, waivers: readonly DrcWaiver[] | undefined): boolean {
  if (!waivers?.length) return false;
  const key = drcWaiverKey(f);
  return !!key && waivers.some((w) => w.key === key);
}

/** The findings that still count, and the ones waived. */
export function splitWaived<T extends WaivableFinding>(findings: readonly T[], waivers: readonly DrcWaiver[] | undefined): { active: T[]; waived: T[] } {
  if (!waivers?.length) return { active: [...findings], waived: [] };
  const keys = new Set(waivers.map((w) => w.key));
  const active: T[] = [];
  const waived: T[] = [];
  for (const f of findings) {
    const k = drcWaiverKey(f);
    (k && keys.has(k) ? waived : active).push(f);
  }
  return { active, waived };
}

/** Adds waivers for the findings (each once); returns the same list when nothing new is waived. */
export function waiveFindings(waivers: readonly DrcWaiver[] | undefined, findings: readonly WaivableFinding[], reason?: string, at = new Date().toISOString()): DrcWaiver[] {
  const list = [...(waivers ?? [])];
  const have = new Set(list.map((w) => w.key));
  let added = false;
  for (const f of findings) {
    const key = drcWaiverKey(f);
    if (!key || have.has(key)) continue;
    have.add(key);
    added = true;
    list.push({ key, rule: f.rule, ...(f.layer ? { layer: f.layer } : {}), message: f.message, ...(reason?.trim() ? { reason: reason.trim() } : {}), at });
  }
  return added ? list : [...(waivers ?? [])];
}

/** Removes the waivers with these keys. */
export function unwaive(waivers: readonly DrcWaiver[] | undefined, keys: readonly string[]): DrcWaiver[] {
  const drop = new Set(keys);
  return (waivers ?? []).filter((w) => !drop.has(w.key));
}

/** Waivers whose finding the last run no longer reports (fixed, or moved): shown so they can be cleared. */
export function staleWaivers(waivers: readonly DrcWaiver[] | undefined, findings: readonly WaivableFinding[]): DrcWaiver[] {
  const seen = new Set(findings.map(drcWaiverKey).filter(Boolean) as string[]);
  return (waivers ?? []).filter((w) => !seen.has(w.key));
}

/** Reads waivers from a cell file, dropping anything malformed. */
export function readDrcWaivers(raw: unknown): DrcWaiver[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((w): w is DrcWaiver => !!w && typeof w === "object" && typeof (w as DrcWaiver).key === "string" && typeof (w as DrcWaiver).rule === "string" && typeof (w as DrcWaiver).message === "string");
  return out.length ? out : undefined;
}
