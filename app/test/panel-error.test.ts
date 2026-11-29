// Panel error boundary helpers: run with `node --test test/panel-error.test.ts` in app/.
// The boundaries themselves are proven in a browser by test/resilience.e2e.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { clearPanelCrash, errorDetails, errorSummary, injectPanelCrash, panelCrashPending, subscribePanelCrash } from "../src/ui/panel-error.ts";

test("the summary is the first line of the error", () => {
  assert.equal(errorSummary(new TypeError("x is undefined\nmore")), "TypeError: x is undefined");
  assert.equal(errorSummary("plain"), "plain");
  assert.equal(errorSummary(null), "Unknown error");
});

test("the details name the panel, the error, the stack and the components", () => {
  const error = new RangeError("bad width");
  const text = errorDetails({ label: "waveforms", error, componentStack: "\n    at Waveforms\n    at PanelBoundary\n", at: new Date("2026-01-02T03:04:05Z"), userAgent: "UA" });
  assert.match(text, /^Panel: waveforms$/m);
  assert.match(text, /^Error: RangeError: bad width$/m);
  assert.match(text, /^Time: 2026-01-02T03:04:05.000Z$/m);
  assert.match(text, /^Browser: UA$/m);
  assert.match(text, /Stack:\nRangeError: bad width/);
  assert.match(text, /Components:\nat Waveforms\nat PanelBoundary$/);
});

test("an injected failure stays until the panel is reloaded, and tells subscribers", () => {
  let calls = 0;
  const stop = subscribePanelCrash(() => calls++);
  injectPanelCrash("browser");
  assert.equal(panelCrashPending("browser"), true);
  assert.equal(panelCrashPending("checks"), false);
  clearPanelCrash("browser");
  clearPanelCrash("browser");
  assert.equal(panelCrashPending("browser"), false);
  assert.equal(calls, 2);
  stop();
  injectPanelCrash("browser");
  assert.equal(calls, 2);
  clearPanelCrash("browser");
});
