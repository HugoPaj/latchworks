// The only file that talks to the backend. Inside the desktop app it calls Rust;
// in a plain browser (development) it calls tools/dev-backend.ts over HTTP.

import type { Pdk } from "../../core/pdk.ts";

export interface PdkInfo {
  pdk: Pdk;
  installed: boolean;
}

export interface PlotData {
  name: string;
  vars: { name: string; type: string }[];
  /** One array per variable. For complex plots (AC analysis), the real parts. */
  data: number[][];
  /** Imaginary parts, present only for complex plots. */
  imag?: number[][];
  /** Which point of a parameter sweep, temperature sweep or Monte Carlo run this plot is. */
  run?: { index: number; value: number; label: string };
}

export type SimOutput =
  | { ok: true; plots: PlotData[]; log: string; seconds: number }
  | { ok: false; message: string; log: string };

export interface Backend {
  listPdks(): Promise<PdkInfo[]>;
  simulate(pdkId: string, netlist: string): Promise<SimOutput>;
  defaultProjectsDir(): Promise<string>;
  pickFolder(title: string, startAt?: string): Promise<string | null>;
  /** Relative path -> text, or null when the folder holds no project. */
  readProject(dir: string): Promise<Record<string, string> | null>;
  writeProject(dir: string, files: Record<string, string>): Promise<void>;
  /** Ask where to save, then write. Resolves false when cancelled. */
  saveFile(suggestedName: string, content: string | Uint8Array, startAt?: string): Promise<boolean>;
}

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function tauriBackend(): Promise<Backend> {
  const { invoke } = await import("@tauri-apps/api/core");
  const dialog = await import("@tauri-apps/plugin-dialog");
  return {
    listPdks: () => invoke("list_pdks"),
    simulate: (pdkId, netlist) => invoke("simulate", { pdkId, netlist }),
    defaultProjectsDir: () => invoke("default_projects_dir"),
    pickFolder: async (title, startAt) => {
      const r = await dialog.open({ directory: true, multiple: false, title, defaultPath: startAt });
      return typeof r === "string" ? r : null;
    },
    readProject: (dir) => invoke("read_project", { dir }),
    writeProject: (dir, files) => invoke("write_project", { dir, files }),
    saveFile: async (suggestedName, content, startAt) => {
      const path = await dialog.save({ defaultPath: startAt ? `${startAt}/${suggestedName}` : suggestedName });
      if (!path) return false;
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      await invoke("write_file", { path, bytes: Array.from(bytes) });
      return true;
    },
  };
}

function httpBackend(): Backend {
  const call = async (method: string, args: unknown) => {
    const res = await fetch(`/api/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  };
  return {
    listPdks: () => call("listPdks", {}),
    simulate: (pdkId, netlist) => call("simulate", { pdkId, netlist }),
    defaultProjectsDir: () => call("defaultProjectsDir", {}),
    pickFolder: async () => null,
    readProject: (dir) => call("readProject", { dir }),
    writeProject: (dir, files) => call("writeProject", { dir, files }),
    saveFile: async (suggestedName, content) => {
      const blob = new Blob([content as BlobPart]);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = suggestedName;
      a.click();
      URL.revokeObjectURL(a.href);
      return true;
    },
  };
}

let cached: Promise<Backend> | null = null;
export function backend(): Promise<Backend> {
  cached ??= isTauri ? tauriBackend() : Promise.resolve(httpBackend());
  return cached;
}

export const canBrowseFolders = isTauri;
