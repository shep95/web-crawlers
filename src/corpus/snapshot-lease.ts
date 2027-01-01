/** A leased resource's attempt counter is its monotonically increasing claim generation. */
export interface SnapshotLeaseFence {
  attempt: number;
  /** Sample the worker clock after acquiring the database lock. */
  now: () => number;
}

export class LostLeaseError extends Error {
  constructor(resourceId: number) {
    super(`Resource #${resourceId}: snapshot lease expired or replaced`);
    this.name = "LostLeaseError";
  }
}

export function assertSnapshotLease(
  resourceId: number,
  row: { state: string; attempts: number; lease_until: number | string | null } | undefined,
  fence: SnapshotLeaseFence,
): void {
  const now = fence.now();
  if (!Number.isFinite(now) || !row || row.state !== "leased" ||
      row.attempts !== fence.attempt || row.lease_until === null ||
      !Number.isFinite(Number(row.lease_until)) || Number(row.lease_until) <= now) {
    throw new LostLeaseError(resourceId);
  }
}

/** Host mutations must belong to the exact resource claim that requested them. */
export interface HostLeaseFence extends SnapshotLeaseFence {
  resourceId: number;
}
