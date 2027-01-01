import { describe, expect, it } from "vitest";
import { SqliteCorpus } from "../src/corpus/store.js";
import { PgCorpus } from "../src/corpus/pg-store.js";
import { LostLeaseError } from "../src/corpus/snapshot-lease.js";
import { backends } from "./helpers/backends.js";

for (const makeBackend of backends()) {
  const backend = makeBackend();
  describe(`claim host mutations [${backend.name}]`, () => {
    it("rejects stale and wrong-host updates without changing host counters or resource stage", async () => {
      const store = await backend.open();
      try {
        await store.enqueue([
          { url: "https://host-fence.example.org/a", priority: 2, depth: 0, via: "test", purpose: "discovery" },
          { url: "https://other.example.net/b", priority: 1, depth: 0, via: "test", purpose: "discovery" },
        ], 1000);
        const [old] = await store.lease(1, 10, 1000);
        await store.recoverLeases(1011);
        const [current] = await store.lease(1, 500, 1011);
        const stale = { resourceId: old.id, attempt: old.attempts, now: () => 1012 };
        const fence = { resourceId: current.id, attempt: current.attempts, now: () => 1012 };
        const hostRow = async () => {
          const sql = "SELECT next_allowed_at, consecutive_failures, pages, last_status FROM hosts WHERE host = ";
          if (store instanceof SqliteCorpus) return store.db.prepare(sql + "?").get(current.host);
          if (store instanceof PgCorpus) return (await store.pool.query(sql + "$1", [current.host])).rows[0];
          throw new Error("unknown backend");
        };
        const before = await hostRow();
        await expect(store.touchHost(current.host, 600_000, 1012, stale)).rejects.toThrow(LostLeaseError);
        await expect(store.hostResult(current.host, false, 500, 1012, stale)).rejects.toThrow(LostLeaseError);
        await expect(store.hostResult("other.example.net", false, 500, 1012, fence)).rejects.toThrow(LostLeaseError);
        await expect(store.setStage(current.id, { kind: "obsolete" }, stale)).rejects.toThrow(LostLeaseError);
        expect(await hostRow()).toEqual(before);
        expect((await store.get(current.id))?.kind).toBeNull();
        await store.touchHost(current.host, 50, 1012, fence);
        await store.hostResult(current.host, true, 200, 1012, fence);
        await store.setStage(current.id, { kind: "html" }, fence);
        const after = await hostRow() as Record<string, unknown>;
        expect(Number(after.next_allowed_at)).toBe(1062);
        expect(Number(after.pages)).toBe(1);
        expect(Number(after.last_status)).toBe(200);
        expect((await store.get(current.id))?.kind).toBe("html");
      } finally {
        await store.close();
        await backend.dispose();
      }
    });
  });
}
