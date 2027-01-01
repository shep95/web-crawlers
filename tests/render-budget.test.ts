import { describe, expect, it } from "vitest";
import { RenderBudget } from "../src/corpus/render-budget.js";

describe("per-render request and byte limits", () => {
  it("bounds outstanding capacity, total bytes, and request count", () => {
    const b = new RenderBudget({ maxRequests: 3, maxConcurrentRequests: 2, maxResourceBytes: 100, maxTotalBytes: 150 });
    const first = b.acquire()!, second = b.acquire()!;
    expect(first.maxBytes).toBe(100);
    expect(second.maxBytes).toBe(50);
    expect(b.acquire()).toBeNull();
    expect(first.done(25)).toBe(true);
    expect(first.done(25)).toBe(false);
    const third = b.acquire()!;
    expect(third.maxBytes).toBe(75);
    expect(second.done(50)).toBe(true);
    expect(third.done(75)).toBe(true);
    expect(b.acquire()).toBeNull();
    expect(b.stats).toEqual({ attempts: 3, active: 0, reservedBytes: 0, consumedBytes: 150 });
  });
  it("charges unknown or invalid responses conservatively without overcommitting", () => {
    const b = new RenderBudget({ maxRequests: 5, maxConcurrentRequests: 1, maxResourceBytes: 100, maxTotalBytes: 150 });
    expect(b.acquire()!.done(999)).toBe(false);
    const second = b.acquire()!;
    expect(second.maxBytes).toBe(50);
    expect(second.done()).toBe(true);
    expect(b.stats.consumedBytes).toBe(150);
    expect(b.acquire()).toBeNull();
    expect(() => new RenderBudget({ maxRequests: 0 })).toThrow(RangeError);
  });
});
