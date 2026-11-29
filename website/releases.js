// Latchworks website: release data, OS detection and small page behaviours.
// Zero dependencies. The pure helpers at the top are exported so Node tests can import them;
// everything that touches the DOM runs only in a browser.

export const REPO = "HugoPaj/latchworks";
export const REPO_URL = `https://github.com/${REPO}`;
export const RELEASES_URL = `${REPO_URL}/releases`;
export const ACTIONS_URL = `${REPO_URL}/actions/workflows/build.yml`;
export const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
export const API_REPO = `https://api.github.com/repos/${REPO}`;

const CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Work out the visitor's operating system and CPU architecture.
 * @param {string} [ua] navigator.userAgent
 * @param {{platform?: string, architecture?: string, bitness?: string}} [uaData] high-entropy
 *   values from navigator.userAgentData, when the browser offers them
 * @returns {{os: "mac"|"windows"|"linux"|"unknown", arch: "arm64"|"x64"|null, label: string}}
 */
export function detectPlatform(ua = "", uaData = {}) {
  const p = String(uaData.platform || "").toLowerCase();
  const s = String(ua || "").toLowerCase();
  let os = "unknown";
  if (/android|iphone|ipad|ipod|cros/.test(s)) os = "unknown";
  else if (p === "macos" || /mac os x|macintosh/.test(s)) os = "mac";
  else if (p === "windows" || /windows nt|win64|win32/.test(s)) os = "windows";
  else if (p === "linux" || /linux|x11; (ubuntu|fedora)/.test(s)) os = "linux";

  let arch = null;
  const a = String(uaData.architecture || "").toLowerCase();
  if (a === "arm") arch = "arm64";
  else if (a === "x86") arch = "x64";
  else if (/aarch64|arm64/.test(s)) arch = "arm64";
  else if (/x86_64|x64|win64|amd64|wow64/.test(s)) arch = "x64";
  // Safari on Apple silicon still reports "Intel Mac OS X"; every Mac CI build is arm64.
  if (os === "mac" && !a) arch = "arm64";

  const label = { mac: "macOS", windows: "Windows", linux: "Linux", unknown: "your platform" }[os];
  return { os, arch, label };
}

/** @param {number} bytes */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

function archOf(name) {
  const n = name.toLowerCase();
  if (/aarch64|arm64/.test(n)) return "arm64";
  if (/x86_64|x64|amd64|universal/.test(n)) return "x64";
  return null;
}

function toAsset(a) {
  return {
    name: a.name,
    url: a.browser_download_url,
    size: a.size || 0,
    sizeLabel: formatBytes(a.size || 0),
    arch: archOf(a.name),
  };
}

function prefer(list, arch) {
  if (!list.length) return null;
  return list.find((a) => a.arch === arch) || list.find((a) => a.arch === "x64") || list[0];
}

/**
 * Match a GitHub release's assets to the installers .github/workflows/build.yml produces:
 * macOS .dmg, Windows NSIS .exe, Linux .AppImage / .deb / .rpm.
 * @param {any} release the JSON of GET /repos/{repo}/releases/latest (or null)
 * @param {{arch?: "arm64"|"x64"|null}} [opts]
 */
export function pickReleaseAssets(release, opts = {}) {
  const arch = opts.arch || null;
  const empty = {
    available: false,
    version: null,
    publishedAt: null,
    pageUrl: RELEASES_URL,
    mac: null,
    windows: null,
    appimage: null,
    deb: null,
    rpm: null,
  };
  if (!release || typeof release !== "object" || !Array.isArray(release.assets)) return empty;
  const assets = release.assets.filter((a) => a && a.name && a.browser_download_url).map(toAsset);
  const by = (re) => assets.filter((a) => re.test(a.name));
  const picked = {
    ...empty,
    version: release.tag_name || release.name || null,
    publishedAt: release.published_at || null,
    pageUrl: release.html_url || RELEASES_URL,
    mac: prefer(by(/\.dmg$/i), arch || "arm64"),
    windows: prefer(by(/\.exe$/i).filter((a) => !/uninstall/i.test(a.name)), arch || "x64"),
    appimage: prefer(by(/\.appimage$/i), arch || "x64"),
    deb: prefer(by(/\.deb$/i), arch || "x64"),
    rpm: prefer(by(/\.rpm$/i), arch || "x64"),
  };
  picked.available = Boolean(picked.mac || picked.windows || picked.appimage || picked.deb || picked.rpm);
  return picked;
}

/**
 * The single best download for the hero button.
 * @param {{os: string, label: string}} platform from detectPlatform
 * @param {ReturnType<typeof pickReleaseAssets>} picked
 * @returns {{href: string, label: string, meta: string, direct: boolean}}
 */
