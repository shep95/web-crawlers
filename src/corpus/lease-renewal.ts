import { assertSnapshotLease, LostLeaseError, type SnapshotLeaseFence } from "./snapshot-lease.js";

export const CRAWL_LEASE_MS = 5 * 60_000;
export const RENEW_MARGIN_MS = 60_000;

/** Calculate a non-shortening deadline while the relevant rows are locked. */
export function renewalDeadline(
  id: number,
  row: { state: string; attempts: number; lease_until: string | number | null } | undefined,
  fence: SnapshotLeaseFence,
  leaseMs: number,
  hostDeadline?: string | number,
): number {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new RangeError("invalid lease duration");
  const now = fence.now();
  assertSnapshotLease(id, row, { attempt: fence.attempt, now: () => now });
  const previous = Number(row!.lease_until);
  if (hostDeadline !== undefined && Number(hostDeadline) !== previous) throw new LostLeaseError(id);
  const next = Math.max(previous, now + leaseMs);
  if (!Number.isSafeInteger(next)) throw new RangeError("invalid lease deadline");
  return next;
}

/** Only incur a storage round trip when the known deadline is approaching. */
export function renewalDue(deadline: number | null, now: number): boolean {
  return deadline === null || deadline - now <= RENEW_MARGIN_MS;
}
