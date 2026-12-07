// Code-split parts of the window: heavy workspaces and dialog bodies load when first shown
// (React.lazy), with a quiet placeholder meanwhile. A part that fails to load is caught by the
// PanelBoundary around it.

import { lazy, Suspense, type ComponentType, type ReactNode } from "react";

/** A lazily loaded named export: `lazyNamed(() => import("./X.tsx"), "X")`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any props: the component keeps its own
export function lazyNamed<K extends string, M extends Record<K, ComponentType<any>>>(load: () => Promise<M>, key: K) {
  return lazy(async () => ({ default: (await load())[key] }));
}

/** Shown while a lazily loaded part arrives: centred in its area, or inline in a dialog. */
export function LazyFallback({ center = false }: { center?: boolean }) {
  return (
    <div className={`lazy-loading${center ? " center" : ""}`} role="status" aria-live="polite">
      <span className="lazy-spinner" aria-hidden />
      <span>Loading…</span>
    </div>
  );
}

/** Suspense with the placeholder. */
export function Lazy({ children, center }: { children: ReactNode; center?: boolean }) {
  return <Suspense fallback={<LazyFallback center={center} />}>{children}</Suspense>;
}
