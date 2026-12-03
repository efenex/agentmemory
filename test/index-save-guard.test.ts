import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { mockKV } from "./helpers/mocks.js";
import { IndexPersistence } from "../src/state/index-persistence.js";
import { SearchIndex } from "../src/state/search-index.js";
import { VectorIndex } from "../src/state/vector-index.js";
import {
  getIndexIntegrity,
  resetIndexIntegrityForTests,
} from "../src/state/index-integrity.js";
import {
  getSearchIndex,
  rebuildIndex,
  setIndexPersistence,
  setRebuildListRetryForTests,
  setVectorIndex,
} from "../src/functions/search.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, Memory, Session } from "../src/types.js";

function obs(id: string, sessionId = "ses_1"): CompressedObservation {
  return {
    id,
    sessionId,
    timestamp: "2026-11-01T00:00:00.000Z",
    type: "file_edit",
    title: `title ${id}`,
    facts: ["fact"],
    narrative: `narrative about ${id}`,
    concepts: ["c"],
    files: [],
    importance: 5,
  };
}

function memory(id: string): Memory {
  return {
    id,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    type: "fact",
    title: `memory ${id}`,
    content: `memory content ${id}`,
    concepts: [],
    files: [],
    sessionIds: ["ses_1"],
    strength: 5,
    version: 1,
    isLatest: true,
  } as unknown as Memory;
}

