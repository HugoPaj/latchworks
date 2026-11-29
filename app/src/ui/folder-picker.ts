// The in-app folder picker of the browser build, where there is no native dialog.
// bridge.ts asks for a folder through requestFolder; FolderPicker.tsx answers it.

import { create } from "zustand";

export type FolderListing = { dir: string; parent: string | null; home: string; project: boolean; folders: { name: string; project: boolean }[] };
type Request = { title: string; startAt?: string; resolve: (dir: string | null) => void };

export const useFolderPicker = create<{ request: Request | null }>(() => ({ request: null }));

export function requestFolder(title: string, startAt?: string): Promise<string | null> {
  useFolderPicker.getState().request?.resolve(null);
  return new Promise((resolve) => useFolderPicker.setState({ request: { title, startAt, resolve } }));
}

export function answerFolder(dir: string | null) {
  const r = useFolderPicker.getState().request;
  useFolderPicker.setState({ request: null });
  r?.resolve(dir);
}

export async function listFolder(dir?: string): Promise<FolderListing> {
  const res = await fetch("/api/listFolder", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir: dir ?? "" }) });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}
