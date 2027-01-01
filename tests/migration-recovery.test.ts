import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteCorpus } from "../src/corpus/store.js";
import { runMigrationTransaction } from "../src/corpus/migration-transaction.js";

describe("atomic startup migration recovery", () => {
  it("rolls back lifecycle marker and audit on injected failure, then repairs legacy pending rows once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omnispider-migration-"));
    const path = join(dir, "fixture.db");
    try {
      const initial = new SqliteCorpus(path);
      await initial.enqueue([{ url: "https://example.test/", depth: 0, priority: 1, via: "fixture", purpose: "discovery" }]);
      initial.db.exec("UPDATE resources SET lifecycle=NULL; DELETE FROM transitions; DELETE FROM data_migrations WHERE id='lifecycle-atomic-v2'; CREATE TRIGGER fail_migration BEFORE UPDATE OF lifecycle ON resources BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
      await initial.close();
      expect(() => new SqliteCorpus(path)).toThrow("fixture failure");
      const raw = new Database(path);
      expect(raw.prepare("SELECT COUNT(*) n FROM data_migrations WHERE id='lifecycle-atomic-v2'").get()).toEqual({ n: 0 });
      expect(raw.prepare("SELECT COUNT(*) n FROM transitions").get()).toEqual({ n: 0 });
      raw.exec("DROP TRIGGER fail_migration");
      raw.close();
      for (let i=0; i<2; i++) {
        const repaired = new SqliteCorpus(path);
        expect(repaired.db.prepare("SELECT lifecycle FROM resources").get()).toEqual({ lifecycle: "discovered" });
        expect(repaired.db.prepare("SELECT COUNT(*) n FROM transitions WHERE reason='migration:lifecycle-v1'").get()).toEqual({ n: 1 });
        await repaired.close();
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("retries a lock failure only after rollback", async () => {
    const calls: string[] = [];
    const client = { async query(sql: string) { calls.push(sql); } };
    let count=0;
    await runMigrationTransaction(client, async () => {
      calls.push("work");
      if (++count===1) throw Object.assign(new Error("locked"), {code:"55P03"});
    }, {retryLocks:true, wait:async()=>{}});
    expect(calls).toEqual(["BEGIN","work","ROLLBACK","BEGIN","work","COMMIT"]);
  });
  it("does not retry an uncertain commit", async () => {
    const calls: string[] = [];
    const client = { async query(sql: string) { calls.push(sql); if(sql==="COMMIT") throw Object.assign(new Error("unknown commit"), {code:"55P03"}); } };
    await expect(runMigrationTransaction(client, async()=>{}, {retryLocks:true, wait:async()=>{}})).rejects.toThrow("unknown commit");
    expect(calls).toEqual(["BEGIN","COMMIT","ROLLBACK"]);
  });
});
