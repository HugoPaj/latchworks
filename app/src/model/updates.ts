// The update prompt (docs/ecosystem-plan.md, G2), pure: when the window asks for an update, which
// offer it shows, what the prompt says and which open project's pins the new version would break.
// The desktop backend checks, downloads and installs (app/src-tauri/src/updater.rs); the store
// (app/src/update-store.ts) wires the two; the settings live in this window's localStorage.

import { satisfiesVersion } from "../../../core/version-pins.ts";
import type { ProjectPins } from "../../../core/model/types.ts";

export type UpdateChannel = "stable" | "latest";
export const UPDATE_CHANNELS: readonly UpdateChannel[] = ["stable", "latest"];

export interface UpdateSettings {
  /** Check for updates (on by default). */
  on: boolean;
  /** `stable`: releases without a prerelease suffix; `latest`: every release. */
  channel: UpdateChannel;
  /** A version the user chose to skip: never offered again (a newer one is). */
  skipped: string | null;
  /** When the last check answered (ms since the epoch). */
  lastCheck: number | null;
}

export const UPDATE_SETTINGS_KEY = "latchworks.updates";
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
/** The first check waits this long after start, so opening a project comes first. */
export const FIRST_CHECK_DELAY_MS = 10_000;

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = { on: true, channel: "stable", skipped: null, lastCheck: null };

/** The saved settings, anything unreadable left at its default. */
export function readUpdateSettings(raw: string | null | undefined): UpdateSettings {
  let v: unknown = null;
  try {
    v = raw ? JSON.parse(raw) : null;
  } catch {
    v = null;
  }
  const r = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return {
    on: typeof r.on === "boolean" ? r.on : true,
    channel: r.channel === "latest" ? "latest" : "stable",
    skipped: typeof r.skipped === "string" && r.skipped.trim() ? r.skipped.trim() : null,
    lastCheck: typeof r.lastCheck === "number" && Number.isFinite(r.lastCheck) ? r.lastCheck : null,
  };
}

/** Whether a check is due: on start always, then once a day (a laptop woken after two days checks at once). */
export function checkDue(s: UpdateSettings, now: number, started: boolean): boolean {
  if (!s.on) return false;
  if (!started) return true;
  return s.lastCheck === null || now - s.lastCheck >= CHECK_EVERY_MS || now < s.lastCheck;
}

/** What the backend says about this copy (`updater_info`). */
export interface UpdaterInfo {
  enabled: boolean;
  off: "env" | "unsigned" | "dev" | null;
  /** `self`: downloads and installs itself; `notice`: a .deb or .rpm, told where to download. */
  install: "self" | "notice";
  bundle: string | null;
  version: string;
}

/** An update the channel offers (`check_update`). */
export interface UpdateOffer {
  version: string;
  notes: string;
  date: string | null;
  /** The release's page. */
  page: string;
}

/** Whether to show an offer: not one the user skipped. */
export function shouldOffer(offer: UpdateOffer | null, s: UpdateSettings): offer is UpdateOffer {
  return !!offer && offer.version !== s.skipped;
}

/** Why updates are off here, in one sentence and a short fix; null when they are on. */
export function updatesOffText(info: UpdaterInfo | null, s: UpdateSettings): string | null {
  if (!info) return "Updates come with the desktop app. Download it from the Latchworks website.";
  if (info.off === "env") return "LATCHWORKS_NO_UPDATE turns updates off here. Unset it to check again.";
  if (info.off === "unsigned") return "This build has no update key. Download new versions from the release page.";
  if (info.off === "dev") return "A development build does not update itself. Pull and build again.";
  if (!s.on) return "Updates are off. Turn on Check for updates to hear of new versions.";
  return null;
}

export interface OpenProject {
  name: string;
  pins?: ProjectPins;
}

/** The open projects whose app pin the new version would no longer meet (and the running one does). */
export function pinnedAgainst(projects: readonly OpenProject[], newVersion: string, running: string): { name: string; range: string }[] {
  const out: { name: string; range: string }[] = [];
  const seen = new Set<string>();
  for (const p of projects) {
    const range = p.pins?.app;
    if (!range || satisfiesVersion(newVersion, range) || !satisfiesVersion(running, range)) continue;
    const key = `${p.name}\u0000${range}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: p.name, range });
  }
  return out;
}

export interface UpdatePromptView {
  /** `ready`: downloaded, Restart now installs it; `notice`: download it from the release page. */
  mode: "ready" | "notice";
  title: string;
  notes: string;
  /** One sentence naming the open projects pinned to this version, with what to do; null when none. */
  pinned: string | null;
  /** For a `notice`: why this copy does not update itself and where to get the new one. */
  notice: string | null;
  page: string;
}

const MAX_NOTES = 6000;

/** Release notes as plain text: GitHub's comments and the changelog link dropped, kept short. */
export function releaseNotesText(notes: string): string {
  let t = notes.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  t = t.split("\n").filter((l) => !/^\*\*Full Changelog\*\*/.test(l.trim())).join("\n");
  t = t.replace(/\n{3,}/g, "\n\n").trim();
  return t.length > MAX_NOTES ? `${t.slice(0, MAX_NOTES).trimEnd()}\n…` : t;
}

const listNames = (names: string[]) => (names.length <= 1 ? names.join("") : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/** What the prompt says. */
export function updatePromptView(offer: UpdateOffer, info: Pick<UpdaterInfo, "install" | "version" | "bundle">, projects: readonly OpenProject[]): UpdatePromptView {
  const pins = pinnedAgainst(projects, offer.version, info.version);
  let pinned: string | null = null;
  if (pins.length === 1) pinned = `${pins[0].name} is pinned to Latchworks ${pins[0].range}. Keep this version for it, or freeze its pins again after updating.`;
  else if (pins.length > 1) pinned = `${listNames(pins.map((p) => p.name))} are pinned to other Latchworks versions. Keep this version for them, or freeze their pins again after updating.`;
  const mode = info.install === "self" ? "ready" : "notice";
  return {
    mode,
    title: mode === "ready" ? `Latchworks ${offer.version} is ready` : `Latchworks ${offer.version} is out`,
    notes: releaseNotesText(offer.notes),
    pinned,
    notice: mode === "notice" ? `${info.bundle === "deb" || info.bundle === "rpm" ? `This .${info.bundle} install` : "This copy"} does not update itself. Download the new version from the release page.` : null,
    page: offer.page,
  };
}
