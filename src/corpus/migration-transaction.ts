/** Minimal query interface also supports deterministic fault-injection tests. */
export interface MigrationClient {
  query(sql: string): Promise<unknown>;
}

/** Retry only PostgreSQL transient lock/deadlock failures after a confirmed rollback.
 * An uncertain COMMIT/ROLLBACK result is never automatically retried. */
export async function runMigrationTransaction(client: MigrationClient, work: () => Promise<void>, options: {
  retryLocks?: boolean; attempts?: number; wait?: (ms: number) => Promise<void>;
} = {}): Promise<void> {
  const attempts = options.attempts ?? 8;
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new RangeError("invalid migration retry limit");
  const wait = options.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    await client.query("BEGIN");
    let committing = false;
    try {
      await work();
      committing = true;
      await client.query("COMMIT");
      return;
    } catch (err) {
      try { await client.query("ROLLBACK"); }
      catch { throw err; }
      const code = (err as { code?: string } | null)?.code;
      if (committing || !options.retryLocks || (code !== "40P01" && code !== "55P03") || attempt >= attempts) throw err;
      await wait(250 * attempt + Math.floor(Math.random() * 250));
    }
  }
}
