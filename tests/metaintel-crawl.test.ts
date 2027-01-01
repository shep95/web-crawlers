import { afterAll, describe, expect, it } from "vitest";
import { AutonomousCrawler } from "../src/corpus/crawler.js";
import { createCollector } from "../src/metaintel/collector.js";
import { sqliteLedger } from "../src/metaintel/ledger.js";
import { report } from "../src/metaintel/patterns.js";
import { backends } from "./helpers/backends.js";
import type { SafeResponse } from "../src/net/safe-fetch.js";

const backend = backends()[0]();
afterAll(() => backend.dispose());

describe("a real crawl writes metadata history", () => {
  it("records validators and terms from a crawled page", async () => {
    const store = await backend.open();
    const ledger = sqliteLedger(":memory:");
    const url = "https://site.test/page";
    const body = Buffer.from("<!doctype html><html><head><title>Snow</title></head><body><p>snow depth snow depth report for the northern valley</p></body></html>");
    const crawler = new AutonomousCrawler({
      store, sources: [], enrich: false, hostDelayMs: 0, concurrency: 1, urlPolicy: () => ({ ok: true }),
      robots: async () => ({ allowed: true, crawlDelay: null, sitemaps: [] }),
      fetch: async () => ({ requestedUrl: url, finalUrl: url, status: 200, headers: { "content-type": "text/html", etag: '"v1"' }, body, truncated: false, encodedBytes: body.length, redirects: [], remoteAddress: null, timings: { startedAt: new Date().toISOString(), ttfbMs: 1, totalMs: 1 }, egress: "direct" } satisfies SafeResponse),
      observe: createCollector(ledger, { lookups: false }),
    });
    await store.enqueue([{ url, priority: 100, depth: 0, via: "test", purpose: "discovery", scope: "page" } as never]);
    await crawler.tick();
    await crawler.drain(1);
    await crawler.stop();
    const r = await report(ledger, url, Date.now());
    expect(r?.allSeries.map((s) => s.key)).toEqual(expect.arrayContaining(["contentHash", "entityTag", "httpStatus", "title"]));
    await store.close();
  });
});
