// Review comments: notes pinned to a device, a net or a place in a layout, with replies and
// a resolved state. They are part of the project (saved in project.json, shared in a live
// session like any other edit, readable by agents through the MCP server), so everyone in
// the project sees the same ones. Pure functions over a Project.

import type { Comment, CommentAnchor, Project } from "../../../core/model/types.ts";
import { uid } from "../../../core/model/types.ts";

const clean = (text: string) => text.replace(/\r\n?/g, "\n").trim().slice(0, 4000);

/** The comments of a project, oldest first. */
export const commentsOf = (p: Project): Comment[] => p.comments ?? [];

/** The comments pinned to things in one cell. */
export const commentsIn = (p: Project, cellId: string): Comment[] => commentsOf(p).filter((c) => c.anchor.cell === cellId);

const withComments = (p: Project, list: Comment[]): Project => {
  const { comments: _old, ...rest } = p;
  return list.length ? { ...rest, comments: list } : (rest as Project);
};

export function addComment(p: Project, anchor: CommentAnchor, author: string, text: string, at = new Date().toISOString()): { project: Project; comment: Comment } {
  const body = clean(text);
  if (!body) throw new Error("Write something in the comment first.");
  const comment: Comment = { id: uid("cm"), anchor, author: author.trim() || "Someone", text: body, at };
  return { project: withComments(p, [...commentsOf(p), comment]), comment };
}

export function replyTo(p: Project, id: string, author: string, text: string, at = new Date().toISOString()): { project: Project; comment: Comment } {
  const body = clean(text);
  if (!body) throw new Error("Write something in the reply first.");
  const parent = commentsOf(p).find((c) => c.id === id);
  if (!parent) throw new Error("That comment has been deleted. Add a new one instead.");
  const root = parent.replyTo ?? parent.id;
  const comment: Comment = { id: uid("cm"), anchor: parent.anchor, author: author.trim() || "Someone", text: body, at, replyTo: root };
  return { project: withComments(p, [...commentsOf(p), comment]), comment };
}

/** Threads: each comment that answers nothing, with its replies in the order written. */
export function threads(list: Comment[]): { comment: Comment; replies: Comment[] }[] {
  const roots = list.filter((c) => !c.replyTo || !list.some((x) => x.id === c.replyTo));
  return roots.map((comment) => ({ comment, replies: list.filter((r) => r.replyTo === comment.id) }));
}

export function setResolved(p: Project, id: string, resolved: boolean): Project {
  return withComments(p, commentsOf(p).map((c) => (c.id !== id ? c : resolved ? { ...c, resolved: true } : (({ resolved: _r, ...rest }) => rest)(c))));
}

export function editComment(p: Project, id: string, text: string): Project {
  const body = clean(text);
  if (!body) throw new Error("A comment cannot be empty. Delete it instead.");
  return withComments(p, commentsOf(p).map((c) => (c.id === id ? { ...c, text: body } : c)));
}

/** Deletes a comment and, for a thread's first comment, its replies. */
export function deleteComment(p: Project, id: string): Project {
  return withComments(p, commentsOf(p).filter((c) => c.id !== id && c.replyTo !== id));
}

/** Comments whose device or cell no longer exists (a net is not checked: it may come back with a wire). */
export function orphaned(p: Project): Comment[] {
  return commentsOf(p).filter((c) => {
    const cell = p.cells.find((x) => x.id === c.anchor.cell);
    if (!cell) return true;
    return c.anchor.kind === "part" && !cell.parts.some((x) => x.id === (c.anchor as { part: string }).part);
  });
}

/** "M1 in amp", "net OUT in amp", "layout of amp at (1.20, 3.40) µm". */
export function anchorText(p: Project, a: CommentAnchor): string {
  const cell = p.cells.find((c) => c.id === a.cell);
  const where = cell ? ` in ${cell.name}` : " (schematic deleted)";
  if (a.kind === "part") {
    const part = cell?.parts.find((x) => x.id === a.part);
    return `${part ? part.name || part.kind : "a deleted part"}${where}`;
  }
  if (a.kind === "net") return `net ${a.net.toUpperCase()}${where}`;
  return `layout${cell ? ` of ${cell.name}` : ""} at (${(a.x / 1000).toFixed(2)}, ${(a.y / 1000).toFixed(2)}) µm${a.layer ? ` on ${a.layer}` : ""}`;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readAnchor(v: unknown): CommentAnchor | null {
  if (!isObj(v) || typeof v.cell !== "string") return null;
  if (v.kind === "part" && typeof v.part === "string") return { kind: "part", cell: v.cell, part: v.part };
  if (v.kind === "net" && typeof v.net === "string") return { kind: "net", cell: v.cell, net: v.net };
  if (v.kind === "layout" && typeof v.x === "number" && typeof v.y === "number") return { kind: "layout", cell: v.cell, x: v.x, y: v.y, ...(typeof v.layer === "string" ? { layer: v.layer } : {}) };
  return null;
}

/**
 * Comments from a saved project.json, keeping what can be read. A hand-edited entry that
 * cannot be read is dropped and reported, so the project still opens.
 */
export function readComments(v: unknown): { comments: Comment[]; dropped: number } {
  if (!Array.isArray(v)) return { comments: [], dropped: v === undefined ? 0 : 1 };
  const comments: Comment[] = [];
  let dropped = 0;
  for (const c of v) {
    const anchor = isObj(c) ? readAnchor(c.anchor) : null;
    if (!isObj(c) || !anchor || typeof c.id !== "string" || typeof c.text !== "string") {
      dropped++;
      continue;
    }
    comments.push({ id: c.id, anchor, author: String(c.author ?? ""), text: c.text, at: String(c.at ?? ""), ...(c.resolved === true ? { resolved: true } : {}), ...(typeof c.replyTo === "string" ? { replyTo: c.replyTo } : {}) });
  }
  return { comments, dropped };
}
