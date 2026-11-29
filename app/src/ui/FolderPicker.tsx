// In-app folder picker for the browser build, which has no native folder dialog.
// Click selects, double-click opens a folder (or chooses it, for a Latchworks project).

import { useEffect, useRef, useState } from "react";
import { answerFolder, listFolder, useFolderPicker, type FolderListing } from "./folder-picker.ts";
import { Icon } from "./Icon.tsx";

const SEP = /[\\/]/;

/** Each ancestor of a path, root first, with the label to show for it. */
function crumbs(dir: string): { label: string; path: string }[] {
  const win = /^[A-Za-z]:/.test(dir);
  const sep = win ? "\\" : "/";
  const parts = dir.split(SEP).filter(Boolean);
  const out: { label: string; path: string }[] = win ? [] : [{ label: "/", path: "/" }];
  parts.forEach((p, i) => out.push({ label: p, path: (win ? "" : "/") + parts.slice(0, i + 1).join(sep) + (win && i === 0 ? sep : "") }));
  return out;
}
const join = (dir: string, name: string) => `${dir.replace(/[\\/]+$/, "")}${dir.includes("\\") ? "\\" : "/"}${name}`;

export function FolderPicker() {
  const request = useFolderPicker((s) => s.request);
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  const go = async (dir?: string) => {
    setError("");
    try {
      const l = await listFolder(dir);
      setListing(l);
      setSelected(null);
      listRef.current?.focus();
    } catch (e) {
      setError((e as Error).message || "That folder cannot be read. Choose another one.");
    }
  };

  useEffect(() => {
    if (!request) return setListing(null);
    void go(request.startAt);
  }, [request]);

  if (!request) return null;
  const folders = listing?.folders ?? [];
  const target = listing ? (selected ? join(listing.dir, selected) : listing.dir) : null;
  const choose = (dir: string | null) => answerFolder(dir);
  const enter = (f: { name: string; project: boolean }) => {
    if (!listing) return;
    const dir = join(listing.dir, f.name);
    if (f.project) choose(dir);
    else void go(dir);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") (e.stopPropagation(), choose(null));
    else if (e.key === "Enter" && target) choose(target);
    else if (e.key === "Backspace" && listing?.parent) void go(listing.parent);
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && folders.length) {
      e.preventDefault();
      const i = folders.findIndex((f) => f.name === selected);
      const next = e.key === "ArrowDown" ? Math.min(folders.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1);
      setSelected(folders[next].name);
      listRef.current?.querySelectorAll(".fp-row")[next]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "ArrowRight" && selected) {
      const f = folders.find((x) => x.name === selected);
      if (f) void go(join(listing!.dir, f.name));
    }
  };

  return (
    <div className="scrim picker" onMouseDown={(e) => e.target === e.currentTarget && choose(null)} onKeyDown={onKey}>
      <div className="dialog folder-picker" role="dialog" aria-label={request.title}>
        <div className="fp-head">
          <h2>{request.title}</h2>
          <button className="x" aria-label="Cancel" onClick={() => choose(null)}>×</button>
        </div>
        <div className="fp-bar">
          <button className="icon small" title="Up one folder" aria-label="Up one folder" disabled={!listing?.parent} onClick={() => listing?.parent && void go(listing.parent)}><Icon name="up" size={14} /></button>
          <button className="icon small" title="Home folder" aria-label="Home folder" onClick={() => listing && void go(listing.home)}><Icon name="home" size={14} /></button>
          <nav className="fp-crumbs" aria-label="Folder path">
            {listing && crumbs(listing.dir).map((c, i, all) => (
              <span key={c.path} style={{ display: "contents" }}>
                <button onClick={() => void go(c.path)}>{c.label}</button>
                {i < all.length - 1 && i > 0 && <span className="sep">/</span>}
              </span>
            ))}
          </nav>
        </div>
        <div className="fp-list" ref={listRef} tabIndex={0} role="listbox" aria-label="Folders">
          {error ? (
            <p className="fp-note">{error}</p>
          ) : listing && folders.length === 0 ? (
            <p className="fp-note">No folders here. Choose this folder, or go up a level.</p>
          ) : (
            folders.map((f) => (
              <button
                key={f.name}
                role="option"
                aria-selected={selected === f.name}
                className={`fp-row${selected === f.name ? " on" : ""}${f.project ? " project" : ""}`}
                onClick={() => setSelected(f.name)}
                onDoubleClick={() => enter(f)}
              >
                <Icon name={f.project ? "schematic" : "folder"} size={15} />
                <span>{f.name}</span>
                {f.project ? <span className="tag accent" style={{ flex: "none" }}>Project</span> : <i className="chev"><Icon name="right" size={12} /></i>}
              </button>
            ))
          )}
        </div>
        <div className="fp-foot">
          <span className="fp-target" title={target ?? ""}>{target ? `‎${target}‎` : ""}</span>
          <button className="ghost" onClick={() => choose(null)}>Cancel</button>
          <button className="primary" disabled={!target} onClick={() => target && choose(target)}>{!selected ? "Choose this folder" : folders.find((f) => f.name === selected)?.project ? "Open" : "Choose"}</button>
        </div>
      </div>
    </div>
  );
}
