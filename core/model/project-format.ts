// The on-disk formats a project and a PDK package are saved in, and the chain of migrations that
// brings an older one up to date (docs/compatibility.md). Pure: the app, the CLI, the MCP server and
// the dev backend all read a project folder through `migrateProjectFiles` (app/src/model/files.ts
// `readProjectFiles`), so they read the same thing.
//
// A project folder is one unit: `project.json` says its format (`latchworks.project/<n>`) and every
// cell file it lists carries the same number (`latchworks.cell/<n>`). A migration takes the folder's
// files at version n to version n + 1 (text in, text out), so it can move a field between
// project.json and the cell files, rename one, or split a file. Opening an older project runs the
// chain in memory; the first save keeps the old files in `.latchworks/backup/<n>/` (`projectBackupFiles`)
// and says so once (`migrationNotice`). A project saved by a newer format is refused with the
// version it needs (`NewerFormatError`).
//
// Changing the format: bump PROJECT_FORMAT_VERSION (and the literal type of `Project.format` in
// core/model/types.ts), add the migration from the previous version to PROJECT_MIGRATIONS, and save
// fixtures of the old version under test/fixtures/projects/v<old>/ (node tools/format-fixtures.ts)
// before the bump. test/project-format.test.ts fails until all three are there.

import type { Project } from "./types.ts";

/** The project folder's format version this build writes and reads up to. */
export const PROJECT_FORMAT_VERSION = 0;
export const PROJECT_FORMAT: Project["format"] = `latchworks.project/${PROJECT_FORMAT_VERSION}` as Project["format"];
/** The format every cell file of a folder at PROJECT_FORMAT_VERSION carries. */
export const CELL_FORMAT = `latchworks.cell/${PROJECT_FORMAT_VERSION}`;
/** The PDK package format (pdks/<id>/pdk.json, a custom package) this build reads up to. */
export const PDK_FORMAT_VERSION = 0;
export const PDK_FORMAT = `latchworks.pdk/${PDK_FORMAT_VERSION}`;

/** Where the first save of a migrated project keeps the files it was opened from. */
export const BACKUP_DIR = ".latchworks/backup";

/** One step of a chain: the files of a folder at `from` to the files at `from + 1`. */
export interface FormatMigration {
  from: number;
  /** What it changes, in a few words, for the release notes and the backup's README. */
  note: string;
  migrate(files: Record<string, string>): Record<string, string>;
}

/** Every migration of the project folder format, in order: PROJECT_MIGRATIONS[i].from === i. */
export const PROJECT_MIGRATIONS: FormatMigration[] = [];

/** Every migration of a PDK package (pdk.json alone, as `{"pdk.json": text}`), in order. */
export const PDK_MIGRATIONS: FormatMigration[] = [];

/** A format string's version: 3 for `latchworks.project/3`; null when it is not of that kind or not a number. */
export function formatVersion(format: unknown, kind: "project" | "cell" | "pdk"): number | null {
  if (typeof format !== "string") return null;
  const m = new RegExp(`^latchworks\\.${kind}/(\\d+)$`).exec(format.trim());
  return m ? Number(m[1]) : null;
}

/** A file saved by a newer Latchworks than this one. */
export class NewerFormatError extends Error {
  readonly kind: "project" | "pdk";
  readonly found: number;
  readonly supported: number;
  constructor(kind: "project" | "pdk", found: number, supported: number) {
    super(
      kind === "project"
        ? `This project was saved by a newer Latchworks (format ${found}; this version reads up to ${supported}). Update Latchworks to open it.`
        : `This PDK package needs a newer Latchworks (format ${found}; this version reads up to ${supported}). Update Latchworks to load it.`,
    );
    this.name = "NewerFormatError";
    this.kind = kind;
    this.found = found;
    this.supported = supported;
  }
}

/** The chain in use: the real one, or a test's (`useProjectFormatChain`). */
const active = { chain: PROJECT_MIGRATIONS, current: PROJECT_FORMAT_VERSION };

/** The project format version the readers and writers use now (PROJECT_FORMAT_VERSION outside tests). */
export const currentProjectFormatVersion = () => active.current;

/** The cell file format the writers put in each cell file now. */
export const currentCellFormat = () => `latchworks.cell/${active.current}`;

/**
 * Tests of the mechanism only: read and write as if this build were at `current` with `chain`, so a
 * migration, its backup and its notice can be exercised through every reader before a real format
 * change exists. Returns the function that puts the real chain back.
 */
