// Process-wide gate on writing the BM25/vector index back to the store.
//
// The persisted index is the only copy that survives a restart, and a save
// replaces it wholesale (chunks plus meta, then orphan chunks dropped). An
// in-memory index built from sources that did not all load is a subset of
// the persisted one, so saving it destroys good data: on 2026-12-03 a boot
// that raced the state worker came up empty, a lazy rebuild then lost the
// 683 MiB memories listing to payload_too_large, and the shutdown save
// replaced all 32 persisted bm25 chunk files with the incomplete index.
//
// Two independent reasons block a save:
//   - the boot load of the persisted index failed (a read threw, or a chunk
//     named by the meta was missing). Sticky for the process: whatever is in
//     memory now was not read from the full persisted index, and the safe
//     course is to leave the store as it is until a restart loads it.
//   - a rebuild is running, or the last one could not load every source.
//     Cleared by a later rebuild that loaded every source.
// While blocked the in-memory index still serves queries; only the write is
// refused (IndexPersistence.save logs it and returns).

let loadFailures: string[] = [];
let rebuildsRunning = 0;
let rebuildFailures: string[] = [];

export type IndexIntegrity = {
  persist: "ok" | "blocked";
  reasons: string[];
};

export function recordIndexLoadFailure(reasons: string[]): void {
  if (reasons.length === 0) return;
  loadFailures = [...loadFailures, ...reasons];
}

export function beginIndexRebuild(): void {
  rebuildsRunning++;
}

// failures: one entry per source the rebuild could not load. Empty means
// every source loaded and the rebuilt index is complete.
export function endIndexRebuild(failures: string[]): void {
  rebuildsRunning = Math.max(0, rebuildsRunning - 1);
  rebuildFailures = [...failures];
}

export function getIndexIntegrity(): IndexIntegrity {
  const reasons: string[] = [];
  for (const r of loadFailures) reasons.push(`load: ${r}`);
  if (rebuildsRunning > 0) reasons.push("rebuild in progress");
  for (const r of rebuildFailures) reasons.push(`rebuild: ${r}`);
  return { persist: reasons.length > 0 ? "blocked" : "ok", reasons };
}

// null when a save may proceed, else a one-line reason for the log.
export function indexPersistBlockReason(): string | null {
  const { persist, reasons } = getIndexIntegrity();
  if (persist === "ok") return null;
  const shown = reasons.slice(0, 5).join("; ");
  return reasons.length > 5 ? `${shown}; +${reasons.length - 5} more` : shown;
}

export function resetIndexIntegrityForTests(): void {
  loadFailures = [];
  rebuildsRunning = 0;
  rebuildFailures = [];
}

export function describeError(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  const short = message.length > 200 ? `${message.slice(0, 200)}...` : message;
  return typeof code === "string" && !short.startsWith(code)
    ? `${code}: ${short}`
    : short;
}
