import { renewalDue } from "./lease-renewal.js";

export const HEARTBEAT_INTERVAL_MS = 30_000;
export const MAX_HEARTBEAT_AGE_MS = 30 * 60_000;

type Schedule = (run: () => void, delayMs: number) => () => void;

const scheduleTimer: Schedule = (run, delayMs) => {
  const timer = setTimeout(run, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};

/** Single-flight lease renewal with a bounded lifetime and drainable shutdown. */
export function startLeaseHeartbeat(opts: {
  deadline: number | null;
  now: () => number;
  renew: () => Promise<number>;
  intervalMs?: number;
  maxAgeMs?: number;
  schedule?: Schedule;
}) {
  const schedule = opts.schedule ?? scheduleTimer;
  const interval = opts.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  const maxAge = opts.maxAgeMs ?? MAX_HEARTBEAT_AGE_MS;
  if (!Number.isSafeInteger(interval) || interval <= 0 || !Number.isSafeInteger(maxAge) || maxAge <= 0) throw new RangeError("invalid heartbeat limits");

  const started = opts.now();
  let deadline = opts.deadline;
  let stopped = false;
  let failed = false;
  let failure: unknown;
  let pending: Promise<void> | undefined;
  let cancel: (() => void) | undefined;

  function assertHealthy() {
    if (failed) throw failure;
  }

  function fail(err: unknown) {
    failed = true;
    failure = err;
    cancel?.();
    cancel = undefined;
  }

  async function checkpoint(): Promise<void> {
    assertHealthy();
    if (stopped) return;
    if (pending) return pending;
    const now = opts.now();
    if (!Number.isFinite(now) || !Number.isFinite(started) || now - started >= maxAge) {
      const err = new Error("crawler claim heartbeat lifetime exhausted");
      fail(err);
      throw err;
    }
    if (!renewalDue(deadline, now)) return;
    const work = Promise.resolve().then(opts.renew).then((next) => {
      if (!Number.isSafeInteger(next) || next <= opts.now()) throw new Error("invalid renewed claim deadline");
      deadline = next;
    });
    pending = work;
    try {
      await work;
    } catch (err) {
      fail(err);
      throw err;
    } finally {
      if (pending === work) pending = undefined;
    }
  }

  function arm() {
    if (stopped || failed) return;
    cancel = schedule(() => {
      cancel = undefined;
      // Background failures are stored and surfaced at the next checkpoint.
      void checkpoint().then(arm, () => undefined);
    }, interval);
  }

  async function stop(): Promise<void> {
    stopped = true;
    cancel?.();
    cancel = undefined;
    // Wait for the renewal already in progress; never let it race settlement.
    if (pending) await pending.catch(() => undefined);
  }

  arm();
  return { checkpoint, assertHealthy, stop };
}
