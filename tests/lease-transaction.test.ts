import { describe, expect, it } from "vitest";
import { withLeaseTransaction } from "../src/corpus/lease-transaction.js";
describe("atomic lease transaction control", () => {
  const fake = (fail?: string) => {
    const calls: string[] = [];
    return { calls, client: { async query(sql: string) { calls.push(sql); if (sql === fail) throw new Error(sql); } } };
  };
  it("commits successful host, resource and audit work together", async () => {
    const { calls, client } = fake();
    const result = await withLeaseTransaction(client, async () => {
      await client.query("HOST"); await client.query("RESOURCE"); await client.query("AUDIT");
      return 42;
    });
    expect(result).toBe(42);
    expect(calls).toEqual(["BEGIN","HOST","RESOURCE","AUDIT","COMMIT"]);
  });
  it("rolls back a provisional host claim when resource became ineligible", async () => {
    const { calls, client } = fake();
    expect(await withLeaseTransaction(client, async () => { await client.query("HOST"); return null; })).toBe(null);
    expect(calls).toEqual(["BEGIN","HOST","ROLLBACK"]);
  });
  it("rolls back when audit recording fails", async () => {
    const { calls, client } = fake("AUDIT");
    await expect(withLeaseTransaction(client, async () => {
      await client.query("HOST"); await client.query("RESOURCE"); await client.query("AUDIT");
      return 42;
    })).rejects.toThrow("AUDIT");
    expect(calls).toEqual(["BEGIN","HOST","RESOURCE","AUDIT","ROLLBACK"]);
  });
  it("never reports a failed commit as a successful lease", async () => {
    const { calls, client } = fake("COMMIT");
    await expect(withLeaseTransaction(client, async () => 42)).rejects.toThrow("COMMIT");
    expect(calls).toEqual(["BEGIN","COMMIT","ROLLBACK"]);
  });
});
