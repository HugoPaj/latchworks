// Comparing project folders written by different programs (the app, an MCP server, a shell).
// No imports, so the MCP server and the CLI can use it without the app's dependencies.

/**
 * The same folder, however it was written: separators, a trailing slash, the `\\?\` prefix
 * Windows can add, and letter case on Windows (where paths are case-insensitive).
 */
export function samePath(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b);
}

export function normalizePath(path: string): string {
  let p = path.trim().replace(/^\\\\\?\\(UNC\\)?/, (_m, unc) => (unc ? "\\\\" : "")).replace(/\\/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  // A drive letter or a UNC path means Windows.
  if (/^[A-Za-z]:(\/|$)/.test(p) || p.startsWith("//")) p = p.toLowerCase();
  return p;
}
