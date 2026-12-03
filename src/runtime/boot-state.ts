// Boot progress for /agentmemory/livez. main() moves it through
// waiting-for-state -> loading-index -> ready; livez answers 503 until
// ready, so a container HEALTHCHECK or a CLI wait never sees a worker that
// is still loading (or failed to load) its index as healthy. The default is
// "ready" so code that registers the API without running main() (tests,
// embedders) keeps a 200 livez.
export type BootPhase = "waiting-for-state" | "loading-index" | "ready";

let phase: BootPhase = "ready";

export function setBootPhase(next: BootPhase): void {
  phase = next;
}

export function getBootPhase(): BootPhase {
  return phase;
}
