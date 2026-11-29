// Pure helpers for the panel error boundaries (ErrorBoundary.tsx): the details a user copies
// into a bug report, and a test-only way to make one panel fail on purpose.

export interface PanelErrorContext {
  /** The panel that failed, as the user sees it named ("Waveforms", "Layout workspace"). */
  label: string;
  error: unknown;
  componentStack?: string | null;
  app?: string;
  userAgent?: string;
  at?: Date;
}

/** First line of an error, for the fallback's one-line summary. */
export function errorSummary(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.split("\n")[0];
  return String(error ?? "Unknown error").split("\n")[0];
}

/** Plain-text details to paste into a bug report: what failed, where, and the stacks. */
export function errorDetails(ctx: PanelErrorContext): string {
  const stack = ctx.error instanceof Error && ctx.error.stack ? ctx.error.stack.trim() : errorSummary(ctx.error);
  const lines = [
    `Panel: ${ctx.label}`,
    `Error: ${errorSummary(ctx.error)}`,
    `Time: ${(ctx.at ?? new Date()).toISOString()}`,
    ...(ctx.app ? [`App: ${ctx.app}`] : []),
    ...(ctx.userAgent ? [`Browser: ${ctx.userAgent}`] : []),
    "",
    "Stack:",
    stack,
  ];
  const components = ctx.componentStack?.trim();
  if (components) lines.push("", "Components:", ...components.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 40));
  return lines.join("\n");
}

// ---------- test-only: make a panel fail on purpose ----------

const pending = new Set<string>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

/** Make the panel with this id throw while it renders, until it is reloaded. For UI tests. */
export function injectPanelCrash(panel: string) {
  pending.add(panel);
  notify();
}

/** Stop a panel's injected failure (its "Reload this panel" does this). */
export function clearPanelCrash(panel: string) {
  if (pending.delete(panel)) notify();
}

export const panelCrashPending = (panel: string) => pending.has(panel);

export function subscribePanelCrash(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
