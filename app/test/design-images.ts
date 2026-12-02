// Renders the specimen images in docs/design/ for DESIGN.md from the app's own stylesheets and
// icons, in the light and the dark theme. Rerun it after changing tokens or component CSS:
//   cd app && node test/design-images.ts

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchBrowser, tempDir } from "./e2e-env.ts";

const app = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(app, "..", "docs", "design");
const src = join(app, "src");
const css = ["styles.css", "ui/analyses.css", "ui/specs.css", "ui/silicon.css", "ui/review.css", "ui/layout-compare.css"];

// Icon paths and trace colours, read from the source so the images follow it.
const iconSrc = readFileSync(join(src, "ui/Icon.tsx"), "utf8");
const iconBlock = (name: string) => {
  const body = iconSrc.split(`const ${name} = {`)[1].split("} as const")[0];
  return [...body.matchAll(/^\s*(\w+): "([^"]+)"/gm)].map((m) => [m[1], m[2]] as const);
};
const SMALL = iconBlock("SMALL");
const TOOL = iconBlock("TOOL");
const traces = [...readFileSync(join(src, "ui/colors.ts"), "utf8").matchAll(/"(#[0-9a-f]{6})"/gi)].map((m) => m[1]);
const FILLED = ["M5 3v10l8-5z", "M4 4h8v8H4z"]; // play and stop, as in Icon.tsx
const icon = (d: string, box: number, px = box) =>
  `<svg class="ico" width="${px}" height="${px}" viewBox="0 0 ${box} ${box}" fill="${FILLED.includes(d) ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
const small = (n: string) => icon(SMALL.find(([k]) => k === n)![1], 16);
const tool = (n: string, px = 22) => icon(TOOL.find(([k]) => k === n)![1], 24, px);

const sw = (token: string, note = "") =>
  `<div class="sw"><i style="background:var(${token})"></i><b>${token}</b><span>${note}</span></div>`;

const shots: Record<string, string> = {
  surfaces: `
    <div class="stack-demo">
      <div class="lbl">--bg</div>
      <div class="card" style="padding:0 0 3px">
        <div class="card-head"><b>--shell</b><span class="muted small">panel frame</span></div>
        <div style="margin:0 3px;background:var(--panel);border:1px solid var(--line);border-radius:9px;padding:14px">
          <b>--panel</b> <span class="muted small">content card</span>
          <div class="seg" style="margin-top:12px;width:max-content"><button class="on">--raised</button><button>Off</button><button>Off</button></div>
          <div style="margin-top:12px;background:var(--sheet);border:1px solid var(--line);border-radius:8px;height:56px;padding:10px;background-image:radial-gradient(var(--grid) 1px,transparent 1px);background-size:12px 12px"><b>--sheet</b></div>
        </div>
      </div>
    </div>
    <div class="sw-grid" style="margin-top:18px">
      ${sw("--bg")}${sw("--shell")}${sw("--panel")}${sw("--sheet")}${sw("--raised")}${sw("--field")}
      ${sw("--line")}${sw("--line-strong")}${sw("--grid")}${sw("--ink")}${sw("--ink-dim")}${sw("--ink-faint")}
    </div>`,
  colors: `
    <h4>Accent</h4>
    <div class="sw-grid">${sw("--accent", "focus, checks")}${sw("--btn", "primary button")}${sw("--accent-soft", "selected row")}</div>
    <h4>Status</h4>
    <div class="sw-grid">${sw("--good")}${sw("--warn")}${sw("--error")}${sw("--good-soft")}${sw("--warn-soft")}${sw("--error-soft")}</div>
    <h4>Domain</h4>
    <div class="sw-grid">${sw("--wire", "wires")}${sw("--pin", "pins")}${sw("--sheet-select", "selection")}${sw("--select", "cursors")}${sw("--op-ink", "op. point")}
      ${sw("--region-saturation")}${sw("--region-triode")}${sw("--region-subthreshold")}${sw("--region-cutoff")}</div>
    <h4>Plot traces <span class="muted">traceColor(i)</span></h4>
    <div class="traces">${traces.map((c, i) => `<div><i style="background:${c}"></i><span>${i}</span></div>`).join("")}</div>`,
  type: `
    <table class="spec">
      ${[
        ["26", "600", "h1 · start screen", "Latchworks"],
        ["15", "600", "h2 · dialog and section titles", "Export layout"],
        ["13", "400", "Body · the default", "The amplifier meets every spec at TT 27 °C."],
        ["12", "550", "Dense · toolbars, small buttons", "Overlay · Points · Fit"],
        ["11.5", "500", "Labels, captions, table heads", "Width · Ribbon caption"],
        ["10.5", "600", "Badges, counts, tags", "ERROR · 3"],
      ]
        .map(([s, w, role, text]) => `<tr><td class="m">${s} px · ${w}</td><td><span style="font-size:${s}px;font-weight:${w};${s === "26" ? "letter-spacing:-0.025em" : ""}">${text}</span></td><td class="muted small">${role}</td></tr>`)
        .join("")}
      <tr><td class="m">12 px · tabular</td><td><span style="font-size:12px;font-variant-numeric:tabular-nums">.tran 10p 40n · 15.244 ns</span></td><td class="muted small">Netlists, logs, figures that line up</td></tr>
    </table>
    <div style="display:flex;gap:22px;margin-top:14px;align-items:baseline">
      <span style="color:var(--ink)">--ink primary</span><span style="color:var(--ink-dim)">--ink-dim secondary</span><span style="color:var(--ink-faint)">--ink-faint hint</span>
    </div>`,
  shape: `
    <div class="radii">${[5, 7, 8, 9, 12, 16, 999].map((r) => `<div><i style="border-radius:${r}px"></i><span>${r === 999 ? "pill" : r + " px"}</span></div>`).join("")}</div>
    <div class="elev">
      ${["--shadow-xs", "--raised-shadow", "--shadow-sm", "--shadow"].map((s) => `<div style="box-shadow:var(${s})"><b>${s}</b></div>`).join("")}
    </div>`,
  buttons: `
    <div class="sp-row"><button class="primary">Simulate</button><button class="ghost">Cancel</button><button class="ghost danger">Delete cell</button><button class="ghost" disabled>Disabled</button></div>
    <div class="sp-row"><button class="primary small">Apply</button><button class="primary big">Create project</button><button class="icon" title="Search">${small("search")}</button><button class="icon small">${small("plus")}</button><button class="x">×</button><a class="link">Open the log</a></div>
    <div class="sp-row">
      <div class="seg"><button class="on">Time</button><button>FFT</button><button>Eye</button><button>XY</button></div>
      <div class="tabs"><span class="tab on"><span class="tab-name">inverter</span></span><span class="tab"><span class="tab-name">ota</span></span></div>
      <div class="rb-tabs" style="padding:0"><button class="rb-tab">Draw</button><button class="rb-tab on">Simulate</button><button class="rb-tab">View</button></div>
    </div>
    <div class="sp-row"><span class="tag">SKY130</span><span class="tag accent">saturation</span><span class="count error">3</span><span class="count warn">2</span><span class="count ok">0</span>
      <span class="error"><span class="badge">Error</span></span><span class="warning"><span class="badge">Warning</span></span><kbd>Ctrl K</kbd></div>
    <div class="rb-groups" style="margin:6px 0 0;width:max-content">
      <div class="rb-group"><div class="rb-items"><button class="rb-btn">${tool("simMc")}<span>Analyses</span></button><button class="rb-btn on">${tool("wire")}<span>Wire</span></button></div></div>
      <div class="rb-group"><div class="rb-items"><button class="rb-btn">${tool("rotate")}<span>Rotate</span></button><button class="rb-btn">${tool("mirror")}<span>Mirror</span></button></div></div>
    </div>`,
  fields: `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 18px;width:460px">
      <label class="field"><span class="field-label">Width</span><span class="field-input"><input value="2 µm"></span><span class="field-note">0.42 to 100 µm</span></label>
      <label class="field"><span class="field-label">Length (focused)</span><span class="field-input"><input value="150 nm" style="border-color:var(--accent);box-shadow:var(--ring)"></span></label>
      <label class="field bad"><span class="field-label">Fingers</span><span class="field-input"><input value="0"></span><span class="field-note bad">Minimum is 1</span></label>
      <label class="field"><span class="field-label">Corner</span><span class="field-input"><button class="select">Typical (TT, 27 °C)</button></span></label>
    </div>
    <div class="sp-row" style="margin-top:6px"><span class="si-unit"><input value="0.15"><i>µm</i></span><input placeholder="Search devices" style="width:180px"></div>`,
  overlays: `
    <div style="display:flex;gap:22px;align-items:flex-start">
      <div class="menu" style="position:relative;top:0;animation:none">
        <div class="menu-title">Export</div>
        <button>${small("save")}<span class="menu-grow">Save</span><kbd>Ctrl S</kbd></button>
        <button class="on">${small("popout")}<span class="menu-grow">Export netlist…</span></button>
        <button aria-checked="true">Show grid</button>
        <hr><button class="danger">${small("close")}<span class="menu-grow">Close project</span></button>
      </div>
      <div class="dialog" style="animation:none;width:340px">
        <div class="dialog-head"><h2>Delete cell</h2><button class="x">×</button></div>
        <p class="muted">“ota” and its layout are removed from the project. Undo brings them back.</p>
        <div class="dialog-foot" style="position:static;margin:16px 0 0;padding:0;background:none"><button class="ghost">Cancel</button><button class="primary">Delete cell</button></div>
      </div>
    </div>`,
  feedback: `
    <div style="width:520px">
      <div class="signoff-note not-ready">Not signed off: Magic DRC flags the poly resistor's contact. Use KLayout DRC for this device.</div>
      <div class="signoff-note ready">Signed off with every deck in the package.</div>
      <div style="background:var(--panel);border:1px solid var(--line);border-radius:9px;margin-top:10px">
      <ul class="checks" style="overflow:visible">
        <li class="error"><button class="check-main"><span class="check-text"><span class="check-head"><b>Net “a” has one pin</b><span class="badge">Must fix</span></span><span>Connect it to a device or remove the wire.</span></span></button><button class="primary small">Fix</button></li>
        <li class="warning"><button class="check-main"><span class="check-text"><span class="check-head"><b>M2 is in triode at TT</b><span class="badge">Check</span></span><span>Widen M2 or lower its gate drive.</span></span></button></li>
      </ul>
      </div>
      <div class="toast" style="position:relative;left:0;bottom:0;transform:none;animation:none;display:inline-block;margin-top:10px">Version kept. Compare with it from Edit → Compare.</div>
    </div>`,
  icons: `
    <h4>Small · 16 px grid · chrome</h4>
    <div class="icons">${SMALL.map(([n, d]) => `<div title="${n}">${icon(d, 16)}<span>${n}</span></div>`).join("")}</div>
    <h4>Tool · 24 px grid · ribbon and browser</h4>
    <div class="icons">${TOOL.map(([n, d]) => `<div title="${n}">${icon(d, 24, 22)}<span>${n}</span></div>`).join("")}</div>`,
};

const page = `<!doctype html><html><head><meta charset="utf-8">
${css.map((f) => `<link rel="stylesheet" href="${pathToFileURL(join(src, f))}">`).join("\n")}
<style>
  html, body, #root { height: auto; overflow: visible; }
  body { padding: 0; background: var(--bg); }
  section { width: max-content; min-width: 560px; padding: 22px 24px; margin-bottom: 80px; background: var(--bg); position: relative; }
  h4 { margin: 14px 0 8px; } h4:first-child { margin-top: 0; }
  .sp-row { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; }
  .sw-grid { display: grid; grid-template-columns: repeat(3, 190px); gap: 8px; }
  .sw { display: grid; grid-template-columns: 30px 1fr; grid-template-rows: auto auto; column-gap: 9px; align-items: center; }
  .sw i { grid-row: span 2; width: 30px; height: 30px; border-radius: 8px; border: 1px solid var(--line-strong); }
  .sw b { font-size: 12px; font-weight: 550; } .sw span { font-size: 11px; color: var(--ink-faint); }
  .traces { display: flex; gap: 8px; } .traces div { display: grid; justify-items: center; gap: 4px; font-size: 11px; color: var(--ink-faint); }
  .traces i { width: 44px; height: 6px; border-radius: 3px; }
  .stack-demo { background: var(--bg); border: 1px dashed var(--line-strong); border-radius: 14px; padding: 10px 14px 14px; width: 420px; }
  .stack-demo .lbl { font-size: 12px; font-weight: 550; color: var(--ink-dim); margin-bottom: 8px; }
  .stack-demo b { font-weight: 600; font-size: 12px; }
  .spec { border-collapse: collapse; } .spec td { padding: 7px 18px 7px 0; vertical-align: baseline; border-bottom: 1px solid var(--line); }
  .spec td.m { font-size: 11.5px; font-variant-numeric: tabular-nums; color: var(--ink-faint); white-space: nowrap; }
  .radii { display: flex; gap: 18px; } .radii div { display: grid; justify-items: center; gap: 6px; font-size: 11.5px; color: var(--ink-dim); }
  .radii i { width: 64px; height: 44px; background: var(--panel); border: 1px solid var(--line-strong); }
  .elev { display: flex; gap: 22px; margin-top: 22px; }
  .elev div { width: 130px; height: 64px; display: grid; place-items: center; background: var(--panel); border-radius: 12px; border: 1px solid var(--line); }
  .elev b { font-size: 12px; font-weight: 550; }
  .icons { display: grid; grid-template-columns: repeat(10, 64px); gap: 4px; color: var(--ink); }
  .icons div { display: grid; justify-items: center; gap: 4px; padding: 8px 2px; border-radius: 8px; background: var(--panel); border: 1px solid var(--line); }
  .icons span { font-size: 9.5px; color: var(--ink-faint); max-width: 60px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style></head><body>
${Object.entries(shots).map(([id, html]) => `<section id="${id}">${html}</section>`).join("\n")}
</body></html>`;

const dir = tempDir("design-images-");
const file = join(dir, "specimens.html");
writeFileSync(file, page);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const browser = await launchBrowser();
try {
  const pg = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 1100, height: 900 } });
  await pg.goto(pathToFileURL(file).href);
  for (const theme of ["light", "dark"]) {
    await pg.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    await pg.evaluate(() => document.fonts.ready);
    for (const id of Object.keys(shots)) {
      await pg.locator(`#${id}`).screenshot({ path: join(out, `${id}-${theme}.png`), animations: "disabled" });
    }
  }
  console.log(`Wrote ${Object.keys(shots).length * 2} images to ${out}`);
} finally {
  await browser.close();
}
