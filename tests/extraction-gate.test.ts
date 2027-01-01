import { describe, expect, it } from "vitest";
import { extractionGate, guardedShared } from "../src/metadata/extraction-gate.js";
import { analyzeResponse } from "../src/metadata/pipeline.js";
import type { Extractor } from "../src/metadata/extractor.js";
import * as F from "./fixtures/build.js";

describe("soft extractor deadline isolation", () => {
  it("blocks delayed writes, including a retained shared map, after the deadline", async () => {
    const shared = new Map<string, number>();
    const gate = extractionGate(5, "slow");
    const map = guardedShared(shared, gate.writable);
    let release!: () => void;
    const deferred = new Promise<void>(r => { release = r; });
    let late = false;
    await expect(gate.run(async () => {
      map.set("prefix", 1);
      await deferred;
      map.set("late", 2).delete("prefix");
      map.clear();
      late = true;
    })).rejects.toThrow(/timed out/);
    expect(gate.signal.aborted).toBe(true);
    release();
    await deferred;
    expect(late).toBe(true);
    expect([...shared]).toEqual([["prefix", 1]]);
    map.forEach((_v, _k, retained) => retained.set("bypass", 3));
    expect(shared.has("bypass")).toBe(false);
  });

  it("attributes field counts to their own extractors and prevents post-timeout record mutation", async () => {
    let release!: () => void;
    const deferred = new Promise<void>(r => { release = r; });
    let shared: Map<string, unknown> | undefined;
    let aborted = false;
    const base = { version: "1.0.0", description: "fixture", kinds: "all" as const, categories: [4] };
    const slow: Extractor = { ...base, id: "slow-fixture", timeoutMs: 20, async run(ctx) {
      ctx.add(4, "slowPrefix", 1, { method: "fixture" });
      ctx.shared.set("prefix", true);
      await deferred;
      aborted = ctx.signal?.aborted ?? false;
      ctx.add(4, "lateField", 1, { method: "fixture" });
      ctx.shared.set("late", true);
      ctx.relate("canonical", "https://fixture.test/late", "fixture", "fixture");
    } };
    const fast: Extractor = { ...base, id: "fast-fixture", timeoutMs: 1000, async run(ctx) {
      ctx.add(4, "fastA", 1, { method: "fixture" });
      ctx.add(4, "fastB", 2, { method: "fixture" });
    } };
    const record = await analyzeResponse(F.response("fixture"), { sourceType: "url", enrich: false, extractors: [slow, fast], onShared: value => { shared = value; } });
    expect(record.processing.extractors.find(e => e.id.startsWith("slow-fixture"))).toMatchObject({ fields: 1, error: expect.stringContaining("timed out") });
    expect(record.processing.extractors.find(e => e.id.startsWith("fast-fixture"))).toMatchObject({ fields: 2 });
    release();
    await deferred;
    expect(aborted).toBe(true);
    expect(record.fields.some(f => f.field === "lateField")).toBe(false);
    expect(record.relationships.some(r => r.target.endsWith("/late"))).toBe(false);
    expect(shared?.get("late")).toBeUndefined();
    expect(shared?.get("prefix")).toBe(true);
  });
});
