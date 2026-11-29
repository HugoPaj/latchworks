// Error boundaries. A render error in one panel shows a small notice in that panel's place and
// leaves the rest of the window working; the design itself lives in the store, so it is never
// touched. AppBoundary is the last resort around the whole window.

import { Component, Fragment, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from "react";
import { clearPanelCrash, errorDetails, errorSummary, panelCrashPending, subscribePanelCrash } from "./panel-error.ts";

interface Props {
  /** Stable id, used by tests to make this panel fail (window.latchworks.crashPanel). */
  panel: string;
  /** The panel's name in plain words ("Waveforms", "Layout workspace"). */
  label: string;
  /** Classes for the fallback so it keeps the panel's place in the layout. */
  className?: string;
  children?: ReactNode;
}

interface State {
  error: unknown;
  componentStack: string | null;
  generation: number;
}

/** Throws while a test has asked this panel to fail (see panel-error.ts). */
function CrashProbe({ panel }: { panel: string }) {
  const fail = useSyncExternalStore(subscribePanelCrash, () => panelCrashPending(panel));
  if (fail) throw new Error(`Test failure injected into the ${panel} panel`);
  return null;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function Details({ text }: { text: string }) {
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  return (
    <>
      <button className="ghost" onClick={() => void copyText(text).then((ok) => setCopied(ok ? "yes" : "no"))}>
        {copied === "yes" ? "Copied" : "Copy error details"}
      </button>
      {copied === "no" && <span className="muted small">Could not reach the clipboard: select the details below and copy them.</span>}
      <details className="panel-crash-details" open={copied === "no"}>
        <summary>Error details</summary>
        <textarea readOnly value={text} rows={8} onFocus={(e) => e.currentTarget.select()} aria-label="Error details" />
      </details>
    </>
  );
}

/** Wraps one panel: a render error there shows a notice with "Reload this panel". */
export class PanelBoundary extends Component<Props, State> {
  state: State = { error: null, componentStack: null, generation: 0 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error ?? new Error("Unknown error") };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    this.setState({ componentStack: info.componentStack ?? null });
    console.error(`[latchworks] The ${this.props.label} panel failed; the rest of the window keeps working.`, error, info.componentStack);
  }

  reload = () => {
    clearPanelCrash(this.props.panel);
    this.setState((s) => ({ error: null, componentStack: null, generation: s.generation + 1 }));
  };

  render() {
    const { error, componentStack, generation } = this.state;
    const { panel, label, className, children } = this.props;
    if (error) {
      const text = errorDetails({ label, error, componentStack, userAgent: navigator.userAgent });
      return (
        <section className={`panel-crash${className ? ` ${className}` : ""}`} role="alert" data-panel-crash={panel}>
          <h3>The {label} panel stopped working</h3>
          <p>Your design is intact: nothing was lost or changed. Reload the panel to try again. If it fails again, copy the error details and send them with a bug report.</p>
          <p className="muted small panel-crash-summary">{errorSummary(error)}</p>
          <div className="panel-crash-actions">
            <button className="primary" onClick={this.reload}>Reload this panel</button>
            <Details text={text} />
          </div>
        </section>
      );
    }
    return (
      <Fragment key={generation}>
        <CrashProbe panel={panel} />
        {children}
      </Fragment>
    );
  }
}

interface AppProps {
  children?: ReactNode;
  /** Saves the open project; resolves to a sentence saying what happened. */
  save: () => Promise<string>;
}

/** Last resort around the whole window: offer to save the project and reload. */
export class AppBoundary extends Component<AppProps, State & { saved: string }> {
  state = { error: null as unknown, componentStack: null as string | null, generation: 0, saved: "" };

  static getDerivedStateFromError(error: unknown) {
    return { error: error ?? new Error("Unknown error") };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    this.setState({ componentStack: info.componentStack ?? null });
    console.error("[latchworks] The window failed to draw.", error, info.componentStack);
  }

  save = () => {
    this.setState({ saved: "Saving…" });
    this.props.save().then(
      (saved) => this.setState({ saved }),
      (e) => this.setState({ saved: `Could not save: ${(e as Error).message ?? e}. Copy the error details, then reload the window; unsaved changes are offered for recovery when the project opens again.` }),
    );
  };

  render() {
    const { error, componentStack, saved } = this.state;
    if (!error)
      return (
        <>
          <CrashProbe panel="app" />
          {this.props.children}
        </>
      );
    const text = errorDetails({ label: "Whole window", error, componentStack, userAgent: navigator.userAgent });
    return (
      <div className="app-crash">
        <section className="panel-crash card" role="alert" data-panel-crash="app">
          <h3>Latchworks could not draw this window</h3>
          <p>Your design is still in memory. Save the project first, then reload the window and open the project again from the start screen.</p>
          <p className="muted small panel-crash-summary">{errorSummary(error)}</p>
          <div className="panel-crash-actions">
            <button className="primary" onClick={this.save}>Save the project</button>
            <button className="ghost" onClick={() => location.reload()}>Reload the window</button>
            <Details text={text} />
          </div>
          {saved && <p className="small" role="status">{saved}</p>}
        </section>
      </div>
    );
  }
}
