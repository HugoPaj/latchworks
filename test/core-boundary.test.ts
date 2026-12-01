// The dependency direction between the engine and the app: the app imports `core/`, never the
// other way round, so the CLI, the MCP server and its single executable run without the app.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appDir = join(root, "app") + sep;

/** Every module specifier of a source file: static and type imports, re-exports, side-effect and dynamic imports. */
export function specifiers(source: string): string[] {
  const out: string[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*(?:\/\*[^*]*\*\/\s*)?|\bimport\s+|\brequire\s*\(\s*)(["'`])([^"'`]+)\1/g;
  for (const m of source.matchAll(re)) out.push(m[2]);
  return out;
}

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name)) out.push(path);
  }
  return out;
}

test("the import scanner sees every form of import (negative control)", () => {
  const sample = [
    `import { a } from "../app/src/model/x.ts";`,
    `import type { B } from '../app/src/y.ts';`,
    `export * from "../app/z.ts";`,
    `import "../app/side.ts";`,
    `const m = await import("../app/dyn.ts");`,
    `const n = await import(/* @vite-ignore */ "../app/dyn2.ts");`,
  ].join("\n");
  assert.deepEqual(specifiers(sample), ["../app/src/model/x.ts", "../app/src/y.ts", "../app/z.ts", "../app/side.ts", "../app/dyn.ts", "../app/dyn2.ts"]);
});

test("no file under core/ imports from app/", () => {
  const offenders: string[] = [];
  for (const file of sources(join(root, "core"))) {
    for (const spec of specifiers(readFileSync(file, "utf8"))) {
      const target = spec.startsWith(".") ? resolve(dirname(file), spec) : spec;
      if (target.startsWith(appDir) || /(^|\/)app\/src\//.test(spec)) offenders.push(`${relative(root, file)} imports ${spec}`);
    }
  }
  assert.deepEqual(offenders, [], `core/ must not depend on the app. Move the pure module into core/ (the document model lives in core/model/) and import it from there:\n${offenders.join("\n")}`);
});
