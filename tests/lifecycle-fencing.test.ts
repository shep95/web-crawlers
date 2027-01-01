import { describe, expect, it } from "vitest";
import { SqliteCorpus } from "../src/corpus/store.js";
import { PgCorpus } from "../src/corpus/pg-store.js";
import { LostLeaseError } from "../src/corpus/snapshot-lease.js";
import { IllegalTransitionError } from "../src/corpus/lifecycle.js";
import { backends } from "./helpers/backends.js";

for (const makeBackend of backends()) {
  const backend = makeBackend();
  describe(`claim lifecycle [${backend.name}]`, () => {
    it("fences intermediate history and rolls back terminal state if audit insertion fails", async () => {
      const store = await backend.open();
      try {
        await store.enqueue([{ url: "https://history.example.org/a", priority: 2, depth: 0, via: "test", purpose: "discovery" }], 1000);
        const [old] = await store.lease(1, 10, 1000);
        await store.recoverLeases(1011);
        const [current] = await store.lease(1, 200, 1011);
        const stale = { attempt: old.attempts, now: () => 1012 };
        const fence = { attempt: current.attempts, now: () => 1012 };
        const before = await store.transitionsFor(current.id);
        await expect(store.transition(old.id, "leased", "fetched", "old", null, { http_status: 500 }, stale)).rejects.toThrow(LostLeaseError);
        expect(await store.transitionsFor(current.id)).toEqual(before);
        await store.transition(current.id, "leased", "fetched", "http_200", null, { http_status: 200 }, fence);
        const fetched = await store.transitionsFor(current.id);
        await expect(store.finish(current.id, "skipped", 3000, {}, fence, { from: "leased", to: "restricted", reason: "wrong-state", detail: null })).rejects.toThrow(IllegalTransitionError);
        if (store instanceof SqliteCorpus) {
          store.db.exec(`CREATE TRIGGER reject_finish_audit BEFORE INSERT ON transitions WHEN NEW.reason = 'fail-audit' BEGIN SELECT RAISE(ABORT, 'audit fixture failure'); END`);
        } else if (store instanceof PgCorpus) {
          await store.pool.query(`CREATE FUNCTION reject_finish_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.reason = 'fail-audit' THEN RAISE EXCEPTION 'audit fixture failure'; END IF; RETURN NEW; END; $$;
            CREATE TRIGGER reject_finish_audit BEFORE INSERT ON transitions FOR EACH ROW EXECUTE FUNCTION reject_finish_audit()`);
        }
        await expect(store.finish(current.id, "indexed", 3000, {}, fence, { from: "fetched", to: "indexed", reason: "fail-audit", detail: null })).rejects.toThrow(/audit fixture failure/);
        expect(await store.transitionsFor(current.id)).toEqual(fetched);
        expect(await store.get(current.id)).toMatchObject({ state: "leased", lifecycle: "fetched", lease_until: 1211, http_status: 200 });
        if (store instanceof PgCorpus) {
          const host = (await store.pool.query("SELECT leased_until FROM hosts WHERE host = $1", [current.host])).rows[0];
          expect(Number(host.leased_until)).toBe(1211);
        }
        await store.finish(current.id, "indexed", 3000, {}, fence, { from: "fetched", to: "indexed", reason: "not_modified", detail: null });
        expect(await store.get(current.id)).toMatchObject({ state: "indexed", lifecycle: "indexed", lease_until: null, due_at: 3000 });
        expect((await store.transitionsFor(current.id))[0]).toMatchObject({ from: "fetched", to: "indexed", reason: "not_modified" });
      } finally {
        await store.close();
        await backend.dispose();
      }
    });
  });
}
