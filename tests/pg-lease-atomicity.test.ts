import { afterAll, describe, expect, it } from "vitest";
import { backends } from "./helpers/backends.js";
import { PgCorpus } from "../src/corpus/pg-store.js";

const makeBackend = backends()[1];
if (!makeBackend) describe.skip("atomic Postgres claim [requires TEST_DATABASE_URL]", () => it("requires Postgres", () => undefined));
else {
  const backend = makeBackend();
  describe("atomic Postgres host/resource/audit claim", () => {
    let store: PgCorpus | undefined;
    afterAll(async () => {
      if (store) await store.close();
      await backend.dispose();
    });
    it("rolls back both claims if recording lease history fails, then reacquires", async () => {
      store = await backend.open() as PgCorpus;
      const url = "https://atomic-fixture.example.org/page";
      const now = Date.now();
      await store.enqueue([{ url, priority: 90, depth: 0, via: "test", purpose: "discovery" }], now);
      await store.pool.query(`CREATE FUNCTION fail_fixture_lease_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.to_state = 'leased' THEN RAISE EXCEPTION 'fixture audit failure'; END IF; RETURN NEW; END;
      $$`);
      await store.pool.query(`CREATE TRIGGER fixture_lease_audit BEFORE INSERT ON transitions FOR EACH ROW EXECUTE FUNCTION fail_fixture_lease_audit()`);
      try {
        await expect(store.lease(1, 60_000, now)).rejects.toThrow("fixture audit failure");
        expect(await store.byUrl(url)).toMatchObject({ state: "queued", attempts: 0, lease_until: null });
        const host = await store.pool.query("SELECT leased_until FROM hosts WHERE host = $1", [new URL(url).hostname]);
        expect(Number(host.rows[0].leased_until)).toBe(0);
      } finally {
        await store.pool.query("DROP TRIGGER IF EXISTS fixture_lease_audit ON transitions");
        await store.pool.query("DROP FUNCTION IF EXISTS fail_fixture_lease_audit()");
      }
      const [row] = await store.lease(1, 60_000, now);
      expect(row).toMatchObject({ url, state: "leased", attempts: 1, lease_until: now + 60_000 });
      expect(await store.lease(1, 60_000, now)).toEqual([]);
      expect((await store.transitionsFor(row.id)).filter((t) => t.to === "leased")).toHaveLength(1);
    });
  });
}
