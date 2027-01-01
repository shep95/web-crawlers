import { describe, expect, it } from "vitest";
import { analyzeResponse } from "../src/metadata/pipeline.js";
import { assertSnapshotLease, LostLeaseError } from "../src/corpus/snapshot-lease.js";
import { backends } from "./helpers/backends.js";
import { fixtureCorpus } from "./fixtures/corpus.js";

describe("snapshot claim guard", () => {
  it("accepts only the currently leased generation before expiry", () => {
    const fence = { attempt: 2, now: () => 1000 };
    const row = { state: "leased", attempts: 2, lease_until: "1001" };
    expect(() => assertSnapshotLease(1, row, fence)).not.toThrow();
    for (const invalid of [undefined, { ...row, state: "queued" }, { ...row, attempts: 3 },
      { ...row, lease_until: "1000" }, { ...row, lease_until: "999" }, { ...row, lease_until: null }]) {
      expect(() => assertSnapshotLease(1, invalid, fence)).toThrow(LostLeaseError);
    }
  });
});

for (const makeBackend of backends()) {
  const backend = makeBackend();
  describe(`snapshot claim fencing [${backend.name}]`, () => {
    it("rejects expired and replaced attempts without mutating snapshots, while the current claim can publish", async () => {
      const store = await backend.open();
      try {
        const url = "https://fixture.test/datasets/gtd-2025";
        await store.enqueue([{ url, priority: 1, depth: 0, via: "fixture", purpose: "discovery" }], 1000);
        const [old] = await store.lease(1, 10, 1000);
        const [{ res }] = await fixtureCorpus();
        const record = await analyzeResponse(res, { sourceType: "url", enrich: false });
        const expired = { text: "expired", index: true, leaseFence: { attempt: old.attempts, now: () => 1010 } };
        await expect(store.saveSnapshot(old.id, record, expired)).rejects.toThrow(LostLeaseError);
        expect(await store.latestSnapshot(old.id)).toBeUndefined();
        expect(await store.recoverLeases(1011)).toBe(1);
        const [current] = await store.lease(1, 100, 1011);
        expect(current.attempts).toBe(old.attempts + 1);
        const sid = await store.saveSnapshot(current.id, record, { text: "current", index: true, leaseFence: { attempt: current.attempts, now: () => 1012 } });
        await expect(store.saveSnapshot(old.id, record, { ...expired, leaseFence: { attempt: old.attempts, now: () => 1013 } })).rejects.toThrow(LostLeaseError);
        expect((await store.latestSnapshot(current.id))?.id).toBe(sid);
        expect((await store.snapshots(current.id)).map(s => s.id)).toEqual([sid]);
        expect((await store.get(current.id))?.snapshot_count).toBe(1);
      } finally {
        await store.close();
        await backend.dispose();
      }
    });
  });
}
