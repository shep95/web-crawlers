import { describe, expect, it } from "vitest";
import { hostBatches, mergeHostStats } from "../src/corpus/host-stats.js";
import { SqliteCorpus } from "../src/corpus/store.js";
import { canonicalizeUrl } from "../src/crawl/site-crawler.js";

describe("batched host statistics", () => {
  it("deduplicates and bounds each query", () => {
    const hosts = Array.from({ length: 401 }, (_, i) => `h${i}.example.test`);
    expect([...hostBatches([...hosts, hosts[0]])].map(x => x.length)).toEqual([200, 200, 1]);
    expect([...hostBatches([])]).toEqual([]);
  });
  it("distinguishes absent rows from outside-window hosts", () => {
    const result = new Map();
    mergeHostStats(result, ["a", "b"], [{ host: "a", pages: 4, enqueued: 7 }]);
    expect(result.get("a")).toEqual({ pages: 4, enqueued: 7 });
    expect(result.get("b")).toEqual({ pages: 0, enqueued: 0 });
    expect(result.has("c")).toBe(false);
  });
  it("matches SQLite singleton stats", async () => {
    const db = new SqliteCorpus(":memory:");
    try {
      await db.enqueue([{ url: "https://example.test/x", priority: 1, depth: 0, via: "seed", purpose: "discovery" }]);
      const keys = ["example.test", "missing.test", ...Array.from({ length: 401 }, (_, i) => `h${i}.test`), "example.test"];
      const batch = await db.hostStatsBatch(keys);
      expect(batch.size).toBe(403);
      expect(batch.get("example.test")).toEqual(await db.hostStats("example.test"));
      expect(batch.get("missing.test")).toEqual(await db.hostStats("missing.test"));
      expect((await db.hostStatsBatch([])).size).toBe(0);
    } finally { await db.close(); }
  });
  it("rejects credential fragments before URL normalization", () => {
    expect(canonicalizeUrl("https://example.test/#access_token=z")).toBeNull();
    expect(canonicalizeUrl("https://example.test/?q=x#section")).toBe("https://example.test/?q=x");
  });
});