function err(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

type KVMock = ReturnType<typeof mockKV>;

// A store that already holds a good persisted index with `n` documents.
async function seedPersisted(kv: KVMock, n: number): Promise<void> {
  const bm25 = new SearchIndex();
  for (let i = 0; i < n; i++) bm25.add(obs(`obs_${i}`));
  await new IndexPersistence(kv as never, bm25, null).save();
}

function snapshot(kv: KVMock): string {
  const out: Record<string, unknown> = {};
  for (const [scope, m] of kv.store) {
    if (!scope.startsWith("mem:idx") && scope !== KV.bm25Index) continue;
    out[scope] = Object.fromEntries(m);
  }
  return JSON.stringify(out);
}

describe("index save guard: load failures", () => {
  beforeEach(() => resetIndexIntegrityForTests());

  it("a clean load reports no errors and leaves saves allowed", async () => {
    const kv = mockKV();
    await seedPersisted(kv, 3);
    const loaded = await new IndexPersistence(kv as never, new SearchIndex(), null).load();
    expect(loaded.errors).toEqual([]);
    expect(loaded.bm25!.size).toBe(3);
    expect(getIndexIntegrity().persist).toBe("ok");
  });

  it("a fresh store (nothing persisted) is not a load failure", async () => {
    const kv = mockKV();
    const loaded = await new IndexPersistence(kv as never, new SearchIndex(), null).load();
    expect(loaded.errors).toEqual([]);
    expect(getIndexIntegrity().persist).toBe("ok");
  });

  it("meta read failing (state worker not ready) blocks even the size-0 save that would delete every chunk", async () => {
    const kv = mockKV();
    await seedPersisted(kv, 3);
    const before = snapshot(kv);
    const realGet = kv.get;
    kv.get = (async (scope: string, key: string) => {
      if (scope === KV.bm25Index) throw err("function_not_found", "Function state::get not found");
      return realGet(scope, key);
    }) as typeof kv.get;

    const live = new SearchIndex();
    const p = new IndexPersistence(kv as never, live, null);
    const loaded = await p.load();
    expect(loaded.bm25).toBeNull();
    expect(loaded.errors.length).toBeGreaterThan(0);
    expect(getIndexIntegrity().persist).toBe("blocked");

    kv.get = realGet;
    const setSpy = vi.spyOn(kv, "set");
    const delSpy = vi.spyOn(kv, "delete");
    await p.save(); // live index is empty: unguarded, this deletes everything
    expect(setSpy).not.toHaveBeenCalled();
    expect(delSpy).not.toHaveBeenCalled();
    expect(snapshot(kv)).toBe(before);
  });

  it("a chunk read that throws gives a partial index that is served but never saved", async () => {
    const kv = mockKV();
    await seedPersisted(kv, 3);
    const before = snapshot(kv);
    const realGet = kv.get;
    kv.get = (async (scope: string, key: string) => {
      if (scope.startsWith("mem:idx:bm25:inverted")) throw err("payload_too_large", "Serialized JSON envelope is too big");
      return realGet(scope, key);
    }) as typeof kv.get;
    const live = new SearchIndex();
    const p = new IndexPersistence(kv as never, live, null);
    const loaded = await p.load();
    expect(loaded.errors.some((e) => e.includes("payload_too_large"))).toBe(true);
    kv.get = realGet;

    live.restoreFrom(loaded.bm25!);
    live.add(obs("obs_new"));
    await p.save();
    expect(snapshot(kv)).toBe(before);
  });

  it("a chunk the meta names but the store lacks is a load failure", async () => {
    const kv = mockKV();
    await seedPersisted(kv, 3);
    kv.store.delete("mem:idx:bm25:docTerms:0000");
    const loaded = await new IndexPersistence(kv as never, new SearchIndex(), null).load();
    expect(loaded.errors.some((e) => e.includes("missing chunk"))).toBe(true);
    expect(getIndexIntegrity().persist).toBe("blocked");
  });

  it("an embedding shard that fails in the store fallback is a load failure", async () => {
    const kv = mockKV();
    const realList = kv.list;
    kv.list = (async (scope: string) => {
      if (scope === "mem:emb:03") throw err("payload_too_large", "shard too big");
      return realList(scope);
    }) as typeof kv.list;
    const loaded = await new IndexPersistence(kv as never, new SearchIndex(), new VectorIndex()).load();
    expect(loaded.errors.some((e) => e.includes("mem:emb:03"))).toBe(true);
    expect(getIndexIntegrity().persist).toBe("blocked");
  });

  it("the load block is sticky: a later complete rebuild does not lift it", async () => {
    const kv = mockKV();
    await seedPersisted(kv, 2);
    const realGet = kv.get;
    kv.get = (async () => {
      throw err("timeout", "invocation timed out");
    }) as typeof kv.get;
    await new IndexPersistence(kv as never, new SearchIndex(), null).load();
    kv.get = realGet;
    setVectorIndex(null);
    await kv.set(KV.sessions, "ses_1", { id: "ses_1" } as Session);
    await kv.set(KV.observations("ses_1"), "obs_a", obs("obs_a"));
    await rebuildIndex(kv as never);
    const integrity = getIndexIntegrity();
    expect(integrity.persist).toBe("blocked");
    expect(integrity.reasons.every((r) => r.startsWith("load:"))).toBe(true);
  });
});

describe("index save guard: rebuilds", () => {
  let kv: KVMock;
  let persistence: IndexPersistence;

  beforeEach(async () => {
    resetIndexIntegrityForTests();
    setRebuildListRetryForTests({ attempts: 3, baseMs: 1, budgetMs: 1000 });
    setVectorIndex(null);
    kv = mockKV();
    await seedPersisted(kv, 5);
    persistence = new IndexPersistence(kv as never, getSearchIndex(), null);
    setIndexPersistence(persistence);
    await kv.set(KV.sessions, "ses_1", { id: "ses_1" } as Session);
    await kv.set(KV.observations("ses_1"), "obs_a", obs("obs_a"));
    await kv.set(KV.memories, "mem_a", memory("mem_a"));
  });

  afterEach(() => {
    setRebuildListRetryForTests(null);
    setIndexPersistence(null);
  });

  it("a complete rebuild may be saved", async () => {
    const n = await rebuildIndex(kv as never);
    expect(n).toBe(2);
    expect(getIndexIntegrity()).toEqual({ persist: "ok", reasons: [] });
    await persistence.save();
    const meta = await kv.get<{ count: number }>(KV.bm25Index, "bm25.meta");
    expect(meta!.count).toBe(2);
  });

  it("memories failing with payload_too_large: served in memory, not saved, no retry", async () => {
    const before = snapshot(kv);
    const realList = kv.list;
    let memCalls = 0;
    kv.list = (async (scope: string) => {
      if (scope === KV.memories) {
        memCalls++;
        throw err("payload_too_large", "Serialized JSON envelope is 715590795 bytes");
      }
      return realList(scope);
    }) as typeof kv.list;

    const n = await rebuildIndex(kv as never);
    expect(n).toBe(1); // the observation is searchable
    expect(getSearchIndex().size).toBe(1);
    expect(memCalls).toBe(1);
    const integrity = getIndexIntegrity();
    expect(integrity.persist).toBe("blocked");
    expect(integrity.reasons.join(" ")).toContain("memories: payload_too_large");

    await persistence.save(); // shutdown / periodic / delete-flush path
    expect(snapshot(kv)).toBe(before);
  });

  it("function_not_found while the state worker registers is retried, then the rebuild is complete", async () => {
    const realList = kv.list;
    let calls = 0;
    kv.list = (async (scope: string) => {
      if (scope === KV.memories && calls++ < 2) {
        throw err("function_not_found", "Function state::list not found in namespace agentmemory.");
      }
      return realList(scope);
    }) as typeof kv.list;
    const n = await rebuildIndex(kv as never);
    expect(n).toBe(2);
    expect(calls).toBe(3);
    expect(getIndexIntegrity().persist).toBe("ok");
  });

  it("sessions listing failing for good marks the rebuild incomplete instead of throwing", async () => {
    const realList = kv.list;
    kv.list = (async (scope: string) => {
      if (scope === KV.sessions) throw err("function_not_found", "Function state::list not found");
      return realList(scope);
    }) as typeof kv.list;
    const n = await rebuildIndex(kv as never);
    expect(n).toBe(1); // memories only
    expect(getIndexIntegrity().reasons.join(" ")).toContain("sessions:");
  });

  it("one session's observations failing marks the rebuild incomplete", async () => {
    const realList = kv.list;
    kv.list = (async (scope: string) => {
      if (scope === KV.observations("ses_1")) throw err("timeout", "timed out");
      return realList(scope);
    }) as typeof kv.list;
    await rebuildIndex(kv as never);
    expect(getIndexIntegrity().reasons.join(" ")).toContain("observations: 1 session(s)");
  });

  it("an embedding shard failing during the rebuild marks it incomplete", async () => {
    setVectorIndex(new VectorIndex());
    const realList = kv.list;
    kv.list = (async (scope: string) => {
      if (scope === "mem:emb:07") throw err("payload_too_large", "shard");
      return realList(scope);
    }) as typeof kv.list;
    await rebuildIndex(kv as never);
    expect(getIndexIntegrity().reasons.join(" ")).toContain("embedding shard mem:emb:07");
  });

  it("a save while a rebuild runs is refused", async () => {
    const before = snapshot(kv);
    const realList = kv.list;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    kv.list = (async (scope: string) => {
      if (scope === KV.sessions) await gate;
      return realList(scope);
    }) as typeof kv.list;
    const running = rebuildIndex(kv as never);
    await new Promise((r) => setTimeout(r, 5));
    expect(getIndexIntegrity().reasons).toContain("rebuild in progress");
    await persistence.save();
    expect(snapshot(kv)).toBe(before);
    release();
    await running;
    expect(getIndexIntegrity().persist).toBe("ok");
  });

  it("overlapping rebuild requests share one run", async () => {
    const realList = kv.list;
    let sessionLists = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    kv.list = (async (scope: string) => {
      if (scope === KV.memories) throw err("payload_too_large", "big");
      if (scope === KV.sessions) {
        sessionLists++;
        await gate;
      }
      return realList(scope);
    }) as typeof kv.list;
    const first = rebuildIndex(kv as never);
    const second = rebuildIndex(kv as never);
    expect(second).toBe(first);
    release();
    expect(await second).toBe(1);
    expect(sessionLists).toBe(1);
    expect(getIndexIntegrity().persist).toBe("blocked");
    kv.list = realList;
    await rebuildIndex(kv as never); // a new run once the first has finished
    expect(getIndexIntegrity().persist).toBe("ok");
  });

  it("a later complete rebuild lifts the block of an incomplete one", async () => {
    const realList = kv.list;
    kv.list = (async (scope: string) => {
      if (scope === KV.memories) throw err("payload_too_large", "big");
      return realList(scope);
    }) as typeof kv.list;
    await rebuildIndex(kv as never);
    expect(getIndexIntegrity().persist).toBe("blocked");
    kv.list = realList;
    await rebuildIndex(kv as never);
    expect(getIndexIntegrity().persist).toBe("ok");
  });
});