export function primaryDownload(platform, picked) {
  const os = platform?.os || "unknown";
  const label = os === "unknown" ? "Download Latchworks" : `Download for ${platform.label}`;
  const asset =
    os === "mac" ? picked?.mac : os === "windows" ? picked?.windows : os === "linux" ? picked?.appimage || picked?.deb || picked?.rpm : null;
  if (asset) {
    const ext = asset.name.split(".").pop();
    const meta = [picked.version, `.${ext}`, asset.sizeLabel].filter(Boolean).join(" · ");
    return { href: asset.url, label, meta, direct: true };
  }
  return { href: "./download.html", label, meta: picked?.available ? "See all installers" : "Pre-release · test builds on GitHub", direct: false };
}

/** @param {string} iso */
export function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" });
}

// ---------------------------------------------------------------------------------------
// Browser-only behaviour
// ---------------------------------------------------------------------------------------

export const OS_ICONS = {
  mac: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></svg>',
  windows: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M0 3.449L9.75 2.1v9.451H0m10.949-9.602L24 0v11.4H10.949M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-12.9-1.801"/></svg>',
  linux: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 1.5c-2.6 0-4.3 2.1-4.3 5 0 1.4.3 2.5-.6 3.9C5.6 12.6 4 15 4 17.6c0 .6.1 1.2.3 1.7-.9.4-1.8 1-1.6 1.8.3 1.2 2.6 1 4 1.6 1.2.5 2.3 0 2.7-.9h5.2c.4.9 1.5 1.4 2.7.9 1.4-.6 3.7-.4 4-1.6.2-.8-.7-1.4-1.6-1.8.2-.5.3-1.1.3-1.7 0-2.6-1.6-5-3.1-7.2-.9-1.4-.6-2.5-.6-3.9 0-2.9-1.7-5-4.3-5zm-1.6 4.1c.5 0 .8.5.8 1.1s-.3 1.1-.8 1.1-.8-.5-.8-1.1.3-1.1.8-1.1zm3.2 0c.5 0 .8.5.8 1.1s-.3 1.1-.8 1.1-.8-.5-.8-1.1.3-1.1.8-1.1zM12 8.4c.9 0 2.1.6 2.1 1.1S13 10.9 12 10.9s-2.1-.9-2.1-1.4 1.2-1.1 2.1-1.1zm0 3.7c2.3 0 3.9 2.4 3.9 5.2 0 1.3-.3 2.3-.8 3H8.9c-.5-.7-.8-1.7-.8-3 0-2.8 1.6-5.2 3.9-5.2z"/></svg>',
  unknown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 3v12m0 0l-5-5m5 5l5-5M4 21h16"/></svg>',
};

function cacheGet(key) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return undefined;
    const { t, v } = JSON.parse(raw);
    return Date.now() - t < CACHE_TTL_MS ? v : undefined;
  } catch {
    return undefined;
  }
}

function cacheSet(key, v) {
  try {
    sessionStorage.setItem(key, JSON.stringify({ t: Date.now(), v }));
  } catch {
    /* storage blocked: fine, we just refetch next time */
  }
}

/** Fetch JSON with a session cache. Resolves null on 404, rate limits or no network. */
async function getJSON(url) {
  const key = `lw:${url}`;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;
  try {
    const res = await fetch(url, { headers: { Accept: "application/vnd.github+json" } });
    if (res.status === 404) {
      cacheSet(key, null);
      return null;
    }
    if (!res.ok) return null;
    const json = await res.json();
    cacheSet(key, json);
    return json;
  } catch {
    return null;
  }
}

async function platformFromBrowser() {
  const nav = globalThis.navigator || {};
  let uaData = {};
  try {
    if (nav.userAgentData) {
      uaData = { platform: nav.userAgentData.platform };
      if (nav.userAgentData.getHighEntropyValues) {
        const hi = await nav.userAgentData.getHighEntropyValues(["architecture", "bitness"]);
        uaData = { ...uaData, ...hi };
      }
    }
  } catch {
    /* not offered */
  }
  return detectPlatform(nav.userAgent || "", uaData);
}

const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const setText = (sel, text) => $$(sel).forEach((el) => (el.textContent = text));

function renderPrimary(platform, picked) {
  const d = primaryDownload(platform, picked);
  for (const a of $$("[data-dl-primary]")) {
    a.href = d.href;
    if (d.direct) a.setAttribute("download", "");
    else a.removeAttribute("download");
    a.setAttribute("aria-label", d.direct ? `${d.label} (${d.meta})` : d.label);
    const icon = a.querySelector("[data-dl-icon]");
    if (icon) icon.innerHTML = OS_ICONS[platform.os] || OS_ICONS.unknown;
    const label = a.querySelector("[data-dl-label]");
    if (label) label.textContent = d.label;
  }
  setText("[data-dl-meta]", d.meta);
}

