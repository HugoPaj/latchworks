// Saves the project folders test/project-format.test.ts opens on every later format: each starter
// template and the every-field project (test/project-fixture.ts), as this build writes them, with the
// checks they give (`checks.json`), under test/fixtures/projects/v<format>/.
//
// Run it once per format version, before PROJECT_FORMAT_VERSION is bumped:
//   node tools/format-fixtures.ts
// It refuses to write over a version's folder that is already there: those files are what a user's
// project of that version looks like, and a later build must keep reading them as they are.

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPdk } from "../core/pdk-node.ts";
import { STARTER_TEMPLATES, templateProject } from "../core/model/templates.ts";
import { runChecks, type Env } from "../core/model/checks.ts";
import { PROJECT_FORMAT_VERSION } from "../core/model/project-format.ts";
import { toFiles } from "../app/src/model/files.ts";
import type { Project } from "../core/model/types.ts";
import { fixture as everyField } from "../test/project-fixture.ts";

export const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../test/fixtures/projects");

/** The checks a project gives, per cell, as the fixtures record them: id and severity, sorted. */
export function checkSummary(project: Project): Record<string, string[]> {
  const pdk = loadPdk(project.pdk.id);
  const env = { pdk, project } as Env;
  return Object.fromEntries(project.cells.map((c) => [c.name, runChecks(c, env).map((i) => `${i.severity} ${i.id}`).sort()]));
}

/** The projects saved for each format version: every starter template on SKY130, and the every-field project. */
export function fixtureProjects(): Record<string, Project> {
  const sky = loadPdk("sky130");
  const out: Record<string, Project> = {};
  for (const t of STARTER_TEMPLATES) out[t.id] = templateProject(t.id, sky);
  out["every-field"] = everyField();
  return out;
}

function main() {
  const dir = join(FIXTURES_DIR, `v${PROJECT_FORMAT_VERSION}`);
  if (existsSync(dir)) {
    console.error(`${dir} is already there. A format's fixtures are written once; bump PROJECT_FORMAT_VERSION before saving new ones.`);
    process.exit(2);
  }
  // Written beside it and moved into place whole, so a run that fails leaves no half a version.
  const staging = `${dir}.partial`;
  rmSync(staging, { recursive: true, force: true });
  for (const [name, project] of Object.entries(fixtureProjects())) {
    const root = join(staging, name);
    for (const [file, text] of Object.entries(toFiles(project))) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    writeFileSync(join(root, "checks.json"), JSON.stringify(checkSummary(project), null, 2) + "\n");
  }
  renameSync(staging, dir);
  console.log(`Saved format ${PROJECT_FORMAT_VERSION}'s fixtures in ${dir}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