export function useProjectFormatChain(chain: FormatMigration[], current: number): () => void {
  const was = { ...active };
  active.chain = chain;
  active.current = current;
  return () => Object.assign(active, was);
}

/** Runs `chain` from `from` to `to` over `files`; refuses a gap in the chain. */
function runChain(files: Record<string, string>, from: number, to: number, chain: FormatMigration[], what: string): Record<string, string> {
  let out = files;
  for (let v = from; v < to; v++) {
    const step = chain.find((m) => m.from === v);
    if (!step) throw new Error(`This Latchworks has no way to read ${what} format ${v}. Report it with the folder that gave it.`);
    out = step.migrate({ ...out });
  }
  return out;
}

export interface ProjectMigration {
  /** The files at the current version (the same object when nothing changed). */
  files: Record<string, string>;
  /** The version the folder was saved at. */
  from: number;
  /** The version it reads as now. */
  to: number;
}

/**
 * A project folder's files brought to the current format: unchanged when they are at it, migrated
 * when older, refused (NewerFormatError) when newer, or when project.json names no project format.
 */
export function migrateProjectFiles(files: Record<string, string>): ProjectMigration {
  const text = files["project.json"];
  if (typeof text !== "string") throw new Error("The folder has no project.json. Open the folder that holds it.");
  let index: { format?: unknown; cells?: { file?: unknown }[] };
  try {
    index = JSON.parse(text);
  } catch (e) {
    throw new Error(`project.json is not valid JSON (${(e as Error).message}). Fix it by hand or restore it from a backup.`);
  }
  const from = formatVersion(index?.format, "project");
  if (from === null) throw new Error(`project.json is not a Latchworks project (format ${JSON.stringify(index?.format ?? null)}). Open a folder saved by Latchworks.`);
  const to = active.current;
  if (from > to) throw new NewerFormatError("project", from, to);
  // A cell file from a newer version (copied in by hand) is refused the same way.
  for (const c of Array.isArray(index.cells) ? index.cells : []) {
    const t = typeof c?.file === "string" ? files[c.file] : undefined;
    if (!t) continue;
    let v: number | null = null;
    try {
      v = formatVersion(JSON.parse(t)?.format, "cell");
    } catch {
      continue; // the reader says what is wrong with it
    }
    if (v !== null && v > to) throw new NewerFormatError("project", v, to);
  }
  if (from === to) return { files, from, to };
  const out = runChain(files, from, to, active.chain, "project");
  // The folder reads as the version it was brought to, whatever the last step wrote.
  const migrated = JSON.parse(out["project.json"]);
  if (migrated.format !== `latchworks.project/${to}`) out["project.json"] = JSON.stringify({ ...migrated, format: `latchworks.project/${to}` }, null, 2) + "\n";
  return { files: out, from, to };
}

/** A pdk.json's data brought to the current package format; refused (NewerFormatError) when newer. Unknown formats are left to the validator. */
export function migratePdkData(data: Record<string, unknown>): Record<string, unknown> {
  const from = formatVersion(data.format, "pdk");
  if (from === null || from === PDK_FORMAT_VERSION) return data;
  if (from > PDK_FORMAT_VERSION) throw new NewerFormatError("pdk", from, PDK_FORMAT_VERSION);
  const out = runChain({ "pdk.json": JSON.stringify(data) }, from, PDK_FORMAT_VERSION, PDK_MIGRATIONS, "PDK package");
  return { ...JSON.parse(out["pdk.json"]), format: PDK_FORMAT };
}

/**
 * The files the first save of a migrated project writes beside the new ones: every file it was
 * opened from, under `.latchworks/backup/<from>/`, a README saying what they are, and a .gitignore
 * (the folder's history has them already). Only the files a project is made of (project.json,
 * cells/, rtl/); results and runs are not rewritten by a save.
 */
export function projectBackupFiles(original: Record<string, string>, from: number, to = active.current): Record<string, string> {
  const base = `${BACKUP_DIR}/${from}`;
  const out: Record<string, string> = {};
  for (const [name, text] of Object.entries(original)) if (name === "project.json" || name.startsWith("cells/") || name.startsWith("rtl/")) out[`${base}/${name}`] = text;
  out[`${base}/README.txt`] = `These are the project's files as saved in format ${from}, before Latchworks saved them in format ${to}.\nTo go back to them, copy them over the project folder and open it with the Latchworks that saved them.\n`;
  out[`${BACKUP_DIR}/.gitignore`] = "*\n";
  return out;
}

/** What the first save of a migrated project says, once. */
export const migrationNotice = (from: number) => `Saved in the current format; the old files are in ${BACKUP_DIR}/${from}.`;