function renderRelease(picked, channel = "stable") {
  const statusEls = $$("[data-release-status]");
  const test = channel === "test";
  for (const a of $$("[data-release-link]")) a.href = test ? ACTIONS_URL : picked.pageUrl;
  if (test) {
    setText("[data-release-version]", "Latest test build");
    for (const el of statusEls) el.textContent = "Built from the newest code on every change. May have rough edges.";
  } else if (picked.available) {
    setText("[data-release-version]", picked.version || "Latest release");
    setText("[data-release-date]", picked.publishedAt ? `Released ${formatDate(picked.publishedAt)}` : "");
    for (const el of statusEls) el.textContent = picked.publishedAt ? `Released ${formatDate(picked.publishedAt)}` : "";
  } else {
    setText("[data-release-version]", "No release yet");
    setText("[data-release-date]", "");
    for (const el of statusEls) {
      el.innerHTML = `The first release is on its way. Until then, get the <a class="u" href="${ACTIONS_URL}">latest test build</a>.`;
    }
  }
  document.documentElement.dataset.release = picked.available ? "live" : "pre";

  for (const a of $$("[data-asset]")) {
    const asset = test ? null : picked[a.dataset.asset];
    const meta = a.querySelector("[data-asset-meta]");
    if (test) {
      a.href = ACTIONS_URL;
      a.removeAttribute("download");
      a.classList.remove("is-pending");
      if (meta) meta.textContent = "";
      a.removeAttribute("title");
    } else if (asset) {
      a.href = asset.url;
      a.setAttribute("download", "");
      a.classList.remove("is-pending");
      if (meta) meta.textContent = asset.sizeLabel;
      a.title = asset.name;
    } else {
      a.href = picked.available ? picked.pageUrl : ACTIONS_URL;
      a.removeAttribute("download");
      a.classList.add("is-pending");
      if (meta) meta.textContent = picked.available ? "Not in this release" : "Test build";
    }
  }
}

function initCopy() {
  for (const btn of $$("[data-copy], [data-copy-text]")) {
    btn.addEventListener("click", async () => {
      const target = btn.dataset.copy ? document.getElementById(btn.dataset.copy) : null;
      const text = (target ? target.innerText : btn.dataset.copyText || "").trim();
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = Object.assign(document.createElement("textarea"), { value: text });
        ta.style.cssText = "position:fixed;opacity:0";
        document.body.append(ta);
        ta.select();
        try { document.execCommand("copy"); } catch { /* nothing more to try */ }
        ta.remove();
      }
      if (btn.classList.contains("cmd")) {
        btn.classList.add("is-copied");
        setTimeout(() => btn.classList.remove("is-copied"), 1400);
        return;
      }
      const label = btn.querySelector("[data-copy-label]");
      if (label) {
        btn.dataset.label ||= label.textContent;
        label.textContent = "Copied";
        btn.classList.add("is-copied");
        setTimeout(() => {
          label.textContent = btn.dataset.label;
          btn.classList.remove("is-copied");
        }, 1600);
        return;
      }
      const old = btn.dataset.label || btn.textContent;
      btn.dataset.label = old;
      btn.textContent = "Copied";
      btn.classList.add("is-copied");
      setTimeout(() => {
        btn.textContent = old;
        btn.classList.remove("is-copied");
      }, 1400);
    });
  }
}

function initTabs() {
  for (const list of $$("[role=tablist]")) {
    const tabs = $$("[role=tab]", list);
    const select = (tab, focus) => {
      for (const t of tabs) {
        const on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        const panel = document.getElementById(t.getAttribute("aria-controls"));
        if (panel) panel.hidden = !on;
      }
      if (focus) tab.focus();
    };
    tabs.forEach((t, i) => {
      t.addEventListener("click", () => select(t, false));
      t.addEventListener("keydown", (e) => {
        const n = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
        if (!n) return;
        e.preventDefault();
        select(tabs[(i + n + tabs.length) % tabs.length], true);
      });
    });
  }
}

function highlightPlatform(platform) {
  for (const card of $$("[data-platform-card]")) {
    card.classList.toggle("is-current", card.dataset.platformCard === platform.os);
  }
}

function initNav() {
  const nav = document.querySelector(".nav");
  if (!nav) return;
  const update = () => nav.classList.toggle("is-scrolled", window.scrollY > 8);
  update();
  window.addEventListener("scroll", update, { passive: true });
}

async function main() {
  initTabs();
  initCopy();
  initNav();
  const year = new Date().getFullYear();
  setText("[data-year]", String(year));

  const platform = await platformFromBrowser();
  document.documentElement.dataset.os = platform.os;
  highlightPlatform(platform);
  renderPrimary(platform, pickReleaseAssets(null));

  const [release, repo] = await Promise.all([getJSON(API_LATEST), getJSON(API_REPO)]);
  const picked = pickReleaseAssets(release, { arch: platform.arch });
  renderPrimary(platform, picked);
  renderRelease(picked);

  for (const btn of $$("[data-channel]")) {
    btn.addEventListener("click", () => {
      for (const b of $$("[data-channel]")) b.setAttribute("aria-pressed", String(b === btn));
      renderRelease(picked, btn.dataset.channel);
    });
  }

  if (repo && Number.isFinite(repo.stargazers_count)) {
    const n = repo.stargazers_count;
    const count = n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n);
    for (const el of $$("[data-stars-label]")) {
      el.innerHTML = "";
      const strong = document.createElement("strong");
      strong.textContent = count;
      el.append(strong, n === 1 ? " GitHub star" : " GitHub stars");
    }
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", main);
  else main();
}
