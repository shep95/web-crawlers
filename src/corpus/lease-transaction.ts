/**
 * Keep a host claim, resource claim and audit transition on one connection
 * and in one atomic transaction. A null result means that the candidate
 * became ineligible and any provisional host claim must be rolled back.
 */
export interface TransactionControl {
  query(sql: string): Promise<unknown>;
}

export async function withLeaseTransaction<T>(client: TransactionControl, claim: () => Promise<T | null>): Promise<T | null> {
  await client.query("BEGIN");
  try {
    const result = await claim();
    if (result === null) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // If the connection was lost, the outcome of a failed COMMIT is unknown.
    // Do not return a claim as successful; the ordinary lease recovery applies.
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
