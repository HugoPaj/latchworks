// What a failed simulation says, for the CLI and the MCP server: the simulator's own error lines
// from its log (which the message alone drops), the likely cause and what to do about it.

import { friendlyError } from "../app/src/model/errors.ts";

export interface SimFailure {
  /** The error's own message ("ngspice failed (exit code 1)"). */
  message: string;
  /** The likely cause, in words. */
  reason: string;
  /** What to do next. */
  fix: string;
  /** The log's error lines (or its last lines when none stands out). */
  log: string[];
}

const ERROR_LINE = /error|singular|abort|fatal|too small|unknown|not found|can't|cannot|could not|failed|no such|undefined|unrecognized|no dc path|gmin|source stepping/i;

/** The log lines worth showing: the ones that name an error, else the tail. At most `max`. */
export function simLogExcerpt(log: string, max = 12): string[] {
  const lines = log.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
  const hits = lines.filter((l) => ERROR_LINE.test(l) && !/^\s*\*/.test(l));
  const pick = hits.length ? hits : lines.slice(-max);
  return [...new Set(pick)].slice(0, max).map((l) => (l.length > 240 ? `${l.slice(0, 237)}...` : l));
}

/** A failed run's message, cause, fix and log lines; `null` when the error carries no simulator log. */
export function describeSimFailure(e: unknown): SimFailure | null {
  const err = e as Error & { log?: string };
  if (!err || typeof err.log !== "string") return null;
  const f = friendlyError(err.message ?? "", err.log);
  const generic = /Open Details/.test(f.hint);
  return {
    message: err.message,
    reason: f.title,
    fix: `${generic ? "Fix the part or setting the first log line below names." : f.hint} The schematic checks (describe_circuit over MCP, \`latchworks check\` on the command line) list wiring problems.`,
    log: simLogExcerpt(err.log),
  };
}

/** One paragraph for an error message: message, cause, fix and the log lines. */
export function simFailureText(f: SimFailure): string {
  return `${f.message}: ${f.reason}. ${f.fix}${f.log.length ? `\nSimulator log:\n${f.log.map((l) => `  | ${l}`).join("\n")}` : ""}`;
}
