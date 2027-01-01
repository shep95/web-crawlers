import { describe, expect, it } from "vitest";
import { renewalDeadline, renewalDue } from "../src/corpus/lease-renewal.js";
import { LostLeaseError } from "../src/corpus/snapshot-lease.js";
import { backends } from "./helpers/backends.js";

describe("renewal policy", () => {
  const row = { state: "leased", attempts: 2, lease_until: 2000 };
  const fence = { attempt: 2, now: () => 1500 };
  it("extends without shortening and requires matching host deadline", () => {
    expect(renewalDeadline(1, row, fence, 1000, "2000")).toBe(2500);
    expect(renewalDeadline(1, row, fence, 1)).toBe(2000);
    expect(() => renewalDeadline(1, row, fence, 1000, 2001)).toThrow(LostLeaseError);
    expect(() => renewalDeadline(1, row, { ...fence, now: () => 2000 }, 1000)).toThrow(LostLeaseError);
    expect(() => renewalDeadline(1, row, { ...fence, attempt: 1 }, 1000)).toThrow(LostLeaseError);
    expect(() => renewalDeadline(1, row, fence, 0)).toThrow(RangeError);
    expect(renewalDue(100_000, 39_999)).toBe(false);
    expect(renewalDue(100_000, 40_000)).toBe(true);
  });
});

for (const makeBackend of backends()) {
  const backend = makeBackend();
  describe(`renewable claim [${backend.name}]`, () => {
    it("extends only the live generation, keeps a sibling excluded, and rejects resurrection", async () => {
      const store = await backend.open();
      try {
        await store.enqueue([
          { url: "https://renew.example.org/a", priority: 2, depth: 0, via: "test", purpose: "discovery" },
          { url: "https://renew.example.org/b", priority: 1, depth: 0, via: "test", purpose: "discovery" }
        ], 1000);
        const [old] = await store.lease(1, 100, 1000);
        expect(old).toBeDefined();
        const fence = { attempt: old.attempts, now: () => 1050 };
        expect(await store.renewLease(old.id, fence, 200)).toBe(1250);
        expect((await store.get(old.id))?.lease_until).toBe(1250);
        expect(await store.recoverLeases(1101)).toBe(0);
        expect(await store.lease(1, 100, 1101)).toHaveLength(0);
        await expect(store.renewLease(old.id, { ...fence, now: () => 1250 }, 200)).rejects.toThrow(LostLeaseError);
        expect(await store.recoverLeases(1251)).toBe(1);
        const [replacement] = await store.lease(1, 200, 1251);
        expect(replacement.id).toBe(old.id);
        expect(replacement.attempts).toBe(old.attempts + 1);
        await expect(store.renewLease(old.id, { ...fence, now: () => 1252 }, 200)).rejects.toThrow(LostLeaseError);
        expect((await store.get(old.id))?.lease_until).toBe(1451);
      } finally {
        await store.close();
        await backend.dispose();
      }
    });
  });
}
