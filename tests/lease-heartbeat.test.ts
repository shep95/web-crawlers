import { describe, expect, it } from "vitest";
import { startLeaseHeartbeat } from "../src/corpus/lease-heartbeat.js";
import { LostLeaseError } from "../src/corpus/snapshot-lease.js";

function manualScheduler() {
  let callback: (() => void) | undefined;
  return {
    schedule: (run: () => void) => {
      callback = run;
      return () => { if (callback === run) callback = undefined; };
    },
    armed: () => Boolean(callback),
    fire: () => { const run = callback; callback = undefined; run?.(); },
  };
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe("bounded claim heartbeat", () => {
  it("shares a single pending renewal and drains it before shutdown", async () => {
    const timer = manualScheduler();
    let now = 0, calls = 0;
    let resolve!: (deadline: number) => void;
    const deferred = new Promise<number>(r => { resolve = r; });
    const heartbeat = startLeaseHeartbeat({ deadline: 300_000, now: () => now, renew: () => { calls++; return deferred; }, schedule: timer.schedule });
    now = 1000;
    await heartbeat.checkpoint();
    expect(calls).toBe(0);
    now = 240_000;
    timer.fire();
    const check = heartbeat.checkpoint();
    await flush();
    expect(calls).toBe(1);
    let stopped = false;
    const stop = heartbeat.stop().then(() => { stopped = true; });
    await flush();
    expect(stopped).toBe(false);
    resolve(540_000);
    await Promise.all([check, stop]);
    expect(stopped).toBe(true);
    expect(timer.armed()).toBe(false);
    now = 539_000;
    await heartbeat.checkpoint();
    expect(calls).toBe(1);
  });

  it("records a background renewal failure, cancels the timer and refuses further processing", async () => {
    const timer = manualScheduler();
    let now = 0;
    const heartbeat = startLeaseHeartbeat({ deadline: 300_000, now: () => now, renew: async () => { throw new LostLeaseError(1); }, schedule: timer.schedule });
    now = 240_000;
    timer.fire();
    await flush();
    await expect(heartbeat.checkpoint()).rejects.toThrow(LostLeaseError);
    expect(() => heartbeat.assertHealthy()).toThrow(LostLeaseError);
    expect(timer.armed()).toBe(false);
    await heartbeat.stop();
  });

  it("stops renewing indefinitely stalled work at the bounded lifetime", async () => {
    const timer = manualScheduler();
    let now = 0, calls = 0;
    const heartbeat = startLeaseHeartbeat({ deadline: 300_000, now: () => now, renew: async () => { calls++; return now + 300_000; }, maxAgeMs: 100, schedule: timer.schedule });
    now = 100;
    await expect(heartbeat.checkpoint()).rejects.toThrow(/lifetime exhausted/);
    expect(calls).toBe(0);
    expect(timer.armed()).toBe(false);
    await heartbeat.stop();
  });
});
