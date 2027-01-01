import { describe, expect, it } from "vitest";
import { LostLeaseError } from "../src/corpus/snapshot-lease.js";
import { PgCorpus } from "../src/corpus/pg-store.js";
import { backends } from "./helpers/backends.js";

for (const makeBackend of backends()) {
  const backend = makeBackend();
  describe(`fenced finalization [${backend.name}]`, () => {
    it("cannot finalize an expired or replaced resource or release another resource's host claim", async () => {
      const store = await backend.open();
      try {
        await store.enqueue([
          { url: "https://finish.example.org/a", priority: 2, depth: 0, via: "test", purpose: "discovery" },
          { url: "https://finish.example.org/b", priority: 1, depth: 0, via: "test", purpose: "discovery" },
        ], 1000);
        const [old] = await store.lease(1, 10, 1000);
        const expired = { attempt: old.attempts, now: () => 1010 };
        await expect(store.finish(old.id, "skipped", 2000, { last_error: "obsolete" }, expired)).rejects.toThrow(LostLeaseError);
        expect((await store.get(old.id))?.state).toBe("leased");
        expect(await store.recoverLeases(1011)).toBe(1);
        const [current] = await store.lease(1, 100, 1011);
        expect(current.id).toBe(old.id);
        expect(current.attempts).toBe(old.attempts + 1);
        const stale = { attempt: old.attempts, now: () => 1012 };
        await expect(store.finish(old.id, "skipped", 2000, { last_error: "obsolete" }, stale)).rejects.toThrow(LostLeaseError);
        expect((await store.get(current.id))?.state).toBe("leased");
        expect((await store.get(current.id))?.lease_until).toBe(1111);
        expect(await store.lease(1, 100, 1012)).toHaveLength(0);
        await store.transition(current.id, "leased", "restricted", "test");
        await store.finish(current.id, "skipped", 2000, {}, { attempt: current.attempts, now: () => 1013 });
        expect((await store.get(current.id))?.state).toBe("skipped");
        const [sibling] = await store.lease(1, 100, 1014);
        expect(sibling.id).not.toBe(current.id);
        await expect(store.finish(old.id, "skipped", 2000, {}, stale)).rejects.toThrow(LostLeaseError);
        expect((await store.get(sibling.id))?.lease_until).toBe(1114);
        if (store instanceof PgCorpus) {
          const host = (await store.pool.query("SELECT leased_until FROM hosts WHERE host = $1", [sibling.host])).rows[0];
          expect(Number(host.leased_until)).toBe(1114);
        }
      } finally {
        await store.close();
        await backend.dispose();
      }
    });
  });
}
