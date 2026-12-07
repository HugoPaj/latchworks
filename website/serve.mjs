// Preview the website locally: node website/serve.mjs [port]   (default 4173)
// Zero dependencies. Serves only files inside website/.

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL(".", import.meta.url));

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

/** Map a URL path to a file under ROOT, or null if it escapes ROOT. */
export function resolvePath(urlPath) {
  let p;
  try {
    p = decodeURIComponent(urlPath.split("?")[0].split("#")[0]);
  } catch {
    return null;
  }
  if (p.endsWith("/")) p += "index.html";
  const file = normalize(join(ROOT, p));
  return file.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep) ? file : null;
}

export function createSiteServer() {
  return createServer(async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    let file = resolvePath(req.url || "/");
    try {
      if (!file) throw new Error("outside root");
      // Clean URLs, as on Vercel (website/vercel.json): /download serves download.html.
      if (!extname(file)) {
        const page = await stat(file + ".html").catch(() => null);
        if (page?.isFile()) file += ".html";
      }
      if ((await stat(file)).isDirectory()) file = join(file, "index.html");
      const body = await readFile(file);
      res.writeHead(200, {
        "Content-Type": TYPES[extname(file).toLowerCase()] || "application/octet-stream",
        "Content-Length": body.length,
        "Cache-Control": "no-cache",
      });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found. Try / or /download.\n");
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const port = Number(process.argv[2] || process.env.PORT || 4173);
  createSiteServer().listen(port, () => {
    console.log(`Latchworks website at http://localhost:${port}/  (Ctrl+C to stop)`);
  });
}
