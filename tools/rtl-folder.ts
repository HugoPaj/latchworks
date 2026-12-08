// A project folder's rtl/: the digital workspace's RTL and constraints as plain files
// (app/src/model/digital-files.ts), read with the project and pruned by a whole-project save.
// Used by the dev backend and the CLI; mirrors `rtl_files` / `prune_stale_rtl` in
// app/src-tauri/src/main.rs.

import { lstatSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isSafeRtlFileName, MAX_RTL_FILE_BYTES, RTL_DIR } from "../app/src/model/digital-files.ts";

/**
 * The RTL files of a project folder (rtl/<name>, model/digital-files.ts): regular files with an
 * RTL name directly inside a real rtl folder, none over the size limit.
 */
export function rtlFolderFiles(root: string): [string, string][] {
  const rtl = join(root, RTL_DIR);
  try {
    if (!lstatSync(rtl).isDirectory()) return [];
  } catch {
    return [];
  }
  const out: [string, string][] = [];
  for (const entry of readdirSync(rtl, { withFileTypes: true })) {
    if (!entry.isFile() || !isSafeRtlFileName(entry.name)) continue;
    const path = join(rtl, entry.name);
    if (statSync(path).size <= MAX_RTL_FILE_BYTES) out.push([entry.name, path]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

/** A whole-project save removes the rtl/ files no longer in the project. Mirrors `prune_stale_rtl` in main.rs. */
export function pruneStaleRtl(root: string, files: Record<string, string>) {
  if (!Object.prototype.hasOwnProperty.call(files, "project.json")) return;
  for (const [name, path] of rtlFolderFiles(root)) if (!Object.prototype.hasOwnProperty.call(files, `${RTL_DIR}/${name}`)) unlinkSync(path);
}
