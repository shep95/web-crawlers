import { describe, expect, it } from "vitest";
import { analyzeResponse } from "../src/metadata/pipeline.js";
import { facetsOf } from "../src/corpus/facets.js";
import { SqliteCorpus } from "../src/corpus/store.js";
import { PgCorpus } from "../src/corpus/pg-store.js";
import { LostLeaseError } from "../src/corpus/snapshot-lease.js";
import { backends } from "./helpers/backends.js";
import { fixtureCorpus } from "./fixtures/corpus.js";

for (const makeBackend of backends()) {
  const backend = makeBackend();
  describe(`atomic snapshot publication [${backend.name}]`, () => {
    it("rolls back searchable data and derived coverage if the terminal audit fails", async () => {
      const store = await backend.open();
      try {
        await store.enqueue([{ url: "https://fixture.test/datasets/gtd-2025", priority: 1, depth: 0, via: "test", purpose: "discovery" }], 1000);
        const [row] = await store.lease(1, 500, 1000);
        const fence = { attempt: row.attempts, now: () => 1010 };
        await store.transition(row.id, "leased", ["fetched", "inspected", "extracted", "validated"], "fixture", null, {}, fence);
        const [{ res }] = await fixtureCorpus();
        const record = await analyzeResponse(res, { sourceType: "url", enrich: false });
        const publication = { record, text: "atomicpublicationfixture", index: true, facets: facetsOf(record), at: new Date(1010).toISOString() };
        const counts = async () => {
          if (store instanceof SqliteCorpus) {
            const count = (table: string, idCol: string) => Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${idCol} = ?`).get(row.id) as { n: number }).n);
            return [count("corpus_fts", "rowid"), count("resource_coverage", "resource_id")];
          }
          if (store instanceof PgCorpus) {
            const count = async (table: string) => Number((await store.pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE resource_id = $1`, [row.id])).rows[0].n);
            return [await count("corpus_docs"), await count("resource_coverage")];
          }
          throw new Error("unknown backend");
        };
        if (store instanceof SqliteCorpus) store.db.exec(`CREATE TRIGGER reject_publish BEFORE INSERT ON transitions WHEN NEW.reason = 'reject-publish' BEGIN SELECT RAISE(ABORT, 'publication audit failure'); END`);
        if (store instanceof PgCorpus) await store.pool.query(`CREATE FUNCTION reject_publish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.reason = 'reject-publish' THEN RAISE EXCEPTION 'publication audit failure'; END IF; RETURN NEW; END; $$;
          CREATE TRIGGER reject_publish BEFORE INSERT ON transitions FOR EACH ROW EXECUTE FUNCTION reject_publish()`);
        const patch = { indexed_at: record.fetchedAt, title: record.title };
        const completion = { from: "validated" as const, to: "indexed" as const, reason: "reject-publish", detail: null };
        await expect(store.finish(row.id, "indexed", 3000, patch, { ...fence, attempt: row.attempts - 1 }, completion, publication)).rejects.toThrow(LostLeaseError);
        await expect(store.finish(row.id, "indexed", 3000, patch, fence, completion, publication)).rejects.toThrow(/publication audit failure/);
        expect(await store.latestSnapshot(row.id)).toBeUndefined();
        expect(await counts()).toEqual([0, 0]);
        expect(await store.get(row.id)).toMatchObject({ state: "leased", lifecycle: "validated", snapshot_count: 0 });
        await store.finish(row.id, "indexed", 3000, patch, fence, { ...completion, reason: "success" }, publication);
        expect(await store.get(row.id)).toMatchObject({ state: "indexed", lifecycle: "indexed", snapshot_count: 1, lease_until: null });
        expect((await store.snapshots(row.id))).toHaveLength(1);
        const [docs, coverage] = await counts();
        expect(docs).toBe(1);
        expect(coverage).toBeGreaterThan(0);
      } finally {
        await store.close();
        await backend.dispose();
      }
    });
  });
}
