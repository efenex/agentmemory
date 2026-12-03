import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerApiTriggers } from "../src/triggers/api.js";
import { setBootPhase } from "../src/runtime/boot-state.js";
import {
  endIndexRebuild,
  recordIndexLoadFailure,
  resetIndexIntegrityForTests,
} from "../src/state/index-integrity.js";

function liveness() {
  const fns = new Map<string, Function>();
  const sdk = {
    registerFunction: (id: string, h: Function) => fns.set(id, h),
    registerTrigger: () => {},
    trigger: async () => undefined,
  };
  const kv = { get: async () => null, list: async () => [], set: async () => {}, delete: async () => {} };
  registerApiTriggers(sdk as never, kv as never);
  return async () =>
    (await fns.get("api::liveness")!({ headers: {}, query_params: {} })) as {
      status_code: number;
      body: Record<string, any>;
    };
}

describe("/agentmemory/livez follows the boot", () => {
  afterEach(() => {
    setBootPhase("ready");
    resetIndexIntegrityForTests();
  });

  it("answers 503 while waiting for the state worker and while loading the index", async () => {
    const livez = liveness();
    setBootPhase("waiting-for-state");
    let res = await livez();
    expect(res.status_code).toBe(503);
    expect(res.body).toMatchObject({ status: "starting", phase: "waiting-for-state" });
    expect(res.body.viewerPort).toBeUndefined();

    setBootPhase("loading-index");
    res = await livez();
    expect(res.status_code).toBe(503);
    expect(res.body.phase).toBe("loading-index");
  });

  it("answers 200 ok once the index is loaded", async () => {
    const livez = liveness();
    setBootPhase("ready");
    const res = await livez();
    expect(res.status_code).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.index).toEqual({ persist: "ok", blockedReasons: 0 });
    expect(res.body.service).toBe("agentmemory");
    expect("viewerPort" in res.body).toBe(true);
  });

  it("reports degraded, with a reason count only, when index saves are blocked", async () => {
    const livez = liveness();
    recordIndexLoadFailure(["mem:index:bm25/bm25.meta: timeout"]);
    endIndexRebuild(["memories: payload_too_large"]);
    const res = await livez();
    expect(res.status_code).toBe(200);
    expect(res.body.status).toBe("degraded");
    expect(res.body.index).toEqual({ persist: "blocked", blockedReasons: 2 });
    expect(JSON.stringify(res.body)).not.toContain("payload_too_large");
  });
});

// main() cannot run in a unit test (it connects to an engine), so pin the
// order of the boot steps in its source: wait for the state worker before
// any registration or state read, and report ready only after the index load.
describe("boot order in src/index.ts", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const main = src.slice(src.indexOf("async function main()"));
  const at = (needle: string) => {
    const i = main.indexOf(needle);
    expect(i, needle).toBeGreaterThanOrEqual(0);
    return i;
  };

  it("waits for the state worker before registering anything or loading the index", () => {
    const wait = at("await waitForStateReady(");
    expect(at("assertStateReady(stateReadiness)")).toBeGreaterThan(wait);
    expect(at('setBootPhase("waiting-for-state")')).toBeLessThan(wait);
    expect(at("registerPrivacyFunction(")).toBeGreaterThan(wait);
    expect(at("registerApiTriggers(")).toBeGreaterThan(wait);
    expect(at("indexPersistence.load()")).toBeGreaterThan(wait);
  });

  it("reports ready only after the index load and the boot decision", () => {
    const ready = at('setBootPhase("ready")');
    expect(ready).toBeGreaterThan(at("indexPersistence.load()"));
    expect(ready).toBeGreaterThan(at('logger.info("boot: index decision"'));
    expect(ready).toBeLessThan(at("startViewerServer("));
  });
});
