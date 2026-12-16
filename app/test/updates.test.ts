// The update prompt's decisions (src/model/updates.ts): run with `node --test test/updates.test.ts`
// in app/. The backend's side (off without a key, which packages install, the channels) is
// app/src-tauri/src/updater.rs's own tests; the manifest the release job writes is
// test/updater-manifest.test.ts at the repository root.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHECK_EVERY_MS,
  checkDue,
  DEFAULT_UPDATE_SETTINGS,
  pinnedAgainst,
  readUpdateSettings,
  releaseNotesText,
  shouldOffer,
  updatePromptView,
  updatesOffText,
  type UpdateOffer,
  type UpdaterInfo,
} from "../src/model/updates.ts";

const offer: UpdateOffer = { version: "0.4.0", notes: "## What's Changed\r\n* Symbols in the package\r\n\r\n\r\n\r\n**Full Changelog**: https://github.com/x/y/compare/v0.3.23...v0.4.0\n<!-- hidden -->", date: null, page: "https://github.com/HugoPaj/latchworks/releases/tag/v0.4.0" };
const info: UpdaterInfo = { enabled: true, off: null, install: "self", bundle: "appimage", version: "0.3.23" };

test("settings: defaults, and anything unreadable left at its default", () => {
  assert.deepEqual(readUpdateSettings(null), DEFAULT_UPDATE_SETTINGS);
  assert.deepEqual(readUpdateSettings("not json"), DEFAULT_UPDATE_SETTINGS);
  assert.deepEqual(readUpdateSettings('{"on":false,"channel":"latest","skipped":" 0.4.0 ","lastCheck":5}'), { on: false, channel: "latest", skipped: "0.4.0", lastCheck: 5 });
  assert.deepEqual(readUpdateSettings('{"on":"yes","channel":"nightly","skipped":"","lastCheck":"x"}'), DEFAULT_UPDATE_SETTINGS);
});

test("checks on start and once a day, never when off", () => {
  const s = { ...DEFAULT_UPDATE_SETTINGS, lastCheck: 1_000_000 };
  assert.equal(checkDue(s, 1_000_001, false), true, "on start, even right after a check");
  assert.equal(checkDue(s, 1_000_000 + CHECK_EVERY_MS - 1, true), false);
  assert.equal(checkDue(s, 1_000_000 + CHECK_EVERY_MS, true), true);
  assert.equal(checkDue(s, 10, true), true, "a clock set back checks");
  assert.equal(checkDue({ ...s, on: false }, 1_000_001, false), false);
  assert.equal(checkDue({ ...s, lastCheck: null }, 5, true), true);
});

test("a skipped version is not offered again; a newer one is", () => {
  const s = { ...DEFAULT_UPDATE_SETTINGS, skipped: "0.4.0" };
  assert.equal(shouldOffer(offer, s), false);
  assert.equal(shouldOffer({ ...offer, version: "0.4.1" }, s), true);
  assert.equal(shouldOffer(null, DEFAULT_UPDATE_SETTINGS), false);
});

test("the prompt: ready with the notes, or where to download for a .deb", () => {
  const v = updatePromptView(offer, info, []);
  assert.equal(v.mode, "ready");
  assert.equal(v.title, "Latchworks 0.4.0 is ready");
  assert.equal(v.notes, "## What's Changed\n* Symbols in the package");
  assert.equal(v.pinned, null);
  assert.equal(v.notice, null);
  const deb = updatePromptView(offer, { ...info, install: "notice", bundle: "deb" }, []);
  assert.equal(deb.mode, "notice");
  assert.equal(deb.title, "Latchworks 0.4.0 is out");
  assert.equal(deb.notice, "This .deb install does not update itself. Download the new version from the release page.");
  assert.equal(deb.page, offer.page);
  assert.ok(releaseNotesText("x".repeat(7000)).endsWith("\n…"));
});

test("the prompt names an open project whose pins the new version would break", () => {
  const projects = [
    { name: "bandgap", pins: { app: "0.3.23", frozenAt: "2026-12-01" } },
    { name: "ota", pins: { app: "^0.3.0" } },
    { name: "free" },
    { name: "wide", pins: { app: ">=0.3.0" } },
    { name: "stale", pins: { app: "0.2.9" } },
    { name: "bandgap", pins: { app: "0.3.23" } },
  ];
  // `stale` already fails on this version, so the update changes nothing for it.
  assert.deepEqual(pinnedAgainst(projects, "0.4.0", "0.3.23"), [{ name: "bandgap", range: "0.3.23" }, { name: "ota", range: "^0.3.0" }]);
  assert.equal(updatePromptView(offer, info, projects.slice(0, 1)).pinned, "bandgap is pinned to Latchworks 0.3.23. Keep this version for it, or freeze its pins again after updating.");
  assert.equal(updatePromptView(offer, info, projects).pinned, "bandgap and ota are pinned to other Latchworks versions. Keep this version for them, or freeze their pins again after updating.");
  assert.equal(updatePromptView({ ...offer, version: "0.3.24" }, info, projects).pinned, "bandgap is pinned to Latchworks 0.3.23. Keep this version for it, or freeze its pins again after updating.");
});

test("why updates are off, each with what to do", () => {
  assert.match(updatesOffText(null, DEFAULT_UPDATE_SETTINGS)!, /desktop app/);
  assert.match(updatesOffText({ ...info, enabled: false, off: "env" }, DEFAULT_UPDATE_SETTINGS)!, /^LATCHWORKS_NO_UPDATE turns updates off here\. Unset it/);
  assert.match(updatesOffText({ ...info, enabled: false, off: "unsigned" }, DEFAULT_UPDATE_SETTINGS)!, /release page/);
  assert.match(updatesOffText({ ...info, enabled: false, off: "dev" }, DEFAULT_UPDATE_SETTINGS)!, /development build/);
  assert.match(updatesOffText(info, { ...DEFAULT_UPDATE_SETTINGS, on: false })!, /Turn on Check for updates/);
  assert.equal(updatesOffText(info, DEFAULT_UPDATE_SETTINGS), null);
});
