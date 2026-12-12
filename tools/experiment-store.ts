// The MCP server's experiments on disk: `<project>/.latchworks/experiments/<name>.json`, so a
// branch forked in one server process can be compared and promoted from the next.
// `.latchworks/` is local working data; its `.gitignore` (written here if missing, the same
// text as `ignoreLocalData` in tools/dev-backend.ts and `ignore_local_data` in versions.rs)
// keeps it out of git.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Experiment, ExperimentPersistence } from "../core/agent-experiments.ts";

const IGNORE = "# Latchworks' local working data (run history, automatic versions of each schematic).\n# Not part of the design; git ignores this whole folder.\n*\n";
const NAME = /^[A-Za-z0-9_.-]{1,64}$/;

const cache = new Map<string, ExperimentPersistence>();

/** The experiments folder of a project folder (one object per folder). */
export function folderExperiments(projectDir: string): ExperimentPersistence {
  const root = resolve(projectDir);
  const hit = cache.get(root);
  if (hit) return hit;
  const dir = join(root, ".latchworks", "experiments");
  const fileOf = (name: string) => {
    if (!NAME.test(name) || name.startsWith(".")) throw new Error(`Experiment name "${name}" cannot be a file name.`);
    return join(dir, `${name}.json`);
  };
  const store: ExperimentPersistence = {
    load() {
      if (!existsSync(dir)) return [];
      const out: Experiment[] = [];
      for (const f of readdirSync(dir).sort()) {
        if (!f.endsWith(".json")) continue;
        try {
          const e = JSON.parse(readFileSync(join(dir, f), "utf8")) as Experiment;
          if (e && typeof e.name === "string" && NAME.test(e.name) && e.project?.cells) out.push(e);
        } catch {
          // A half-written or hand-edited file is skipped, not fatal.
        }
      }
      return out;
    },
    save(e) {
      const file = fileOf(e.name);
      mkdirSync(dir, { recursive: true });
      const ignore = join(root, ".latchworks", ".gitignore");
      if (!existsSync(ignore)) writeFileSync(ignore, IGNORE);
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(e));
      renameSync(tmp, file);
    },
    remove(name) {
      rmSync(fileOf(name), { force: true });
    },
  };
  cache.set(root, store);
  return store;
}
