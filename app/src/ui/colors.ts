// Trace colours, chosen to stay distinct in both themes.
const TRACE = ["#3b82f6", "#f97316", "#10b981", "#a855f7", "#ef4444", "#06b6d4", "#eab308", "#ec4899"];
/** The palette, for picking a trace's colour by hand. */
export const TRACE_COLORS: readonly string[] = TRACE;
export const traceColor = (i: number) => TRACE[i % TRACE.length];
