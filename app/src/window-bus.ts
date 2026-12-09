// Latchworks windows on this computer tell each other which projects they show, so a project tab
// can be moved into another open window ("Move to window…" on a tab) and a window already showing
// a project can be brought to the front. A browser uses a BroadcastChannel; the desktop app its
// own events between windows. Both carry the same messages (`BusMessage`).

import { create } from "zustand";

export const WINDOW_BUS = "latchworks-window-bus";

export interface PeerWindow {
  id: string;
  title: string;
  projects: { dir: string | null; name: string }[];
  /** When it last said hello (ms). */
  at: number;
}

export type BusMessage =
  | { kind: "hello"; from: string; title: string; projects: PeerWindow["projects"] }
  | { kind: "who"; from: string }
  | { kind: "bye"; from: string }
  | { kind: "adopt"; from: string; to: string; req: string; dir: string; name: string }
  | { kind: "adopted"; from: string; to: string; req: string; ok: boolean; error?: string }
  | { kind: "focus"; from: string; to: string };

export interface BusTransport {
  send(msg: BusMessage): void;
  listen(fn: (msg: BusMessage) => void): () => void;
}

/** Whether a message is one this window should act on. */
export function forMe(msg: BusMessage, me: string): boolean {
  if (!msg || typeof msg !== "object" || msg.from === me) return false;
  return !("to" in msg) || msg.to === me;
}

/** The peer list after a message (pure). */
export function peersAfter(peers: Record<string, PeerWindow>, msg: BusMessage, now: number): Record<string, PeerWindow> {
  if (msg.kind === "hello") return { ...peers, [msg.from]: { id: msg.from, title: msg.title, projects: msg.projects, at: now } };
  if (msg.kind === "bye" && peers[msg.from]) {
    const next = { ...peers };
    delete next[msg.from];
    return next;
  }
  return peers;
}

export const useWindows = create<{ me: string; peers: Record<string, PeerWindow> }>(() => ({
  me: `w-${Math.random().toString(36).slice(2, 10)}`,
  peers: {},
}));

const pending = new Map<string, (reply: { ok: boolean; error?: string }) => void>();
let transport: BusTransport | null = null;

function browserTransport(): BusTransport | null {
  if (typeof BroadcastChannel === "undefined") return null;
  const ch = new BroadcastChannel(WINDOW_BUS);
  return {
    send: (msg) => ch.postMessage(msg),
    listen(fn) {
      const on = (e: MessageEvent) => fn(e.data as BusMessage);
      ch.addEventListener("message", on);
      return () => ch.removeEventListener("message", on);
    },
  };
}

async function tauriTransport(): Promise<BusTransport> {
  const { emit, listen } = await import("@tauri-apps/api/event");
  return {
    send: (msg) => void emit(WINDOW_BUS, msg).catch(() => {}),
    listen(fn) {
      let off: (() => void) | null = null;
      let gone = false;
      void listen<BusMessage>(WINDOW_BUS, (e) => fn(e.payload)).then((u) => (gone ? u() : (off = u)));
      return () => {
        gone = true;
        off?.();
      };
    },
  };
}

export function sendBus(msg: BusMessage) {
  transport?.send(msg);
}

/**
 * Starts this window on the bus: it says what it shows (now and whenever its tabs change),
 * answers the others, opens a project another window hands it, and comes to the front when asked.
 */
export async function startWindowBus(opts: {
  describe: () => { title: string; projects: PeerWindow["projects"] };
  subscribe: (fn: () => void) => () => void;
  adopt: (dir: string) => Promise<void>;
  focus: () => void;
}): Promise<() => void> {
  if (transport) return () => {};
  const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  transport = isTauri ? await tauriTransport() : browserTransport();
  if (!transport) return () => {};
  const me = useWindows.getState().me;
  const hello = () => sendBus({ kind: "hello", from: me, ...opts.describe() });
  const offListen = transport.listen((msg) => {
    if (!forMe(msg, me)) return;
    useWindows.setState((s) => ({ peers: peersAfter(s.peers, msg, Date.now()) }));
    if (msg.kind === "who") hello();
    else if (msg.kind === "adopt") {
      void opts
        .adopt(msg.dir)
        .then(() => sendBus({ kind: "adopted", from: me, to: msg.from, req: msg.req, ok: true }))
        .catch((e: Error) => sendBus({ kind: "adopted", from: me, to: msg.from, req: msg.req, ok: false, error: e.message }));
      opts.focus();
    } else if (msg.kind === "adopted") {
      pending.get(msg.req)?.({ ok: msg.ok, error: msg.error });
      pending.delete(msg.req);
    } else if (msg.kind === "focus") opts.focus();
  });
  const offTabs = opts.subscribe(hello);
  const bye = () => sendBus({ kind: "bye", from: me });
  window.addEventListener("pagehide", bye);
  hello();
  sendBus({ kind: "who", from: me });
  return () => {
    offListen();
    offTabs();
    window.removeEventListener("pagehide", bye);
    bye();
    transport = null;
  };
}

/** Asks another window to open a project; resolves when it has (or with why not, or after `ms`). */
export function askWindowToAdopt(to: string, dir: string, name: string, ms = 15000): Promise<{ ok: boolean; error?: string }> {
  if (!transport) return Promise.resolve({ ok: false, error: "Windows cannot reach each other here." });
  const req = Math.random().toString(36).slice(2);
  const me = useWindows.getState().me;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(req);
      resolve({ ok: false, error: "The other window did not answer." });
    }, ms);
    pending.set(req, (r) => {
      clearTimeout(timer);
      resolve(r);
    });
    sendBus({ kind: "adopt", from: me, to, req, dir, name });
  });
}

/** Brings another window to the front. */
export function focusWindow(to: string) {
  sendBus({ kind: "focus", from: useWindows.getState().me, to });
}
