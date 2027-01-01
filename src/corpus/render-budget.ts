export interface RenderLimits {
  maxRequests: number;
  maxConcurrentRequests: number;
  maxResourceBytes: number;
  maxTotalBytes: number;
  maxDomBytes: number;
}

export const DEFAULT_RENDER_LIMITS: RenderLimits = {
  maxRequests: 48,
  maxConcurrentRequests: 4,
  maxResourceBytes: 2 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  maxDomBytes: 2 * 1024 * 1024,
};

export class RenderBudget {
  readonly limits: RenderLimits;
  private attempts = 0;
  private active = 0;
  private reserved = 0;
  private consumed = 0;

  constructor(limits: Partial<RenderLimits> = {}) {
    this.limits = { ...DEFAULT_RENDER_LIMITS, ...limits };
    for (const [key, n] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError(`invalid render limit ${key}`);
    }
  }

  get stats() { return { attempts: this.attempts, active: this.active, reservedBytes: this.reserved, consumedBytes: this.consumed }; }

  /** Nonblocking admission. Failed/unknown transfers conservatively consume their entire grant. */
  acquire(): { maxBytes: number; done: (bytes?: number) => boolean } | null {
    const cap = Math.min(this.limits.maxResourceBytes, this.limits.maxTotalBytes - this.consumed - this.reserved);
    if (this.attempts >= this.limits.maxRequests || this.active >= this.limits.maxConcurrentRequests || cap <= 0) return null;
    this.attempts++;
    this.active++;
    this.reserved += cap;
    let ended = false;
    return {
      maxBytes: cap,
      done: (bytes = cap) => {
        if (ended) return false;
        ended = true;
        this.active--;
        this.reserved -= cap;
        const valid = Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= cap;
        this.consumed += valid ? bytes : cap;
        return valid;
      },
    };
  }
}
