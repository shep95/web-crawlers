/** Non-blocking, process-local byte accounting. Reservations are made before any
 * resource lease is taken, avoiding holding a lease while waiting for memory.
 * This measures reserved capacity, not actual RSS or a guarantee against OOM. */
export type ReleaseReservation = () => void;

export function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError(`${name} must be a positive safe integer`);
  return n;
}

export class ByteBudget {
  private reserved = 0;
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0) throw new RangeError("byte budget must be a positive safe integer");
    this.limitBytes = limitBytes;
  }

  get stats() {
    return { limitBytes: this.limitBytes, reservedBytes: this.reserved, availableBytes: this.limitBytes - this.reserved };
  }

  tryReserve(bytes: number): ReleaseReservation | null {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new RangeError("reservation must be a positive safe integer");
    if (bytes > this.limitBytes - this.reserved) return null;
    this.reserved += bytes;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reserved -= bytes;
    };
  }

  /** Reserve only as many jobs as immediately fit. Callers must release unused grants. */
  reserveUpTo(count: number, bytesPerJob: number): ReleaseReservation[] {
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("count must be a non-negative safe integer");
    if (!Number.isSafeInteger(bytesPerJob) || bytesPerJob <= 0) throw new RangeError("reservation must be a positive safe integer");
    const releases: ReleaseReservation[] = [];
    for (let i = 0; i < count; i++) {
      const release = this.tryReserve(bytesPerJob);
      if (!release) break;
      releases.push(release);
    }
    return releases;
  }
}
