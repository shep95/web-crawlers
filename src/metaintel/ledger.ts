/**
 * Observation history, independent of snapshot retention. One row per (subject, key, time), capped per pair.
 * SQLite by default; Postgres when the corpus runs on Postgres, so history survives redeploys.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import pg from "pg";
import type { Obs } from "./analysis.js";

export interface Row { subject: string; key: string; at: number; value: string }
export interface Ledger {
  record(rows: Row[]): Promise<void>;
  series(subject: string): Promise<Map<string, Obs[]>>;
  /** Latest value of one key for many subjects, newest first. */
  latest(key: string, limit?: number): Promise<Row[]>;
  close(): Promise<void>;
}
export const PER_KEY = Number(process.env.METAINTEL_HISTORY ?? 200);
const MAX_VALUE = 20_000;
const DDL = `CREATE TABLE IF NOT EXISTS metaintel_obs (subject TEXT NOT NULL, key TEXT NOT NULL, at BIGINT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (subject, key, at));
CREATE INDEX IF NOT EXISTS metaintel_key ON metaintel_obs (key, at);`;
const PRUNE = (a: string, b: string, n: string) => `DELETE FROM metaintel_obs WHERE subject = ${a} AND key = ${b} AND at NOT IN (SELECT at FROM metaintel_obs WHERE subject = ${a} AND key = ${b} ORDER BY at DESC LIMIT ${n})`;
const LATEST = (k: string, n: string) => `SELECT o.subject, o.key, o.at, o.value FROM metaintel_obs o WHERE o.key = ${k} AND o.at = (SELECT MAX(at) FROM metaintel_obs x WHERE x.subject = o.subject AND x.key = o.key) ORDER BY o.at DESC LIMIT ${n}`;
const group = (rows: Array<{ key: string; at: number | string; value: string }>) => {
  const out = new Map<string, Obs[]>();
  for (const r of rows) out.set(r.key, [...(out.get(r.key) ?? []), { at: Number(r.at), value: r.value }]);
  return out;
};

export function sqliteLedger(file: string): Ledger {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec(DDL);
  const ins = db.prepare("INSERT OR REPLACE INTO metaintel_obs VALUES (?, ?, ?, ?)");
  const prune = db.prepare(PRUNE("@s", "@k", "@n"));
  const write = db.transaction((rows: Row[]) => {
    for (const r of rows) { ins.run(r.subject, r.key, r.at, r.value.slice(0, MAX_VALUE)); prune.run({ s: r.subject, k: r.key, n: PER_KEY }); }
  });
  return {
    async record(rows) { write(rows); },
    async series(subject) { return group(db.prepare("SELECT key, at, value FROM metaintel_obs WHERE subject = ? ORDER BY at").all(subject) as never); },
    async latest(key, limit = 500) { return db.prepare(LATEST("?", "?")).all(key, limit) as Row[]; },
    async close() { db.close(); },
  };
}

export function pgLedger(url: string): Ledger {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const ready = pool.query(DDL);
  ready.catch(() => undefined);
  return {
    async record(rows) {
      await ready;
      for (const r of rows) {
        await pool.query("INSERT INTO metaintel_obs VALUES ($1, $2, $3, $4) ON CONFLICT (subject, key, at) DO UPDATE SET value = EXCLUDED.value", [r.subject, r.key, r.at, r.value.slice(0, MAX_VALUE)]);
        await pool.query(PRUNE("$1", "$2", "$3"), [r.subject, r.key, PER_KEY]);
      }
    },
    async series(subject) { await ready; return group((await pool.query("SELECT key, at, value FROM metaintel_obs WHERE subject = $1 ORDER BY at", [subject])).rows); },
    async latest(key, limit = 500) { await ready; return (await pool.query(LATEST("$1", "$2"), [key, limit])).rows.map((r) => ({ ...r, at: Number(r.at) })); },
    async close() { await pool.end(); },
  };
}

export const openLedger = (): Ledger =>
  /^postgres/.test(process.env.DATABASE_URL ?? "") ? pgLedger(process.env.DATABASE_URL!) : sqliteLedger(`${process.env.DATA_DIR ?? "./data"}/metaintel.db`);
