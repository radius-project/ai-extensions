import type { FitViewOptions } from "@xyflow/react";

export interface FitTarget {
  fitView(options: FitViewOptions): Promise<boolean>;
}

// Fitting is presentation only: a viewport that refuses to fit must not take
// the graph down with it. React Flow's fitView is async, so a failure
// normally arrives as a rejection; the try/catch covers a synchronous throw.
export function requestFit(
  target: FitTarget | null,
  options: FitViewOptions
): void {
  if (!target) return;
  let settled: Promise<boolean>;
  try {
    settled = target.fitView(options);
  } catch {
    return;
  }
  settled.catch(() => undefined);
}
